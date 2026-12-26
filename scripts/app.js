import {
  CLUSTER_PALETTE,
  DRAG_MIME,
  DRAG_TYPE_CLUSTER_TOKEN,
  FORMATION_TYPES,
  INITIATIVE_MODES,
  MODULE_ID,
  MODULE_VERSION,
  SETTING_KEYS,
  WAYPOINT_STRIDE_MODES
} from "./constants.js?v=1.2.3";
import {
  addClusterMembers,
  buildAutoGroupedClusters,
  clearClusterWaypoint,
  clearFallenMembers,
  computeClusterTotalHp,
  createCluster,
  deleteCluster,
  getAllAssignedTokenIds,
  randomizeClusterLeader,
  removeTokenFromCluster,
  restoreFallenMember,
  setClusterLeader,
  setClusterWaypoint,
  updateClusterMeta
} from "./model.js?v=1.2.3";
import {
  enqueueFactionMutation,
  enqueueSceneMutation,
  getActiveScene,
  getCachedSetting,
  getClusterPresets,
  getFactionPresets,
  getInitiativeMode,
  getSceneClusters,
  getSceneFactions,
  saveClusterPresets,
  saveFactionPresets
} from "./store.js?v=1.2.3";
import {
  buildPresetFromSceneCluster,
  createClusterPreset,
  deleteClusterPreset,
  spawnPresetClusterAt,
  updateClusterPreset
} from "./preset-formation.js?v=1.2.3";
import {
  FACTION_DISPOSITIONS,
  applyFactionPresetsToScene,
  assignClusterToFaction,
  assignTokensToFaction,
  buildAutoGroupedFactionsByDisposition,
  collectFactionMemberTokenIds,
  computeFactionTotalHp,
  createFaction,
  createFactionPreset,
  deleteFaction,
  deleteFactionPreset,
  findFactionByCluster,
  pickFactionRepresentative,
  removeClusterFromFaction,
  removeTokenFromFaction,
  setFactionRepresentative,
  updateFactionMeta
} from "./faction-model.js?v=1.2.3";
import {
  advanceClusterToWaypoint,
  advanceFactionWaypoints
} from "./waypoint-nav.js?v=1.2.3";
import {
  consolidateClusterCombatants,
  consolidateFactionCombatants,
  ensureClusterLeaderInCombat,
  ensureFactionInCombat,
  enterAllFactionsInCombat,
  getTokenLifeStatus,
  isTokenAlive,
  switchInitiativeMode,
  transferCombatantSlot
} from "./combat-sync.js?v=1.2.3";
import {
  cancelCanvasPointPicker,
  refreshCanvasOverlay,
  selectClusterTokensOnCanvas,
  selectFactionTokensOnCanvas,
  setCanvasDropHandler,
  setHighlightedCluster,
  setManagerWindowOpen,
  startCanvasPointPicker
} from "./canvas-overlay.js?v=1.2.3";

const BaseApplication = globalThis.foundry?.applications?.api?.ApplicationV2 ?? class {};

const esc = (v) => {
  if (typeof globalThis.foundry?.utils?.escapeHTML === "function") {
    return globalThis.foundry.utils.escapeHTML(String(v ?? ""));
  }
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
};

const loc = (key, data = null) => {
  const i18n = globalThis.game?.i18n;
  if (!i18n) return key;
  if (data && typeof i18n.format === "function") return i18n.format(key, data);
  if (typeof i18n.localize === "function") return i18n.localize(key);
  return key;
};

const VALID_TABS = new Set(["clusters", "presets", "factions"]);
const BADGE_SCALE_MIN = 0.6;
const BADGE_SCALE_MAX = 2.0;
const BADGE_SCALE_STEP = 0.1;
const BADGE_SCALE_DEFAULT = 1.0;

function clampBadgeScale(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return BADGE_SCALE_DEFAULT;
  const stepped = Math.round(num * 10) / 10;
  return Math.max(BADGE_SCALE_MIN, Math.min(BADGE_SCALE_MAX, stepped));
}

function getBadgeScaleSetting() {
  return clampBadgeScale(getCachedSetting(SETTING_KEYS.BADGE_SCALE, BADGE_SCALE_DEFAULT));
}

function hpStateClass(val, pct) {
  if (val === 0) return "is-depleted";
  if (pct <= 25) return "is-critical";
  if (pct <= 50) return "is-warning";
  return "is-healthy";
}

function getTokenSnapshot(scene, tokenId, combatantByToken = null) {
  const tokenDoc = scene?.tokens?.get(tokenId);
  if (!tokenDoc) return null;
  const actor = tokenDoc.actor;
  const hp = actor?.system?.attributes?.hp;
  const hpVal = typeof hp?.value === "number" ? hp.value : null;
  const hpMax = typeof hp?.max === "number" ? hp.max : null;
  const hpPct = hpVal !== null && hpMax > 0 ? Math.max(0, Math.min(100, Math.round((hpVal / hpMax) * 100))) : 0;
  const alive = isTokenAlive(scene, tokenId);

  const conditions = [];
  if (actor?.conditions?.active) {
    for (const c of actor.conditions.active) {
      if (c.slug === "persistent-damage" || c.system?.persistent) {
        conditions.push({
          kind: "persistent",
          label: c.name,
          short: c.system?.persistent?.formula
            ? loc("CI.Cond.PersistentShort", { formula: c.system.persistent.formula })
            : c.name
        });
      } else if (c.slug === "frightened") {
        conditions.push({
          kind: "frightened",
          label: c.name,
          short: loc("CI.Cond.FrightenedShort", { value: c.value ?? "" }).trim()
        });
      } else if (c.slug === "stunned") {
        conditions.push({
          kind: "stunned",
          label: c.name,
          short: loc("CI.Cond.StunnedShort", { value: c.value ?? "" }).trim()
        });
      } else if (c.slug === "slowed") {
        conditions.push({
          kind: "slowed",
          label: c.name,
          short: loc("CI.Cond.SlowedShort", { value: c.value ?? "" }).trim()
        });
      } else if (c.slug === "dead" || c.slug === "dying") {
        conditions.push({
          kind: "dead",
          label: c.name,
          short: c.name
        });
      }
    }
  }

  let initiative = null;
  let inCombat = false;
  const cbt = combatantByToken
    ? combatantByToken.get(tokenId)
    : (game.combat ?? game.combats?.viewed)?.combatants.find((c) => c.sceneId === scene.id && c.tokenId === tokenId);
  if (cbt) {
    inCombat = true;
    initiative = cbt.initiative;
  }

  return {
    id: tokenDoc.id,
    name: tokenDoc.name || actor?.name || loc("CI.UI.UnnamedToken"),
    actorName: actor?.name || tokenDoc.name || "",
    img: tokenDoc.texture?.src || actor?.img || "icons/svg/mystery-man.svg",
    disposition: tokenDoc.disposition ?? 0,
    hpVal,
    hpMax,
    hpPct,
    alive,
    conditions,
    inCombat,
    initiative
  };
}

function getPoolTokenSummary(scene, tokenDoc) {
  const actor = tokenDoc.actor;
  const hp = actor?.system?.attributes?.hp;
  const hpVal = typeof hp?.value === "number" ? hp.value : null;
  const hpMax = typeof hp?.max === "number" ? hp.max : null;
  return {
    id: tokenDoc.id,
    name: tokenDoc.name || actor?.name || loc("CI.UI.UnnamedToken"),
    actorName: actor?.name || tokenDoc.name || "",
    img: tokenDoc.texture?.src || actor?.img || "icons/svg/mystery-man.svg",
    disposition: tokenDoc.disposition ?? 0,
    hpVal,
    hpMax,
    alive: isTokenAlive(scene, tokenDoc.id)
  };
}

function dispositionClass(disp) {
  if (disp <= -1) return "ci-disp-hostile";
  if (disp >= 1) return "ci-disp-friendly";
  return "ci-disp-neutral";
}

function renderConditionPips(conditions, maxCount = 3) {
  if (!conditions?.length) return "";
  const shown = conditions.slice(0, maxCount);
  const extra = conditions.length - shown.length;
  return `
    <div class="ci-cond-row">
      ${shown.map((c) => `<span class="ci-cond-pill ci-cond-${esc(c.kind)}" title="${esc(c.label)}">${esc(c.short)}</span>`).join("")}
      ${extra > 0 ? `<span class="ci-cond-pill ci-cond-more">+${extra}</span>` : ""}
    </div>
  `;
}

function resolveActorUuidFromToken(tokenDoc) {
  if (!tokenDoc) return null;
  if (tokenDoc.actorId) return `Actor.${tokenDoc.actorId}`;
  const actor = tokenDoc.actor;
  if (actor?.id && !actor.isToken) return actor.uuid ?? `Actor.${actor.id}`;
  if (actor?.baseActor?.uuid) return actor.baseActor.uuid;
  if (actor?.uuid && !String(actor.uuid).includes(".Token.")) return actor.uuid;
  return null;
}

export class ClusterInitiativeApp extends BaseApplication {
  static DEFAULT_OPTIONS = {
    id: "cluster-initiative-app",
    classes: ["cluster-initiative-window"],
    tag: "div",
    window: {
      frame: true,
      positioned: true,
      title: "CI.Title",
      icon: "fa-solid fa-people-group",
      minimizable: true,
      resizable: true
    },
    position: {
      width: 960,
      height: 680
    }
  };

  get title() {
    const base = globalThis.game?.i18n?.localize?.("CI.Title");
    const label = base && base !== "CI.Title" ? base : "Cluster Initiative";
    return `${label} v${MODULE_VERSION}`;
  }

  constructor(options = {}) {
    super(options);
    this.activeTab = VALID_TABS.has(options.tab) ? options.tab : "clusters";
    this.showPool = true;
    this.poolSearch = "";
    this.poolFilter = "all"; // "all" | "hostile" | "neutral" | "friendly"
    this.focusClusterId = null;
    this.focusFactionId = null;
    this.openColorPickerKey = null; // "cluster:<id>" | "preset:<id>" | "faction:<id>"
    this.deployFactionId = "";
    this._savedScrollTop = 0;
    this._savedPoolScrollTop = 0;
    this._eventsAbort = null;
    this._actionInFlight = false;

    setCanvasDropHandler(async (payload) => {
      await this.handleTokenDrop(payload);
    });
  }

  setActiveTab(tab) {
    if (!VALID_TABS.has(tab)) return;
    if (this.activeTab === tab) return;
    this.activeTab = tab;
    this.openColorPickerKey = null;
    if (this.rendered) {
      this.render?.();
    }
  }

  focusCluster(clusterId) {
    if (clusterId && this.activeTab === "factions") {
      const scene = getActiveScene();
      const factions = scene ? getSceneFactions(scene) : [];
      if (factions.some((f) => f.id === clusterId)) {
        this.focusFaction(clusterId);
        return;
      }
    }
    this.activeTab = "clusters";
    this.focusClusterId = clusterId || null;
    if (this.rendered) {
      this.render?.();
    } else {
      this.render?.({ force: true });
    }
  }

  focusFaction(factionId) {
    this.activeTab = "factions";
    this.focusFactionId = factionId || null;
    if (this.rendered) {
      this.render?.();
    } else {
      this.render?.({ force: true });
    }
  }

  async _onFirstRender(context, options) {
    await super._onFirstRender?.(context, options);
    setManagerWindowOpen(true);
  }

  async close(options = {}) {
    this._eventsAbort?.abort();
    this._eventsAbort = null;
    cancelCanvasPointPicker({ silent: true });
    setManagerWindowOpen(false);
    setHighlightedCluster(null);
    return super.close(options);
  }

  async _prepareContext() {
    const scene = getActiveScene();
    const clusters = scene ? getSceneClusters(scene) : [];
    const factions = scene ? getSceneFactions(scene) : [];
    const clusterPresets = getClusterPresets();
    const factionPresets = getFactionPresets();
    const initiativeMode = getInitiativeMode() === INITIATIVE_MODES.FACTION
      ? INITIATIVE_MODES.FACTION
      : INITIATIVE_MODES.CLUSTER;

    const assignedClusterTokens = getAllAssignedTokenIds(clusters);

    const combatantByToken = new Map();
    const combat = game.combat ?? game.combats?.viewed;
    if (combat && scene) {
      for (const cbt of combat.combatants) {
        if (cbt.sceneId === scene.id && cbt.tokenId) {
          combatantByToken.set(cbt.tokenId, cbt);
        }
      }
    }

    let emptyCount = 0;
    const clusterById = new Map();
    const clusterViews = clusters.map((cluster) => {
      const leader = cluster.leaderId ? getTokenSnapshot(scene, cluster.leaderId, combatantByToken) : null;
      const members = cluster.memberIds
        .map((id) => getTokenSnapshot(scene, id, combatantByToken))
        .filter(Boolean);
      const fallen = cluster.fallenIds
        .map((id) => getTokenSnapshot(scene, id, combatantByToken))
        .filter(Boolean);

      const activeSnaps = [leader, ...members].filter(Boolean);
      const aliveCount = activeSnaps.filter((s) => s.alive).length;
      const totalCount = activeSnaps.length;
      if (totalCount === 0 && fallen.length === 0) emptyCount += 1;

      const snapById = new Map();
      if (leader) snapById.set(leader.id, leader);
      for (const m of members) snapById.set(m.id, m);
      for (const f of fallen) snapById.set(f.id, f);
      const { totalHpVal, totalHpMax, totalHpPct } = computeClusterTotalHp(
        cluster,
        (tid) => snapById.get(tid) ?? null
      );

      const ownerFaction = findFactionByCluster(factions, cluster.id);
      const view = {
        ...cluster,
        leader,
        members,
        fallen,
        aliveCount,
        totalCount,
        totalHpVal,
        totalHpMax,
        totalHpPct,
        ownerFaction: ownerFaction ? { id: ownerFaction.id, name: ownerFaction.name, color: ownerFaction.color } : null
      };
      clusterById.set(cluster.id, view);
      return view;
    });

    const assignedFactionClusterIds = new Set();
    const assignedFactionTokenIds = new Set();
    const factionViews = factions.map((faction) => {
      const ownedClusters = (faction.clusterIds || [])
        .map((cid) => clusterById.get(cid))
        .filter(Boolean);
      for (const c of ownedClusters) assignedFactionClusterIds.add(c.id);

      const looseTokens = (faction.tokenIds || [])
        .map((tid) => getTokenSnapshot(scene, tid, combatantByToken))
        .filter(Boolean);

      const allMemberIds = collectFactionMemberTokenIds(faction, clusters);
      for (const tid of allMemberIds) assignedFactionTokenIds.add(tid);

      const memberSnaps = allMemberIds
        .map((tid) => getTokenSnapshot(scene, tid, combatantByToken))
        .filter(Boolean);

      const repSnap = faction.representativeTokenId
        ? getTokenSnapshot(scene, faction.representativeTokenId, combatantByToken)
        : null;

      const hp = computeFactionTotalHp(faction, clusters, scene, { isAliveFn: isTokenAlive });
      const hasWaypoints = ownedClusters.some((c) => Boolean(c.waypoint));

      return {
        ...faction,
        ownedClusters,
        looseTokens,
        memberSnaps,
        repSnap,
        aliveCount: hp.aliveCount,
        totalCount: hp.totalCount,
        totalHpVal: hp.totalHpVal,
        totalHpMax: hp.totalHpMax,
        totalHpPct: hp.totalHpPct,
        hasWaypoints
      };
    });

    const unassignedClusters = clusterViews.filter((c) => !assignedFactionClusterIds.has(c.id));

    if (this.deployFactionId && !factions.some((f) => f.id === this.deployFactionId)) {
      this.deployFactionId = "";
    }

    const poolVisible = this.showPool && this.activeTab !== "presets";
    const excludedPoolSet = this.activeTab === "factions" ? assignedFactionTokenIds : assignedClusterTokens;
    const poolTokens = [];
    if (poolVisible && scene?.tokens) {
      const q = this.poolSearch.trim().toLowerCase();
      for (const td of scene.tokens) {
        if (excludedPoolSet.has(td.id)) continue;
        const disp = td.disposition ?? 0;
        if (this.poolFilter === "hostile" && disp > -1) continue;
        if (this.poolFilter === "neutral" && disp !== 0) continue;
        if (this.poolFilter === "friendly" && disp < 1) continue;
        const snap = getPoolTokenSummary(scene, td);
        if (q && !snap.name.toLowerCase().includes(q) && !snap.actorName.toLowerCase().includes(q)) continue;
        poolTokens.push(snap);
      }
      const sortLocale = globalThis.game?.i18n?.lang || undefined;
      poolTokens.sort((a, b) => a.disposition - b.disposition || a.name.localeCompare(b.name, sortLocale));
    }

    return {
      scene,
      sceneName: scene?.name ?? loc("CI.UI.NoActiveScene"),
      initiativeMode,
      clusters: clusterViews,
      emptyCount,
      clusterPresets,
      factions: factionViews,
      factionPresets,
      unassignedClusters,
      poolVisible,
      poolTokens,
      badgeScale: getBadgeScaleSetting()
    };
  }

  async _renderHTML(context) {
    const {
      scene,
      sceneName,
      initiativeMode,
      clusters,
      emptyCount,
      clusterPresets,
      factions,
      factionPresets,
      unassignedClusters,
      poolVisible,
      poolTokens,
      badgeScale
    } = context;

    const scaleVal = clampBadgeScale(badgeScale);
    const scaleFixed = scaleVal.toFixed(1);
    const scaleModified = Math.abs(scaleVal - BADGE_SCALE_DEFAULT) > 0.001;
    const scaleAtMin = scaleVal <= BADGE_SCALE_MIN + 0.001;
    const scaleAtMax = scaleVal >= BADGE_SCALE_MAX - 0.001;
    const isFactionMode = initiativeMode === INITIATIVE_MODES.FACTION;

    const tabs = [
      { id: "clusters", icon: "fa-people-group", label: loc("CI.Tabs.Clusters"), count: clusters.length },
      { id: "presets", icon: "fa-boxes-stacked", label: loc("CI.Tabs.Presets"), count: clusterPresets.length },
      { id: "factions", icon: "fa-flag", label: loc("CI.Tabs.Factions"), count: factions.length }
    ];

    const topStripHtml = `
      <div class="ci-top-strip">
        <div class="ci-mode-switch" role="group" aria-label="${esc(loc("CI.Mode.SwitchAria"))}">
          <button type="button"
                  class="ci-mode-btn ${!isFactionMode ? "is-active" : ""}"
                  data-action="switch-mode"
                  data-mode="${INITIATIVE_MODES.CLUSTER}"
                  title="${esc(loc("CI.Tracker.ClusterModeTooltip"))}">
            <i class="fa-solid fa-people-group"></i>
            <span>${esc(loc("CI.Tracker.ClusterModeBtn"))}</span>
          </button>
          <button type="button"
                  class="ci-mode-btn ${isFactionMode ? "is-active" : ""}"
                  data-action="switch-mode"
                  data-mode="${INITIATIVE_MODES.FACTION}"
                  title="${esc(loc("CI.Tracker.FactionModeTooltip"))}">
            <i class="fa-solid fa-flag"></i>
            <span>${esc(loc("CI.Tracker.FactionModeBtn"))}</span>
          </button>
        </div>

        <nav class="ci-tab-nav" role="tablist">
          ${tabs.map((t) => {
            const active = this.activeTab === t.id;
            return `
              <button type="button"
                      role="tab"
                      class="ci-tab-btn ${active ? "is-active" : ""}"
                      data-action="switch-tab"
                      data-tab="${t.id}"
                      aria-selected="${active ? "true" : "false"}"
                      tabindex="${active ? "0" : "-1"}">
                <i class="fa-solid ${t.icon}"></i>
                <span>${esc(t.label)}</span>
                <span class="ci-tab-badge">${t.count}</span>
              </button>
            `;
          }).join("")}
        </nav>

        <div class="ci-toolbar-right">
          <span class="ci-version-pill" title="Cluster Initiative v${esc(MODULE_VERSION)}">v${esc(MODULE_VERSION)}</span>
          <span class="ci-scene-pill" title="${esc(loc("CI.UI.CurrentSceneTitle"))}">${esc(sceneName)}</span>
          <div class="ci-scale-ctrl" title="${esc(loc("CI.UI.BadgeScaleHint"))}">
            <button type="button"
                    class="ci-scale-step"
                    data-action="badge-scale-down"
                    title="${esc(loc("CI.UI.BadgeScaleDown"))}"
                    aria-label="${esc(loc("CI.UI.BadgeScaleDown"))}"
                    ${scaleAtMin ? "disabled" : ""}>
              <i class="fa-solid fa-minus"></i>
            </button>
            <i class="fa-solid fa-crown ci-scale-icon" aria-hidden="true"></i>
            <input type="range"
                   class="ci-scale-range"
                   min="0.6"
                   max="2.0"
                   step="0.1"
                   value="${esc(scaleFixed)}"
                   aria-label="${esc(loc("CI.UI.BadgeScaleLabel"))}" />
            <button type="button"
                    class="ci-scale-value ${scaleModified ? "is-modified" : ""}"
                    data-action="badge-scale-reset"
                    title="${esc(loc("CI.UI.BadgeScaleReset"))}">${esc(scaleFixed)}x</button>
            <button type="button"
                    class="ci-scale-step"
                    data-action="badge-scale-up"
                    title="${esc(loc("CI.UI.BadgeScaleUp"))}"
                    aria-label="${esc(loc("CI.UI.BadgeScaleUp"))}"
                    ${scaleAtMax ? "disabled" : ""}>
              <i class="fa-solid fa-plus"></i>
            </button>
          </div>
          ${this.activeTab !== "presets" ? `
            <button type="button" class="ci-btn ${this.showPool ? "is-toggled" : ""}" data-action="toggle-pool">
              <i class="fa-solid fa-table-columns"></i> ${esc(loc("CI.UI.TogglePool"))}
            </button>
          ` : ""}
        </div>
      </div>
    `;

    let subToolbarHtml = "";
    let mainPaneHtml = "";

    if (this.activeTab === "clusters") {
      subToolbarHtml = `
        <header class="ci-toolbar">
          <div class="ci-toolbar-left">
            <button type="button" class="ci-btn ci-btn-primary" data-action="create-cluster" ${!scene ? "disabled" : ""}>
              <i class="fa-solid fa-plus"></i> ${esc(loc("CI.UI.NewCluster"))}
            </button>
            <button type="button" class="ci-btn" data-action="create-from-selection" ${!scene ? "disabled" : ""}>
              <i class="fa-solid fa-object-group"></i> ${esc(loc("CI.UI.CreateFromSelection"))}
            </button>
            <button type="button" class="ci-btn" data-action="auto-group" ${!scene ? "disabled" : ""}>
              <i class="fa-solid fa-layer-group"></i> ${esc(loc("CI.UI.AutoGroupByName"))}
            </button>
            <button type="button" class="ci-btn" data-action="all-to-combat" ${!scene || clusters.length === 0 ? "disabled" : ""}>
              <i class="fa-solid fa-swords"></i> ${esc(loc("CI.UI.AddAllToCombat"))}
            </button>
            ${emptyCount > 0 ? `
              <button type="button" class="ci-btn ci-btn-danger-subtle" data-action="clean-empty">
                <i class="fa-solid fa-broom"></i> ${esc(loc("CI.UI.CleanEmpty"))} (${emptyCount})
              </button>
            ` : ""}
          </div>
        </header>
      `;

      mainPaneHtml = clusters.length === 0
        ? `
          <div class="ci-empty-state">
            <div class="ci-empty-icon"><i class="fa-solid fa-people-group"></i></div>
            <div class="ci-empty-title">${esc(loc("CI.UI.EmptyTitle"))}</div>
            <div class="ci-empty-desc">${esc(loc("CI.UI.EmptyDesc"))}</div>
            <div class="ci-empty-actions">
              <button type="button" class="ci-btn ci-btn-primary" data-action="create-cluster" ${!scene ? "disabled" : ""}>
                <i class="fa-solid fa-plus"></i> ${esc(loc("CI.UI.NewCluster"))}
              </button>
              <button type="button" class="ci-btn" data-action="create-from-selection" ${!scene ? "disabled" : ""}>
                <i class="fa-solid fa-object-group"></i> ${esc(loc("CI.UI.CreateFromSelection"))}
              </button>
            </div>
          </div>
        `
        : clusters.map((c) => this._renderClusterCard(c)).join("");
    } else if (this.activeTab === "presets") {
      subToolbarHtml = `
        <header class="ci-toolbar">
          <div class="ci-toolbar-left">
            <button type="button" class="ci-btn ci-btn-primary" data-action="create-preset">
              <i class="fa-solid fa-plus"></i> ${esc(loc("CI.Preset.NewPreset"))}
            </button>
            <button type="button" class="ci-btn" data-action="create-preset-from-selection" ${!scene ? "disabled" : ""}>
              <i class="fa-solid fa-object-group"></i> ${esc(loc("CI.Preset.FromSelection"))}
            </button>
          </div>
          <div class="ci-toolbar-right">
            <label class="ci-inline-select-label">
              <span>${esc(loc("CI.Preset.DeployBindFaction"))}</span>
              <select class="ci-preset-faction-select" data-preset-deploy-faction>
                <option value="">${esc(loc("CI.Preset.BindFactionNone"))}</option>
                ${factions.map((f) => `
                  <option value="${esc(f.id)}" ${this.deployFactionId === f.id ? "selected" : ""}>${esc(f.name)}</option>
                `).join("")}
              </select>
            </label>
          </div>
        </header>
      `;

      mainPaneHtml = clusterPresets.length === 0
        ? `
          <div class="ci-empty-state">
            <div class="ci-empty-icon"><i class="fa-solid fa-boxes-stacked"></i></div>
            <div class="ci-empty-title">${esc(loc("CI.Preset.EmptyTitle"))}</div>
            <div class="ci-empty-desc">${esc(loc("CI.Preset.EmptyDesc"))}</div>
            <div class="ci-empty-actions">
              <button type="button" class="ci-btn ci-btn-primary" data-action="create-preset">
                <i class="fa-solid fa-plus"></i> ${esc(loc("CI.Preset.NewPreset"))}
              </button>
            </div>
          </div>
        `
        : clusterPresets.map((p) => this._renderPresetCard(p, scene)).join("");
    } else {
      subToolbarHtml = `
        <header class="ci-toolbar">
          <div class="ci-toolbar-left">
            <button type="button" class="ci-btn ci-btn-primary" data-action="create-faction" ${!scene ? "disabled" : ""}>
              <i class="fa-solid fa-plus"></i> ${esc(loc("CI.Faction.NewFaction"))}
            </button>
            <button type="button" class="ci-btn" data-action="auto-group-factions" ${!scene ? "disabled" : ""}>
              <i class="fa-solid fa-wand-magic-sparkles"></i> ${esc(loc("CI.Faction.AutoGroupByDisp"))}
            </button>
            <button type="button" class="ci-btn" data-action="enter-all-factions-combat" ${!scene || factions.length === 0 ? "disabled" : ""}>
              <i class="fa-solid fa-swords"></i> ${esc(loc("CI.Faction.EnterAllCombat"))}
            </button>
          </div>
          <div class="ci-toolbar-right">
            <button type="button" class="ci-btn" data-action="save-all-faction-presets" ${factions.length === 0 ? "disabled" : ""}>
              <i class="fa-solid fa-bookmark"></i> ${esc(loc("CI.Faction.SaveAllPresets"))}
            </button>
            <button type="button" class="ci-btn" data-action="apply-faction-presets" ${!scene || factionPresets.length === 0 ? "disabled" : ""}>
              <i class="fa-solid fa-file-import"></i> ${esc(loc("CI.Faction.ApplyPresets"))} (${factionPresets.length})
            </button>
          </div>
        </header>
      `;

      const presetBarHtml = factionPresets.length > 0 ? `
        <div class="ci-faction-preset-bar">
          <span class="ci-faction-preset-title"><i class="fa-solid fa-bookmark"></i> ${esc(loc("CI.Faction.SavedPresets"))}</span>
          <div class="ci-faction-preset-list">
            ${factionPresets.map((fp) => `
              <span class="ci-faction-preset-chip" style="--ci-cluster-color:${esc(fp.color)};">
                <span class="ci-mini-dot" style="background:${esc(fp.color)};"></span>
                <span>${esc(fp.name)}</span>
                <em class="ci-disp-tag">${esc(this._dispositionLabel(fp.dispositionFilter))}</em>
                <button type="button"
                        class="ci-icon-btn ci-danger-btn"
                        data-action="delete-faction-preset"
                        data-faction-preset-id="${esc(fp.id)}"
                        title="${esc(loc("CI.Faction.DeletePreset"))}">
                  <i class="fa-solid fa-xmark"></i>
                </button>
              </span>
            `).join("")}
          </div>
        </div>
      ` : "";

      mainPaneHtml = `
        ${presetBarHtml}
        ${factions.length === 0
          ? `
            <div class="ci-empty-state">
              <div class="ci-empty-icon"><i class="fa-solid fa-flag"></i></div>
              <div class="ci-empty-title">${esc(loc("CI.Faction.EmptyTitle"))}</div>
              <div class="ci-empty-desc">${esc(loc("CI.Faction.EmptyDesc"))}</div>
              <div class="ci-empty-actions">
                <button type="button" class="ci-btn ci-btn-primary" data-action="auto-group-factions" ${!scene ? "disabled" : ""}>
                  <i class="fa-solid fa-wand-magic-sparkles"></i> ${esc(loc("CI.Faction.AutoGroupByDisp"))}
                </button>
                <button type="button" class="ci-btn" data-action="create-faction" ${!scene ? "disabled" : ""}>
                  <i class="fa-solid fa-plus"></i> ${esc(loc("CI.Faction.NewFaction"))}
                </button>
              </div>
            </div>
          `
          : factions.map((f) => this._renderFactionCard(f, unassignedClusters)).join("")}
      `;
    }

    const poolHtml = poolVisible ? `
      <aside class="ci-pool-drawer">
        <div class="ci-pool-header">
          <span class="ci-pool-title"><i class="fa-solid fa-users-viewfinder"></i> ${esc(loc(this.activeTab === "factions" ? "CI.Faction.PoolTitle" : "CI.UI.PoolTitle"))}</span>
          <span class="ci-pool-count">${poolTokens.length}</span>
        </div>
        <div class="ci-pool-controls">
          <input type="search" class="ci-pool-search" placeholder="${esc(loc("CI.UI.PoolSearch"))}" value="${esc(this.poolSearch)}" />
          <div class="ci-pool-filters">
            ${["all", "hostile", "neutral", "friendly"].map((f) => {
              const key = f === "all" ? "CI.UI.PoolFilterAll"
                : f === "hostile" ? "CI.UI.PoolFilterHostile"
                : f === "neutral" ? "CI.UI.PoolFilterNeutral"
                : "CI.UI.PoolFilterFriendly";
              return `<button type="button" class="ci-filter-chip ${this.poolFilter === f ? "is-active" : ""}" data-pool-filter="${f}">${esc(loc(key))}</button>`;
            }).join("")}
          </div>
        </div>
        <div class="ci-pool-list">
          ${poolTokens.length === 0
            ? `<div class="ci-pool-empty">${esc(loc("CI.UI.PoolEmpty"))}</div>`
            : poolTokens.map((t) => `
              <div class="ci-pool-item ${dispositionClass(t.disposition)} ${t.alive ? "" : "is-dead"}"
                   draggable="true"
                   data-drag-token-id="${esc(t.id)}"
                   data-action="focus-token"
                   data-token-id="${esc(t.id)}"
                   title="${esc(loc("CI.UI.PoolItemTooltip"))}">
                <img class="ci-avatar-sm" src="${esc(t.img)}" alt="" />
                <div class="ci-pool-item-meta">
                  <div class="ci-pool-item-name">${esc(t.name)}</div>
                  <div class="ci-pool-item-sub">
                    ${t.hpVal !== null ? `<span>HP ${t.hpVal}/${t.hpMax}</span>` : ""}
                    ${!t.alive ? `<span class="ci-dead-tag">${esc(loc("CI.UI.Dead"))}</span>` : ""}
                  </div>
                </div>
                <i class="fa-solid fa-grip-vertical ci-drag-grip"></i>
              </div>
            `).join("")}
        </div>
      </aside>
    ` : "";

    const wrapper = document.createElement("div");
    wrapper.className = "ci-shell";
    wrapper.innerHTML = `
      ${topStripHtml}
      ${subToolbarHtml}
      <div class="ci-workspace ${poolVisible ? "has-pool" : ""}" role="tabpanel" data-active-tab="${esc(this.activeTab)}">
        <section class="ci-cluster-list">
          ${mainPaneHtml}
        </section>
        ${poolHtml}
      </div>
    `;
    return wrapper;
  }

  _dispositionLabel(disp) {
    switch (disp) {
      case FACTION_DISPOSITIONS.FRIENDLY: return loc("CI.UI.PoolFilterFriendly");
      case FACTION_DISPOSITIONS.HOSTILE: return loc("CI.UI.PoolFilterHostile");
      case FACTION_DISPOSITIONS.NEUTRAL: return loc("CI.UI.PoolFilterNeutral");
      default: return loc("CI.Faction.DispManual");
    }
  }

  _renderColorPopover(pickerKey, currentColor, pickAction, dataAttr, entityId) {
    if (this.openColorPickerKey !== pickerKey) return "";
    return `
      <div class="ci-color-popover">
        ${CLUSTER_PALETTE.map((hex) => `
          <button type="button"
                  class="ci-color-swatch ${currentColor === hex ? "is-current" : ""}"
                  style="background:${hex};"
                  data-action="${pickAction}"
                  ${dataAttr}="${esc(entityId)}"
                  data-color="${hex}"
                  title="${hex}"></button>
        `).join("")}
      </div>
    `;
  }

  _renderClusterCard(c) {
    const isFocused = this.focusClusterId === c.id;
    const initBadge = c.leader?.inCombat
      ? `<span class="ci-init-pill is-active"><i class="fa-solid fa-bolt"></i> ${esc(loc("CI.UI.InCombat"))} ${c.leader.initiative ?? "—"}</span>`
      : `<span class="ci-init-pill">${esc(loc("CI.UI.NotInCombat"))}</span>`;

    const hasTotalHp = c.totalHpVal !== null && c.totalHpMax !== null;
    const hpStateCls = hasTotalHp ? hpStateClass(c.totalHpVal, c.totalHpPct) : "";
    const totalHpBadge = hasTotalHp
      ? `
        <span class="ci-total-hp-pill ${hpStateCls}"
              title="${esc(loc("CI.UI.TotalHpTooltip", { val: c.totalHpVal, max: c.totalHpMax, pct: c.totalHpPct }))}">
          <span class="ci-total-hp-label">
            <i class="fa-solid fa-heart-pulse"></i>
            <span>${esc(loc("CI.UI.TotalHpShort", { val: c.totalHpVal, max: c.totalHpMax }))}</span>
          </span>
          <span class="ci-total-hp-track">
            <span class="ci-total-hp-fill ${hpStateCls}" style="width:${c.totalHpPct}%"></span>
          </span>
        </span>
      `
      : "";

    const factionPill = c.ownerFaction
      ? `
        <button type="button"
                class="ci-owner-faction-pill"
                style="--ci-cluster-color:${esc(c.ownerFaction.color)};"
                data-action="jump-faction"
                data-faction-id="${esc(c.ownerFaction.id)}"
                title="${esc(loc("CI.Faction.JumpToFaction"))}">
          <i class="fa-solid fa-flag"></i> ${esc(c.ownerFaction.name)}
        </button>
      `
      : "";

    const colorPopover = this._renderColorPopover(
      `cluster:${c.id}`,
      c.color,
      "pick-color",
      "data-cluster-id",
      c.id
    );

    const leaderBody = c.leader
      ? `
        <div class="ci-leader-card ${c.leader.alive ? "" : "is-dead"}"
             draggable="true"
             data-drag-token-id="${esc(c.leader.id)}"
             data-source-cluster-id="${esc(c.id)}"
             data-source-role="leader">
          <div class="ci-leader-top">
            <img class="ci-avatar-lg"
                 src="${esc(c.leader.img)}"
                 alt=""
                 data-action="focus-token"
                 data-token-id="${esc(c.leader.id)}"
                 title="${esc(loc("CI.UI.FocusLeaderTooltip"))}" />
            <div class="ci-leader-info">
              <div class="ci-leader-name" data-action="focus-token" data-token-id="${esc(c.leader.id)}">
                ${esc(c.leader.name)}
              </div>
              ${c.leader.hpVal !== null ? `
                <div class="ci-hp-bar-wrap">
                  <div class="ci-hp-bar"><div class="ci-hp-fill" style="width:${c.leader.hpPct}%"></div></div>
                  <span class="ci-hp-text">${c.leader.hpVal}/${c.leader.hpMax}</span>
                </div>
              ` : ""}
              ${!c.leader.alive ? `<span class="ci-dead-tag">${esc(loc("CI.UI.Dead"))}</span>` : ""}
            </div>
            <button type="button"
                    class="ci-icon-btn ci-remove-btn"
                    data-action="remove-token"
                    data-cluster-id="${esc(c.id)}"
                    data-token-id="${esc(c.leader.id)}"
                    title="${esc(loc("CI.UI.RemoveMember"))}">
              <i class="fa-solid fa-xmark"></i>
            </button>
          </div>
          ${renderConditionPips(c.leader.conditions, 4)}
        </div>
      `
      : `
        <div class="ci-slot-empty ci-leader-empty">
          <i class="fa-solid fa-crown"></i>
          <span>${esc(loc("CI.UI.DropLeaderHint"))}</span>
        </div>
      `;

    const membersHtml = c.members.length > 0
      ? `
        <div class="ci-member-grid">
          ${c.members.map((m) => `
            <div class="ci-member-chip ${dispositionClass(m.disposition)} ${m.alive ? "" : "is-dead"}"
                 draggable="true"
                 data-drag-token-id="${esc(m.id)}"
                 data-source-cluster-id="${esc(c.id)}"
                 data-source-role="member">
              <img class="ci-avatar-sm"
                   src="${esc(m.img)}"
                   alt=""
                   data-action="focus-token"
                   data-token-id="${esc(m.id)}"
                   title="${esc(loc("CI.UI.FocusSubTooltip"))}" />
              <div class="ci-member-meta">
                <div class="ci-member-name" data-action="focus-token" data-token-id="${esc(m.id)}">${esc(m.name)}</div>
                ${m.hpVal !== null ? `
                  <div class="ci-hp-bar-wrap is-mini">
                    <div class="ci-hp-bar"><div class="ci-hp-fill" style="width:${m.hpPct}%"></div></div>
                    <span class="ci-hp-text">${m.hpVal}/${m.hpMax}</span>
                  </div>
                ` : ""}
                ${renderConditionPips(m.conditions, 2)}
              </div>
              <div class="ci-member-actions">
                <button type="button"
                        class="ci-icon-btn ci-promote-btn"
                        data-action="promote-member"
                        data-cluster-id="${esc(c.id)}"
                        data-token-id="${esc(m.id)}"
                        title="${esc(loc("CI.UI.PromoteLeader"))}">
                  <i class="fa-solid fa-crown"></i>
                </button>
                <button type="button"
                        class="ci-icon-btn ci-remove-btn"
                        data-action="remove-token"
                        data-cluster-id="${esc(c.id)}"
                        data-token-id="${esc(m.id)}"
                        title="${esc(loc("CI.UI.RemoveMember"))}">
                  <i class="fa-solid fa-xmark"></i>
                </button>
              </div>
            </div>
          `).join("")}
        </div>
      `
      : `
        <div class="ci-slot-empty ci-sub-empty">
          <i class="fa-solid fa-users"></i>
          <span>${esc(loc("CI.UI.DropSubordinateHint"))}</span>
        </div>
      `;

    const strideMode = c.waypointStrideMode || WAYPOINT_STRIDE_MODES.ONE;
    const wpCoords = c.waypoint
      ? `(${Math.round(c.waypoint.x)}, ${Math.round(c.waypoint.y)})`
      : "";
    const waypointBarHtml = `
      <div class="ci-waypoint-bar ${c.waypoint ? "has-waypoint" : ""}">
        <div class="ci-waypoint-status">
          <i class="fa-solid fa-bullseye"></i>
          <span class="ci-waypoint-label">${esc(loc("CI.UI.WaypointLabel"))}</span>
          ${c.waypoint
            ? `<span class="ci-waypoint-coords">${esc(wpCoords)}</span>`
            : `<span class="ci-waypoint-unset">${esc(loc("CI.UI.WaypointUnset"))}</span>`}
        </div>
        <div class="ci-waypoint-controls">
          <button type="button"
                  class="ci-micro-btn"
                  data-action="set-waypoint"
                  data-cluster-id="${esc(c.id)}"
                  title="${esc(loc("CI.UI.SetWaypointHint"))}">
            <i class="fa-solid fa-crosshairs"></i> ${esc(loc("CI.UI.SetWaypoint"))}
          </button>
          <button type="button"
                  class="ci-micro-btn ci-micro-btn--accent"
                  data-action="advance-waypoint"
                  data-cluster-id="${esc(c.id)}"
                  ${!c.waypoint ? "disabled" : ""}
                  title="${esc(loc("CI.UI.AdvanceClusterWaypoint"))}">
            <i class="fa-solid fa-location-arrow"></i> ${esc(loc("CI.UI.WaypointAdvanceShort"))}
          </button>
          <select class="ci-stride-select"
                  data-waypoint-stride
                  data-cluster-id="${esc(c.id)}"
                  aria-label="${esc(loc("CI.UI.StrideModeLabel"))}">
            <option value="${WAYPOINT_STRIDE_MODES.ONE}" ${strideMode === WAYPOINT_STRIDE_MODES.ONE ? "selected" : ""}>${esc(loc("CI.UI.StrideOne"))}</option>
            <option value="${WAYPOINT_STRIDE_MODES.TWO}" ${strideMode === WAYPOINT_STRIDE_MODES.TWO ? "selected" : ""}>${esc(loc("CI.UI.StrideTwo"))}</option>
            <option value="${WAYPOINT_STRIDE_MODES.THREE}" ${strideMode === WAYPOINT_STRIDE_MODES.THREE ? "selected" : ""}>${esc(loc("CI.UI.StrideThree"))}</option>
            <option value="${WAYPOINT_STRIDE_MODES.FULL}" ${strideMode === WAYPOINT_STRIDE_MODES.FULL ? "selected" : ""}>${esc(loc("CI.UI.StrideFull"))}</option>
          </select>
          <label class="ci-toggle-opt" title="${esc(loc("CI.UI.OptAutoAdvanceHint"))}">
            <input type="checkbox" data-opt-toggle="autoAdvanceOnTurnStart" data-cluster-id="${esc(c.id)}" ${c.autoAdvanceOnTurnStart ? "checked" : ""} />
            <span>${esc(loc("CI.UI.OptAutoAdvance"))}</span>
          </label>
          ${c.waypoint ? `
            <button type="button"
                    class="ci-icon-btn ci-danger-btn"
                    data-action="clear-waypoint"
                    data-cluster-id="${esc(c.id)}"
                    title="${esc(loc("CI.UI.ClearWaypoint"))}">
              <i class="fa-solid fa-xmark"></i>
            </button>
          ` : ""}
        </div>
      </div>
    `;

    const fallenHtml = c.fallen.length > 0
      ? `
        <div class="ci-fallen-bar">
          <span class="ci-fallen-label"><i class="fa-solid fa-skull"></i> ${esc(loc("CI.UI.FallenHeader"))} (${c.fallen.length})</span>
          <div class="ci-fallen-list">
            ${c.fallen.map((f) => `
              <span class="ci-fallen-chip">
                <img src="${esc(f.img)}" alt="" />
                <span>${esc(f.name)}</span>
                <button type="button"
                        class="ci-icon-btn"
                        data-action="restore-fallen"
                        data-cluster-id="${esc(c.id)}"
                        data-token-id="${esc(f.id)}"
                        title="${esc(loc("CI.UI.RestoreFallen"))}">
                  <i class="fa-solid fa-rotate-left"></i>
                </button>
              </span>
            `).join("")}
          </div>
          <button type="button"
                  class="ci-link-btn"
                  data-action="clear-fallen"
                  data-cluster-id="${esc(c.id)}">
            ${esc(loc("CI.UI.ClearFallen"))}
          </button>
        </div>
      `
      : "";

    return `
      <article class="ci-cluster-card ${isFocused ? "is-focused" : ""} ${c.collapsed ? "is-collapsed" : ""}"
               style="--ci-cluster-color:${esc(c.color)};"
               data-cluster-card-id="${esc(c.id)}">
        <div class="ci-card-header">
          <div class="ci-card-identity">
            <div class="ci-color-anchor">
              <button type="button"
                      class="ci-color-dot"
                      style="background:${esc(c.color)};"
                      data-action="toggle-color-picker"
                      data-picker-key="cluster:${esc(c.id)}"
                      title="${esc(loc("CI.UI.SwitchColorTooltip"))}"></button>
              ${colorPopover}
            </div>
            <input type="text"
                   class="ci-cluster-name-input"
                   value="${esc(c.name)}"
                   data-cluster-id="${esc(c.id)}"
                   aria-label="${esc(loc("CI.UI.ClusterNameAria"))}" />
            <span class="ci-count-pill">${esc(loc("CI.UI.AliveCount", { alive: c.aliveCount, total: c.totalCount }))}</span>
            ${totalHpBadge}
            ${initBadge}
            ${factionPill}
          </div>
          <div class="ci-card-actions">
            <button type="button" class="ci-icon-btn" data-action="save-cluster-preset" data-cluster-id="${esc(c.id)}" title="${esc(loc("CI.UI.SaveAsPreset"))}">
              <i class="fa-solid fa-bookmark"></i>
            </button>
            <button type="button" class="ci-icon-btn" data-action="select-cluster" data-cluster-id="${esc(c.id)}" title="${esc(loc("CI.UI.SelectClusterTokens"))}">
              <i class="fa-solid fa-crosshairs"></i>
            </button>
            <button type="button" class="ci-icon-btn" data-action="enter-combat" data-cluster-id="${esc(c.id)}" title="${esc(loc("CI.UI.EnterCombat"))}">
              <i class="fa-solid fa-swords"></i>
            </button>
            <button type="button" class="ci-icon-btn" data-action="random-leader" data-cluster-id="${esc(c.id)}" title="${esc(loc("CI.UI.RandomLeader"))}">
              <i class="fa-solid fa-shuffle"></i>
            </button>
            <button type="button" class="ci-icon-btn" data-action="toggle-collapse" data-cluster-id="${esc(c.id)}" title="${esc(loc("CI.UI.CollapseCluster"))}">
              <i class="fa-solid ${c.collapsed ? "fa-chevron-down" : "fa-chevron-up"}"></i>
            </button>
            <button type="button" class="ci-icon-btn ci-danger-btn" data-action="delete-cluster" data-cluster-id="${esc(c.id)}" title="${esc(loc("CI.UI.DeleteCluster"))}">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </div>

        ${c.collapsed ? "" : `
          <div class="ci-card-deck">
            <div class="ci-zone ci-leader-zone"
                 data-cluster-dropzone="leader"
                 data-cluster-id="${esc(c.id)}">
              <div class="ci-zone-header">
                <span class="ci-zone-title"><i class="fa-solid fa-crown"></i> ${esc(loc("CI.UI.LeaderSlot"))}</span>
                <button type="button"
                        class="ci-micro-btn"
                        data-action="assign-selected-leader"
                        data-cluster-id="${esc(c.id)}"
                        title="${esc(loc("CI.UI.UseSelectedAsLeader"))}">
                  ${esc(loc("CI.UI.AddSelectedShort"))}
                </button>
              </div>
              <div class="ci-zone-body">
                ${leaderBody}
              </div>
              <div class="ci-drop-banner">${esc(loc("CI.UI.DropOverlayLeader", { name: c.name }))}</div>
            </div>

            <div class="ci-zone ci-sub-zone"
                 data-cluster-dropzone="member"
                 data-cluster-id="${esc(c.id)}">
              <div class="ci-zone-header">
                <span class="ci-zone-title"><i class="fa-solid fa-users"></i> ${esc(loc("CI.UI.SubordinatesSlot"))} (${c.members.length})</span>
                <button type="button"
                        class="ci-micro-btn"
                        data-action="assign-selected-subs"
                        data-cluster-id="${esc(c.id)}"
                        title="${esc(loc("CI.UI.AddSelectedAsSub"))}">
                  ${esc(loc("CI.UI.AddSelectedSubsShort"))}
                </button>
              </div>
              <div class="ci-zone-body">
                ${membersHtml}
              </div>
              <div class="ci-drop-banner">${esc(loc("CI.UI.DropOverlaySub", { name: c.name }))}</div>
            </div>
          </div>

          ${waypointBarHtml}

          <div class="ci-card-footer">
            <label class="ci-toggle-opt">
              <input type="checkbox" data-opt-toggle="autoSuccession" data-cluster-id="${esc(c.id)}" ${c.autoSuccession ? "checked" : ""} />
              <span>${esc(loc("CI.UI.OptAutoSuccession"))}</span>
            </label>
            <label class="ci-toggle-opt">
              <input type="checkbox" data-opt-toggle="syncEndTurn" data-cluster-id="${esc(c.id)}" ${c.syncEndTurn ? "checked" : ""} />
              <span>${esc(loc("CI.UI.OptSyncEndTurn"))}</span>
            </label>
            <label class="ci-toggle-opt">
              <input type="checkbox" data-opt-toggle="syncStartTurn" data-cluster-id="${esc(c.id)}" ${c.syncStartTurn ? "checked" : ""} />
              <span>${esc(loc("CI.UI.OptSyncStartTurn"))}</span>
            </label>
            <label class="ci-toggle-opt" title="${esc(loc("CI.UI.OptOverflowDamageHint"))}">
              <input type="checkbox" data-opt-toggle="overflowDamage" data-cluster-id="${esc(c.id)}" ${c.overflowDamage !== false ? "checked" : ""} />
              <span>${esc(loc("CI.UI.OptOverflowDamage"))}</span>
            </label>
          </div>
          ${fallenHtml}
        `}
      </article>
    `;
  }

  _renderPresetCard(preset, scene) {
    const subTotal = (preset.subordinates || []).reduce((acc, s) => acc + (Number(s.count) || 0), 0);
    const totalUnits = (preset.leaderActorUuid ? 1 : 0) + subTotal;
    const colorPopover = this._renderColorPopover(
      `preset:${preset.id}`,
      preset.color,
      "pick-preset-color",
      "data-preset-id",
      preset.id
    );
    const formations = [
      { id: FORMATION_TYPES.COMPACT, icon: "fa-table-cells", label: loc("CI.Preset.FormCompact") },
      { id: FORMATION_TYPES.LINE, icon: "fa-grip-lines", label: loc("CI.Preset.FormLine") },
      { id: FORMATION_TYPES.WEDGE, icon: "fa-caret-up", label: loc("CI.Preset.FormWedge") }
    ];
    const strideMode = preset.waypointStrideMode || WAYPOINT_STRIDE_MODES.ONE;

    const leaderSlotHtml = preset.leaderActorUuid
      ? `
        <div class="ci-preset-actor-row">
          <img class="ci-avatar-sm" src="${esc(preset.leaderImg || "icons/svg/mystery-man.svg")}" alt="" />
          <div class="ci-preset-actor-meta">
            <div class="ci-preset-actor-name">${esc(preset.leaderName || preset.leaderActorUuid)}</div>
          </div>
          <button type="button"
                  class="ci-icon-btn ci-danger-btn"
                  data-action="preset-clear-leader"
                  data-preset-id="${esc(preset.id)}"
                  title="${esc(loc("CI.UI.RemoveMember"))}">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
      `
      : `
        <div class="ci-slot-empty ci-leader-empty">
          <i class="fa-solid fa-crown"></i>
          <span>${esc(loc("CI.Preset.DropLeaderHint"))}</span>
        </div>
      `;

    const subsHtml = (preset.subordinates || []).length > 0
      ? `
        <div class="ci-preset-sub-list">
          ${preset.subordinates.map((sub) => `
            <div class="ci-preset-actor-row">
              <img class="ci-avatar-sm" src="${esc(sub.img || "icons/svg/mystery-man.svg")}" alt="" />
              <div class="ci-preset-actor-meta">
                <div class="ci-preset-actor-name">${esc(sub.name || sub.actorUuid)}</div>
              </div>
              <div class="ci-stepper">
                <button type="button"
                        class="ci-stepper-btn"
                        data-action="preset-sub-dec"
                        data-preset-id="${esc(preset.id)}"
                        data-actor-uuid="${esc(sub.actorUuid)}"
                        aria-label="${esc(loc("CI.Preset.DecreaseCount"))}">
                  <i class="fa-solid fa-minus"></i>
                </button>
                <span class="ci-stepper-val">${sub.count}</span>
                <button type="button"
                        class="ci-stepper-btn"
                        data-action="preset-sub-inc"
                        data-preset-id="${esc(preset.id)}"
                        data-actor-uuid="${esc(sub.actorUuid)}"
                        aria-label="${esc(loc("CI.Preset.IncreaseCount"))}">
                  <i class="fa-solid fa-plus"></i>
                </button>
              </div>
              <button type="button"
                      class="ci-icon-btn ci-danger-btn"
                      data-action="preset-sub-remove"
                      data-preset-id="${esc(preset.id)}"
                      data-actor-uuid="${esc(sub.actorUuid)}"
                      title="${esc(loc("CI.UI.RemoveMember"))}">
                <i class="fa-solid fa-xmark"></i>
              </button>
            </div>
          `).join("")}
        </div>
      `
      : `
        <div class="ci-slot-empty ci-sub-empty">
          <i class="fa-solid fa-users"></i>
          <span>${esc(loc("CI.Preset.DropSubHint"))}</span>
        </div>
      `;

    return `
      <article class="ci-cluster-card ci-preset-card"
               style="--ci-cluster-color:${esc(preset.color)};"
               data-preset-card-id="${esc(preset.id)}">
        <div class="ci-card-header">
          <div class="ci-card-identity">
            <div class="ci-color-anchor">
              <button type="button"
                      class="ci-color-dot"
                      style="background:${esc(preset.color)};"
                      data-action="toggle-color-picker"
                      data-picker-key="preset:${esc(preset.id)}"
                      title="${esc(loc("CI.UI.SwitchColorTooltip"))}"></button>
              ${colorPopover}
            </div>
            <input type="text"
                   class="ci-cluster-name-input ci-preset-name-input"
                   value="${esc(preset.name)}"
                   data-preset-id="${esc(preset.id)}"
                   aria-label="${esc(loc("CI.Preset.NameAria"))}" />
            <span class="ci-count-pill">${esc(loc("CI.Preset.UnitCount", { count: totalUnits }))}</span>
          </div>
          <div class="ci-card-actions">
            <div class="ci-formation-group" role="group" aria-label="${esc(loc("CI.Preset.FormationLabel"))}">
              ${formations.map((f) => `
                <button type="button"
                        class="ci-formation-btn ${preset.formation === f.id ? "is-active" : ""}"
                        data-action="preset-formation"
                        data-preset-id="${esc(preset.id)}"
                        data-formation="${f.id}"
                        title="${esc(f.label)}">
                  <i class="fa-solid ${f.icon}"></i>
                  <span>${esc(f.label)}</span>
                </button>
              `).join("")}
            </div>
            <button type="button"
                    class="ci-btn ci-btn-primary ci-btn-compact"
                    data-action="place-preset"
                    data-preset-id="${esc(preset.id)}"
                    ${!scene || totalUnits === 0 ? "disabled" : ""}>
              <i class="fa-solid fa-location-crosshairs"></i> ${esc(loc("CI.Preset.PlaceOnCanvas"))}
            </button>
            <button type="button"
                    class="ci-icon-btn ci-danger-btn"
                    data-action="delete-preset"
                    data-preset-id="${esc(preset.id)}"
                    title="${esc(loc("CI.Preset.DeletePreset"))}">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </div>

        <div class="ci-card-deck ci-preset-deck">
          <div class="ci-zone ci-leader-zone"
               data-preset-dropzone="leader"
               data-preset-id="${esc(preset.id)}">
            <div class="ci-zone-header">
              <span class="ci-zone-title"><i class="fa-solid fa-crown"></i> ${esc(loc("CI.UI.LeaderSlot"))}</span>
              <button type="button"
                      class="ci-micro-btn"
                      data-action="preset-leader-from-selected"
                      data-preset-id="${esc(preset.id)}">
                ${esc(loc("CI.Preset.UseSelectedActor"))}
              </button>
            </div>
            <div class="ci-zone-body">${leaderSlotHtml}</div>
          </div>

          <div class="ci-zone ci-sub-zone"
               data-preset-dropzone="subordinate"
               data-preset-id="${esc(preset.id)}">
            <div class="ci-zone-header">
              <span class="ci-zone-title"><i class="fa-solid fa-users"></i> ${esc(loc("CI.UI.SubordinatesSlot"))} (${subTotal})</span>
              <button type="button"
                      class="ci-micro-btn"
                      data-action="preset-sub-from-selected"
                      data-preset-id="${esc(preset.id)}">
                ${esc(loc("CI.Preset.AddSelectedActor"))}
              </button>
            </div>
            <div class="ci-zone-body">${subsHtml}</div>
          </div>
        </div>

        <div class="ci-card-footer">
          <label class="ci-toggle-opt">
            <input type="checkbox" data-preset-toggle="autoSuccession" data-preset-id="${esc(preset.id)}" ${preset.autoSuccession !== false ? "checked" : ""} />
            <span>${esc(loc("CI.UI.OptAutoSuccession"))}</span>
          </label>
          <label class="ci-toggle-opt">
            <input type="checkbox" data-preset-toggle="syncEndTurn" data-preset-id="${esc(preset.id)}" ${preset.syncEndTurn !== false ? "checked" : ""} />
            <span>${esc(loc("CI.UI.OptSyncEndTurn"))}</span>
          </label>
          <label class="ci-toggle-opt">
            <input type="checkbox" data-preset-toggle="syncStartTurn" data-preset-id="${esc(preset.id)}" ${preset.syncStartTurn !== false ? "checked" : ""} />
            <span>${esc(loc("CI.UI.OptSyncStartTurn"))}</span>
          </label>
          <label class="ci-toggle-opt">
            <input type="checkbox" data-preset-toggle="overflowDamage" data-preset-id="${esc(preset.id)}" ${preset.overflowDamage !== false ? "checked" : ""} />
            <span>${esc(loc("CI.UI.OptOverflowDamage"))}</span>
          </label>
          <label class="ci-toggle-opt">
            <input type="checkbox" data-preset-toggle="autoAdvanceOnTurnStart" data-preset-id="${esc(preset.id)}" ${preset.autoAdvanceOnTurnStart ? "checked" : ""} />
            <span>${esc(loc("CI.UI.OptAutoAdvance"))}</span>
          </label>
          <select class="ci-stride-select"
                  data-preset-stride
                  data-preset-id="${esc(preset.id)}"
                  aria-label="${esc(loc("CI.UI.StrideModeLabel"))}">
            <option value="${WAYPOINT_STRIDE_MODES.ONE}" ${strideMode === WAYPOINT_STRIDE_MODES.ONE ? "selected" : ""}>${esc(loc("CI.UI.StrideOne"))}</option>
            <option value="${WAYPOINT_STRIDE_MODES.TWO}" ${strideMode === WAYPOINT_STRIDE_MODES.TWO ? "selected" : ""}>${esc(loc("CI.UI.StrideTwo"))}</option>
            <option value="${WAYPOINT_STRIDE_MODES.THREE}" ${strideMode === WAYPOINT_STRIDE_MODES.THREE ? "selected" : ""}>${esc(loc("CI.UI.StrideThree"))}</option>
            <option value="${WAYPOINT_STRIDE_MODES.FULL}" ${strideMode === WAYPOINT_STRIDE_MODES.FULL ? "selected" : ""}>${esc(loc("CI.UI.StrideFull"))}</option>
          </select>
        </div>
      </article>
    `;
  }

  _renderFactionCard(f, unassignedClusters) {
    const isFocused = this.focusFactionId === f.id;
    const colorPopover = this._renderColorPopover(
      `faction:${f.id}`,
      f.color,
      "pick-faction-color",
      "data-faction-id",
      f.id
    );

    const hasTotalHp = f.totalHpVal !== null && f.totalHpMax !== null;
    const hpStateCls = hasTotalHp ? hpStateClass(f.totalHpVal, f.totalHpPct) : "";
    const totalHpBadge = hasTotalHp
      ? `
        <span class="ci-total-hp-pill ${hpStateCls}"
              title="${esc(loc("CI.Faction.TotalHpTooltip", { val: f.totalHpVal, max: f.totalHpMax, pct: f.totalHpPct }))}">
          <span class="ci-total-hp-label">
            <i class="fa-solid fa-heart-pulse"></i>
            <span>${esc(loc("CI.UI.TotalHpShort", { val: f.totalHpVal, max: f.totalHpMax }))}</span>
          </span>
          <span class="ci-total-hp-track">
            <span class="ci-total-hp-fill ${hpStateCls}" style="width:${f.totalHpPct}%"></span>
          </span>
        </span>
      `
      : "";

    const initBadge = f.repSnap?.inCombat
      ? `<span class="ci-init-pill is-active"><i class="fa-solid fa-bolt"></i> ${esc(loc("CI.UI.InCombat"))} ${f.repSnap.initiative ?? "—"}</span>`
      : `<span class="ci-init-pill">${esc(loc("CI.UI.NotInCombat"))}</span>`;

    const repOptions = f.memberSnaps.map((m) => `
      <option value="${esc(m.id)}" ${f.representativeTokenId === m.id ? "selected" : ""}>
        ${esc(m.name)}${!m.alive ? ` (${esc(loc("CI.UI.Dead"))})` : ""}
      </option>
    `).join("");

    const ownedClustersHtml = f.ownedClusters.length > 0
      ? `
        <div class="ci-faction-chip-list">
          ${f.ownedClusters.map((c) => `
            <span class="ci-faction-cluster-chip" style="--ci-cluster-color:${esc(c.color)};">
              <span class="ci-mini-dot" style="background:${esc(c.color)};"></span>
              <span class="ci-faction-chip-name" data-action="jump-cluster" data-cluster-id="${esc(c.id)}">${esc(c.name)}</span>
              <em>${c.aliveCount}/${c.totalCount}</em>
              ${c.waypoint ? `<i class="fa-solid fa-bullseye ci-wp-dot" title="${esc(loc("CI.UI.WaypointLabel"))}"></i>` : ""}
              <button type="button"
                      class="ci-icon-btn ci-danger-btn"
                      data-action="faction-remove-cluster"
                      data-faction-id="${esc(f.id)}"
                      data-cluster-id="${esc(c.id)}"
                      title="${esc(loc("CI.UI.RemoveMember"))}">
                <i class="fa-solid fa-xmark"></i>
              </button>
            </span>
          `).join("")}
        </div>
      `
      : `<div class="ci-slot-empty">${esc(loc("CI.Faction.NoClusters"))}</div>`;

    const looseTokensHtml = f.looseTokens.length > 0
      ? `
        <div class="ci-member-grid">
          ${f.looseTokens.map((t) => `
            <div class="ci-member-chip ${dispositionClass(t.disposition)} ${t.alive ? "" : "is-dead"}">
              <img class="ci-avatar-sm"
                   src="${esc(t.img)}"
                   alt=""
                   data-action="focus-token"
                   data-token-id="${esc(t.id)}" />
              <div class="ci-member-meta">
                <div class="ci-member-name" data-action="focus-token" data-token-id="${esc(t.id)}">${esc(t.name)}</div>
                ${t.hpVal !== null ? `
                  <div class="ci-hp-bar-wrap is-mini">
                    <div class="ci-hp-bar"><div class="ci-hp-fill" style="width:${t.hpPct}%"></div></div>
                    <span class="ci-hp-text">${t.hpVal}/${t.hpMax}</span>
                  </div>
                ` : ""}
              </div>
              <button type="button"
                      class="ci-icon-btn ci-danger-btn"
                      data-action="faction-remove-token"
                      data-faction-id="${esc(f.id)}"
                      data-token-id="${esc(t.id)}"
                      title="${esc(loc("CI.UI.RemoveMember"))}">
                <i class="fa-solid fa-xmark"></i>
              </button>
            </div>
          `).join("")}
        </div>
      `
      : `<div class="ci-slot-empty">${esc(loc("CI.Faction.DropLooseHint"))}</div>`;

    return `
      <article class="ci-cluster-card ci-faction-card ${isFocused ? "is-focused" : ""} ${f.enabled === false ? "is-disabled" : ""} ${f.collapsed ? "is-collapsed" : ""}"
               style="--ci-cluster-color:${esc(f.color)};"
               data-faction-card-id="${esc(f.id)}">
        <div class="ci-card-header">
          <div class="ci-card-identity">
            <input type="checkbox"
                   class="ci-faction-enable-cb"
                   data-faction-toggle="enabled"
                   data-faction-id="${esc(f.id)}"
                   ${f.enabled !== false ? "checked" : ""}
                   title="${esc(loc("CI.Faction.EnabledToggle"))}" />
            <div class="ci-color-anchor">
              <button type="button"
                      class="ci-color-dot"
                      style="background:${esc(f.color)};"
                      data-action="toggle-color-picker"
                      data-picker-key="faction:${esc(f.id)}"
                      title="${esc(loc("CI.UI.SwitchColorTooltip"))}"></button>
              ${colorPopover}
            </div>
            <input type="text"
                   class="ci-cluster-name-input ci-faction-name-input"
                   value="${esc(f.name)}"
                   data-faction-id="${esc(f.id)}"
                   aria-label="${esc(loc("CI.Faction.NameAria"))}" />
            <span class="ci-count-pill">${esc(loc("CI.UI.AliveCount", { alive: f.aliveCount, total: f.totalCount }))}</span>
            ${totalHpBadge}
            ${initBadge}
          </div>
          <div class="ci-card-actions">
            <button type="button"
                    class="ci-micro-btn ci-micro-btn--accent"
                    data-action="advance-faction-waypoints"
                    data-faction-id="${esc(f.id)}"
                    ${!f.hasWaypoints ? "disabled" : ""}
                    title="${esc(loc("CI.UI.AdvanceFactionWaypoints"))}">
              <i class="fa-solid fa-location-arrow"></i> ${esc(loc("CI.Faction.AdvanceAllBtn"))}
            </button>
            <button type="button" class="ci-icon-btn" data-action="select-faction" data-faction-id="${esc(f.id)}" title="${esc(loc("CI.Faction.SelectUnits"))}">
              <i class="fa-solid fa-crosshairs"></i>
            </button>
            <button type="button" class="ci-icon-btn" data-action="enter-faction-combat" data-faction-id="${esc(f.id)}" title="${esc(loc("CI.Faction.EnterCombat"))}">
              <i class="fa-solid fa-swords"></i>
            </button>
            <button type="button" class="ci-icon-btn" data-action="save-single-faction-preset" data-faction-id="${esc(f.id)}" title="${esc(loc("CI.Faction.SavePreset"))}">
              <i class="fa-solid fa-bookmark"></i>
            </button>
            <button type="button" class="ci-icon-btn" data-action="toggle-faction-collapse" data-faction-id="${esc(f.id)}" title="${esc(loc("CI.UI.CollapseCluster"))}">
              <i class="fa-solid ${f.collapsed ? "fa-chevron-down" : "fa-chevron-up"}"></i>
            </button>
            <button type="button" class="ci-icon-btn ci-danger-btn" data-action="delete-faction" data-faction-id="${esc(f.id)}" title="${esc(loc("CI.Faction.DeleteFaction"))}">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </div>

        ${f.collapsed ? "" : `
          <div class="ci-faction-rep-row">
            <span class="ci-zone-title"><i class="fa-solid fa-flag"></i> ${esc(loc("CI.Faction.Representative"))}</span>
            ${f.repSnap ? `
              <img class="ci-avatar-sm" src="${esc(f.repSnap.img)}" alt="" data-action="focus-token" data-token-id="${esc(f.repSnap.id)}" />
            ` : ""}
            <select class="ci-faction-rep-select" data-faction-rep data-faction-id="${esc(f.id)}" ${f.memberSnaps.length === 0 ? "disabled" : ""}>
              <option value="">${esc(loc("CI.Faction.AutoRepOption"))}</option>
              ${repOptions}
            </select>
            <button type="button"
                    class="ci-micro-btn"
                    data-action="auto-pick-faction-rep"
                    data-faction-id="${esc(f.id)}"
                    ${f.memberSnaps.length === 0 ? "disabled" : ""}>
              <i class="fa-solid fa-shuffle"></i> ${esc(loc("CI.Faction.AutoPickRep"))}
            </button>
          </div>

          <div class="ci-card-deck">
            <div class="ci-zone ci-faction-clusters-zone">
              <div class="ci-zone-header">
                <span class="ci-zone-title"><i class="fa-solid fa-people-group"></i> ${esc(loc("CI.Faction.OwnedClusters"))} (${f.ownedClusters.length})</span>
                ${unassignedClusters.length > 0 ? `
                  <div class="ci-inline-add-group">
                    <select class="ci-faction-add-cluster-select" data-faction-add-cluster-select="${esc(f.id)}">
                      ${unassignedClusters.map((uc) => `<option value="${esc(uc.id)}">${esc(uc.name)}</option>`).join("")}
                    </select>
                    <button type="button"
                            class="ci-micro-btn"
                            data-action="faction-add-cluster"
                            data-faction-id="${esc(f.id)}">
                      ${esc(loc("CI.Faction.AddClusterShort"))}
                    </button>
                  </div>
                ` : ""}
              </div>
              <div class="ci-zone-body">${ownedClustersHtml}</div>
            </div>

            <div class="ci-zone ci-sub-zone"
                 data-faction-dropzone="token"
                 data-faction-id="${esc(f.id)}">
              <div class="ci-zone-header">
                <span class="ci-zone-title"><i class="fa-solid fa-user-shield"></i> ${esc(loc("CI.Faction.LooseTokens"))} (${f.looseTokens.length})</span>
                <button type="button"
                        class="ci-micro-btn"
                        data-action="faction-add-selected-tokens"
                        data-faction-id="${esc(f.id)}">
                  ${esc(loc("CI.UI.AddSelectedSubsShort"))}
                </button>
              </div>
              <div class="ci-zone-body">${looseTokensHtml}</div>
              <div class="ci-drop-banner">${esc(loc("CI.Faction.DropOverlayToken", { name: f.name }))}</div>
            </div>
          </div>

          <div class="ci-card-footer">
            <label class="ci-toggle-opt">
              <input type="checkbox" data-faction-toggle="autoSuccession" data-faction-id="${esc(f.id)}" ${f.autoSuccession !== false ? "checked" : ""} />
              <span>${esc(loc("CI.Faction.OptAutoSuccession"))}</span>
            </label>
            <label class="ci-toggle-opt">
              <input type="checkbox" data-faction-toggle="syncEndTurn" data-faction-id="${esc(f.id)}" ${f.syncEndTurn !== false ? "checked" : ""} />
              <span>${esc(loc("CI.UI.OptSyncEndTurn"))}</span>
            </label>
            <label class="ci-toggle-opt">
              <input type="checkbox" data-faction-toggle="syncStartTurn" data-faction-id="${esc(f.id)}" ${f.syncStartTurn !== false ? "checked" : ""} />
              <span>${esc(loc("CI.UI.OptSyncStartTurn"))}</span>
            </label>
            <label class="ci-toggle-opt" title="${esc(loc("CI.Faction.OptAllowClusterOverflowHint"))}">
              <input type="checkbox" data-faction-toggle="allowClusterOverflow" data-faction-id="${esc(f.id)}" ${f.allowClusterOverflow === true ? "checked" : ""} />
              <span>${esc(loc("CI.Faction.OptAllowClusterOverflow"))}</span>
            </label>
            ${f.allowClusterOverflow === true ? "" : `
              <span class="ci-faction-isolated-pill" title="${esc(loc("CI.Faction.OptAllowClusterOverflowHint"))}">
                <i class="fa-solid fa-shield-halved"></i>${esc(loc("CI.Faction.DamageIsolatedTag"))}
              </span>
            `}
            <label class="ci-inline-select-label">
              <span>${esc(loc("CI.Faction.DispRuleLabel"))}</span>
              <select class="ci-stride-select" data-faction-disp data-faction-id="${esc(f.id)}">
                <option value="${FACTION_DISPOSITIONS.FRIENDLY}" ${f.dispositionFilter === FACTION_DISPOSITIONS.FRIENDLY ? "selected" : ""}>${esc(loc("CI.UI.PoolFilterFriendly"))}</option>
                <option value="${FACTION_DISPOSITIONS.HOSTILE}" ${f.dispositionFilter === FACTION_DISPOSITIONS.HOSTILE ? "selected" : ""}>${esc(loc("CI.UI.PoolFilterHostile"))}</option>
                <option value="${FACTION_DISPOSITIONS.NEUTRAL}" ${f.dispositionFilter === FACTION_DISPOSITIONS.NEUTRAL ? "selected" : ""}>${esc(loc("CI.UI.PoolFilterNeutral"))}</option>
                <option value="${FACTION_DISPOSITIONS.MANUAL}" ${f.dispositionFilter === FACTION_DISPOSITIONS.MANUAL ? "selected" : ""}>${esc(loc("CI.Faction.DispManual"))}</option>
              </select>
            </label>
          </div>
        `}
      </article>
    `;
  }

  _replaceHTML(result, content) {
    const prevList = content.querySelector(".ci-cluster-list");
    const prevPool = content.querySelector(".ci-pool-list");
    if (prevList) this._savedScrollTop = prevList.scrollTop;
    if (prevPool) this._savedPoolScrollTop = prevPool.scrollTop;

    this._eventsAbort?.abort();
    this._eventsAbort = new AbortController();

    content.replaceChildren(result);

    const nextList = result.querySelector(".ci-cluster-list");
    const nextPool = result.querySelector(".ci-pool-list");
    if (nextList) nextList.scrollTop = this._savedScrollTop;
    if (nextPool) nextPool.scrollTop = this._savedPoolScrollTop;

    this._bindEvents(result, this._eventsAbort.signal);

    if (this.focusClusterId) {
      const card = result.querySelector(`[data-cluster-card-id="${CSS.escape(this.focusClusterId)}"]`);
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      this.focusClusterId = null;
    }
    if (this.focusFactionId) {
      const card = result.querySelector(`[data-faction-card-id="${CSS.escape(this.focusFactionId)}"]`);
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      this.focusFactionId = null;
    }
  }

  _bindEvents(root, signal) {
    const opts = signal ? { signal } : undefined;

    // Keyboard navigation on top tabs
    const tabButtons = [...root.querySelectorAll('.ci-tab-btn[role="tab"]')];
    tabButtons.forEach((tabBtn, idx) => {
      tabBtn.addEventListener("keydown", (ev) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
        ev.preventDefault();
        let nextIdx = idx;
        if (ev.key === "ArrowRight") nextIdx = (idx + 1) % tabButtons.length;
        else if (ev.key === "ArrowLeft") nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
        else if (ev.key === "Home") nextIdx = 0;
        else if (ev.key === "End") nextIdx = tabButtons.length - 1;
        const targetTab = tabButtons[nextIdx]?.dataset?.tab;
        if (targetTab) {
          this.setActiveTab(targetTab);
          requestAnimationFrame(() => {
            this.element?.querySelector(`.ci-tab-btn[data-tab="${targetTab}"]`)?.focus();
          });
        }
      }, opts);
    });

    // Main delegated click dispatcher
    root.addEventListener("click", async (ev) => {
      const btn = ev.target.closest("[data-action]");
      if (!btn) {
        if (this.openColorPickerKey && !ev.target.closest(".ci-color-anchor")) {
          this.openColorPickerKey = null;
          this.render();
        }
        return;
      }

      const action = btn.dataset.action;
      const clusterId = btn.dataset.clusterId;
      const presetId = btn.dataset.presetId;
      const factionId = btn.dataset.factionId;
      const tokenId = btn.dataset.tokenId;

      const mutatingActions = new Set([
        "create-cluster",
        "create-from-selection",
        "auto-group",
        "all-to-combat",
        "random-leader",
        "assign-selected-leader",
        "assign-selected-subs",
        "promote-member",
        "switch-mode",
        "advance-waypoint",
        "advance-faction-waypoints",
        "auto-group-factions",
        "enter-all-factions-combat",
        "apply-faction-presets"
      ]);

      if (mutatingActions.has(action)) {
        if (this._actionInFlight) return;
        this._actionInFlight = true;
      }

      try {
        switch (action) {
          /* ---- Mode & Tabs ---- */
          case "switch-mode":
            await this._handleSwitchMode(btn.dataset.mode);
            break;
          case "switch-tab":
            this.setActiveTab(btn.dataset.tab);
            break;
          case "jump-faction":
            this.focusFaction(factionId);
            break;
          case "jump-cluster":
            this.focusCluster(clusterId);
            break;
          case "toggle-color-picker": {
            const key = btn.dataset.pickerKey || (clusterId ? `cluster:${clusterId}` : null);
            this.openColorPickerKey = this.openColorPickerKey === key ? null : key;
            this.render();
            break;
          }

          /* ---- Cluster Tab Actions ---- */
          case "create-cluster":
            await this._handleCreateCluster();
            break;
          case "create-from-selection":
            await this._handleCreateFromSelection();
            break;
          case "auto-group":
            await this._handleAutoGroup();
            break;
          case "all-to-combat":
            await this._handleAllToCombat();
            break;
          case "clean-empty":
            await this._handleCleanEmpty();
            break;
          case "toggle-pool":
            this.showPool = !this.showPool;
            this.render();
            break;
          case "badge-scale-down":
            await this._applyBadgeScale(getBadgeScaleSetting() - BADGE_SCALE_STEP);
            break;
          case "badge-scale-up":
            await this._applyBadgeScale(getBadgeScaleSetting() + BADGE_SCALE_STEP);
            break;
          case "badge-scale-reset":
            await this._applyBadgeScale(BADGE_SCALE_DEFAULT);
            break;
          case "pick-color":
            this.openColorPickerKey = null;
            await this._updateMeta(clusterId, { color: btn.dataset.color });
            break;
          case "toggle-collapse": {
            const current = getSceneClusters().find((c) => c.id === clusterId);
            if (current) await this._updateMeta(clusterId, { collapsed: !current.collapsed });
            break;
          }
          case "delete-cluster":
            await this._handleDeleteCluster(clusterId);
            break;
          case "select-cluster": {
            const scene = getActiveScene();
            const cluster = getSceneClusters(scene).find((c) => c.id === clusterId);
            if (scene && cluster) {
              selectClusterTokensOnCanvas(scene, cluster, { livingOnly: true, panToLeader: true });
            }
            break;
          }
          case "enter-combat":
            await ensureClusterLeaderInCombat(getActiveScene(), clusterId);
            this.render();
            break;
          case "random-leader":
            await this._handleRandomLeader(clusterId);
            break;
          case "assign-selected-leader":
            await this._handleAssignSelected(clusterId, "leader");
            break;
          case "assign-selected-subs":
            await this._handleAssignSelected(clusterId, "member");
            break;
          case "promote-member":
            await this.handleTokenDrop({ clusterId, role: "leader", tokenIds: [tokenId] });
            break;
          case "remove-token":
            await this._handleRemoveToken(clusterId, tokenId);
            break;
          case "restore-fallen":
            await this._handleRestoreFallen(clusterId, tokenId);
            break;
          case "clear-fallen":
            await this._handleClearFallen(clusterId);
            break;
          case "focus-token":
            this._focusCanvasToken(tokenId);
            break;
          case "save-cluster-preset":
            await this._handleSaveClusterAsPreset(clusterId);
            break;
          case "set-waypoint":
            this._handleStartWaypointPicker(clusterId);
            break;
          case "advance-waypoint":
            await this._handleAdvanceClusterWaypoint(clusterId);
            break;
          case "clear-waypoint":
            await this._handleClearWaypoint(clusterId);
            break;

          /* ---- Preset Tab Actions ---- */
          case "create-preset":
            await this._handleCreatePreset();
            break;
          case "create-preset-from-selection":
            await this._handleCreatePresetFromSelection();
            break;
          case "pick-preset-color":
            this.openColorPickerKey = null;
            await this._handleUpdatePreset(presetId, { color: btn.dataset.color });
            break;
          case "preset-formation":
            await this._handleUpdatePreset(presetId, { formation: btn.dataset.formation });
            break;
          case "place-preset":
            this._handleStartPresetPlacement(presetId);
            break;
          case "delete-preset":
            await this._handleDeletePreset(presetId);
            break;
          case "preset-clear-leader":
            await this._handleUpdatePreset(presetId, { leaderActorUuid: null, leaderName: "", leaderImg: "" });
            break;
          case "preset-leader-from-selected":
            await this._handlePresetActorFromSelected(presetId, "leader");
            break;
          case "preset-sub-from-selected":
            await this._handlePresetActorFromSelected(presetId, "subordinate");
            break;
          case "preset-sub-inc":
            await this._handlePresetSubCountDelta(presetId, btn.dataset.actorUuid, 1);
            break;
          case "preset-sub-dec":
            await this._handlePresetSubCountDelta(presetId, btn.dataset.actorUuid, -1);
            break;
          case "preset-sub-remove":
            await this._handlePresetSubRemove(presetId, btn.dataset.actorUuid);
            break;

          /* ---- Faction Tab Actions ---- */
          case "create-faction":
            await this._handleCreateFaction();
            break;
          case "auto-group-factions":
            await this._handleAutoGroupFactions();
            break;
          case "enter-all-factions-combat":
            await this._handleEnterAllFactionsCombat();
            break;
          case "save-all-faction-presets":
            await this._handleSaveAllFactionPresets();
            break;
          case "save-single-faction-preset":
            await this._handleSaveSingleFactionPreset(factionId);
            break;
          case "apply-faction-presets":
            await this._handleApplyFactionPresets();
            break;
          case "delete-faction-preset":
            await this._handleDeleteFactionPreset(btn.dataset.factionPresetId);
            break;
          case "pick-faction-color":
            this.openColorPickerKey = null;
            await this._updateFactionMeta(factionId, { color: btn.dataset.color });
            break;
          case "toggle-faction-collapse": {
            const current = getSceneFactions(getActiveScene()).find((f) => f.id === factionId);
            if (current) await this._updateFactionMeta(factionId, { collapsed: !current.collapsed });
            break;
          }
          case "delete-faction":
            await this._handleDeleteFaction(factionId);
            break;
          case "select-faction": {
            const scene = getActiveScene();
            const faction = getSceneFactions(scene).find((f) => f.id === factionId);
            if (scene && faction) {
              selectFactionTokensOnCanvas(scene, faction, getSceneClusters(scene), {
                livingOnly: true,
                panToRepresentative: true
              });
            }
            break;
          }
          case "enter-faction-combat":
            await this._handleEnterFactionCombat(factionId);
            break;
          case "advance-faction-waypoints":
            await this._handleAdvanceFactionWaypoints(factionId);
            break;
          case "auto-pick-faction-rep":
            await this._handleAutoPickFactionRep(factionId);
            break;
          case "faction-add-cluster": {
            const sel = root.querySelector(`[data-faction-add-cluster-select="${CSS.escape(factionId)}"]`);
            if (sel?.value) await this._handleAssignClusterToFaction(factionId, sel.value);
            break;
          }
          case "faction-remove-cluster":
            await this._handleRemoveClusterFromFaction(factionId, clusterId);
            break;
          case "faction-add-selected-tokens":
            await this._handleFactionAddSelectedTokens(factionId);
            break;
          case "faction-remove-token":
            await this._handleRemoveTokenFromFaction(factionId, tokenId);
            break;
        }
      } finally {
        if (mutatingActions.has(action)) {
          this._actionInFlight = false;
        }
      }
    }, opts);

    // Badge scale quick slider
    const scaleRange = root.querySelector(".ci-scale-range");
    if (scaleRange) {
      scaleRange.addEventListener("pointerdown", (ev) => ev.stopPropagation(), opts);
      scaleRange.addEventListener("input", (ev) => {
        ev.stopPropagation();
        void this._applyBadgeScale(ev.target.value);
      }, opts);
    }

    // Pool filter chips & search
    root.querySelectorAll("[data-pool-filter]").forEach((chip) => {
      chip.addEventListener("click", () => {
        this.poolFilter = chip.dataset.poolFilter;
        this.render();
      }, opts);
    });

    const searchInput = root.querySelector(".ci-pool-search");
    if (searchInput) {
      searchInput.addEventListener("input", (ev) => {
        this.poolSearch = ev.target.value;
        this.render();
        requestAnimationFrame(() => {
          const fresh = this.element?.querySelector(".ci-pool-search");
          if (fresh) {
            fresh.focus();
            fresh.setSelectionRange(fresh.value.length, fresh.value.length);
          }
        });
      }, opts);
    }

    // Inline cluster rename
    root.querySelectorAll(".ci-cluster-name-input[data-cluster-id]").forEach((input) => {
      const commit = async () => {
        const cid = input.dataset.clusterId;
        const val = input.value.trim();
        if (cid && val) await this._updateMeta(cid, { name: val });
      };
      input.addEventListener("change", commit, opts);
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); input.blur(); }
      }, opts);
    });

    // Inline preset rename
    root.querySelectorAll(".ci-preset-name-input[data-preset-id]").forEach((input) => {
      const commit = async () => {
        const pid = input.dataset.presetId;
        const val = input.value.trim();
        if (pid && val) await this._handleUpdatePreset(pid, { name: val });
      };
      input.addEventListener("change", commit, opts);
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); input.blur(); }
      }, opts);
    });

    // Inline faction rename
    root.querySelectorAll(".ci-faction-name-input[data-faction-id]").forEach((input) => {
      const commit = async () => {
        const fid = input.dataset.factionId;
        const val = input.value.trim();
        if (fid && val) await this._updateFactionMeta(fid, { name: val });
      };
      input.addEventListener("change", commit, opts);
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); input.blur(); }
      }, opts);
    });

    // Cluster toggles & waypoint stride select
    root.querySelectorAll("[data-opt-toggle]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        await this._updateMeta(cb.dataset.clusterId, { [cb.dataset.optToggle]: cb.checked });
      }, opts);
    });

    root.querySelectorAll("[data-waypoint-stride]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        await this._updateMeta(sel.dataset.clusterId, { waypointStrideMode: sel.value });
      }, opts);
    });

    // Preset toggles, stride select & target faction deploy dropdown
    root.querySelectorAll("[data-preset-toggle]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        await this._handleUpdatePreset(cb.dataset.presetId, { [cb.dataset.presetToggle]: cb.checked });
      }, opts);
    });

    root.querySelectorAll("[data-preset-stride]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        await this._handleUpdatePreset(sel.dataset.presetId, { waypointStrideMode: sel.value });
      }, opts);
    });

    const deployFacSel = root.querySelector("[data-preset-deploy-faction]");
    if (deployFacSel) {
      deployFacSel.addEventListener("change", () => {
        this.deployFactionId = deployFacSel.value || "";
      }, opts);
    }

    // Faction toggles, representative select, disposition rule select
    root.querySelectorAll("[data-faction-toggle]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        await this._updateFactionMeta(cb.dataset.factionId, { [cb.dataset.factionToggle]: cb.checked });
      }, opts);
    });

    root.querySelectorAll("[data-faction-rep]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        await this._handleSetFactionRepresentative(sel.dataset.factionId, sel.value || null);
      }, opts);
    });

    root.querySelectorAll("[data-faction-disp]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        await this._updateFactionMeta(sel.dataset.factionId, { dispositionFilter: sel.value });
      }, opts);
    });

    // Hover cluster card -> emphasize on canvas
    root.querySelectorAll("[data-cluster-card-id]").forEach((card) => {
      card.addEventListener("mouseenter", () => setHighlightedCluster(card.dataset.clusterCardId), opts);
      card.addEventListener("mouseleave", () => setHighlightedCluster(null), opts);
    });

    // HTML5 Drag start for internal token chips & pool items
    root.querySelectorAll("[draggable='true'][data-drag-token-id]").forEach((el) => {
      el.addEventListener("dragstart", (ev) => {
        const payload = {
          type: DRAG_TYPE_CLUSTER_TOKEN,
          tokenId: el.dataset.dragTokenId,
          sourceClusterId: el.dataset.sourceClusterId || null,
          sourceRole: el.dataset.sourceRole || null
        };
        ev.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload));
        ev.dataTransfer.effectAllowed = "move";
        el.classList.add("is-dragging");
      }, opts);
      el.addEventListener("dragend", () => {
        el.classList.remove("is-dragging");
      }, opts);
    });

    // HTML5 Drop zones — Cluster Leader & Subordinates
    root.querySelectorAll("[data-cluster-dropzone]").forEach((zone) => {
      zone.addEventListener("dragover", (ev) => {
        ev.preventDefault();
        ev.dataTransfer.dropEffect = "move";
        zone.classList.add("ci-drop-active");
      }, opts);
      zone.addEventListener("dragleave", (ev) => {
        if (!zone.contains(ev.relatedTarget)) zone.classList.remove("ci-drop-active");
      }, opts);
      zone.addEventListener("drop", async (ev) => {
        ev.preventDefault();
        zone.classList.remove("ci-drop-active");
        const clusterId = zone.dataset.clusterId;
        const role = zone.dataset.clusterDropzone;
        const tokenIds = await this._resolveDroppedData(ev);
        if (tokenIds.length > 0) {
          await this.handleTokenDrop({ clusterId, role, tokenIds });
        }
      }, opts);
    });

    // HTML5 Drop zones — Preset Actor slots (World & Compendium Actors)
    root.querySelectorAll("[data-preset-dropzone]").forEach((zone) => {
      zone.addEventListener("dragover", (ev) => {
        ev.preventDefault();
        ev.dataTransfer.dropEffect = "copy";
        zone.classList.add("ci-drop-active");
      }, opts);
      zone.addEventListener("dragleave", (ev) => {
        if (!zone.contains(ev.relatedTarget)) zone.classList.remove("ci-drop-active");
      }, opts);
      zone.addEventListener("drop", async (ev) => {
        ev.preventDefault();
        zone.classList.remove("ci-drop-active");
        const presetId = zone.dataset.presetId;
        const slot = zone.dataset.presetDropzone;
        const actorInfo = await this._resolveDroppedActor(ev);
        if (actorInfo) {
          await this._applyActorToPreset(presetId, slot, actorInfo);
        }
      }, opts);
    });

    // HTML5 Drop zones — Faction loose tokens
    root.querySelectorAll("[data-faction-dropzone]").forEach((zone) => {
      zone.addEventListener("dragover", (ev) => {
        ev.preventDefault();
        ev.dataTransfer.dropEffect = "move";
        zone.classList.add("ci-drop-active");
      }, opts);
      zone.addEventListener("dragleave", (ev) => {
        if (!zone.contains(ev.relatedTarget)) zone.classList.remove("ci-drop-active");
      }, opts);
      zone.addEventListener("drop", async (ev) => {
        ev.preventDefault();
        zone.classList.remove("ci-drop-active");
        const factionId = zone.dataset.factionId;
        const tokenIds = await this._resolveDroppedData(ev);
        if (tokenIds.length > 0) {
          await this.handleTokenDrop({ factionId, role: "faction-token", tokenIds });
        }
      }, opts);
    });
  }

  _extractDragPayload(event) {
    let data = null;
    try {
      const raw = event.dataTransfer?.getData(DRAG_MIME);
      if (raw) data = JSON.parse(raw);
    } catch {
      data = null;
    }
    if (!data && foundry?.applications?.ux?.TextEditor?.implementation?.getDragEventData) {
      data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
    }
    return data && typeof data === "object" ? data : null;
  }

  async _resolveDroppedActor(event) {
    const data = this._extractDragPayload(event);
    if (!data) return null;

    let actor = null;
    if (data.type === "Actor") {
      actor = data.uuid ? await fromUuid(data.uuid) : game.actors?.get(data.id);
    } else if ((data.type === "Token" || data.type === "TokenDocument") && data.uuid) {
      const doc = await fromUuid(data.uuid);
      actor = doc?.baseActor ?? doc?.actor ?? (doc?.actorId ? game.actors?.get(doc.actorId) : null);
    } else if (data.type === DRAG_TYPE_CLUSTER_TOKEN && data.tokenId) {
      const scene = getActiveScene();
      const td = scene?.tokens?.get(String(data.tokenId));
      actor = td?.actorId ? game.actors?.get(td.actorId) : td?.actor ?? null;
    }

    if (!actor) return null;
    const baseUuid = actor.baseActor?.uuid ?? (actor.isToken && actor.id ? `Actor.${actor.id}` : actor.uuid ?? `Actor.${actor.id}`);
    return {
      actorUuid: baseUuid,
      name: actor.name || loc("CI.UI.UnnamedToken"),
      img: actor.prototypeToken?.texture?.src || actor.img || "icons/svg/mystery-man.svg"
    };
  }

  async _resolveDroppedData(event) {
    const scene = getActiveScene();
    if (!scene) return [];
    const data = this._extractDragPayload(event);
    if (!data) return [];

    if (data.type === DRAG_TYPE_CLUSTER_TOKEN && data.tokenId) {
      return [String(data.tokenId)];
    }
    if ((data.type === "Token" || data.type === "TokenDocument") && data.uuid) {
      const doc = await fromUuid(data.uuid);
      if (doc?.parent?.id === scene.id) return [doc.id];
    }
    if (data.type === "Combatant" && data.uuid) {
      const cbt = await fromUuid(data.uuid);
      if (cbt?.sceneId === scene.id && cbt?.tokenId) return [cbt.tokenId];
    }
    if (data.type === "Actor" && (data.uuid || data.id)) {
      const actor = data.uuid ? await fromUuid(data.uuid) : game.actors?.get(data.id);
      if (!actor) return [];
      const assigned = getAllAssignedTokenIds(getSceneClusters(scene));
      const matchingTokens = scene.tokens.filter((t) => t.actorId === actor.id || t.actor?.id === actor.id);
      const unassigned = matchingTokens.filter((t) => !assigned.has(t.id));
      if (unassigned.length > 0) return [unassigned[0].id];
      if (matchingTokens.length > 0) return [matchingTokens[0].id];
      ui.notifications?.warn(loc("CI.Notify.ActorNoToken", { name: actor.name }));
      return [];
    }
    return [];
  }

  async handleTokenDrop({ clusterId, factionId, role, tokenIds }) {
    const scene = getActiveScene();
    if (!scene) {
      ui.notifications?.warn(loc("CI.Notify.NoScene"));
      return;
    }

    const validIds = [...new Set((tokenIds || []).map(String))].filter((id) => scene.tokens?.has(id));
    if (validIds.length === 0) return;

    if (role === "faction-token" && factionId) {
      await enqueueFactionMutation(scene, (factions) => {
        const res = assignTokensToFaction(factions, factionId, validIds);
        return { save: true, factions: res.factions };
      }, {
        onOptimistic: () => this.render()
      });
      if (getInitiativeMode() === INITIATIVE_MODES.FACTION) {
        await consolidateFactionCombatants(scene, factionId);
      }
      if (game.combat) ui.combat?.render();
      return;
    }

    let transferredPair = null;

    await enqueueSceneMutation(scene, (clusters) => {
      if (role === "leader") {
        const [leaderId, ...extraSubs] = validIds;
        const target = clusters.find((c) => c.id === clusterId);
        const oldLeaderId = target?.leaderId ?? null;
        const prevDead = oldLeaderId ? !isTokenAlive(scene, oldLeaderId) : false;

        let res = setClusterLeader(clusters, clusterId, leaderId, {
          demotePrevious: true,
          previousIsDead: prevDead
        });
        if (extraSubs.length > 0) {
          res = { ...res, clusters: addClusterMembers(res.clusters, clusterId, extraSubs).clusters };
        }
        if (oldLeaderId && oldLeaderId !== leaderId) {
          transferredPair = { oldLeaderId, newLeaderId: leaderId };
        }
        return { save: true, clusters: res.clusters };
      }

      const res = addClusterMembers(clusters, clusterId, validIds);
      return { save: true, clusters: res.clusters };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });

    if (transferredPair) {
      await transferCombatantSlot(scene, transferredPair.oldLeaderId, transferredPair.newLeaderId);
    }
    await consolidateClusterCombatants(scene, clusterId);

    if (game.combat) ui.combat?.render();
  }

  /* -------------------------------------------------------------------------- */
  /*  Mode Switch & Cluster Tab Handlers                                        */
  /* -------------------------------------------------------------------------- */

  async _handleSwitchMode(mode) {
    const nextMode = mode === INITIATIVE_MODES.FACTION ? INITIATIVE_MODES.FACTION : INITIATIVE_MODES.CLUSTER;
    await switchInitiativeMode(nextMode, getActiveScene());
    if (nextMode === INITIATIVE_MODES.FACTION && this.activeTab === "clusters") {
      this.activeTab = "factions";
    } else if (nextMode === INITIATIVE_MODES.CLUSTER && this.activeTab === "factions") {
      this.activeTab = "clusters";
    }
    ui.combat?.render();
    this.render();
  }

  async _handleCreateCluster() {
    const scene = getActiveScene();
    if (!scene) {
      ui.notifications?.warn(loc("CI.Notify.NoScene"));
      return;
    }
    await enqueueSceneMutation(scene, (clusters) => {
      const { clusters: next } = createCluster(clusters);
      return { save: true, clusters: next };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });
  }

  async _handleCreateFromSelection() {
    const scene = getActiveScene();
    if (!scene) {
      ui.notifications?.warn(loc("CI.Notify.NoScene"));
      return;
    }
    const selected = canvas?.tokens?.controlled ?? [];
    if (selected.length === 0) {
      ui.notifications?.warn(loc("CI.Notify.NoSelection"));
      return;
    }

    const ids = selected.map((t) => t.document.id);
    const [leaderId, ...memberIds] = ids;
    const baseName = selected[0].actor?.name || selected[0].name || "";
    const sameActor = selected.every((t) => (t.actor?.name || t.name) === baseName);
    const clusterName = sameActor && baseName
      ? loc("CI.Model.AutoGroupClusterName", { label: baseName })
      : undefined;

    let createdCluster = null;
    await enqueueSceneMutation(scene, (clusters) => {
      const res = createCluster(clusters, { name: clusterName, leaderId, memberIds });
      createdCluster = res.cluster;
      return { save: true, clusters: res.clusters };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });

    if (createdCluster) {
      await consolidateClusterCombatants(scene, createdCluster.id);
      ui.notifications?.info(loc("CI.Notify.CreatedFromSelection", {
        count: ids.length,
        cluster: createdCluster.name
      }));
    }

    if (game.combat) ui.combat?.render();
  }

  async _handleAutoGroup() {
    const scene = getActiveScene();
    if (!scene) {
      ui.notifications?.warn(loc("CI.Notify.NoScene"));
      return;
    }

    const controlled = canvas?.tokens?.controlled ?? [];
    const currentClusters = getSceneClusters(scene);
    const assigned = getAllAssignedTokenIds(currentClusters);

    const sourceTokens = controlled.length >= 2
      ? controlled.map((t) => t.document)
      : [...scene.tokens].filter((t) => !assigned.has(t.id));

    const descriptors = sourceTokens.map((td) => {
      const actorName = td.actor?.name || td.name || "";
      const key = td.actorId || actorName;
      return { id: td.id, groupKey: key, label: actorName };
    });

    let stats = null;
    await enqueueSceneMutation(scene, (clusters) => {
      const res = buildAutoGroupedClusters(clusters, descriptors);
      stats = res;
      if (res.createdClusters === 0) return { save: false, clusters };
      return { save: true, clusters: res.clusters };
    });

    if (!stats || stats.createdClusters === 0) {
      ui.notifications?.warn(loc("CI.Notify.AutoGroupNone"));
      return;
    }

    for (const c of stats.clusters) {
      await consolidateClusterCombatants(scene, c.id);
    }

    ui.notifications?.info(loc("CI.Notify.AutoGrouped", {
      clusters: stats.createdClusters,
      tokens: stats.groupedTokens
    }));
    refreshCanvasOverlay();
    ui.combat?.render();
    this.render();
  }

  async _handleAllToCombat() {
    const scene = getActiveScene();
    if (!scene) return;
    const clusters = getSceneClusters(scene);
    let added = 0;
    for (const c of clusters) {
      const cbt = await ensureClusterLeaderInCombat(scene, c.id, null, { silentIfPresent: true });
      if (cbt) added += 1;
    }
    ui.notifications?.info(loc("CI.Notify.AddedToCombat", { count: added }));
    ui.combat?.render();
    this.render();
  }

  async _handleAssignSelected(clusterId, role) {
    const selected = canvas?.tokens?.controlled ?? [];
    if (selected.length === 0) {
      ui.notifications?.warn(loc("CI.Notify.NoSelection"));
      return;
    }
    const tokenIds = selected.map((t) => t.document.id);
    await this.handleTokenDrop({ clusterId, role, tokenIds });
  }

  async _handleRandomLeader(clusterId) {
    const scene = getActiveScene();
    if (!scene) return;

    let outcome = null;
    let clusterName = "";

    await enqueueSceneMutation(scene, (clusters) => {
      const target = clusters.find((c) => c.id === clusterId);
      clusterName = target?.name ?? "";
      outcome = randomizeClusterLeader(clusters, clusterId, {
        isLivingFn: (tid) => getTokenLifeStatus(scene, tid)
      });
      if (!outcome.newLeaderId) return { save: false, clusters };
      return { save: true, clusters: outcome.clusters };
    });

    if (!outcome?.newLeaderId) {
      ui.notifications?.warn(loc("CI.Notify.NoLivingSuccessors", { cluster: clusterName }));
      return;
    }

    if (outcome.oldLeaderId && outcome.newLeaderId) {
      await transferCombatantSlot(scene, outcome.oldLeaderId, outcome.newLeaderId);
    }

    const newName = scene.tokens?.get(outcome.newLeaderId)?.name ?? loc("CI.Fallback.NewLeader");
    ui.notifications?.info(loc("CI.Notify.Promoted", { leader: newName, cluster: clusterName }));
    refreshCanvasOverlay();
    ui.combat?.render();
    this.render();
  }

  async _handleRemoveToken(clusterId, tokenId) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueSceneMutation(scene, (clusters) => {
      const { clusters: next } = removeTokenFromCluster(clusters, clusterId, tokenId);
      return { save: true, clusters: next };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });
    if (game.combat) ui.combat?.render();
  }

  async _handleRestoreFallen(clusterId, tokenId) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueSceneMutation(scene, (clusters) => {
      const { clusters: next } = restoreFallenMember(clusters, clusterId, tokenId);
      return { save: true, clusters: next };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });
  }

  async _handleClearFallen(clusterId) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueSceneMutation(scene, (clusters) => {
      const { clusters: next } = clearFallenMembers(clusters, clusterId);
      return { save: true, clusters: next };
    }, {
      onOptimistic: () => {
        this.render();
      }
    });
  }

  async _handleDeleteCluster(clusterId) {
    const scene = getActiveScene();
    if (!scene) return;
    setHighlightedCluster(null);
    await enqueueSceneMutation(scene, (clusters) => {
      const { clusters: next } = deleteCluster(clusters, clusterId);
      return { save: true, clusters: next };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });
    if (game.combat) ui.combat?.render();
  }

  async _handleCleanEmpty() {
    const scene = getActiveScene();
    if (!scene) return;
    setHighlightedCluster(null);
    await enqueueSceneMutation(scene, (clusters) => {
      const next = clusters.filter((c) => {
        const hasLeader = Boolean(c.leaderId && scene.tokens?.has(c.leaderId));
        const hasMembers = c.memberIds.some((id) => scene.tokens?.has(id));
        const hasFallen = c.fallenIds.some((id) => scene.tokens?.has(id));
        return hasLeader || hasMembers || hasFallen;
      });
      if (next.length === clusters.length) return { save: false, clusters };
      return { save: true, clusters: next };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });
    if (game.combat) ui.combat?.render();
  }

  async _updateMeta(clusterId, patch) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueSceneMutation(scene, (clusters) => {
      const { clusters: next } = updateClusterMeta(clusters, clusterId, patch);
      return { save: true, clusters: next };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });
    if (game.combat && ("name" in patch || "color" in patch)) ui.combat?.render();
  }

  /* -------------------------------------------------------------------------- */
  /*  Waypoint Handlers                                                         */
  /* -------------------------------------------------------------------------- */

  _handleStartWaypointPicker(clusterId) {
    const scene = getActiveScene();
    const cluster = getSceneClusters(scene).find((c) => c.id === clusterId);
    if (!scene || !cluster) return;

    startCanvasPointPicker({
      mode: "waypoint",
      label: loc("CI.UI.PickerWaypointLabel", { name: cluster.name }),
      color: cluster.color,
      allowAdvanceOnPick: true,
      onPick: async (pt) => {
        await enqueueSceneMutation(scene, (clusters) => {
          const { clusters: next } = setClusterWaypoint(clusters, clusterId, {
            x: pt.x,
            y: pt.y,
            levelId: pt.levelId ?? null
          });
          return { save: true, clusters: next };
        }, {
          onOptimistic: () => {
            refreshCanvasOverlay();
            this.render();
          }
        });
        ui.notifications?.info(loc("CI.Notify.WaypointSet", {
          cluster: cluster.name,
          x: Math.round(pt.x),
          y: Math.round(pt.y)
        }));
        if (pt.advanceImmediately) {
          await advanceClusterToWaypoint(scene, clusterId, { isAliveFn: isTokenAlive });
          refreshCanvasOverlay();
          this.render();
        }
        if (game.combat) ui.combat?.render();
      }
    });
  }

  async _handleAdvanceClusterWaypoint(clusterId) {
    const scene = getActiveScene();
    if (!scene) return;
    await advanceClusterToWaypoint(scene, clusterId, { isAliveFn: isTokenAlive });
    refreshCanvasOverlay();
    this.render();
  }

  async _handleClearWaypoint(clusterId) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueSceneMutation(scene, (clusters) => {
      const { clusters: next } = clearClusterWaypoint(clusters, clusterId);
      return { save: true, clusters: next };
    }, {
      onOptimistic: () => {
        refreshCanvasOverlay();
        this.render();
      }
    });
    if (game.combat) ui.combat?.render();
  }

  /* -------------------------------------------------------------------------- */
  /*  Cluster Preset Tab Handlers (GM-Private scope: "user")                    */
  /* -------------------------------------------------------------------------- */

  async _handleSaveClusterAsPreset(clusterId) {
    const scene = getActiveScene();
    const cluster = getSceneClusters(scene).find((c) => c.id === clusterId);
    if (!scene || !cluster) return;

    const draft = buildPresetFromSceneCluster(cluster, scene);
    if (!draft) return;
    const current = getClusterPresets();
    const { presets: next, preset } = createClusterPreset(current, {
      ...draft,
      id: undefined
    });
    await saveClusterPresets(next);
    ui.notifications?.info(loc("CI.Notify.PresetSaved", { name: preset?.name || cluster.name }));
    this.render();
  }

  async _handleCreatePreset() {
    const current = getClusterPresets();
    const { presets: next } = createClusterPreset(current);
    await saveClusterPresets(next);
    this.render();
  }

  async _handleCreatePresetFromSelection() {
    const scene = getActiveScene();
    if (!scene) {
      ui.notifications?.warn(loc("CI.Notify.NoScene"));
      return;
    }
    const selected = canvas?.tokens?.controlled ?? [];
    if (selected.length === 0) {
      ui.notifications?.warn(loc("CI.Notify.NoSelection"));
      return;
    }

    const [leaderTok, ...subToks] = selected;
    const leaderTd = leaderTok.document;
    const leaderUuid = resolveActorUuidFromToken(leaderTd);
    const subBuckets = new Map();
    for (const st of subToks) {
      const td = st.document;
      const uuid = resolveActorUuidFromToken(td);
      if (!uuid) continue;
      if (!subBuckets.has(uuid)) {
        subBuckets.set(uuid, {
          actorUuid: uuid,
          name: td?.actor?.name || td?.name || "",
          img: td?.texture?.src || td?.actor?.img || "",
          count: 0
        });
      }
      subBuckets.get(uuid).count += 1;
    }

    const baseName = leaderTd?.actor?.name || leaderTd?.name || "";
    const current = getClusterPresets();
    const { presets: next, preset } = createClusterPreset(current, {
      name: baseName ? loc("CI.Model.AutoGroupClusterName", { label: baseName }) : undefined,
      leaderActorUuid: leaderUuid,
      leaderName: leaderTd?.actor?.name || leaderTd?.name || "",
      leaderImg: leaderTd?.texture?.src || leaderTd?.actor?.img || "",
      subordinates: [...subBuckets.values()]
    });
    await saveClusterPresets(next);
    ui.notifications?.info(loc("CI.Notify.PresetSaved", { name: preset?.name || baseName }));
    this.render();
  }

  async _handleUpdatePreset(presetId, patch) {
    const current = getClusterPresets();
    const { presets: next } = updateClusterPreset(current, presetId, patch);
    await saveClusterPresets(next);
    this.render();
  }

  async _handleDeletePreset(presetId) {
    const current = getClusterPresets();
    const { presets: next } = deleteClusterPreset(current, presetId);
    await saveClusterPresets(next);
    this.render();
  }

  async _applyActorToPreset(presetId, slot, actorInfo) {
    const current = getClusterPresets();
    const preset = current.find((p) => p.id === presetId);
    if (!preset || !actorInfo?.actorUuid) return;

    if (slot === "leader") {
      await this._handleUpdatePreset(presetId, {
        leaderActorUuid: actorInfo.actorUuid,
        leaderName: actorInfo.name,
        leaderImg: actorInfo.img
      });
      return;
    }

    const subs = (preset.subordinates || []).map((s) => ({ ...s }));
    const existing = subs.find((s) => s.actorUuid === actorInfo.actorUuid);
    if (existing) {
      existing.count = Math.min(99, (Number(existing.count) || 1) + 1);
    } else {
      subs.push({
        actorUuid: actorInfo.actorUuid,
        name: actorInfo.name,
        img: actorInfo.img,
        count: 1
      });
    }
    await this._handleUpdatePreset(presetId, { subordinates: subs });
  }

  async _handlePresetActorFromSelected(presetId, slot) {
    const selected = canvas?.tokens?.controlled ?? [];
    if (selected.length === 0) {
      ui.notifications?.warn(loc("CI.Notify.NoSelection"));
      return;
    }
    const td = selected[0].document;
    const actorUuid = resolveActorUuidFromToken(td);
    if (!actorUuid) return;
    await this._applyActorToPreset(presetId, slot, {
      actorUuid,
      name: td?.actor?.name || td?.name || loc("CI.UI.UnnamedToken"),
      img: td?.texture?.src || td?.actor?.img || "icons/svg/mystery-man.svg"
    });
  }

  async _handlePresetSubCountDelta(presetId, actorUuid, delta) {
    const current = getClusterPresets();
    const preset = current.find((p) => p.id === presetId);
    if (!preset) return;
    const subs = (preset.subordinates || [])
      .map((s) => (s.actorUuid === actorUuid ? { ...s, count: (Number(s.count) || 1) + delta } : { ...s }))
      .filter((s) => s.count > 0);
    await this._handleUpdatePreset(presetId, { subordinates: subs });
  }

  async _handlePresetSubRemove(presetId, actorUuid) {
    const current = getClusterPresets();
    const preset = current.find((p) => p.id === presetId);
    if (!preset) return;
    const subs = (preset.subordinates || []).filter((s) => s.actorUuid !== actorUuid);
    await this._handleUpdatePreset(presetId, { subordinates: subs });
  }

  _handleStartPresetPlacement(presetId) {
    const scene = getActiveScene();
    const preset = getClusterPresets().find((p) => p.id === presetId);
    if (!scene || !preset) return;

    const targetFactionId = this.deployFactionId || null;
    startCanvasPointPicker({
      mode: "preset",
      label: loc("CI.Preset.PickerLabel", { name: preset.name }),
      color: preset.color,
      onPick: async (pt) => {
        const res = await spawnPresetClusterAt(scene, preset, pt, { factionId: targetFactionId });
        if (res?.ok) {
          refreshCanvasOverlay();
          if (game.combat) ui.combat?.render();
          this.render();
        }
      }
    });
  }

  /* -------------------------------------------------------------------------- */
  /*  Wargame Faction Tab Handlers                                              */
  /* -------------------------------------------------------------------------- */

  async _handleCreateFaction() {
    const scene = getActiveScene();
    if (!scene) {
      ui.notifications?.warn(loc("CI.Notify.NoScene"));
      return;
    }
    await enqueueFactionMutation(scene, (factions) => {
      const { factions: next } = createFaction(factions);
      return { save: true, factions: next };
    }, {
      onOptimistic: () => this.render()
    });
  }

  async _handleAutoGroupFactions() {
    const scene = getActiveScene();
    if (!scene) {
      ui.notifications?.warn(loc("CI.Notify.NoScene"));
      return;
    }
    const clusters = getSceneClusters(scene);
    const tokens = [...(scene.tokens ?? [])];
    let stats = null;

    await enqueueFactionMutation(scene, (factions) => {
      const res = buildAutoGroupedFactionsByDisposition(factions, clusters, tokens);
      stats = res;
      if (res.createdFactions === 0 && res.assignedCount === 0) {
        return { save: false, factions };
      }
      const withReps = res.factions.map((fac) => {
        if (fac.representativeTokenId) return fac;
        const picked = pickFactionRepresentative(fac, clusters, {
          isLivingFn: (tid) => getTokenLifeStatus(scene, tid)
        });
        return picked ? { ...fac, representativeTokenId: picked } : fac;
      });
      return { save: true, factions: withReps };
    }, {
      onOptimistic: () => this.render()
    });

    if (!stats || (stats.createdFactions === 0 && stats.assignedCount === 0)) {
      ui.notifications?.warn(loc("CI.Faction.AutoGroupNone"));
      return;
    }
    ui.notifications?.info(loc("CI.Faction.AutoGrouped", {
      factions: stats.createdFactions,
      assigned: stats.assignedCount
    }));
    if (game.combat) ui.combat?.render();
    this.render();
  }

  async _handleEnterFactionCombat(factionId) {
    const scene = getActiveScene();
    if (!scene) return;
    if (getInitiativeMode() !== INITIATIVE_MODES.FACTION) {
      await switchInitiativeMode(INITIATIVE_MODES.FACTION, scene);
    }
    await ensureFactionInCombat(scene, factionId);
    ui.combat?.render();
    this.render();
  }

  async _handleEnterAllFactionsCombat() {
    const scene = getActiveScene();
    if (!scene) return;
    if (getInitiativeMode() !== INITIATIVE_MODES.FACTION) {
      await switchInitiativeMode(INITIATIVE_MODES.FACTION, scene);
    }
    await enterAllFactionsInCombat(scene);
    ui.combat?.render();
    this.render();
  }

  async _handleAdvanceFactionWaypoints(factionId) {
    const scene = getActiveScene();
    if (!scene) return;
    await advanceFactionWaypoints(scene, factionId, { isAliveFn: isTokenAlive });
    refreshCanvasOverlay();
    this.render();
  }

  async _updateFactionMeta(factionId, patch) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueFactionMutation(scene, (factions) => {
      const { factions: next } = updateFactionMeta(factions, factionId, patch);
      return { save: true, factions: next };
    }, {
      onOptimistic: () => this.render()
    });
    if (game.combat && ("name" in patch || "color" in patch || "enabled" in patch)) {
      ui.combat?.render();
    }
  }

  async _handleDeleteFaction(factionId) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueFactionMutation(scene, (factions) => {
      const { factions: next } = deleteFaction(factions, factionId);
      return { save: true, factions: next };
    }, {
      onOptimistic: () => this.render()
    });
    if (game.combat) ui.combat?.render();
  }

  async _handleSetFactionRepresentative(factionId, tokenId) {
    const scene = getActiveScene();
    if (!scene) return;
    let oldRepId = null;
    await enqueueFactionMutation(scene, (factions) => {
      const cur = factions.find((f) => f.id === factionId);
      oldRepId = cur?.representativeTokenId ?? null;
      const { factions: next } = setFactionRepresentative(factions, factionId, tokenId);
      return { save: true, factions: next };
    }, {
      onOptimistic: () => this.render()
    });
    if (oldRepId && tokenId && oldRepId !== tokenId) {
      await transferCombatantSlot(scene, oldRepId, tokenId);
    }
    if (getInitiativeMode() === INITIATIVE_MODES.FACTION) {
      await consolidateFactionCombatants(scene, factionId);
    }
    if (game.combat) ui.combat?.render();
  }

  async _handleAutoPickFactionRep(factionId) {
    const scene = getActiveScene();
    if (!scene) return;
    const clusters = getSceneClusters(scene);
    const faction = getSceneFactions(scene).find((f) => f.id === factionId);
    if (!faction) return;
    const picked = pickFactionRepresentative(faction, clusters, {
      isLivingFn: (tid) => getTokenLifeStatus(scene, tid),
      excludeTokenIds: faction.representativeTokenId ? [faction.representativeTokenId] : []
    }) ?? pickFactionRepresentative(faction, clusters, {
      isLivingFn: (tid) => getTokenLifeStatus(scene, tid)
    });
    if (!picked) return;
    await this._handleSetFactionRepresentative(factionId, picked);
  }

  async _handleAssignClusterToFaction(factionId, clusterId) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueFactionMutation(scene, (factions) => {
      const { factions: next } = assignClusterToFaction(factions, factionId, clusterId);
      return { save: true, factions: next };
    }, {
      onOptimistic: () => this.render()
    });
    if (getInitiativeMode() === INITIATIVE_MODES.FACTION) {
      await consolidateFactionCombatants(scene, factionId);
    }
    if (game.combat) ui.combat?.render();
  }

  async _handleRemoveClusterFromFaction(factionId, clusterId) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueFactionMutation(scene, (factions) => {
      const { factions: next } = removeClusterFromFaction(factions, factionId, clusterId);
      return { save: true, factions: next };
    }, {
      onOptimistic: () => this.render()
    });
    if (game.combat) ui.combat?.render();
  }

  async _handleFactionAddSelectedTokens(factionId) {
    const selected = canvas?.tokens?.controlled ?? [];
    if (selected.length === 0) {
      ui.notifications?.warn(loc("CI.Notify.NoSelection"));
      return;
    }
    const tokenIds = selected.map((t) => t.document.id);
    await this.handleTokenDrop({ factionId, role: "faction-token", tokenIds });
  }

  async _handleRemoveTokenFromFaction(factionId, tokenId) {
    const scene = getActiveScene();
    if (!scene) return;
    await enqueueFactionMutation(scene, (factions) => {
      const { factions: next } = removeTokenFromFaction(factions, factionId, tokenId);
      return { save: true, factions: next };
    }, {
      onOptimistic: () => this.render()
    });
    if (game.combat) ui.combat?.render();
  }

  async _handleSaveSingleFactionPreset(factionId) {
    const scene = getActiveScene();
    const faction = getSceneFactions(scene).find((f) => f.id === factionId);
    if (!scene || !faction) return;

    const actorUuids = [];
    for (const tid of faction.tokenIds || []) {
      const uuid = resolveActorUuidFromToken(scene.tokens?.get(tid));
      if (uuid) actorUuids.push(uuid);
    }

    const current = getFactionPresets();
    const { presets: next, preset } = createFactionPreset(current, {
      name: faction.name,
      color: faction.color,
      dispositionFilter: faction.dispositionFilter,
      actorUuids,
      autoSuccession: faction.autoSuccession,
      syncEndTurn: faction.syncEndTurn,
      syncStartTurn: faction.syncStartTurn,
      allowClusterOverflow: Boolean(faction.allowClusterOverflow),
      notes: faction.notes
    });
    await saveFactionPresets(next);
    ui.notifications?.info(loc("CI.Faction.PresetSaved", { name: preset?.name || faction.name }));
    this.render();
  }

  async _handleSaveAllFactionPresets() {
    const scene = getActiveScene();
    const factions = getSceneFactions(scene);
    if (!scene || factions.length === 0) return;

    let presets = getFactionPresets();
    for (const faction of factions) {
      const actorUuids = [];
      for (const tid of faction.tokenIds || []) {
        const uuid = resolveActorUuidFromToken(scene.tokens?.get(tid));
        if (uuid) actorUuids.push(uuid);
      }
      const existing = presets.find((p) => p.name === faction.name);
      if (existing) {
        presets = presets.map((p) => (p.id === existing.id ? {
          ...p,
          color: faction.color,
          dispositionFilter: faction.dispositionFilter,
          actorUuids,
          autoSuccession: faction.autoSuccession,
          syncEndTurn: faction.syncEndTurn,
          syncStartTurn: faction.syncStartTurn,
          allowClusterOverflow: Boolean(faction.allowClusterOverflow)
        } : p));
      } else {
        presets = createFactionPreset(presets, {
          name: faction.name,
          color: faction.color,
          dispositionFilter: faction.dispositionFilter,
          actorUuids,
          autoSuccession: faction.autoSuccession,
          syncEndTurn: faction.syncEndTurn,
          syncStartTurn: faction.syncStartTurn,
          allowClusterOverflow: Boolean(faction.allowClusterOverflow)
        }).presets;
      }
    }
    await saveFactionPresets(presets);
    ui.notifications?.info(loc("CI.Faction.AllPresetsSaved", { count: factions.length }));
    this.render();
  }

  async _handleApplyFactionPresets() {
    const scene = getActiveScene();
    if (!scene) return;
    const presets = getFactionPresets();
    if (presets.length === 0) return;

    const clusters = getSceneClusters(scene);
    const tokens = [...(scene.tokens ?? [])];
    let createdCount = 0;

    await enqueueFactionMutation(scene, (factions) => {
      const res = applyFactionPresetsToScene(factions, presets, clusters, tokens);
      createdCount = res.createdCount;
      const withReps = res.factions.map((fac) => {
        if (fac.representativeTokenId) return fac;
        const picked = pickFactionRepresentative(fac, clusters, {
          isLivingFn: (tid) => getTokenLifeStatus(scene, tid)
        });
        return picked ? { ...fac, representativeTokenId: picked } : fac;
      });
      return { save: true, factions: withReps };
    }, {
      onOptimistic: () => this.render()
    });

    ui.notifications?.info(loc("CI.Faction.PresetsApplied", { count: createdCount }));
    if (game.combat) ui.combat?.render();
    this.render();
  }

  async _handleDeleteFactionPreset(presetId) {
    const current = getFactionPresets();
    const { presets: next } = deleteFactionPreset(current, presetId);
    await saveFactionPresets(next);
    this.render();
  }

  /* -------------------------------------------------------------------------- */
  /*  Badge Scale & Canvas Focus                                                */
  /* -------------------------------------------------------------------------- */

  syncBadgeScaleDisplay() {
    if (!this.rendered || !this.element) return;
    this._syncBadgeScaleDom(getBadgeScaleSetting());
  }

  _syncBadgeScaleDom(scale) {
    const root = this.element;
    if (!root) return;
    const fixed = clampBadgeScale(scale);
    const fixedStr = fixed.toFixed(1);
    const range = root.querySelector(".ci-scale-range");
    if (range && Math.abs(Number(range.value) - fixed) > 0.001) {
      range.value = fixedStr;
    }
    const valBtn = root.querySelector(".ci-scale-value");
    if (valBtn) {
      valBtn.textContent = `${fixedStr}x`;
      valBtn.classList.toggle("is-modified", Math.abs(fixed - BADGE_SCALE_DEFAULT) > 0.001);
    }
    const downBtn = root.querySelector('[data-action="badge-scale-down"]');
    if (downBtn) downBtn.disabled = fixed <= BADGE_SCALE_MIN + 0.001;
    const upBtn = root.querySelector('[data-action="badge-scale-up"]');
    if (upBtn) upBtn.disabled = fixed >= BADGE_SCALE_MAX - 0.001;
  }

  async _applyBadgeScale(rawScale) {
    const next = clampBadgeScale(rawScale);
    this._syncBadgeScaleDom(next);
    try {
      await game.settings?.set?.(MODULE_ID, SETTING_KEYS.BADGE_SCALE, next);
    } catch {
      // Ignore client storage write failure
    }
    refreshCanvasOverlay();
  }

  _focusCanvasToken(tokenId) {
    if (!canvas?.ready || !tokenId) return;
    const tok = canvas.tokens?.get(tokenId);
    if (!tok) return;
    tok.control({ releaseOthers: true });
    canvas.animatePan({ x: tok.center.x, y: tok.center.y, duration: 240 });
  }
}
