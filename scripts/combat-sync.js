import {
  DAMAGE_PIPELINE_PHASES,
  INITIATIVE_MODES,
  MODULE_ID,
  SETTING_KEYS
} from "./constants.js?v=1.2.3";
import {
  findClusterByToken,
  handleLeaderDeathSuccession,
  pruneMissingTokens
} from "./model.js?v=1.2.3";
import {
  FACTION_DISPOSITIONS,
  collectFactionMemberTokenIds,
  findFactionByCluster,
  findFactionByToken,
  pickFactionRepresentative,
  pruneMissingFactionReferences,
  setFactionRepresentative
} from "./faction-model.js?v=1.2.3";
import {
  enqueueFactionMutation,
  enqueueSceneMutation,
  getActiveScene,
  getCachedExternalSetting,
  getCachedSetting,
  getInitiativeMode,
  getSceneClusters,
  getSceneFactions,
  handleSettingUpdated,
  isPrimaryActiveGm,
  setInitiativeMode
} from "./store.js?v=1.2.3";
import { advanceClusterToWaypoint } from "./waypoint-nav.js?v=1.2.3";

export { isPrimaryActiveGm };

const inFlightSuccessions = new Map();
const pendingSuccessionRechecks = new Set();
const wipedOutLeaderByCluster = new Map();
const inFlightFactionSuccessions = new Map();
const pendingFactionSuccessionRechecks = new Set();
const wipedOutRepByFaction = new Map();
const pendingFactionBlockedCount = { count: 0, timer: null };
const pendingFactionEnlist = new Map();
const lastKnownInitByCombatantId = new Map();
const executedTurnKeys = new Map();
const pendingBlockedCount = { count: 0, timer: null };
const pendingLeaderEnlist = new Map();
const wrappedAnalyzePrototypes = new WeakSet();
const wrappedActorDamagePrototypes = new WeakSet();
let lastDamageWrapperMode = null;

// Re-entrancy and active damage capture state for lethal overflow propagation
let overflowApplyDepth = 0;
const inFlightDamageActors = new WeakSet();
const inFlightDamageTokenIds = new Set();
const bypassOverflowActors = new Map();
const activeDamageCaptures = new Map();
const pendingDirectUpdateOverflows = new Map();
const silentAutoResolveActors = new Map();
const silentAutoResolveGraceUntil = new Map();
const AUTO_RESOLVE_SILENT_GRACE_MS = 1500;

let clusterStateChangedCallback = null;

function isOverflowPhaseBypass(params) {
  const phase = params?.nyahrDamagePhase;
  return phase === DAMAGE_PIPELINE_PHASES.OVERFLOW || phase === DAMAGE_PIPELINE_PHASES.POST;
}

function isZeroDamageFinalPassthrough(params) {
  if (params?.final !== true) return false;
  if (typeof params.damage === "number") {
    return Number.isFinite(params.damage) && params.damage <= 0;
  }
  if (params.damage && typeof params.damage === "object" && typeof params.damage.total === "number") {
    return Number.isFinite(params.damage.total) && params.damage.total <= 0;
  }
  return false;
}

async function runWithOverflowBypassActor(actor, fn) {
  if (!actor) return fn();
  const prev = bypassOverflowActors.get(actor) ?? 0;
  bypassOverflowActors.set(actor, prev + 1);
  try {
    return await fn();
  } finally {
    const next = (bypassOverflowActors.get(actor) ?? 1) - 1;
    if (next <= 0) bypassOverflowActors.delete(actor);
    else bypassOverflowActors.set(actor, next);
  }
}

function getSetting(key, fallback) {
  return getCachedSetting(key, fallback);
}

/**
 * Detect silent batch auto-resolve mutations (`nyahr-auto-resolve`) so cluster-initiative
 * never cascades double-overflow damage or mid-batch leader-succession storms during atomic resolve/undo.
 */
function isAutoResolveSilentContext(...args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg || typeof arg !== "object") continue;
    if (arg.nyahrAutoResolve === true || arg.options?.nyahrAutoResolve === true) {
      return true;
    }
  }
  return false;
}

function getActorSilentGraceKey(actor) {
  if (!actor || typeof actor !== "object") return null;
  if (actor.uuid) return `uuid:${actor.uuid}`;
  if (actor.token?.id) return `tok:${actor.token.parent?.id ?? ""}:${actor.token.id}`;
  if (actor.id) return `actor:${actor.id}`;
  return actor;
}

function extractNextHpFromChange(changed) {
  if (!changed || typeof changed !== "object") return undefined;
  if ("system.attributes.hp.value" in changed) {
    const v = Number(changed["system.attributes.hp.value"]);
    return Number.isFinite(v) ? v : undefined;
  }
  if (foundry.utils.hasProperty(changed, "system.attributes.hp.value")) {
    const v = Number(changed?.system?.attributes?.hp?.value);
    return Number.isFinite(v) ? v : undefined;
  }
  return undefined;
}

function markActorSilentAutoResolveGrace(actor, durationMs = AUTO_RESOLVE_SILENT_GRACE_MS) {
  const key = getActorSilentGraceKey(actor);
  if (!key) return;
  const now = Date.now();
  if (silentAutoResolveGraceUntil.size > 64) {
    for (const [k, exp] of silentAutoResolveGraceUntil.entries()) {
      if (exp <= now) silentAutoResolveGraceUntil.delete(k);
    }
  }
  silentAutoResolveGraceUntil.set(key, now + durationMs);
}

function clearActorSilentAutoResolveGrace(actor) {
  const key = getActorSilentGraceKey(actor);
  if (!key) return;
  silentAutoResolveGraceUntil.delete(key);
}

function hasActiveSilentAutoResolveGrace(actor) {
  const key = getActorSilentGraceKey(actor);
  if (!key) return false;
  const exp = silentAutoResolveGraceUntil.get(key);
  if (exp === undefined) return false;
  if (Date.now() <= exp) return true;
  silentAutoResolveGraceUntil.delete(key);
  return false;
}

function isActorInSilentAutoResolve(actor, options = null, { allowGrace = false } = {}) {
  if (options?.nyahrAutoResolve === true) return true;
  if (!actor) return false;
  if ((silentAutoResolveActors.get(actor) ?? 0) > 0) return true;
  if (allowGrace && hasActiveSilentAutoResolveGrace(actor)) return true;
  return false;
}

async function runWithSilentAutoResolveActor(actor, fn) {
  if (!actor) return fn();
  markActorSilentAutoResolveGrace(actor);
  const prev = silentAutoResolveActors.get(actor) ?? 0;
  silentAutoResolveActors.set(actor, prev + 1);
  try {
    return await fn();
  } finally {
    const next = (silentAutoResolveActors.get(actor) ?? 1) - 1;
    if (next <= 0) silentAutoResolveActors.delete(actor);
    else silentAutoResolveActors.set(actor, next);
  }
}

/**
 * Read-only runtime diagnostics consumed by `api.mcp.healthCheck()`.
 */
export function getCombatSyncDiagnostics() {
  const actorProto = globalThis.CONFIG?.Actor?.documentClass?.prototype ?? null;
  const combatProto = globalThis.CONFIG?.Combat?.documentClass?.prototype ?? null;
  return {
    wrappersInstalled: {
      applyDamage: Boolean(actorProto && wrappedActorDamagePrototypes.has(actorProto)),
      encounterAnalyze: Boolean(combatProto && wrappedAnalyzePrototypes.has(combatProto)),
      viaLibWrapper: lastDamageWrapperMode === "libWrapper"
    },
    inFlightSuccessions: inFlightSuccessions.size,
    pendingSuccessionRechecks: pendingSuccessionRechecks.size,
    inFlightDamageTokens: inFlightDamageTokenIds.size,
    activeDamageCaptures: activeDamageCaptures.size,
    pendingDirectUpdateOverflows: pendingDirectUpdateOverflows.size,
    overflowApplyDepth,
    executedTurnKeys: executedTurnKeys.size,
    pendingLeaderEnlists: pendingLeaderEnlist.size
  };
}

function loc(key, data = null) {
  if (data) return game.i18n.format(key, data);
  return game.i18n.localize(key);
}

function esc(v) {
  return foundry.utils.escapeHTML(String(v ?? ""));
}

function markTurnExecuted(dedupKey) {
  if (executedTurnKeys.has(dedupKey)) return false;
  executedTurnKeys.set(dedupKey, Date.now());
  if (executedTurnKeys.size > 160) {
    const oldest = executedTurnKeys.keys().next().value;
    executedTurnKeys.delete(oldest);
  }
  return true;
}

/**
 * Resolve the scene associated with a combatant without leaking across scenes.
 * When combatant.sceneId is explicitly set, only return a scene matching that ID.
 */
function resolveCombatantScene(combatant, encounter = null) {
  const explicitSceneId = combatant?.sceneId ?? null;
  if (explicitSceneId) {
    const fromCollection = game.scenes?.get?.(explicitSceneId) ?? null;
    if (fromCollection) return fromCollection;
    if (encounter?.scene?.id === explicitSceneId) return encounter.scene;
    if (globalThis.canvas?.scene?.id === explicitSceneId) return globalThis.canvas.scene;
    return null;
  }
  return encounter?.scene ?? globalThis.canvas?.scene ?? null;
}

function isCombatStillActive(combat) {
  if (!combat) return false;
  const combats = game.combats;
  if (!combats) return game.combat === combat;
  if (Array.isArray(combats)) return combats.includes(combat);
  if (typeof combats.get === "function" && combat.id) {
    return Boolean(combats.get(combat.id));
  }
  return true;
}

/**
 * Resolve the appropriate encounter on targetScene when no explicit combat is passed.
 */
function resolveTargetCombatForScene(targetScene, explicitCombat = null) {
  if (explicitCombat) return explicitCombat;

  const current = game.combat ?? game.combats?.viewed ?? null;
  if (current && (!current.scene?.id || current.scene.id === targetScene.id)) {
    return current;
  }

  for (const c of game.combats ?? []) {
    if (c.scene?.id === targetScene.id && c.active) return c;
  }
  for (const c of game.combats ?? []) {
    if (c.scene?.id === targetScene.id) return c;
  }
  for (const c of game.combats ?? []) {
    if (!c.scene?.id) return c;
  }

  return current;
}

/**
 * Determine whether a token on a scene is alive and eligible for command / turn sync.
 * Returns "conscious" | "unconscious" | false.
 */
export function getTokenLifeStatus(scene, tokenId) {
  if (!scene || !tokenId) return false;
  const tokenDoc = scene.tokens?.get(tokenId);
  if (!tokenDoc) return false;
  const actor = tokenDoc.actor;
  if (!actor) return false;

  if (actor.isDead) return false;
  if (actor.statuses?.has?.("dead")) return false;
  if (actor.hasCondition?.("dead")) return false;

  const hp = actor.system?.attributes?.hp;
  if (hp && typeof hp.value === "number" && typeof hp.max === "number" && hp.max > 0 && hp.value <= 0) {
    // In PF2e, NPCs at 0 HP are dead/defeated immediately; PCs enter dying/unconscious.
    if (!actor.hasPlayerOwner || actor.type === "npc") {
      return false;
    }
    return "unconscious";
  }

  if (actor.statuses?.has?.("unconscious") || actor.hasCondition?.("unconscious")) {
    return "unconscious";
  }

  return "conscious";
}

export function isTokenAlive(scene, tokenId) {
  return getTokenLifeStatus(scene, tokenId) !== false;
}

/**
 * Check if another installed module already handles Leader frightened reduction on pf2e.endTurn.
 */
function isExternalLeaderFrightenedEnabled() {
  try {
    if (game.modules.get("xdy-pf2e-workbench")?.active) {
      if (getCachedExternalSetting("xdy-pf2e-workbench", "decreaseFrightenedConditionEachTurn", false)) {
        return true;
      }
    }
  } catch {}
  try {
    if (game.modules.get("pf2e-automations")?.active) {
      if (getCachedExternalSetting("pf2e-automations", "decreaseFrightened", false)) {
        return true;
      }
    }
  } catch {}
  return false;
}

function notifyBlockedSubordinate() {
  pendingBlockedCount.count += 1;
  if (pendingBlockedCount.timer) return;
  pendingBlockedCount.timer = setTimeout(() => {
    const count = pendingBlockedCount.count;
    pendingBlockedCount.count = 0;
    pendingBlockedCount.timer = null;
    if (count > 0) {
      ui.notifications?.info(loc("CI.Notify.SubordinateBlocked", { count }));
    }
  }, 160);
}

function scheduleLeaderEnlist(combat, scene, clusterId) {
  if (!combat || !scene || !clusterId) return;
  if (!isPrimaryActiveGm()) return;
  const key = `${combat.id}:${scene.id}:${clusterId}`;
  if (pendingLeaderEnlist.has(key)) return;

  const timer = setTimeout(async () => {
    pendingLeaderEnlist.delete(key);
    if (!isPrimaryActiveGm() || !isCombatStillActive(combat)) return;
    try {
      await ensureClusterLeaderInCombat(scene, clusterId, combat, { silentIfPresent: true });
    } catch (err) {
      console.error(`[${MODULE_ID}] Failed to auto-enlist cluster leader`, err);
    }
  }, 120);

  pendingLeaderEnlist.set(key, timer);
}

/* -------------------------------------------------------------------------- */
/*  PF2e Encounter Threat & XP Analysis Integration                           */
/* -------------------------------------------------------------------------- */

const PF2E_CREATURE_XP_DIFF = new Map([
  [-4, 10],
  [-3, 15],
  [-2, 20],
  [-1, 30],
  [0, 40],
  [1, 60],
  [2, 80],
  [3, 120],
  [4, 160]
]);

const PF2E_PWOL_CREATURE_XP_DIFF = new Map([
  [-7, 9],
  [-6, 12],
  [-5, 14],
  [-4, 18],
  [-3, 21],
  [-2, 26],
  [-1, 32],
  [0, 40],
  [1, 48],
  [2, 60],
  [3, 72],
  [4, 90],
  [5, 108],
  [6, 135],
  [7, 160]
]);

const PF2E_SIMPLE_HAZARD_XP_DIFF = new Map([
  [-4, 2],
  [-3, 3],
  [-2, 4],
  [-1, 6],
  [0, 8],
  [1, 12],
  [2, 16],
  [3, 24],
  [4, 32]
]);

function lookupPf2eDiffXP(partyLevel, entityLevel, table) {
  const diff = (entityLevel + 1) - (partyLevel + 1);
  const range = Math.floor(table.size / 2);
  const clamped = Math.max(-range, Math.min(range, diff));
  return table.get(clamped) ?? 0;
}

/**
 * Pure PF2e GM Core XP fallback matching foundryvtt/pf2e calculateXP,
 * used only when game.pf2e.gm.calculateXP is unavailable.
 */
function fallbackCalculatePf2eXP(partyLevel, partySize, npcLevels, hazards, options = {}) {
  const pwol = Boolean(options?.pwol);
  const creatureTable = pwol ? PF2E_PWOL_CREATURE_XP_DIFF : PF2E_CREATURE_XP_DIFF;

  let creatureXP = 0;
  for (const lvl of npcLevels) {
    creatureXP += lookupPf2eDiffXP(partyLevel, lvl, creatureTable);
  }

  let hazardXP = 0;
  for (const h of hazards) {
    const hLevel = getActorLevel(h);
    const isComplex = Boolean(h?.isComplex ?? h?.system?.details?.isComplex);
    hazardXP += isComplex
      ? lookupPf2eDiffXP(partyLevel, hLevel, creatureTable)
      : lookupPf2eDiffXP(partyLevel, hLevel, PF2E_SIMPLE_HAZARD_XP_DIFF);
  }

  const totalXP = creatureXP + hazardXP;
  const safePartySize = Math.max(1, Number(partySize) || 4);
  const baseBudget = safePartySize * 20;
  const encounterBudgets = {
    trivial: Math.floor(baseBudget * 0.5),
    low: Math.floor(baseBudget * 0.75),
    moderate: baseBudget,
    severe: Math.floor(baseBudget * 1.5),
    extreme: Math.floor(baseBudget * 2)
  };

  let rating = "extreme";
  if (totalXP <= encounterBudgets.trivial) rating = "trivial";
  else if (totalXP <= encounterBudgets.low) rating = "low";
  else if (totalXP <= encounterBudgets.moderate) rating = "moderate";
  else if (totalXP <= encounterBudgets.severe) rating = "severe";

  const rewardBudgets4 = { trivial: 40, low: 60, moderate: 80, severe: 120, extreme: 160 };
  return {
    partyLevel,
    partySize: safePartySize,
    totalXP,
    encounterBudgets,
    rating,
    ratingXP: rewardBudgets4[rating],
    xpPerPlayer: Math.floor((totalXP / safePartySize) * 4)
  };
}

function isActorOfType(actor, ...types) {
  if (!actor) return false;
  if (typeof actor.isOfType === "function") {
    return Boolean(actor.isOfType(...types));
  }
  return types.includes(actor.type);
}

function isRealPcActor(actor) {
  if (!isActorOfType(actor, "character")) return false;
  const traits = actor?.system?.traits?.value ?? [];
  if (Array.isArray(traits) && (traits.includes("minion") || traits.includes("eidolon"))) {
    return false;
  }
  return true;
}

function isExcludedMinionOrLoot(actor) {
  if (!actor) return true;
  if (actor.type === "loot") return true;
  const traits = actor?.system?.traits?.value ?? [];
  return Array.isArray(traits) && (traits.includes("minion") || traits.includes("eidolon"));
}

function getActorLevel(actor) {
  if (typeof actor?.level === "number") return actor.level;
  const sysLvl = actor?.system?.details?.level?.value;
  return typeof sysLvl === "number" ? sysLvl : 0;
}

function resolveActorAlliance(actor, tokenDoc = null) {
  if (!actor) return null;
  if (actor.alliance !== undefined) return actor.alliance;
  const disp = tokenDoc?.disposition ?? actor.token?.disposition;
  if (typeof disp === "number") {
    if (disp < 0) return "opposition";
    if (disp > 0) return "party";
    return null;
  }
  return actor.hasPlayerOwner ? "party" : "opposition";
}

function isOppositionParticipant(actor, tokenDoc, partyMemberSet, leaderAlliance = undefined) {
  if (!actor || isExcludedMinionOrLoot(actor)) return false;
  if (partyMemberSet.has(actor)) return false;
  if (isActorOfType(actor, "hazard")) return true;

  // If the cluster's leader is explicitly friendly or neutral (non-opposition), do not count its squad as opposition
  if (leaderAlliance !== undefined && leaderAlliance !== "opposition") {
    return false;
  }

  const alliance = resolveActorAlliance(actor, tokenDoc);
  return alliance === "opposition";
}

/**
 * Collect non-combatant cluster members (both living and dead subordinates in memberIds,
 * plus fallen former leaders in fallenIds) belonging to clusters active in this encounter.
 */
function collectClusterOppositionActors(encounter, partyMemberSet) {
  const extraActors = [];
  const existingTokenKeys = new Set();
  const combatantEntries = [];

  for (const cbt of encounter?.combatants ?? []) {
    combatantEntries.push(cbt);
    const scene = resolveCombatantScene(cbt, encounter);
    if (scene && cbt.tokenId) {
      existingTokenKeys.add(`${scene.id}:${cbt.tokenId}`);
    }
  }

  const visitedClusters = new Set();
  const visitedFactions = new Set();
  const addedTokenKeys = new Set();

  for (const cbt of combatantEntries) {
    if (!cbt?.tokenId) continue;
    const scene = resolveCombatantScene(cbt, encounter);
    if (!scene) continue;

    const clusters = getSceneClusters(scene);
    const factions = getSceneFactions(scene);

    // 1. Collect all non-combatant opposition actors from active factions (wargame mode)
    if (factions.length > 0) {
      const fMatch = findFactionByToken(factions, clusters, cbt.tokenId);
      if (fMatch && fMatch.faction.enabled !== false) {
        const fac = fMatch.faction;
        const facKey = `${scene.id}:${fac.id}`;
        if (!visitedFactions.has(facKey)) {
          visitedFactions.add(facKey);
          const allFacTokenIds = collectFactionMemberTokenIds(fac, clusters, { includeFallen: true });
          for (const tid of allFacTokenIds) {
            const tokenKey = `${scene.id}:${tid}`;
            if (existingTokenKeys.has(tokenKey) || addedTokenKeys.has(tokenKey)) continue;
            const tokenDoc = scene.tokens?.get?.(tid);
            const actor = tokenDoc?.actor;
            if (!tokenDoc || !actor) continue;
            if (isOppositionParticipant(actor, tokenDoc, partyMemberSet)) {
              addedTokenKeys.add(tokenKey);
              extraActors.push(actor);
            }
          }
        }
      }
    }

    // 2. Collect non-combatant opposition actors from active clusters
    if (clusters.length === 0) continue;

    const match = findClusterByToken(clusters, cbt.tokenId);
    if (!match || (match.role !== "leader" && match.role !== "fallen")) continue;

    const cluster = match.cluster;
    const visitKey = `${scene.id}:${cluster.id}`;
    if (visitedClusters.has(visitKey)) continue;
    visitedClusters.add(visitKey);

    const leaderToken = cbt.token ?? scene.tokens?.get?.(cbt.tokenId) ?? null;
    const leaderActor = cbt.actor ?? leaderToken?.actor ?? null;
    const leaderIsHazard = isActorOfType(leaderActor, "hazard");
    const leaderAlliance = leaderIsHazard ? "opposition" : resolveActorAlliance(leaderActor, leaderToken);

    const candidateIds = [
      cluster.leaderId,
      ...(cluster.memberIds ?? []),
      ...(cluster.fallenIds ?? [])
    ].filter(Boolean);

    for (const tid of candidateIds) {
      const tokenKey = `${scene.id}:${tid}`;
      if (existingTokenKeys.has(tokenKey) || addedTokenKeys.has(tokenKey)) continue;

      const tokenDoc = scene.tokens?.get?.(tid);
      const actor = tokenDoc?.actor;
      if (!tokenDoc || !actor) continue;

      if (isOppositionParticipant(actor, tokenDoc, partyMemberSet, leaderAlliance)) {
        addedTokenKeys.add(tokenKey);
        extraActors.push(actor);
      }
    }
  }

  return extraActors;
}

/**
 * Refresh cached EncounterPF2e#metrics across active encounters so EncounterTracker and XP award tools stay current.
 */
export function refreshActiveEncounterMetrics() {
  if (globalThis.game?.system?.id && globalThis.game.system.id !== "pf2e") return;
  for (const combat of globalThis.game?.combats ?? []) {
    if (typeof combat?.analyze === "function") {
      try {
        combat.metrics = combat.analyze();
      } catch (err) {
        console.warn(`[${MODULE_ID}] Failed to refresh encounter metrics`, err);
      }
    }
  }
}

function analyzeEncounterWithClusters(wrapped, ...args) {
  const baseMetrics = wrapped.call(this, ...args);
  if (globalThis.game?.ready === false) return baseMetrics;

  // Resolve party members & active party participants matching EncounterPF2e#analyze()
  let partyMembers = baseMetrics?.award?.recipients ?? null;
  let fightyPartyMembers = baseMetrics?.participants?.party ?? null;

  if (!partyMembers) {
    const party = globalThis.game?.actors?.party;
    if (!party) return baseMetrics;
    partyMembers = (party.members ?? []).filter(
      (a) => resolveActorAlliance(a) === "party" && isRealPcActor(a)
    );
  }
  if (!fightyPartyMembers) {
    const inEncounter = partyMembers.filter(
      (m) =>
        m.combatant?.encounter === this ||
        Boolean(this.combatants?.find?.((c) => c.actor === m))
    );
    fightyPartyMembers = inEncounter.length > 0 ? inEncounter : partyMembers;
  }

  if (partyMembers.length === 0 || fightyPartyMembers.length === 0) {
    return baseMetrics;
  }

  const partyMemberSet = new Set(partyMembers);
  const extraClusterOpposition = collectClusterOppositionActors(this, partyMemberSet);
  if (extraClusterOpposition.length === 0) {
    return baseMetrics;
  }

  const oppositionSet = new Set();
  if (Array.isArray(baseMetrics?.participants?.opposition)) {
    for (const opp of baseMetrics.participants.opposition) {
      if (opp) oppositionSet.add(opp);
    }
  } else {
    for (const cbt of this.combatants ?? []) {
      const actor = cbt?.actor;
      if (isOppositionParticipant(actor, cbt?.token, partyMemberSet)) {
        oppositionSet.add(actor);
      }
    }
  }

  const baseCount = oppositionSet.size;
  for (const extraActor of extraClusterOpposition) {
    oppositionSet.add(extraActor);
  }

  // If every cluster actor was already counted (e.g. shared linked actor), keep native result verbatim
  if (baseMetrics && oppositionSet.size === baseCount) {
    return baseMetrics;
  }

  const opposition = [...oppositionSet];
  if (opposition.length === 0) return baseMetrics;

  const pcFighters = fightyPartyMembers.filter((m) => isActorOfType(m, "character"));
  const partyLevel = typeof baseMetrics?.budget?.partyLevel === "number"
    ? baseMetrics.budget.partyLevel
    : pcFighters.length > 0
      ? Math.round(pcFighters.reduce((sum, m) => sum + getActorLevel(m), 0) / pcFighters.length)
      : 1;

  const npcLevels = opposition
    .filter((e) => isActorOfType(e, "character", "npc"))
    .map((e) => getActorLevel(e));
  const hazards = opposition.filter((e) => isActorOfType(e, "hazard"));
  const pwol = Boolean(globalThis.game?.pf2e?.settings?.variants?.pwol?.enabled);

  const calcFn = typeof globalThis.game?.pf2e?.gm?.calculateXP === "function"
    ? globalThis.game.pf2e.gm.calculateXP
    : fallbackCalculatePf2eXP;

  const xpResult = calcFn(partyLevel, fightyPartyMembers.length, npcLevels, hazards, { pwol });
  if (!xpResult || !xpResult.encounterBudgets) return baseMetrics;

  const threat = xpResult.rating;
  const budget = {
    spent: xpResult.totalXP,
    max: xpResult.encounterBudgets[threat],
    partyLevel
  };
  const award = {
    xp: Math.floor(xpResult.xpPerPlayer * (fightyPartyMembers.length / partyMembers.length)),
    recipients: partyMembers
  };
  const participants = {
    party: fightyPartyMembers,
    opposition
  };

  return { threat, budget, award, participants };
}

function installEncounterAnalyzeWrapper() {
  if (globalThis.game?.system?.id && globalThis.game.system.id !== "pf2e") return;
  const CombatCls = globalThis.CONFIG?.Combat?.documentClass;
  const proto = CombatCls?.prototype;
  if (!proto || typeof proto.analyze !== "function") return;
  if (wrappedAnalyzePrototypes.has(proto)) return;

  const useLibWrapper = Boolean(
    globalThis.game?.modules?.get?.("lib-wrapper")?.active && globalThis.libWrapper?.register
  );

  if (useLibWrapper) {
    try {
      globalThis.libWrapper.register(
        MODULE_ID,
        "CONFIG.Combat.documentClass.prototype.analyze",
        analyzeEncounterWithClusters,
        "WRAPPER"
      );
      wrappedAnalyzePrototypes.add(proto);
      return;
    } catch (err) {
      console.warn(`[${MODULE_ID}] libWrapper registration for analyze failed, falling back to prototype wrap`, err);
    }
  }

  const origAnalyze = proto.analyze;
  proto.analyze = function (...args) {
    return analyzeEncounterWithClusters.call(this, origAnalyze, ...args);
  };
  wrappedAnalyzePrototypes.add(proto);
}

/* -------------------------------------------------------------------------- */
/*  Lethal Overflow Damage Propagation (Strictly Excluding Cluster Leader)    */
/* -------------------------------------------------------------------------- */

function isOverflowDamageEnabled() {
  const key = SETTING_KEYS.OVERFLOW_DAMAGE ?? "enableOverflowDamage";
  return Boolean(getSetting(key, true));
}

/**
 * Determine whether lethal overflow damage propagation for `clusterId` is blocked
 * because Faction Initiative mode is active and the cluster's enabled owning faction
 * does not explicitly opt in (`allowClusterOverflow !== true`).
 */
export function isClusterOverflowBlockedByFactionMode(scene, clusterId) {
  if (!scene || !clusterId) return false;
  if (getInitiativeMode() !== INITIATIVE_MODES.FACTION) return false;
  const owningFaction = findFactionByCluster(getSceneFactions(scene), clusterId);
  if (!owningFaction || owningFaction.enabled === false) return false;
  return owningFaction.allowClusterOverflow !== true;
}

function isPostOverflowChatEnabled() {
  const key = SETTING_KEYS.POST_OVERFLOW_CHAT ?? "postOverflowChat";
  return Boolean(getSetting(key, true));
}

function getActorAbsorbablePool(actor) {
  const hp = actor?.hitPoints ?? actor?.system?.attributes?.hp;
  const curHp = Math.max(0, Number(hp?.value) || 0);
  const curTemp = Math.max(0, Number(hp?.temp) || 0);
  const sp = actor?.attributes?.hp?.sp ?? actor?.system?.attributes?.hp?.sp;
  const staminaEnabled = Boolean(sp && globalThis.game?.pf2e?.settings?.variants?.stamina);
  const curSp = staminaEnabled ? Math.max(0, Number(sp?.value) || 0) : 0;
  return {
    curHp,
    curTemp,
    curSp,
    totalPool: curTemp + curSp + curHp
  };
}

function resolveDamagedTokenContext(actor, explicitToken = null) {
  if (explicitToken) {
    const tokenDoc = explicitToken?.document ?? explicitToken;
    const scene = tokenDoc?.parent ?? (tokenDoc?.sceneId ? game.scenes?.get?.(tokenDoc.sceneId) : null) ?? getActiveScene();
    if (scene && tokenDoc?.id) {
      return { scene, tokenDoc };
    }
  }

  if (actor?.isToken && actor.token) {
    const tokenDoc = actor.token?.document ?? actor.token;
    const scene = tokenDoc?.parent ?? getActiveScene();
    if (scene && tokenDoc?.id) {
      return { scene, tokenDoc };
    }
  }

  if (typeof actor?.getActiveTokens === "function") {
    try {
      const tok = actor.getActiveTokens(true, true)?.[0];
      const tokenDoc = tok?.document ?? tok;
      const scene = tokenDoc?.parent ?? getActiveScene();
      if (scene && tokenDoc?.id) {
        return { scene, tokenDoc };
      }
    } catch {}
  }

  const activeScene = getActiveScene();
  if (activeScene?.tokens) {
    for (const td of activeScene.tokens) {
      if (td.actor === actor || (actor?.id && td.actorId === actor.id)) {
        return { scene: activeScene, tokenDoc: td };
      }
    }
  }

  return { scene: null, tokenDoc: null };
}

function getTokenCenterPoint(scene, tokenDoc) {
  if (globalThis.canvas?.scene?.id === scene?.id) {
    const placeable = globalThis.canvas?.tokens?.get?.(tokenDoc.id);
    if (placeable) {
      const cx = typeof placeable.center?.x === "number"
        ? placeable.center.x
        : (Number(placeable.x) || 0) + (Number(placeable.w) || 100) * 0.5;
      const cy = typeof placeable.center?.y === "number"
        ? placeable.center.y
        : (Number(placeable.y) || 0) + (Number(placeable.h) || 100) * 0.5;
      return { x: cx, y: cy, hasCoords: true };
    }
  }

  if (typeof tokenDoc?.x === "number" && typeof tokenDoc?.y === "number") {
    const gridSize = Number(scene?.grid?.size) || 100;
    const w = (Number(tokenDoc.width) || 1) * gridSize;
    const h = (Number(tokenDoc.height) || 1) * gridSize;
    return { x: tokenDoc.x + w * 0.5, y: tokenDoc.y + h * 0.5, hasCoords: true };
  }

  return { x: 0, y: 0, hasCoords: false };
}

/**
 * Select the next living subordinate in the cluster to absorb overflow damage.
 * STRICT INVARIANT: cluster.leaderId is unconditionally excluded (both existing leader and newly promoted leader).
 * Prioritizes conscious subordinates over unconscious ones, and nearest canvas distance from anchorToken.
 */
function pickNextOverflowSubordinate(scene, cluster, sourceTokenId, anchorTokenDoc, visitedActors) {
  if (!scene || !cluster) return null;

  const anchorPt = anchorTokenDoc ? getTokenCenterPoint(scene, anchorTokenDoc) : { x: 0, y: 0, hasCoords: false };
  const candidates = [];

  for (let idx = 0; idx < cluster.memberIds.length; idx += 1) {
    const tid = cluster.memberIds[idx];
    if (!tid) continue;
    // Never propagate overflow damage to the cluster leader or the original dying token
    if (tid === cluster.leaderId || tid === sourceTokenId) continue;

    const lifeStatus = getTokenLifeStatus(scene, tid);
    if (lifeStatus === false) continue;

    const subToken = scene.tokens?.get?.(tid);
    const subActor = subToken?.actor;
    if (!subToken || !subActor || visitedActors.has(subActor)) continue;

    const pool = getActorAbsorbablePool(subActor);
    if (pool.curHp <= 0 || pool.totalPool <= 0) continue;

    const pt = getTokenCenterPoint(scene, subToken);
    const distSq = anchorPt.hasCoords && pt.hasCoords
      ? (pt.x - anchorPt.x) ** 2 + (pt.y - anchorPt.y) ** 2
      : 0;

    candidates.push({
      tokenDoc: subToken,
      tier: lifeStatus === "conscious" ? 1 : 2,
      distSq,
      order: idx
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => a.tier - b.tier || a.distSq - b.distSq || a.order - b.order);
  return candidates[0].tokenDoc;
}

/**
 * Propagate lethal overflow damage across living non-leader subordinates in the same cluster.
 * - If the dying token was the cluster leader, awaits leader succession FIRST so the newly promoted leader
 *   is never damaged by the overflow.
 * - Chains excess damage across multiple subordinates without re-applying IWR weaknesses/resistances,
 *   stopping immediately when remainingOverflow <= 0 or only the leader remains alive.
 */
export async function propagateClusterOverflowDamage(
  scene,
  clusterId,
  sourceTokenId,
  initialOverflow,
  { preRole = null, silentChat = false, nyahrAutoResolve = false } = {}
) {
  if (nyahrAutoResolve === true) return { totalTransferred: 0, unabsorbed: 0, hops: [] };
  if (!isPrimaryActiveGm()) return { totalTransferred: 0, unabsorbed: 0, hops: [] };
  if (overflowApplyDepth > 0) return { totalTransferred: 0, unabsorbed: 0, hops: [] };
  if (!isOverflowDamageEnabled()) return { totalTransferred: 0, unabsorbed: 0, hops: [] };

  const targetScene = getActiveScene(scene);
  const rawOverflow = Math.trunc(Number(initialOverflow) || 0);
  if (!targetScene || !clusterId || !sourceTokenId || rawOverflow <= 0) {
    return { totalTransferred: 0, unabsorbed: 0, hops: [] };
  }

  if (isClusterOverflowBlockedByFactionMode(targetScene, clusterId)) {
    return { totalTransferred: 0, unabsorbed: 0, hops: [], blockedByFactionMode: true };
  }

  let cluster = getSceneClusters(targetScene).find((c) => c.id === clusterId);
  if (!cluster || cluster.overflowDamage === false) {
    return { totalTransferred: 0, hops: [] };
  }

  const sourceTokenDoc = targetScene.tokens?.get?.(sourceTokenId) ?? null;
  const sourceName = sourceTokenDoc?.name ?? sourceTokenDoc?.actor?.name ?? loc("CI.Fallback.FallenMember");

  // Verify the source token actually died from the hit
  if (sourceTokenDoc && isTokenAlive(targetScene, sourceTokenId)) {
    return { totalTransferred: 0, hops: [] };
  }

  // If the killed token was (or still is) the cluster leader, complete leader succession FIRST
  // so the newly promoted leader is moved into cluster.leaderId and strictly shielded from overflow.
  const wasLeader = preRole === "leader" || cluster.leaderId === sourceTokenId || cluster.fallenIds.includes(sourceTokenId);
  if (wasLeader && cluster.autoSuccession) {
    const inFactionMode = getInitiativeMode() === INITIATIVE_MODES.FACTION;
    const owningFac = inFactionMode ? findFactionByCluster(getSceneFactions(targetScene), clusterId) : null;
    const ownedByFaction = Boolean(owningFac && owningFac.enabled !== false);
    await runSuccessionForCluster(targetScene, clusterId, {
      reason: "actor-death",
      skipCombatTransfer: ownedByFaction
    });
  }

  cluster = getSceneClusters(targetScene).find((c) => c.id === clusterId);
  if (!cluster || cluster.overflowDamage === false) {
    return { totalTransferred: 0, hops: [] };
  }

  // If autoSuccession was disabled and the leader died, do not transfer overflow onto the leader slot anyway;
  // living subordinates in memberIds remain non-leaders.
  let remainingOverflow = rawOverflow;
  let currentAnchorToken = sourceTokenDoc;
  const visitedActors = new Set();
  if (sourceTokenDoc?.actor) {
    visitedActors.add(sourceTokenDoc.actor);
  }

  const hops = [];
  overflowApplyDepth += 1;

  try {
    while (remainingOverflow > 0) {
      const latestCluster = getSceneClusters(targetScene).find((c) => c.id === clusterId);
      if (!latestCluster || latestCluster.overflowDamage === false) break;

      const nextSubToken = pickNextOverflowSubordinate(
        targetScene,
        latestCluster,
        sourceTokenId,
        currentAnchorToken,
        visitedActors
      );
      if (!nextSubToken) break;

      const subActor = nextSubToken.actor;
      visitedActors.add(subActor);

      const pool = getActorAbsorbablePool(subActor);
      if (pool.totalPool <= 0) continue;

      const absorbed = Math.min(remainingOverflow, pool.totalPool);
      let toDeduct = absorbed;
      const updates = {};

      if (pool.curTemp > 0 && toDeduct > 0) {
        const tempUsed = Math.min(pool.curTemp, toDeduct);
        updates["system.attributes.hp.temp"] = pool.curTemp - tempUsed;
        toDeduct -= tempUsed;
      }

      if (pool.curSp > 0 && toDeduct > 0) {
        const spUsed = Math.min(pool.curSp, toDeduct);
        updates["system.attributes.hp.sp.value"] = pool.curSp - spUsed;
        toDeduct -= spUsed;
      }

      const hpUsed = Math.min(pool.curHp, toDeduct);
      const nextHp = Math.max(0, pool.curHp - hpUsed);
      updates["system.attributes.hp.value"] = nextHp;

      remainingOverflow -= absorbed;

      await subActor.update(updates, {
        clusterInitiativeOverflow: true
      });

      // Keep in-memory state consistent in lightweight test environments where actor.update is a stub
      const hpObj = subActor.system?.attributes?.hp;
      if (hpObj && typeof hpObj.value === "number" && hpObj.value !== nextHp) {
        hpObj.value = nextHp;
      }
      if (hpObj && "system.attributes.hp.temp" in updates && hpObj.temp !== updates["system.attributes.hp.temp"]) {
        hpObj.temp = updates["system.attributes.hp.temp"];
      }
      if (nextHp <= 0 && (!subActor.hasPlayerOwner || subActor.type === "npc")) {
        if (typeof Object.getOwnPropertyDescriptor(subActor, "isDead")?.value === "boolean") {
          subActor.isDead = true;
        }
        try {
          const deadSetting = getCachedExternalSetting("pf2e", "automation.actorsDeadAtZero", null);
          if (!deadSetting || deadSetting === "npcsOnly" || deadSetting === "both") {
            await subActor.toggleStatusEffect?.("dead", { active: true, overlay: true });
          }
        } catch {}
      }

      const slain = !isTokenAlive(targetScene, nextSubToken.id);
      hops.push({
        tokenId: nextSubToken.id,
        name: nextSubToken.name || subActor.name || nextSubToken.id,
        absorbed,
        hpBefore: pool.curHp,
        hpAfter: nextHp,
        slain
      });

      currentAnchorToken = nextSubToken;
    }
  } finally {
    overflowApplyDepth = Math.max(0, overflowApplyDepth - 1);
  }

  const totalTransferred = hops.reduce((sum, h) => sum + h.absorbed, 0);
  if (totalTransferred > 0) {
    refreshActiveEncounterMetrics();
    clusterStateChangedCallback?.();

    if (!silentChat && isPostOverflowChatEnabled()) {
      const unabsorbed = Math.max(0, rawOverflow - totalTransferred);
      const slainTag = loc("CI.Chat.OverflowSlainTag");
      const hopItems = hops
        .map(
          (h) =>
            `<li>${loc("CI.Chat.OverflowHopItem", {
              name: esc(h.name),
              absorbed: h.absorbed,
              hpBefore: h.hpBefore,
              hpAfter: h.hpAfter,
              slainTag: h.slain ? slainTag : ""
            })}</li>`
        )
        .join("");
      const dissipateNote = unabsorbed > 0 ? loc("CI.Chat.OverflowDissipateNote", { unabsorbed }) : "";

      await ChatMessage.create({
        whisper: ChatMessage.getWhisperRecipients("GM").map((u) => u.id),
        content: `
          <div class="ci-chat-card ci-chat-card--overflow" style="--ci-cluster-color: ${esc(cluster.color)}; border-left: 3px solid ${esc(cluster.color)}; padding: 6px 10px;">
            <div class="ci-chat-title" style="font-weight: 700; margin-bottom: 4px;">${loc("CI.Chat.OverflowTitle", { cluster: esc(cluster.name) })}</div>
            <div class="ci-chat-summary" style="font-size: 12px; margin-bottom: 3px;">
              ${loc("CI.Chat.OverflowSummary", {
                source: esc(sourceName),
                rawOverflow,
                totalTransferred,
                dissipateNote
              })}
            </div>
            <ul class="ci-chat-list" style="margin: 0; padding-left: 16px; font-size: 12px; line-height: 1.5;">
              ${hopItems}
            </ul>
          </div>
        `
      });
    }
  }

  return {
    totalTransferred,
    unabsorbed: Math.max(0, rawOverflow - totalTransferred),
    hops
  };
}

async function wrapActorApplyDamage(wrapped, params = {}, ...rest) {
  if (isAutoResolveSilentContext(params, ...rest)) {
    return runWithSilentAutoResolveActor(this, () => wrapped.call(this, params, ...rest));
  }
  clearActorSilentAutoResolveGrace(this);
  if (
    isOverflowPhaseBypass(params) ||
    isZeroDamageFinalPassthrough(params) ||
    inFlightDamageActors.has(this)
  ) {
    return runWithOverflowBypassActor(this, () => wrapped.call(this, params, ...rest));
  }
  if (
    overflowApplyDepth > 0 ||
    !isPrimaryActiveGm() ||
    !isOverflowDamageEnabled()
  ) {
    return wrapped.call(this, params, ...rest);
  }

  const { scene, tokenDoc } = resolveDamagedTokenContext(this, params?.token);
  if (!scene || !tokenDoc) {
    return wrapped.call(this, params, ...rest);
  }

  const tokenLockKey = `${scene.id ?? ""}:${tokenDoc.id}`;
  if (inFlightDamageTokenIds.has(tokenLockKey)) {
    return runWithOverflowBypassActor(this, () => wrapped.call(this, params, ...rest));
  }

  const clusters = getSceneClusters(scene);
  const preMatch = findClusterByToken(clusters, tokenDoc.id);
  if (
    !preMatch ||
    preMatch.role === "fallen" ||
    preMatch.cluster.overflowDamage === false ||
    isClusterOverflowBlockedByFactionMode(scene, preMatch.cluster.id) ||
    !isTokenAlive(scene, tokenDoc.id)
  ) {
    return wrapped.call(this, params, ...rest);
  }

  const prePool = getActorAbsorbablePool(this);
  if (prePool.curHp <= 0 || prePool.totalPool <= 0) {
    return wrapped.call(this, params, ...rest);
  }

  inFlightDamageActors.add(this);
  inFlightDamageTokenIds.add(tokenLockKey);

  try {
    // Mark capture session on this Actor so preUpdateActor can record exact post-IWR options.damageTaken
    const prevCapture = activeDamageCaptures.get(this);
    if (prevCapture) {
      prevCapture.delegatedToApplyDamage = true;
    }

    const capture = {
      scene,
      tokenDoc,
      clusterId: preMatch.cluster.id,
      preRole: preMatch.role,
      absorbablePool: prePool.totalPool,
      observedDamageTaken: null,
      delegatedToApplyDamage: false
    };
    activeDamageCaptures.set(this, capture);

    let result;
    try {
      result = await wrapped.call(this, params, ...rest);
    } finally {
      if (prevCapture) {
        activeDamageCaptures.set(this, prevCapture);
      } else {
        activeDamageCaptures.delete(this);
      }
    }

    // Only propagate if the hit actually killed this cluster token
    if (isTokenAlive(scene, tokenDoc.id)) {
      return result;
    }

    let effectiveDamage = null;
    if (typeof capture.observedDamageTaken === "number") {
      // Authoritative PF2e post-IWR, post-Shield, post-Hardness damageTaken from ActorPF2e#applyDamage
      effectiveDamage = capture.observedDamageTaken;
    } else if (
      typeof params?.damage === "number" &&
      (params?.final === true || params?.skipIWR === true)
    ) {
      // Safe fallback ONLY for explicit unmitigated final numeric scalar damage;
      // never fall back to raw params.damage.total (DamageRoll), which ignores IWR/Shield/Hardness and inflates overflow.
      const rawFinalScalar = Math.trunc(params.damage);
      if (rawFinalScalar > 0) {
        effectiveDamage = rawFinalScalar;
      }
    }

    const overflow = effectiveDamage !== null ? Math.trunc(effectiveDamage - capture.absorbablePool) : 0;
    if (overflow > 0) {
      await propagateClusterOverflowDamage(scene, capture.clusterId, tokenDoc.id, overflow, {
        preRole: capture.preRole
      });
    }

    return result;
  } finally {
    inFlightDamageActors.delete(this);
    inFlightDamageTokenIds.delete(tokenLockKey);
  }
}

async function wrapActorModifyTokenAttribute(wrapped, attribute, value, isDelta = false, isBar = true, ...rest) {
  if (isAutoResolveSilentContext(...rest)) {
    return runWithSilentAutoResolveActor(this, () => wrapped.call(this, attribute, value, isDelta, isBar, ...rest));
  }
  clearActorSilentAutoResolveGrace(this);
  const isHpAttr = attribute === "attributes.hp" || attribute === "system.attributes.hp";
  if (
    !isHpAttr ||
    overflowApplyDepth > 0 ||
    !isPrimaryActiveGm() ||
    !isOverflowDamageEnabled()
  ) {
    return wrapped.call(this, attribute, value, isDelta, isBar, ...rest);
  }

  const { scene, tokenDoc } = resolveDamagedTokenContext(this);
  if (!scene || !tokenDoc) {
    return wrapped.call(this, attribute, value, isDelta, isBar, ...rest);
  }

  const clusters = getSceneClusters(scene);
  const preMatch = findClusterByToken(clusters, tokenDoc.id);
  if (
    !preMatch ||
    preMatch.role === "fallen" ||
    preMatch.cluster.overflowDamage === false ||
    isClusterOverflowBlockedByFactionMode(scene, preMatch.cluster.id) ||
    !isTokenAlive(scene, tokenDoc.id)
  ) {
    return wrapped.call(this, attribute, value, isDelta, isBar, ...rest);
  }

  const prePool = getActorAbsorbablePool(this);
  const numVal = Number(value);
  if (!Number.isFinite(numVal) || prePool.curHp <= 0) {
    return wrapped.call(this, attribute, value, isDelta, isBar, ...rest);
  }

  // In Foundry Token HUD: isDelta=true with negative value (-45) deals 45 damage;
  // isDelta=false with negative value (-20) intends preHp - (-20) damage before core clamps to 0.
  const intendedDamage = isDelta ? -numVal : (numVal < 0 ? prePool.curHp - numVal : 0);
  if (intendedDamage <= 0) {
    return wrapped.call(this, attribute, value, isDelta, isBar, ...rest);
  }

  const capture = {
    scene,
    tokenDoc,
    clusterId: preMatch.cluster.id,
    preRole: preMatch.role,
    absorbablePool: isDelta ? prePool.totalPool : prePool.curHp,
    observedDamageTaken: null,
    delegatedToApplyDamage: false
  };
  activeDamageCaptures.set(this, capture);

  let result;
  try {
    result = await wrapped.call(this, attribute, value, isDelta, isBar, ...rest);
  } finally {
    activeDamageCaptures.delete(this);
  }

  // If PF2e's modifyTokenAttribute delegated to this.applyDamage (standard PF2e behavior), applyDamage already handled overflow
  if (capture.delegatedToApplyDamage) {
    return result;
  }

  if (isTokenAlive(scene, tokenDoc.id)) {
    return result;
  }

  const effectiveDamage = typeof capture.observedDamageTaken === "number"
    ? capture.observedDamageTaken
    : Math.trunc(intendedDamage);
  const overflow = Math.trunc(effectiveDamage - capture.absorbablePool);
  if (overflow > 0) {
    await propagateClusterOverflowDamage(scene, capture.clusterId, tokenDoc.id, overflow, {
      preRole: capture.preRole
    });
  }

  return result;
}

function installActorDamageWrappers() {
  const ActorCls = globalThis.CONFIG?.Actor?.documentClass;
  const proto = ActorCls?.prototype;
  if (!proto || wrappedActorDamagePrototypes.has(proto)) return;

  const hasApplyDamage = typeof proto.applyDamage === "function";
  const hasModifyAttr = typeof proto.modifyTokenAttribute === "function";
  if (!hasApplyDamage && !hasModifyAttr) return;

  const lwActive = globalThis.game?.modules?.get?.("lib-wrapper")?.active;
  const useLibWrapper = Boolean(
    lwActive !== false && typeof globalThis.libWrapper?.register === "function"
  );

  if (useLibWrapper) {
    try {
      if (hasApplyDamage) {
        globalThis.libWrapper.register(
          MODULE_ID,
          "CONFIG.Actor.documentClass.prototype.applyDamage",
          wrapActorApplyDamage,
          "WRAPPER"
        );
      }
      if (hasModifyAttr) {
        globalThis.libWrapper.register(
          MODULE_ID,
          "CONFIG.Actor.documentClass.prototype.modifyTokenAttribute",
          wrapActorModifyTokenAttribute,
          "WRAPPER"
        );
      }
      wrappedActorDamagePrototypes.add(proto);
      lastDamageWrapperMode = "libWrapper";
      return;
    } catch (err) {
      console.warn(`[${MODULE_ID}] libWrapper registration for Actor damage failed, falling back to prototype wrap`, err);
    }
  }

  if (hasApplyDamage) {
    const origApply = proto.applyDamage;
    proto.applyDamage = function (...args) {
      return wrapActorApplyDamage.call(this, origApply, ...args);
    };
  }
  if (hasModifyAttr) {
    const origModify = proto.modifyTokenAttribute;
    proto.modifyTokenAttribute = function (...args) {
      return wrapActorModifyTokenAttribute.call(this, origModify, ...args);
    };
  }
  wrappedActorDamagePrototypes.add(proto);
  lastDamageWrapperMode = "prototype";
}

/**
 * Install Combat.analyze and Actor.applyDamage / modifyTokenAttribute wrappers early (e.g. during `setup`),
 * ensuring cluster-initiative sits INNERMOST under libWrapper's LIFO stack behind outer shield/plate interceptors.
 */
export function installCombatWrappers() {
  installEncounterAnalyzeWrapper();
  installActorDamageWrappers();
}

/* -------------------------------------------------------------------------- */
/*  Encounter Combatant Management & Leader Succession                        */
/* -------------------------------------------------------------------------- */

/**
 * Ensure a cluster's living leader is present in the target combat,
 * and remove any stray subordinate combatants from the same cluster.
 */
export async function ensureClusterLeaderInCombat(scene, clusterId, combat = null, { silentIfPresent = false } = {}) {
  if (game.user && !game.user.isGM) return null;
  const targetScene = getActiveScene(scene);
  if (!targetScene) return null;

  let targetCombat = resolveTargetCombatForScene(targetScene, combat);
  if (!targetCombat && game.user?.isGM && globalThis.CONFIG?.Combat?.documentClass?.create) {
    targetCombat = await CONFIG.Combat.documentClass.create({ scene: targetScene.id, active: true });
  }
  if (!targetCombat) return null;

  let clusters = getSceneClusters(targetScene);
  let cluster = clusters.find((c) => c.id === clusterId);
  if (!cluster) return null;

  // If leader is dead/missing and autoSuccession is enabled, promote a living subordinate first
  if ((!cluster.leaderId || !isTokenAlive(targetScene, cluster.leaderId)) && cluster.autoSuccession) {
    const res = await runSuccessionForCluster(targetScene, cluster.id, {
      reason: "pre-combat",
      silentChat: true
    });
    clusters = res?.clusters ?? getSceneClusters(targetScene);
    cluster = clusters.find((c) => c.id === clusterId);
    if (!cluster) return null;
  }

  if (!cluster.leaderId) return null;
  const leaderToken = targetScene.tokens?.get(cluster.leaderId);
  if (!leaderToken) return null;

  // Remove any stray subordinate combatants for this cluster and preserve highest initiative if leader lacks one
  let inheritedInit = null;
  const subIdsToRemove = [];
  for (const cbt of targetCombat.combatants) {
    if (cbt.sceneId !== targetScene.id) continue;
    if (cluster.memberIds.includes(cbt.tokenId) || cluster.fallenIds.includes(cbt.tokenId)) {
      if (typeof cbt.initiative === "number" && (inheritedInit === null || cbt.initiative > inheritedInit)) {
        inheritedInit = cbt.initiative;
      }
      subIdsToRemove.push(cbt.id);
    }
  }

  let leaderCombatant = targetCombat.combatants.find(
    (cbt) => cbt.sceneId === targetScene.id && cbt.tokenId === leaderToken.id
  );

  if (!leaderCombatant) {
    const created = await targetCombat.createEmbeddedDocuments("Combatant", [{
      tokenId: leaderToken.id,
      actorId: leaderToken.actorId,
      sceneId: targetScene.id,
      hidden: leaderToken.hidden,
      ...(inheritedInit !== null ? { initiative: inheritedInit } : {})
    }]);
    leaderCombatant = created?.[0] ?? null;
    if (leaderCombatant) {
      ui.notifications?.info(loc("CI.Notify.LeaderEnlisted", {
        cluster: cluster.name,
        leader: leaderToken.name
      }));
    }
  }

  if (subIdsToRemove.length > 0) {
    await targetCombat.deleteEmbeddedDocuments("Combatant", subIdsToRemove);
  }

  refreshActiveEncounterMetrics();
  return leaderCombatant;
}

/**
 * Remove any subordinate combatants belonging to a cluster from active combats on this scene.
 */
export async function consolidateClusterCombatants(scene, clusterId) {
  if (!game.user?.isGM) return;
  const targetScene = getActiveScene(scene);
  if (!targetScene) return;
  const cluster = getSceneClusters(targetScene).find((c) => c.id === clusterId);
  if (!cluster) return;

  for (const combat of game.combats ?? []) {
    const leaderCbt = combat.combatants.find(
      (cbt) => cbt.sceneId === targetScene.id && cbt.tokenId === cluster.leaderId
    );
    const subCbts = combat.combatants.filter(
      (cbt) => cbt.sceneId === targetScene.id &&
        (cluster.memberIds.includes(cbt.tokenId) || cluster.fallenIds.includes(cbt.tokenId))
    );
    if (subCbts.length === 0) continue;

    // If a subordinate was in combat before the leader, promote leader into combat with its initiative
    if (!leaderCbt && cluster.leaderId) {
      await ensureClusterLeaderInCombat(targetScene, cluster.id, combat, { silentIfPresent: true });
    } else {
      await combat.deleteEmbeddedDocuments("Combatant", subCbts.map((c) => c.id));
    }
  }

  refreshActiveEncounterMetrics();
}

function isCombatantAliveForInitSnapshot(combatant, scene = null) {
  if (!combatant || combatant.defeated === true) return false;
  const targetScene = scene ?? resolveCombatantScene(combatant, combatant?.parent);
  if (targetScene && combatant.tokenId) {
    return isTokenAlive(targetScene, combatant.tokenId);
  }
  const actor = combatant.actor;
  if (!actor) return true;
  if (actor.isDead || actor.statuses?.has?.("dead") || actor.hasCondition?.("dead")) return false;
  const hp = actor.system?.attributes?.hp;
  if (hp && typeof hp.value === "number" && typeof hp.max === "number" && hp.max > 0 && hp.value <= 0) {
    return false;
  }
  return true;
}

function recordLivingCombatantInitiative(combatant, scene = null, explicitInit = undefined) {
  if (!combatant?.id) return;
  const initVal = typeof explicitInit === "number" ? explicitInit : combatant.initiative;
  if (typeof initVal !== "number" || !Number.isFinite(initVal)) return;
  if (!isCombatantAliveForInitSnapshot(combatant, scene)) return;
  lastKnownInitByCombatantId.set(combatant.id, initVal);
}

function snapshotCombatantInitiativesForActor(actor) {
  if (!actor) return;
  for (const combat of globalThis.game?.combats ?? []) {
    for (const cbt of combat.combatants ?? []) {
      if (!cbt?.id || typeof cbt.initiative !== "number" || !Number.isFinite(cbt.initiative)) continue;
      const scene = resolveCombatantScene(cbt, combat);
      const tokenDoc = scene?.tokens?.get?.(cbt.tokenId) ?? cbt.token ?? null;
      const matches = actor.isToken
        ? cbt.tokenId === actor.token?.id
        : (cbt.actorId === actor.id || cbt.actor === actor || tokenDoc?.actorId === actor.id || tokenDoc?.actor === actor);
      if (!matches) continue;
      recordLivingCombatantInitiative(cbt, scene);
    }
  }
}

/**
 * Seamlessly transfer an active Combatant slot from oldLeaderId to newLeaderId,
 * preserving exact pre-death initiative (immune to PF2e 0-HP midpoint shift), turn order, and PF2e tiebreaker flags.
 */
export async function transferCombatantSlot(scene, oldLeaderId, newLeaderId, { preserveInitiative = true } = {}) {
  if (!scene || !oldLeaderId || !newLeaderId || oldLeaderId === newLeaderId) return false;
  const newToken = scene.tokens?.get(newLeaderId);
  if (!newToken) return false;

  let transferred = false;

  for (const combat of game.combats ?? []) {
    const oldCbt = combat.combatants.find(
      (cbt) => cbt.sceneId === scene.id && cbt.tokenId === oldLeaderId
    );
    if (!oldCbt) continue;

    // Delete any accidental duplicate combatant for newLeaderId first
    const existingNew = combat.combatants.find(
      (cbt) => cbt.sceneId === scene.id && cbt.tokenId === newLeaderId && cbt.id !== oldCbt.id
    );
    if (existingNew) {
      await combat.deleteEmbeddedDocuments("Combatant", [existingNew.id]);
    }

    const cachedInit = oldCbt.id ? lastKnownInitByCombatantId.get(oldCbt.id) : undefined;
    const preservedInit = typeof cachedInit === "number" && Number.isFinite(cachedInit)
      ? cachedInit
      : (typeof oldCbt.initiative === "number" && Number.isFinite(oldCbt.initiative) ? oldCbt.initiative : null);

    const updatePayload = {
      tokenId: newToken.id,
      actorId: newToken.actorId,
      name: newToken.name,
      img: newToken.texture?.src ?? newToken.actor?.img ?? oldCbt.img,
      hidden: Boolean(newToken.hidden),
      defeated: false,
      ...(preserveInitiative && preservedInit !== null ? { initiative: preservedInit } : {})
    };

    try {
      await oldCbt.update(updatePayload);
      if (preserveInitiative && preservedInit !== null && oldCbt.id) {
        lastKnownInitByCombatantId.set(oldCbt.id, preservedInit);
      }
      transferred = true;
    } catch (err) {
      console.warn(`[${MODULE_ID}] In-place combatant update failed, falling back to replace`, err);
      const wasActive = combat.combatant?.id === oldCbt.id;
      const oldTurn = combat.turn;
      const snapshotInit = preserveInitiative && preservedInit !== null ? preservedInit : oldCbt.initiative;
      const snapshotPf2eFlags = foundry.utils.deepClone(oldCbt.flags?.pf2e ?? {});
      const [created] = await combat.createEmbeddedDocuments("Combatant", [{
        tokenId: newToken.id,
        actorId: newToken.actorId,
        sceneId: scene.id,
        name: newToken.name,
        img: updatePayload.img,
        hidden: updatePayload.hidden,
        initiative: snapshotInit,
        defeated: false,
        flags: { pf2e: snapshotPf2eFlags }
      }]);
      if (oldCbt.id) lastKnownInitByCombatantId.delete(oldCbt.id);
      if (created?.id && typeof snapshotInit === "number" && Number.isFinite(snapshotInit)) {
        lastKnownInitByCombatantId.set(created.id, snapshotInit);
      }
      await combat.deleteEmbeddedDocuments("Combatant", [oldCbt.id]);
      if (wasActive && created && Array.isArray(combat.turns)) {
        const idx = combat.turns.findIndex((t) => t.id === created.id);
        if (idx >= 0 && idx !== oldTurn) {
          await combat.update({ turn: idx });
        }
      }
      transferred = true;
    }

    // Refresh PF2e actor state and encounter metrics
    if (typeof combat.resetActors === "function") {
      combat.resetActors();
    }
    if (typeof combat.analyze === "function") {
      try {
        combat.metrics = combat.analyze();
      } catch {}
    }
  }

  if (transferred) {
    ui.combat?.render();
  }
  return transferred;
}

function isLeaderCombatantMarkedDefeated(scene, leaderId) {
  if (!scene || !leaderId) return false;
  for (const combat of game.combats ?? []) {
    const cbt = combat.combatants?.find?.(
      (c) => c.sceneId === scene.id && c.tokenId === leaderId && c.defeated === true
    );
    if (cbt) return true;
  }
  return false;
}

/**
 * Run leader death succession for a single cluster on scene, with per-cluster in-flight Promise sharing
 * and automatic follow-up recheck if a newly promoted leader also dies during the same batch/AoE.
 */
export function runSuccessionForCluster(
  scene,
  clusterId,
  { reason = "death", recordFallen = true, silentChat = false, skipCombatTransfer = false } = {}
) {
  if (!isPrimaryActiveGm()) return Promise.resolve(null);
  const targetScene = getActiveScene(scene);
  if (!targetScene || !clusterId) return Promise.resolve(null);

  const lockKey = `${targetScene.id}:${clusterId}`;
  if (inFlightSuccessions.has(lockKey)) {
    pendingSuccessionRechecks.add(lockKey);
    return inFlightSuccessions.get(lockKey);
  }

  let settled = false;
  const runPromise = (async () => {
    let latestMutation = null;

    try {
      latestMutation = await enqueueSceneMutation(targetScene, (clusters) => {
        const target = clusters.find((c) => c.id === clusterId);
        if (!target || !target.autoSuccession) {
          return { save: false, clusters, result: null };
        }

        // Re-verify inside the serialized mutation that the current leader is dead, deleted, or explicitly toggled defeated
        const defeatedInTracker = reason === "defeated-toggle" && isLeaderCombatantMarkedDefeated(targetScene, target.leaderId);
        const manualTrigger = reason === "manual-api";
        if (target.leaderId && reason !== "deleted" && !defeatedInTracker && !manualTrigger && isTokenAlive(targetScene, target.leaderId)) {
          return { save: false, clusters, result: null };
        }

        const outcome = handleLeaderDeathSuccession(clusters, clusterId, {
          isLivingFn: (tid) => getTokenLifeStatus(targetScene, tid),
          recordFallen
        });

        if (outcome.wipedOut || !outcome.newLeaderId) {
          return {
            save: false,
            clusters,
            result: {
              clusterName: target.name,
              clusterColor: target.color,
              oldLeaderId: outcome.oldLeaderId,
              newLeaderId: null,
              wipedOut: true
            }
          };
        }

        return {
          save: true,
          clusters: outcome.clusters,
          result: {
            clusterName: target.name,
            clusterColor: target.color,
            oldLeaderId: outcome.oldLeaderId,
            newLeaderId: outcome.newLeaderId,
            wipedOut: false
          }
        };
      });

      const res = latestMutation?.result;
      if (!res) return latestMutation;

      if (res.wipedOut) {
        const alreadyWipedSameLeader = wipedOutLeaderByCluster.get(lockKey) === res.oldLeaderId;
        wipedOutLeaderByCluster.set(lockKey, res.oldLeaderId ?? "__none__");

        if (res.oldLeaderId && !skipCombatTransfer) {
          for (const combat of game.combats ?? []) {
            const cbt = combat.combatants.find(
              (c) => c.sceneId === targetScene.id && c.tokenId === res.oldLeaderId
            );
            if (cbt && !cbt.defeated) {
              await cbt.update({ defeated: true });
            }
          }
        }
        refreshActiveEncounterMetrics();
        if (!alreadyWipedSameLeader) {
          ui.notifications?.warn(loc("CI.Notify.ClusterWiped", { cluster: res.clusterName }));
          clusterStateChangedCallback?.();
        }
        return latestMutation;
      }

      wipedOutLeaderByCluster.delete(lockKey);

      const oldToken = res.oldLeaderId ? targetScene.tokens?.get(res.oldLeaderId) : null;
      const newToken = res.newLeaderId ? targetScene.tokens?.get(res.newLeaderId) : null;
      const oldName = oldToken?.name ?? loc("CI.Fallback.OldLeader");
      const newName = newToken?.name ?? loc("CI.Fallback.NewLeader");

      if (res.oldLeaderId && res.newLeaderId && !skipCombatTransfer) {
        await transferCombatantSlot(targetScene, res.oldLeaderId, res.newLeaderId);
      }
      refreshActiveEncounterMetrics();

      ui.notifications?.info(loc("CI.Notify.Succession", {
        cluster: res.clusterName,
        oldLeader: oldName,
        newLeader: newName
      }));

      if (!silentChat && getSetting(SETTING_KEYS.POST_SUCCESSION_CHAT, true)) {
        await ChatMessage.create({
          whisper: ChatMessage.getWhisperRecipients("GM").map((u) => u.id),
          content: `
            <div class="ci-chat-card ci-chat-card--succession" style="--ci-cluster-color: ${esc(res.clusterColor)}; border-left: 3px solid ${esc(res.clusterColor)}; padding: 6px 10px;">
              <div class="ci-chat-title" style="font-weight: 700; margin-bottom: 3px;">${loc("CI.Chat.SuccessionTitle", { cluster: esc(res.clusterName) })}</div>
              <div class="ci-chat-summary" style="font-size: 12px;">
                ${loc("CI.Chat.SuccessionSummary", { oldLeader: esc(oldName), newLeader: esc(newName) })}
              </div>
            </div>
          `
        });
      }

      clusterStateChangedCallback?.();
      return latestMutation;
    } finally {
      settled = true;
      inFlightSuccessions.delete(lockKey);
      if (pendingSuccessionRechecks.has(lockKey)) {
        pendingSuccessionRechecks.delete(lockKey);
        const currentCluster = getSceneClusters(targetScene).find((c) => c.id === clusterId);
        if (
          currentCluster?.autoSuccession &&
          currentCluster.leaderId &&
          wipedOutLeaderByCluster.get(lockKey) !== currentCluster.leaderId &&
          !isTokenAlive(targetScene, currentCluster.leaderId)
        ) {
          const recheckReason = reason === "manual-api" ? "actor-death" : reason;
          await runSuccessionForCluster(targetScene, clusterId, {
            reason: recheckReason,
            recordFallen,
            silentChat,
            skipCombatTransfer
          });
        }
      }
    }
  })();

  if (!settled) {
    inFlightSuccessions.set(lockKey, runPromise);
  }
  return runPromise;
}

/* -------------------------------------------------------------------------- */
/*  PF2e Start-of-Turn & End-of-Turn Subordinate Effect Synchronization       */
/* -------------------------------------------------------------------------- */

/**
 * Sync pre-combat round-based effects with start.initiative === null to the Leader's initiative.
 */
async function anchorPreCombatEffectsToLeader(actor, leaderInitiative) {
  if (!actor || typeof leaderInitiative !== "number") return;
  const effects = actor.itemTypes?.effect ?? [];
  const updates = [];
  for (const eff of effects) {
    const dur = eff.system?.duration;
    const start = eff.system?.start;
    if (!dur || !start) continue;
    if (dur.unit === "rounds" && start.initiative === null) {
      updates.push({
        _id: eff.id,
        "system.start.initiative": leaderInitiative
      });
    }
  }
  if (updates.length > 0) {
    try {
      await actor.updateEmbeddedDocuments("Item", updates);
    } catch (err) {
      console.warn(`[${MODULE_ID}] Failed to anchor pre-combat effects for ${actor.name}`, err);
    }
  }
}

/**
 * Resolve the cluster represented by a turn combatant (supporting mid-turn succession where
 * combatant.tokenId was just moved to fallenIds moments before the turn hook completed).
 */
function resolveTurnClusterAndSubordinateTokens(scene, combatant) {
  const clusters = getSceneClusters(scene);
  const match = findClusterByToken(clusters, combatant.tokenId);
  if (!match || (match.role !== "leader" && match.role !== "fallen")) {
    return { cluster: null, livingSubs: [] };
  }

  const cluster = match.cluster;
  const candidateSubIds = [...cluster.memberIds];
  if (match.role === "fallen" && cluster.leaderId && cluster.leaderId !== combatant.tokenId) {
    if (!candidateSubIds.includes(cluster.leaderId)) {
      candidateSubIds.unshift(cluster.leaderId);
    }
  }

  const livingSubs = candidateSubIds
    .map((tid) => scene.tokens?.get(tid))
    .filter((td) => td && td.actor && isTokenAlive(scene, td.id));

  return { cluster, livingSubs };
}

/**
 * Resolve end-of-turn conditions and timed effects synchronously for the cluster's subordinates
 * (and leader frightened if no external module handles it).
 */
async function syncClusterEndTurn(combatant, encounter) {
  if (!isPrimaryActiveGm()) return;
  if (!combatant || !encounter) return;

  const scene = resolveCombatantScene(combatant, encounter);
  if (!scene) return;

  const { cluster, livingSubs } = resolveTurnClusterAndSubordinateTokens(scene, combatant);
  if (!cluster || !cluster.syncEndTurn) return;

  const dedupKey = `${encounter.id}:${cluster.id}:${encounter.round}:end`;
  if (!markTurnExecuted(dedupKey)) return;

  const syncFrightened = getSetting(SETTING_KEYS.SYNC_FRIGHTENED, true);
  const externalHandlesLeaderFrightened = isExternalLeaderFrightenedEnabled();
  const digestLines = [];
  const processedActors = new Set();

  // 1. Leader frightened reduction (ONLY if no external module handles it, to prevent double decrement)
  const leaderAlive = combatant.tokenId
    ? isTokenAlive(scene, combatant.tokenId)
    : Boolean(combatant.actor && !combatant.actor.isDead);
  if (combatant.actor) {
    processedActors.add(combatant.actor);
  }

  if (syncFrightened && !externalHandlesLeaderFrightened && combatant.actor && leaderAlive) {
    const leaderFright = combatant.actor.getCondition?.("frightened");
    if (leaderFright && !leaderFright.isLocked && (leaderFright.value ?? 0) > 0) {
      const before = leaderFright.value;
      try {
        await combatant.actor.decreaseCondition("frightened");
        digestLines.push(`<li>${loc("CI.Chat.DigestLeaderFrightened", {
          name: esc(combatant.token?.name ?? combatant.name),
          before,
          after: Math.max(0, before - 1)
        })}</li>`);
      } catch (err) {
        console.error(`[${MODULE_ID}] Leader frightened decrease failed`, err);
      }
    }
  }

  // 2. Subordinate end-of-turn sync
  const touchedActors = [];

  for (const subToken of livingSubs) {
    const actor = subToken.actor;
    if (!actor || processedActors.has(actor)) continue;
    processedActors.add(actor);

    const subActions = [];

    // 2a. Anchor pre-combat round-based effects if needed
    await anchorPreCombatEffectsToLeader(actor, combatant.initiative);

    // 2b. Native PF2e Condition#onEndTurn (Persistent Damage + recovery flat check card)
    if (isTokenAlive(scene, subToken.id) && actor.conditions?.active) {
      for (const cond of [...actor.conditions.active]) {
        if (typeof cond.onEndTurn !== "function") continue;
        try {
          const isPersistent = Boolean(cond.system?.persistent);
          await cond.onEndTurn({ token: subToken });
          if (isPersistent) {
            subActions.push(loc("CI.Chat.DigestPersistent", { name: esc(cond.name) }));
          }
        } catch (err) {
          console.error(`[${MODULE_ID}] Subordinate condition onEndTurn failed for ${subToken.name}`, err);
        }
      }
    }

    // 2c. Frightened auto-decrement (PF2e rule: reduces by 1 at end of turn unless locked)
    if (syncFrightened && isTokenAlive(scene, subToken.id)) {
      const fright = actor.getCondition?.("frightened");
      if (fright && !fright.isLocked && (fright.value ?? 0) > 0) {
        const before = fright.value;
        try {
          await actor.decreaseCondition("frightened");
          subActions.push(loc("CI.Chat.DigestFrightened", { before, after: Math.max(0, before - 1) }));
        } catch (err) {
          console.error(`[${MODULE_ID}] Subordinate frightened decrease failed for ${subToken.name}`, err);
        }
      }
    }

    // 2d. Turn-end Effect#onEncounterEvent("turn-end")
    for (const effect of [...(actor.itemTypes?.effect ?? [])]) {
      if (typeof effect.onEncounterEvent !== "function") continue;
      try {
        await effect.onEncounterEvent("turn-end");
      } catch (err) {
        console.error(`[${MODULE_ID}] Subordinate effect turn-end failed for ${subToken.name}`, err);
      }
    }

    // 2e. Rule Element turn-end encounter hooks
    if (isTokenAlive(scene, subToken.id)) {
      try {
        const actorUpdates = {};
        for (const rule of [...(actor.rules ?? [])]) {
          await rule.onUpdateEncounter?.({ event: "turn-end", actorUpdates });
        }
        if (Object.keys(actorUpdates).length > 0) {
          await actor.update(actorUpdates);
        }
      } catch (err) {
        console.warn(`[${MODULE_ID}] Subordinate rule turn-end update failed for ${subToken.name}`, err);
      }
    }

    // 2f. Snapshot expiring turn-end effects before refresh
    if (typeof actor.reset === "function") {
      actor.reset();
    }
    const expiredNames = (actor.itemTypes?.effect ?? [])
      .filter((e) => e.isExpired)
      .map((e) => esc(e.name));
    if (expiredNames.length > 0) {
      subActions.push(loc("CI.Chat.DigestExpired", {
        names: expiredNames.join(loc("CI.Chat.ListSeparator"))
      }));
    }

    touchedActors.push(actor);
    if (subActions.length > 0) {
      digestLines.push(`<li>${loc("CI.Chat.DigestSubLine", {
        name: esc(subToken.name),
        actions: subActions.join(loc("CI.Chat.ActionSeparator"))
      })}</li>`);
    }
  }

  // 3. Trigger PF2e native EffectTracker refresh so expired subordinate effects auto-remove cleanly
  if (touchedActors.length > 0) {
    try {
      await game.pf2e?.effectTracker?.refresh?.({ resetItemData: true });
      game.pf2e?.effectPanel?.refresh?.();
    } catch (err) {
      console.warn(`[${MODULE_ID}] EffectTracker refresh failed after cluster end-turn sync`, err);
    }
  }

  // 4. Optional GM digest whisper
  if (digestLines.length > 0 && getSetting(SETTING_KEYS.POST_END_TURN_DIGEST, true)) {
    await ChatMessage.create({
      whisper: ChatMessage.getWhisperRecipients("GM").map((u) => u.id),
      content: `
        <div class="ci-chat-card ci-chat-card--digest" style="--ci-cluster-color: ${esc(cluster.color)}; border-left: 3px solid ${esc(cluster.color)}; padding: 6px 10px;">
          <div class="ci-chat-title" style="font-weight: 700; margin-bottom: 4px;">${loc("CI.Chat.DigestTitle", { cluster: esc(cluster.name) })}</div>
          <ul class="ci-chat-list" style="margin: 0; padding-left: 16px; font-size: 12px; line-height: 1.5;">
            ${digestLines.join("")}
          </ul>
        </div>
      `
    });
  }
}

/**
 * Resolve start-of-turn recharges, rule elements, stunned reduction, and turn-start effects for subordinates.
 */
async function syncClusterStartTurn(combatant, encounter) {
  if (!isPrimaryActiveGm()) return;
  if (!combatant || !encounter) return;

  const scene = resolveCombatantScene(combatant, encounter);
  if (!scene) return;

  const { cluster, livingSubs } = resolveTurnClusterAndSubordinateTokens(scene, combatant);
  if (!cluster) return;

  const shouldSyncEffects = getSetting(SETTING_KEYS.SYNC_START_TURN, true) && cluster.syncStartTurn;
  if (shouldSyncEffects) {
    const dedupKey = `${encounter.id}:${cluster.id}:${encounter.round}:start`;
    if (markTurnExecuted(dedupKey)) {
      const syncStunned = getSetting(SETTING_KEYS.SYNC_STUNNED, false);
      const processedActors = new Set();
      if (combatant.actor) {
        processedActors.add(combatant.actor);
      }

      let anyTouched = false;

      for (const subToken of livingSubs) {
        const actor = subToken.actor;
        if (!actor || processedActors.has(actor)) continue;
        processedActors.add(actor);
        anyTouched = true;

        await anchorPreCombatEffectsToLeader(actor, combatant.initiative);

        try {
          const actorUpdates = {};
          for (const rule of [...(actor.rules ?? [])]) {
            await rule.onUpdateEncounter?.({ event: "turn-start", actorUpdates });
          }
          if (Object.keys(actorUpdates).length > 0) {
            await actor.update(actorUpdates);
          }
          if (typeof actor.recharge === "function") {
            await actor.recharge({ duration: "round" });
          }
        } catch (err) {
          console.warn(`[${MODULE_ID}] Subordinate turn-start rules/recharge failed for ${subToken.name}`, err);
        }

        for (const effect of [...(actor.itemTypes?.effect ?? [])]) {
          try {
            await effect.onEncounterEvent?.("turn-start");
          } catch (err) {
            console.warn(`[${MODULE_ID}] Subordinate effect turn-start failed for ${subToken.name}`, err);
          }
        }

        if (syncStunned && isTokenAlive(scene, subToken.id)) {
          const stunned = actor.getCondition?.("stunned");
          if (stunned && !stunned.isLocked && typeof stunned.value === "number" && stunned.value > 0) {
            const actionsAvailable = actor.hasCondition?.("quickened") ? 4 : 3;
            const nextVal = Math.max(0, stunned.value - actionsAvailable);
            try {
              if (nextVal <= 0) {
                await actor.decreaseCondition("stunned", { forceRemove: true });
              } else {
                await stunned.update({ "system.value.value": nextVal });
              }
            } catch (err) {
              console.warn(`[${MODULE_ID}] Subordinate stunned sync failed for ${subToken.name}`, err);
            }
          }
        }

        actor.reset?.();
      }

      if (anyTouched) {
        try {
          await game.pf2e?.effectTracker?.refresh?.({ resetItemData: true });
          game.pf2e?.effectPanel?.refresh?.();
        } catch {}
      }
    }
  }

  // Trigger waypoint auto-advance on turn start (strictly deduplicated per encounter/cluster/round)
  if (cluster.autoAdvanceOnTurnStart && cluster.waypoint) {
    const wpDedupKey = `${encounter.id}:${cluster.id}:${encounter.round}:waypoint-start`;
    if (markTurnExecuted(wpDedupKey)) {
      try {
        await advanceClusterToWaypoint(scene, cluster.id, {
          reason: "turn-start",
          isAliveFn: isTokenAlive
        });
      } catch (err) {
        console.warn(`[${MODULE_ID}] Turn-start waypoint advance failed for cluster ${cluster.id}`, err);
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Parallel Wargame Faction Initiative (IGOUGO Proxy, Succession & Sync)     */
/* -------------------------------------------------------------------------- */

function notifyBlockedFactionMember() {
  pendingFactionBlockedCount.count += 1;
  if (pendingFactionBlockedCount.timer) return;
  pendingFactionBlockedCount.timer = setTimeout(() => {
    const count = pendingFactionBlockedCount.count;
    pendingFactionBlockedCount.count = 0;
    pendingFactionBlockedCount.timer = null;
    if (count > 0) {
      ui.notifications?.info(loc("CI.Notify.FactionMemberBlocked", { count }));
    }
  }, 160);
}

function scheduleFactionEnlist(combat, scene, factionId) {
  if (!combat || !scene || !factionId) return;
  if (!isPrimaryActiveGm()) return;
  const key = `${combat.id}:${scene.id}:${factionId}`;
  if (pendingFactionEnlist.has(key)) return;

  const timer = setTimeout(async () => {
    pendingFactionEnlist.delete(key);
    if (!isPrimaryActiveGm() || !isCombatStillActive(combat)) return;
    try {
      await ensureFactionInCombat(scene, factionId, combat, { silentIfPresent: true });
    } catch (err) {
      console.error(`[${MODULE_ID}] Failed to auto-enlist faction representative`, err);
    }
  }, 120);

  pendingFactionEnlist.set(key, timer);
}

/**
 * Ensure a single living representative Combatant represents `factionId` in `combat`,
 * consolidating any other combatants belonging to the same faction (nested clusters + loose tokens).
 */
export async function ensureFactionInCombat(scene, factionId, combat = null, { silentIfPresent = false } = {}) {
  if (game.user && !game.user.isGM) return null;
  const targetScene = getActiveScene(scene);
  if (!targetScene || !factionId) return null;

  let targetCombat = resolveTargetCombatForScene(targetScene, combat);
  if (!targetCombat && game.user?.isGM && globalThis.CONFIG?.Combat?.documentClass?.create) {
    targetCombat = await CONFIG.Combat.documentClass.create({ scene: targetScene.id, active: true });
  }
  if (!targetCombat) return null;

  const clusters = getSceneClusters(targetScene);
  let faction = getSceneFactions(targetScene).find((f) => f.id === factionId);
  if (!faction || faction.enabled === false) return null;

  const repId = pickFactionRepresentative(faction, clusters, {
    isLivingFn: (tid) => getTokenLifeStatus(targetScene, tid)
  });
  if (!repId) return null;

  if (faction.representativeTokenId !== repId) {
    const res = await enqueueFactionMutation(targetScene, (factions) => {
      const updated = setFactionRepresentative(factions, factionId, repId);
      return { save: updated.changed, factions: updated.factions };
    });
    faction = res.factions.find((f) => f.id === factionId) ?? faction;
  }

  const repToken = targetScene.tokens?.get?.(repId);
  if (!repToken) return null;

  const allFacIds = new Set(collectFactionMemberTokenIds(faction, clusters, { includeFallen: true }));
  let inheritedInit = typeof faction.initiative === "number" ? faction.initiative : null;
  const idsToRemove = [];
  let repCombatant = null;

  for (const cbt of targetCombat.combatants ?? []) {
    if (cbt.sceneId !== targetScene.id) continue;
    if (!allFacIds.has(cbt.tokenId)) continue;
    if (cbt.tokenId === repId && !repCombatant) {
      repCombatant = cbt;
      continue;
    }
    if (typeof cbt.initiative === "number" && (inheritedInit === null || cbt.initiative > inheritedInit)) {
      inheritedInit = cbt.initiative;
    }
    idsToRemove.push(cbt.id);
  }

  if (!repCombatant) {
    const created = await targetCombat.createEmbeddedDocuments("Combatant", [{
      tokenId: repToken.id,
      actorId: repToken.actorId,
      sceneId: targetScene.id,
      hidden: Boolean(repToken.hidden),
      ...(inheritedInit !== null ? { initiative: inheritedInit } : {})
    }]);
    repCombatant = created?.[0] ?? null;
    if (repCombatant && !silentIfPresent) {
      ui.notifications?.info(loc("CI.Notify.FactionEnlisted", {
        faction: faction.name,
        rep: repToken.name
      }));
    }
  }

  if (idsToRemove.length > 0) {
    await targetCombat.deleteEmbeddedDocuments("Combatant", idsToRemove);
  }

  refreshActiveEncounterMetrics();
  return repCombatant;
}

export async function consolidateFactionCombatants(scene, factionId) {
  if (!game.user?.isGM) return;
  const targetScene = getActiveScene(scene);
  if (!targetScene || !factionId) return;
  const clusters = getSceneClusters(targetScene);
  const faction = getSceneFactions(targetScene).find((f) => f.id === factionId);
  if (!faction || faction.enabled === false) return;

  const allFacIds = new Set(collectFactionMemberTokenIds(faction, clusters, { includeFallen: true }));
  for (const combat of game.combats ?? []) {
    const matching = [...(combat.combatants ?? [])].filter(
      (cbt) => cbt.sceneId === targetScene.id && allFacIds.has(cbt.tokenId)
    );
    if (matching.length === 0) continue;
    await ensureFactionInCombat(targetScene, faction.id, combat, { silentIfPresent: true });
  }
}

export async function enterAllFactionsInCombat(scene = null, combat = null) {
  if (game.user && !game.user.isGM) return [];
  const targetScene = getActiveScene(scene);
  if (!targetScene) return [];
  const factions = getSceneFactions(targetScene).filter((f) => f.enabled !== false);
  const enlisted = [];
  for (const fac of factions) {
    const cbt = await ensureFactionInCombat(targetScene, fac.id, combat, { silentIfPresent: true });
    if (cbt) enlisted.push({ factionId: fac.id, combatant: cbt });
  }
  refreshActiveEncounterMetrics();
  clusterStateChangedCallback?.();
  return enlisted;
}

/**
 * Switch active initiative mode between `"cluster"` and `"faction"` (wargame IGOUGO),
 * cleanly consolidating active encounter rows without destroying cluster definitions.
 */
export async function switchInitiativeMode(mode, scene = null, combat = null) {
  if (!isPrimaryActiveGm()) {
    return { mode: getInitiativeMode(), changed: false };
  }
  const nextMode = mode === INITIATIVE_MODES.FACTION
    ? INITIATIVE_MODES.FACTION
    : INITIATIVE_MODES.CLUSTER;
  const prevMode = getInitiativeMode();
  await setInitiativeMode(nextMode);

  const targetScene = getActiveScene(scene);
  const targetCombat = targetScene ? resolveTargetCombatForScene(targetScene, combat) : null;

  if (targetScene && targetCombat) {
    if (nextMode === INITIATIVE_MODES.FACTION) {
      await enterAllFactionsInCombat(targetScene, targetCombat);
    } else {
      const clusters = getSceneClusters(targetScene);
      for (const c of clusters) {
        if (c.leaderId && isTokenAlive(targetScene, c.leaderId)) {
          await ensureClusterLeaderInCombat(targetScene, c.id, targetCombat, { silentIfPresent: true });
        }
      }
      // Restore loose tokens from factions that are not in any cluster if they are alive
      const factions = getSceneFactions(targetScene);
      const assignedClusterTokens = new Set();
      for (const c of clusters) {
        if (c.leaderId) assignedClusterTokens.add(c.leaderId);
        for (const m of c.memberIds ?? []) assignedClusterTokens.add(m);
        for (const f of c.fallenIds ?? []) assignedClusterTokens.add(f);
      }
      const existingTokenIds = new Set(
        [...(targetCombat.combatants ?? [])]
          .filter((cbt) => cbt.sceneId === targetScene.id)
          .map((cbt) => cbt.tokenId)
      );
      const toAdd = [];
      for (const fac of factions) {
        for (const tid of fac.tokenIds ?? []) {
          if (assignedClusterTokens.has(tid) || existingTokenIds.has(tid)) continue;
          if (!isTokenAlive(targetScene, tid)) continue;
          const td = targetScene.tokens?.get?.(tid);
          if (!td) continue;
          existingTokenIds.add(tid);
          toAdd.push({
            tokenId: td.id,
            actorId: td.actorId,
            sceneId: targetScene.id,
            hidden: Boolean(td.hidden)
          });
        }
      }
      if (toAdd.length > 0) {
        await targetCombat.createEmbeddedDocuments("Combatant", toAdd);
      }
    }
  }

  refreshActiveEncounterMetrics();
  if (prevMode !== nextMode) {
    ui.notifications?.info(
      nextMode === INITIATIVE_MODES.FACTION
        ? loc("CI.Notify.ModeSwitchedFaction")
        : loc("CI.Notify.ModeSwitchedCluster")
    );
  }
  clusterStateChangedCallback?.();
  return { mode: nextMode, changed: prevMode !== nextMode };
}

/**
 * Run representative succession when a faction banner-bearer falls in Faction Initiative mode.
 */
export function runFactionSuccession(scene, factionId, { reason = "death", silentChat = false } = {}) {
  if (!isPrimaryActiveGm()) return Promise.resolve(null);
  const targetScene = getActiveScene(scene);
  if (!targetScene || !factionId) return Promise.resolve(null);

  const lockKey = `${targetScene.id}:${factionId}`;
  if (inFlightFactionSuccessions.has(lockKey)) {
    pendingFactionSuccessionRechecks.add(lockKey);
    return inFlightFactionSuccessions.get(lockKey);
  }

  let settled = false;
  const runPromise = (async () => {
    let latestMutation = null;
    try {
      latestMutation = await enqueueFactionMutation(targetScene, (factions) => {
        const target = factions.find((f) => f.id === factionId);
        if (!target || target.enabled === false || !target.autoSuccession) {
          return { save: false, factions, result: null };
        }
        const defeatedInTracker = reason === "defeated-toggle" && isLeaderCombatantMarkedDefeated(targetScene, target.representativeTokenId);
        const manualTrigger = reason === "manual-api";
        if (
          target.representativeTokenId &&
          reason !== "deleted" &&
          !defeatedInTracker &&
          !manualTrigger &&
          isTokenAlive(targetScene, target.representativeTokenId)
        ) {
          return { save: false, factions, result: null };
        }

        const clusters = getSceneClusters(targetScene);
        const oldRepId = target.representativeTokenId;
        const newRepId = pickFactionRepresentative(target, clusters, {
          isLivingFn: (tid) => getTokenLifeStatus(targetScene, tid),
          excludeTokenIds: oldRepId ? [oldRepId] : []
        });

        if (!newRepId) {
          return {
            save: false,
            factions,
            result: {
              factionName: target.name,
              factionColor: target.color,
              oldRepId,
              newRepId: null,
              wipedOut: true
            }
          };
        }

        const updated = setFactionRepresentative(factions, factionId, newRepId);
        return {
          save: true,
          factions: updated.factions,
          result: {
            factionName: target.name,
            factionColor: target.color,
            oldRepId,
            newRepId,
            wipedOut: false
          }
        };
      });

      const res = latestMutation?.result;
      if (!res) return latestMutation;

      if (res.wipedOut) {
        const alreadyWiped = wipedOutRepByFaction.get(lockKey) === res.oldRepId;
        wipedOutRepByFaction.set(lockKey, res.oldRepId ?? "__none__");
        if (res.oldRepId) {
          for (const combat of game.combats ?? []) {
            const cbt = combat.combatants?.find?.(
              (c) => c.sceneId === targetScene.id && c.tokenId === res.oldRepId
            );
            if (cbt && !cbt.defeated) {
              await cbt.update({ defeated: true });
            }
          }
        }
        refreshActiveEncounterMetrics();
        if (!alreadyWiped) {
          ui.notifications?.warn(loc("CI.Notify.FactionWiped", { faction: res.factionName }));
          clusterStateChangedCallback?.();
        }
        return latestMutation;
      }

      wipedOutRepByFaction.delete(lockKey);
      const oldToken = res.oldRepId ? targetScene.tokens?.get?.(res.oldRepId) : null;
      const newToken = res.newRepId ? targetScene.tokens?.get?.(res.newRepId) : null;
      const oldName = oldToken?.name ?? loc("CI.Fallback.OldRep");
      const newName = newToken?.name ?? loc("CI.Fallback.NewRep");

      if (res.oldRepId && res.newRepId) {
        await transferCombatantSlot(targetScene, res.oldRepId, res.newRepId);
      }
      refreshActiveEncounterMetrics();

      ui.notifications?.info(loc("CI.Notify.FactionSuccession", {
        faction: res.factionName,
        oldRep: oldName,
        newRep: newName
      }));

      if (!silentChat && getSetting(SETTING_KEYS.POST_SUCCESSION_CHAT, true)) {
        await ChatMessage.create({
          whisper: ChatMessage.getWhisperRecipients("GM").map((u) => u.id),
          content: `
            <div class="ci-chat-card ci-chat-card--succession ci-chat-card--faction" style="--ci-cluster-color: ${esc(res.factionColor)}; border-left: 3px solid ${esc(res.factionColor)}; padding: 6px 10px;">
              <div class="ci-chat-title" style="font-weight: 700; margin-bottom: 3px;">${loc("CI.Chat.FactionSuccessionTitle", { faction: esc(res.factionName) })}</div>
              <div class="ci-chat-summary" style="font-size: 12px;">
                ${loc("CI.Chat.FactionSuccessionSummary", { oldRep: esc(oldName), newRep: esc(newName) })}
              </div>
            </div>
          `
        });
      }

      clusterStateChangedCallback?.();
      return latestMutation;
    } finally {
      settled = true;
      inFlightFactionSuccessions.delete(lockKey);
      if (pendingFactionSuccessionRechecks.has(lockKey)) {
        pendingFactionSuccessionRechecks.delete(lockKey);
        const curFac = getSceneFactions(targetScene).find((f) => f.id === factionId);
        if (
          curFac?.autoSuccession &&
          curFac.representativeTokenId &&
          wipedOutRepByFaction.get(lockKey) !== curFac.representativeTokenId &&
          !isTokenAlive(targetScene, curFac.representativeTokenId)
        ) {
          const recheckReason = reason === "manual-api" ? "actor-death" : reason;
          await runFactionSuccession(targetScene, factionId, { reason: recheckReason, silentChat });
        }
      }
    }
  })();

  if (!settled) {
    inFlightFactionSuccessions.set(lockKey, runPromise);
  }
  return runPromise;
}

function resolveTurnFaction(scene, combatant) {
  if (!scene || !combatant?.tokenId) return null;
  const factions = getSceneFactions(scene);
  if (factions.length === 0) return null;
  const clusters = getSceneClusters(scene);
  const directRep = factions.find((f) => f.enabled !== false && f.representativeTokenId === combatant.tokenId);
  if (directRep) return directRep;
  const match = findFactionByToken(factions, clusters, combatant.tokenId);
  return match && match.faction.enabled !== false ? match.faction : null;
}

/**
 * Unified zero-double-tick Faction End-of-Turn resolution across all nested clusters + loose tokens.
 */
async function syncFactionEndTurn(combatant, encounter) {
  if (!isPrimaryActiveGm()) return false;
  if (getInitiativeMode() !== INITIATIVE_MODES.FACTION) return false;
  if (!combatant || !encounter) return false;

  const scene = resolveCombatantScene(combatant, encounter);
  if (!scene) return false;

  const faction = resolveTurnFaction(scene, combatant);
  if (!faction) return false;

  const clusters = getSceneClusters(scene);
  const dedupKey = `${encounter.id}:faction:${faction.id}:${encounter.round}:end`;
  if (!markTurnExecuted(dedupKey)) return true;

  // Pre-mark all nested clusters as executed for this round so syncClusterEndTurn can NEVER double-tick them
  for (const cid of faction.clusterIds ?? []) {
    markTurnExecuted(`${encounter.id}:${cid}:${encounter.round}:end`);
  }

  if (!faction.syncEndTurn) return true;

  const syncFrightened = getSetting(SETTING_KEYS.SYNC_FRIGHTENED, true);
  const externalHandlesLeaderFrightened = isExternalLeaderFrightenedEnabled();
  const digestLines = [];
  const processedActors = new Set();
  const touchedActors = [];
  let hasPlayerOwnedMember = false;

  // 1. Representative itself: PF2e natively ticks combatant.actor; only decrement frightened if no external module handles it
  const repAlive = combatant.tokenId
    ? isTokenAlive(scene, combatant.tokenId)
    : Boolean(combatant.actor && !combatant.actor.isDead);
  if (combatant.actor) {
    processedActors.add(combatant.actor);
    if (combatant.actor.hasPlayerOwner || combatant.actor.type === "character") {
      hasPlayerOwnedMember = true;
    }
  }

  if (syncFrightened && !externalHandlesLeaderFrightened && combatant.actor && repAlive) {
    const repFright = combatant.actor.getCondition?.("frightened");
    if (repFright && !repFright.isLocked && (repFright.value ?? 0) > 0) {
      const before = repFright.value;
      try {
        await combatant.actor.decreaseCondition("frightened");
        digestLines.push(`<li>${loc("CI.Chat.FactionRepFrightened", {
          name: esc(combatant.token?.name ?? combatant.name),
          before,
          after: Math.max(0, before - 1)
        })}</li>`);
      } catch (err) {
        console.error(`[${MODULE_ID}] Faction representative frightened decrease failed`, err);
      }
    }
  }

  // 2. Unified deduplicated sweep over all remaining living faction members (nested clusters + loose tokens)
  const memberIds = collectFactionMemberTokenIds(faction, clusters, { includeFallen: false });
  for (const tid of memberIds) {
    const tokenDoc = scene.tokens?.get?.(tid);
    const actor = tokenDoc?.actor;
    if (!tokenDoc || !actor || processedActors.has(actor)) continue;
    if (!isTokenAlive(scene, tid)) continue;
    processedActors.add(actor);
    if (actor.hasPlayerOwner || actor.type === "character") {
      hasPlayerOwnedMember = true;
    }

    const subActions = [];
    await anchorPreCombatEffectsToLeader(actor, combatant.initiative);

    if (isTokenAlive(scene, tid) && actor.conditions?.active) {
      for (const cond of [...actor.conditions.active]) {
        if (typeof cond.onEndTurn !== "function") continue;
        try {
          const isPersistent = Boolean(cond.system?.persistent);
          await cond.onEndTurn({ token: tokenDoc });
          if (isPersistent) {
            subActions.push(loc("CI.Chat.DigestPersistent", { name: esc(cond.name) }));
          }
        } catch (err) {
          console.error(`[${MODULE_ID}] Faction member condition onEndTurn failed for ${tokenDoc.name}`, err);
        }
      }
    }

    if (syncFrightened && isTokenAlive(scene, tid)) {
      const fright = actor.getCondition?.("frightened");
      if (fright && !fright.isLocked && (fright.value ?? 0) > 0) {
        const before = fright.value;
        try {
          await actor.decreaseCondition("frightened");
          subActions.push(loc("CI.Chat.DigestFrightened", { before, after: Math.max(0, before - 1) }));
        } catch (err) {
          console.error(`[${MODULE_ID}] Faction member frightened decrease failed for ${tokenDoc.name}`, err);
        }
      }
    }

    for (const effect of [...(actor.itemTypes?.effect ?? [])]) {
      if (typeof effect.onEncounterEvent !== "function") continue;
      try {
        await effect.onEncounterEvent("turn-end");
      } catch (err) {
        console.error(`[${MODULE_ID}] Faction member effect turn-end failed for ${tokenDoc.name}`, err);
      }
    }

    if (isTokenAlive(scene, tid)) {
      try {
        const actorUpdates = {};
        for (const rule of [...(actor.rules ?? [])]) {
          await rule.onUpdateEncounter?.({ event: "turn-end", actorUpdates });
        }
        if (Object.keys(actorUpdates).length > 0) {
          await actor.update(actorUpdates);
        }
      } catch (err) {
        console.warn(`[${MODULE_ID}] Faction member rule turn-end update failed for ${tokenDoc.name}`, err);
      }
    }

    if (typeof actor.reset === "function") {
      actor.reset();
    }
    const expiredNames = (actor.itemTypes?.effect ?? [])
      .filter((e) => e.isExpired)
      .map((e) => esc(e.name));
    if (expiredNames.length > 0) {
      subActions.push(loc("CI.Chat.DigestExpired", {
        names: expiredNames.join(loc("CI.Chat.ListSeparator"))
      }));
    }

    touchedActors.push(actor);
    if (subActions.length > 0) {
      digestLines.push(`<li>${loc("CI.Chat.DigestSubLine", {
        name: esc(tokenDoc.name),
        actions: subActions.join(loc("CI.Chat.ActionSeparator"))
      })}</li>`);
    }
  }

  if (touchedActors.length > 0) {
    try {
      await game.pf2e?.effectTracker?.refresh?.({ resetItemData: true });
      game.pf2e?.effectPanel?.refresh?.();
    } catch (err) {
      console.warn(`[${MODULE_ID}] EffectTracker refresh failed after faction end-turn sync`, err);
    }
  }

  if (digestLines.length > 0 && getSetting(SETTING_KEYS.POST_END_TURN_DIGEST, true)) {
    const isPlayerFaction = faction.dispositionFilter === FACTION_DISPOSITIONS.FRIENDLY || hasPlayerOwnedMember;
    const msgData = {
      content: `
        <div class="ci-chat-card ci-chat-card--digest ci-chat-card--faction" style="--ci-cluster-color: ${esc(faction.color)}; border-left: 3px solid ${esc(faction.color)}; padding: 6px 10px;">
          <div class="ci-chat-title" style="font-weight: 700; margin-bottom: 4px;">${loc("CI.Chat.FactionDigestTitle", { faction: esc(faction.name) })}</div>
          <ul class="ci-chat-list" style="margin: 0; padding-left: 16px; font-size: 12px; line-height: 1.5;">
            ${digestLines.join("")}
          </ul>
        </div>
      `
    };
    if (!isPlayerFaction) {
      msgData.whisper = ChatMessage.getWhisperRecipients("GM").map((u) => u.id);
    }
    await ChatMessage.create(msgData);
  }

  return true;
}

/**
 * Unified zero-double-tick Faction Start-of-Turn resolution + automatic nested-cluster waypoint advance.
 */
async function syncFactionStartTurn(combatant, encounter) {
  if (!isPrimaryActiveGm()) return false;
  if (getInitiativeMode() !== INITIATIVE_MODES.FACTION) return false;
  if (!combatant || !encounter) return false;

  const scene = resolveCombatantScene(combatant, encounter);
  if (!scene) return false;

  const faction = resolveTurnFaction(scene, combatant);
  if (!faction) return false;

  const clusters = getSceneClusters(scene);
  const dedupKey = `${encounter.id}:faction:${faction.id}:${encounter.round}:start`;
  if (!markTurnExecuted(dedupKey)) return true;

  // Pre-mark nested clusters so syncClusterStartTurn never double-ticks or double-advances them
  for (const cid of faction.clusterIds ?? []) {
    markTurnExecuted(`${encounter.id}:${cid}:${encounter.round}:start`);
    markTurnExecuted(`${encounter.id}:${cid}:${encounter.round}:waypoint-start`);
  }

  const shouldSyncEffects = getSetting(SETTING_KEYS.SYNC_START_TURN, true) && faction.syncStartTurn;
  if (shouldSyncEffects) {
    const syncStunned = getSetting(SETTING_KEYS.SYNC_STUNNED, false);
    const processedActors = new Set();
    if (combatant.actor) {
      processedActors.add(combatant.actor);
    }

    let anyTouched = false;
    const memberIds = collectFactionMemberTokenIds(faction, clusters, { includeFallen: false });

    for (const tid of memberIds) {
      const tokenDoc = scene.tokens?.get?.(tid);
      const actor = tokenDoc?.actor;
      if (!tokenDoc || !actor || processedActors.has(actor)) continue;
      if (!isTokenAlive(scene, tid)) continue;
      processedActors.add(actor);
      anyTouched = true;

      await anchorPreCombatEffectsToLeader(actor, combatant.initiative);

      try {
        const actorUpdates = {};
        for (const rule of [...(actor.rules ?? [])]) {
          await rule.onUpdateEncounter?.({ event: "turn-start", actorUpdates });
        }
        if (Object.keys(actorUpdates).length > 0) {
          await actor.update(actorUpdates);
        }
        if (typeof actor.recharge === "function") {
          await actor.recharge({ duration: "round" });
        }
      } catch (err) {
        console.warn(`[${MODULE_ID}] Faction member turn-start rules/recharge failed for ${tokenDoc.name}`, err);
      }

      for (const effect of [...(actor.itemTypes?.effect ?? [])]) {
        try {
          await effect.onEncounterEvent?.("turn-start");
        } catch (err) {
          console.warn(`[${MODULE_ID}] Faction member effect turn-start failed for ${tokenDoc.name}`, err);
        }
      }

      if (syncStunned && isTokenAlive(scene, tid)) {
        const stunned = actor.getCondition?.("stunned");
        if (stunned && !stunned.isLocked && typeof stunned.value === "number" && stunned.value > 0) {
          const actionsAvailable = actor.hasCondition?.("quickened") ? 4 : 3;
          const nextVal = Math.max(0, stunned.value - actionsAvailable);
          try {
            if (nextVal <= 0) {
              await actor.decreaseCondition("stunned", { forceRemove: true });
            } else {
              await stunned.update({ "system.value.value": nextVal });
            }
          } catch (err) {
            console.warn(`[${MODULE_ID}] Faction member stunned sync failed for ${tokenDoc.name}`, err);
          }
        }
      }

      actor.reset?.();
    }

    if (anyTouched) {
      try {
        await game.pf2e?.effectTracker?.refresh?.({ resetItemData: true });
        game.pf2e?.effectPanel?.refresh?.();
      } catch {}
    }
  }

  // Auto-advance nested clusters that opted into turn-start waypoint movement
  const clusterById = new Map(clusters.map((c) => [c.id, c]));
  for (const cid of faction.clusterIds ?? []) {
    const cluster = clusterById.get(cid);
    if (!cluster || !cluster.autoAdvanceOnTurnStart || !cluster.waypoint) continue;
    try {
      await advanceClusterToWaypoint(scene, cluster.id, {
        reason: "faction-turn-start",
        isAliveFn: isTokenAlive
      });
    } catch (err) {
      console.warn(`[${MODULE_ID}] Faction turn-start waypoint advance failed for cluster ${cid}`, err);
    }
  }

  return true;
}

async function checkActorDeathForFactionSuccession(actor) {
  if (!isPrimaryActiveGm() || !actor) return;
  if (getInitiativeMode() !== INITIATIVE_MODES.FACTION) return;

  const candidateScenes = new Set();
  if (actor.isToken && actor.token?.parent) {
    candidateScenes.add(actor.token.parent);
  } else {
    if (globalThis.canvas?.scene) candidateScenes.add(globalThis.canvas.scene);
    if (game.scenes?.active) candidateScenes.add(game.scenes.active);
    for (const combat of game.combats ?? []) {
      if (combat.scene) candidateScenes.add(combat.scene);
    }
  }

  for (const scene of candidateScenes) {
    const factions = getSceneFactions(scene);
    if (factions.length === 0) continue;
    for (const faction of factions) {
      if (faction.enabled === false || !faction.representativeTokenId || !faction.autoSuccession) continue;
      const repToken = scene.tokens?.get?.(faction.representativeTokenId);
      if (!repToken) continue;
      const matchesActor = actor.isToken
        ? repToken.id === actor.token?.id
        : repToken.actorId === actor.id || repToken.actor?.id === actor.id;
      if (!matchesActor) continue;
      if (!isTokenAlive(scene, repToken.id)) {
        await runFactionSuccession(scene, faction.id, { reason: "actor-death" });
      }
    }
  }
}

/**
 * Inspect whether an actor death affects any cluster leader on relevant scenes.
 */
async function checkActorDeathForLeaderSuccession(actor, { skipCombatTransfer = false } = {}) {
  if (!isPrimaryActiveGm() || !actor) return;

  const candidateScenes = new Set();
  if (actor.isToken && actor.token?.parent) {
    candidateScenes.add(actor.token.parent);
  } else {
    if (globalThis.canvas?.scene) candidateScenes.add(globalThis.canvas.scene);
    if (game.scenes?.active) candidateScenes.add(game.scenes.active);
    for (const combat of game.combats ?? []) {
      if (combat.scene) candidateScenes.add(combat.scene);
      for (const cbt of combat.combatants ?? []) {
        if (cbt.sceneId) {
          const s = game.scenes?.get?.(cbt.sceneId);
          if (s) candidateScenes.add(s);
        }
      }
    }
  }

  const inFactionMode = getInitiativeMode() === INITIATIVE_MODES.FACTION;

  for (const scene of candidateScenes) {
    const clusters = getSceneClusters(scene);
    if (clusters.length === 0) continue;
    const factions = inFactionMode ? getSceneFactions(scene) : [];

    for (const cluster of clusters) {
      if (!cluster.leaderId || !cluster.autoSuccession) continue;
      const leaderToken = scene.tokens?.get(cluster.leaderId);
      if (!leaderToken) continue;

      const matchesActor = actor.isToken
        ? leaderToken.id === actor.token?.id
        : leaderToken.actorId === actor.id || leaderToken.actor?.id === actor.id;

      if (!matchesActor) continue;
      if (!isTokenAlive(scene, leaderToken.id)) {
        const ownedByFaction = inFactionMode && Boolean(findFactionByCluster(factions, cluster.id)?.enabled !== false && findFactionByCluster(factions, cluster.id));
        await runSuccessionForCluster(scene, cluster.id, {
          reason: "actor-death",
          skipCombatTransfer: skipCombatTransfer || ownedByFaction
        });
      }
    }
  }
}

/**
 * Register all encounter, threat/XP analysis, lethal overflow propagation, death-succession, and turn-effect hooks.
 */
export function registerCombatSyncHooks({ onClusterStateChanged } = {}) {
  clusterStateChangedCallback = typeof onClusterStateChanged === "function" ? onClusterStateChanged : null;

  if (pendingBlockedCount.timer) {
    clearTimeout(pendingBlockedCount.timer);
    pendingBlockedCount.timer = null;
  }
  pendingBlockedCount.count = 0;

  if (pendingFactionBlockedCount.timer) {
    clearTimeout(pendingFactionBlockedCount.timer);
    pendingFactionBlockedCount.timer = null;
  }
  pendingFactionBlockedCount.count = 0;

  for (const timer of pendingFactionEnlist.values()) {
    clearTimeout(timer);
  }
  pendingFactionEnlist.clear();

  for (const timer of pendingLeaderEnlist.values()) {
    clearTimeout(timer);
  }
  pendingLeaderEnlist.clear();
  executedTurnKeys.clear();
  inFlightSuccessions.clear();
  pendingSuccessionRechecks.clear();
  wipedOutLeaderByCluster.clear();
  inFlightFactionSuccessions.clear();
  pendingFactionSuccessionRechecks.clear();
  wipedOutRepByFaction.clear();
  lastKnownInitByCombatantId.clear();
  inFlightDamageTokenIds.clear();
  bypassOverflowActors.clear();
  activeDamageCaptures.clear();
  pendingDirectUpdateOverflows.clear();
  silentAutoResolveActors.clear();
  silentAutoResolveGraceUntil.clear();
  overflowApplyDepth = 0;

  // Seed last-known living combatant initiatives for any already-active encounters
  for (const combat of globalThis.game?.combats ?? []) {
    for (const cbt of combat.combatants ?? []) {
      recordLivingCombatantInitiative(cbt, resolveCombatantScene(cbt, combat));
    }
  }

  // Wrap EncounterPF2e.prototype.analyze and ActorPF2e.prototype.applyDamage / modifyTokenAttribute (idempotent)
  installCombatWrappers();
  refreshActiveEncounterMetrics();

  // 0. Capture authoritative post-IWR PF2e options.damageTaken & pre-death initiative before HP clamps to 0
  Hooks.on("preUpdateActor", (actor, changed, options) => {
    const preNextHp = extractNextHpFromChange(changed);
    if (preNextHp !== undefined && preNextHp <= 0) {
      snapshotCombatantInitiativesForActor(actor);
    }
    if (options?.nyahrAutoResolve === true) {
      const nextHp = extractNextHpFromChange(changed);
      if (nextHp !== undefined && nextHp > 0) {
        clearActorSilentAutoResolveGrace(actor);
      } else {
        markActorSilentAutoResolveGrace(actor);
      }
      return;
    }
    if (
      overflowApplyDepth > 0 ||
      (bypassOverflowActors.get(actor) ?? 0) > 0 ||
      isOverflowPhaseBypass(options) ||
      options?.clusterInitiativeOverflow ||
      options?.damageUndo ||
      isActorInSilentAutoResolve(actor, options)
    ) {
      return;
    }
    const damageTaken = options?.damageTaken;
    if (typeof damageTaken !== "number" || damageTaken <= 0) return;

    const activeCapture = activeDamageCaptures.get(actor);
    if (activeCapture) {
      activeCapture.observedDamageTaken = damageTaken;
      return;
    }

    if (!isPrimaryActiveGm() || !isOverflowDamageEnabled()) return;
    const newHp = foundry.utils.hasProperty(changed, "system.attributes.hp.value")
      ? changed?.system?.attributes?.hp?.value ?? changed["system.attributes.hp.value"]
      : undefined;
    if (newHp !== 0) return;

    const { scene, tokenDoc } = resolveDamagedTokenContext(actor);
    if (!scene || !tokenDoc || !isTokenAlive(scene, tokenDoc.id)) return;
    const match = findClusterByToken(getSceneClusters(scene), tokenDoc.id);
    if (
      !match ||
      match.role === "fallen" ||
      match.cluster.overflowDamage === false ||
      isClusterOverflowBlockedByFactionMode(scene, match.cluster.id)
    ) {
      return;
    }

    const pool = getActorAbsorbablePool(actor);
    const overflow = Math.trunc(damageTaken - pool.totalPool);
    if (overflow > 0) {
      pendingDirectUpdateOverflows.set(actor, {
        scene,
        tokenId: tokenDoc.id,
        clusterId: match.cluster.id,
        preRole: match.role,
        overflow
      });
    }
  });

  // 1. Block cluster subordinates from entering Encounter Tracker & auto-enlist their leader
  Hooks.on("preCreateCombatant", (combatant, data) => {
    const sceneId = data?.sceneId ?? combatant?.sceneId ?? combatant?.parent?.scene?.id ?? globalThis.canvas?.scene?.id;
    const tokenId = data?.tokenId ?? combatant?.tokenId;
    if (!sceneId || !tokenId) return true;

    const scene = game.scenes?.get?.(sceneId) ?? (globalThis.canvas?.scene?.id === sceneId ? globalThis.canvas.scene : null);
    if (!scene) return true;

    const clusters = getSceneClusters(scene);

    // 1a. In Faction Initiative mode, only a faction's representative enters the Encounter Tracker
    if (getInitiativeMode() === INITIATIVE_MODES.FACTION) {
      const factions = getSceneFactions(scene);
      const fMatch = findFactionByToken(factions, clusters, tokenId);
      if (fMatch && fMatch.faction.enabled !== false) {
        const fac = fMatch.faction;
        const repId = fac.representativeTokenId ?? pickFactionRepresentative(fac, clusters, {
          isLivingFn: (tid) => getTokenLifeStatus(scene, tid)
        });
        if (repId && repId !== tokenId) {
          if (!game.user || game.user.isGM) {
            notifyBlockedFactionMember();
          }
          if (isPrimaryActiveGm() && getSetting(SETTING_KEYS.ENLIST_LEADER_ON_SUB_COMBAT, true)) {
            const combat = combatant?.parent ?? resolveTargetCombatForScene(scene);
            if (combat) {
              scheduleFactionEnlist(combat, scene, fac.id);
            }
          }
          return false;
        }
        return true;
      }
    }

    const match = findClusterByToken(clusters, tokenId);
    if (!match) return true;

    if (match.role === "member" || match.role === "fallen") {
      if (!game.user || game.user.isGM) {
        notifyBlockedSubordinate();
      }
      if (isPrimaryActiveGm() && getSetting(SETTING_KEYS.ENLIST_LEADER_ON_SUB_COMBAT, true)) {
        const combat = combatant?.parent ?? resolveTargetCombatForScene(scene);
        if (combat) {
          scheduleLeaderEnlist(combat, scene, match.cluster.id);
        }
      }
      return false;
    }

    return true;
  });

  // 1b. Track living combatant initiative snapshots so PF2e 0-HP midpoint shifts never corrupt succession
  Hooks.on("createCombatant", (combatant) => {
    recordLivingCombatantInitiative(combatant);
  });

  Hooks.on("deleteCombatant", (combatant) => {
    if (combatant?.id) lastKnownInitByCombatantId.delete(combatant.id);
  });

  // 2. When a leader rolls initiative or is toggled defeated, sync subordinate effects / succession
  Hooks.on("updateCombatant", async (combatant, changed, options) => {
    const scene = resolveCombatantScene(combatant, combatant?.parent);
    if (typeof changed?.initiative === "number") {
      recordLivingCombatantInitiative(combatant, scene, changed.initiative);
    }
    if (!isPrimaryActiveGm()) return;
    if (isActorInSilentAutoResolve(combatant?.actor, options, { allowGrace: true })) return;
    if (!scene) return;

    // 2a. Leader / Faction representative initiative set -> anchor subordinate pre-combat effects
    if (typeof changed.initiative === "number") {
      const clusters = getSceneClusters(scene);
      if (getInitiativeMode() === INITIATIVE_MODES.FACTION) {
        const fac = getSceneFactions(scene).find((f) => f.enabled !== false && f.representativeTokenId === combatant.tokenId);
        if (fac) {
          const seen = new Set();
          for (const tid of collectFactionMemberTokenIds(fac, clusters, { includeFallen: false })) {
            if (tid === combatant.tokenId) continue;
            const subActor = scene.tokens?.get?.(tid)?.actor;
            if (subActor && !seen.has(subActor)) {
              seen.add(subActor);
              await anchorPreCombatEffectsToLeader(subActor, changed.initiative);
            }
          }
        }
      }
      const cluster = clusters.find((c) => c.leaderId === combatant.tokenId);
      if (cluster) {
        const seen = new Set();
        for (const mid of cluster.memberIds) {
          const subActor = scene.tokens?.get(mid)?.actor;
          if (subActor && !seen.has(subActor)) {
            seen.add(subActor);
            await anchorPreCombatEffectsToLeader(subActor, changed.initiative);
          }
        }
      }
    }

    // 2b. Leader / Faction representative marked defeated in Encounter Tracker -> trigger succession
    if (changed.defeated === true) {
      const inFactionMode = getInitiativeMode() === INITIATIVE_MODES.FACTION;
      const clusters = getSceneClusters(scene);
      const cluster = clusters.find((c) => c.leaderId === combatant.tokenId);
      if (cluster && cluster.autoSuccession) {
        await runSuccessionForCluster(scene, cluster.id, {
          reason: "defeated-toggle",
          skipCombatTransfer: inFactionMode
        });
      }
      if (inFactionMode) {
        const fac = getSceneFactions(scene).find((f) => f.enabled !== false && f.representativeTokenId === combatant.tokenId);
        if (fac && fac.autoSuccession) {
          await runFactionSuccession(scene, fac.id, { reason: "defeated-toggle" });
        }
      }
    }
  });

  // 3. Detect HP <= 0 on Actor updates (leader succession + direct damageTaken overflow fallback)
  Hooks.on("updateActor", async (actor, changed, options, userId) => {
    const pendingOverflow = pendingDirectUpdateOverflows.get(actor);
    if (pendingOverflow) {
      pendingDirectUpdateOverflows.delete(actor);
    }

    if (options?.nyahrAutoResolve === true) {
      const nextHp = extractNextHpFromChange(changed);
      if (nextHp !== undefined && nextHp > 0) {
        clearActorSilentAutoResolveGrace(actor);
      } else {
        markActorSilentAutoResolveGrace(actor);
      }
      return;
    }
    if (isActorInSilentAutoResolve(actor, options)) return;
    if (!isPrimaryActiveGm()) return;
    const hpChanged =
      foundry.utils.hasProperty(changed, "system.attributes.hp.value") ||
      (changed && typeof changed === "object" && "system.attributes.hp.value" in changed);
    if (!hpChanged) return;

    clearActorSilentAutoResolveGrace(actor);
    const inFactionMode = getInitiativeMode() === INITIATIVE_MODES.FACTION;
    await checkActorDeathForLeaderSuccession(actor, { skipCombatTransfer: inFactionMode });
    await checkActorDeathForFactionSuccession(actor);

    if (pendingOverflow && (!userId || userId === game.user?.id)) {
      await propagateClusterOverflowDamage(
        pendingOverflow.scene,
        pendingOverflow.clusterId,
        pendingOverflow.tokenId,
        pendingOverflow.overflow,
        { preRole: pendingOverflow.preRole }
      );
    }
  });

  // 4. Detect PF2e "dead" condition applied to an Actor (honors per-actor silent auto-resolve grace
  //    because PF2e's ActorPF2e#toggleStatusEffect("dead") drops custom options on inner createItem)
  Hooks.on("createItem", async (item, options) => {
    if (!isPrimaryActiveGm()) return;
    if (isActorInSilentAutoResolve(item?.parent, options, { allowGrace: true })) return;
    if (item?.type !== "condition" || item?.slug !== "dead") return;
    if (item.parent) {
      const inFactionMode = getInitiativeMode() === INITIATIVE_MODES.FACTION;
      await checkActorDeathForLeaderSuccession(item.parent, { skipCombatTransfer: inFactionMode });
      await checkActorDeathForFactionSuccession(item.parent);
    }
  });

  // 5. Detect Token deletion: if Leader/Representative deleted -> succession; prune cluster & faction refs
  Hooks.on("deleteToken", async (tokenDoc) => {
    if (!isPrimaryActiveGm()) return;
    const scene = tokenDoc?.parent;
    if (!scene) return;

    const inFactionMode = getInitiativeMode() === INITIATIVE_MODES.FACTION;
    const clusters = getSceneClusters(scene);
    const match = findClusterByToken(clusters, tokenDoc.id);
    let touched = false;

    if (match) {
      touched = true;
      if (match.role === "leader" && match.cluster.autoSuccession) {
        await runSuccessionForCluster(scene, match.cluster.id, {
          reason: "deleted",
          recordFallen: false,
          skipCombatTransfer: inFactionMode
        });
      }

      // Clean up deleted token reference from scene clusters
      await enqueueSceneMutation(scene, (current) => {
        const validIds = new Set(scene.tokens.map((t) => t.id));
        validIds.delete(tokenDoc.id);
        const { clusters: pruned, changed } = pruneMissingTokens(current, validIds);
        return { save: changed, clusters: pruned };
      });
    }

    const factions = getSceneFactions(scene);
    if (factions.length > 0) {
      const repFaction = factions.find((f) => f.enabled !== false && f.representativeTokenId === tokenDoc.id);
      if (repFaction && repFaction.autoSuccession && getInitiativeMode() === INITIATIVE_MODES.FACTION) {
        touched = true;
        await runFactionSuccession(scene, repFaction.id, { reason: "deleted" });
      }
      await enqueueFactionMutation(scene, (current) => {
        const validTokenIds = new Set(scene.tokens.map((t) => t.id));
        validTokenIds.delete(tokenDoc.id);
        const validClusterIds = new Set(getSceneClusters(scene).map((c) => c.id));
        const { factions: pruned, changed } = pruneMissingFactionReferences(current, validClusterIds, validTokenIds);
        if (changed) touched = true;
        return { save: changed, factions: pruned };
      });
    }

    if (touched) {
      refreshActiveEncounterMetrics();
      clusterStateChangedCallback?.();
    }
  });

  // 6. PF2e End-of-Turn & Start-of-Turn synchronized effect resolution (Faction first to prevent double-tick)
  Hooks.on("pf2e.endTurn", async (combatant, encounter) => {
    await syncFactionEndTurn(combatant, encounter);
    await syncClusterEndTurn(combatant, encounter);
  });

  Hooks.on("pf2e.startTurn", async (combatant, encounter) => {
    await syncFactionStartTurn(combatant, encounter);
    await syncClusterStartTurn(combatant, encounter);
  });

  // 7. Refresh settings cache and encounter metrics when cluster/faction world stores update
  Hooks.on("updateSetting", (setting) => {
    handleSettingUpdated(setting);
    if (
      setting?.key === `${MODULE_ID}.${SETTING_KEYS.SCENE_CLUSTERS}` ||
      setting?.key === `${MODULE_ID}.${SETTING_KEYS.SCENE_FACTIONS}` ||
      setting?.key === `${MODULE_ID}.${SETTING_KEYS.INITIATIVE_MODE}`
    ) {
      refreshActiveEncounterMetrics();
      if (game.user?.isGM) {
        ui.combat?.render?.();
      }
    }
  });

  // 8. Prune turn dedup keys when combat rewinds rounds or ends
  Hooks.on("updateCombat", (combat, changed) => {
    if (!combat?.id || typeof changed?.round !== "number") return;
    const prefix = `${combat.id}:`;
    for (const key of [...executedTurnKeys.keys()]) {
      if (!key.startsWith(prefix)) continue;
      if (changed.round <= 0) {
        executedTurnKeys.delete(key);
        continue;
      }
      const parts = key.split(":");
      const roundNum = parts[1] === "faction" ? Number(parts[3]) : Number(parts[2]);
      if (Number.isFinite(roundNum) && roundNum > changed.round) {
        executedTurnKeys.delete(key);
      }
    }
  });

  Hooks.on("deleteCombat", (combat) => {
    if (!combat?.id) return;
    for (const cbt of combat.combatants ?? []) {
      if (cbt?.id) lastKnownInitByCombatantId.delete(cbt.id);
    }
    for (const key of [...executedTurnKeys.keys()]) {
      if (key.startsWith(`${combat.id}:`)) executedTurnKeys.delete(key);
    }
  });
}
