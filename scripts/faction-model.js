import { CLUSTER_PALETTE } from "./constants.js?v=1.2.3";

export const FACTION_DISPOSITIONS = Object.freeze({
  FRIENDLY: "friendly",
  HOSTILE: "hostile",
  NEUTRAL: "neutral",
  MANUAL: "manual"
});

const VALID_DISPOSITIONS = new Set(Object.values(FACTION_DISPOSITIONS));

let fallbackCounter = 0;

function generateId() {
  if (typeof globalThis?.foundry?.utils?.randomID === "function") {
    return globalThis.foundry.utils.randomID();
  }
  fallbackCounter += 1;
  return `cf_${Date.now().toString(36)}_${fallbackCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function locFaction(key, data, enFallback) {
  const i18n = globalThis?.game?.i18n;
  if (i18n) {
    const out = data && typeof i18n.format === "function"
      ? i18n.format(key, data)
      : (typeof i18n.localize === "function" ? i18n.localize(key) : key);
    if (typeof out === "string" && out && out !== key) return out;
  }
  return enFallback;
}

function normalizeDispositionFilter(raw) {
  const val = String(raw ?? FACTION_DISPOSITIONS.MANUAL).trim().toLowerCase();
  return VALID_DISPOSITIONS.has(val) ? val : FACTION_DISPOSITIONS.MANUAL;
}

function pickNextFactionColor(factions = []) {
  const used = new Set(factions.map((f) => f.color));
  for (const hex of CLUSTER_PALETTE) {
    if (!used.has(hex)) return hex;
  }
  return CLUSTER_PALETTE[factions.length % CLUSTER_PALETTE.length];
}

function cloneFaction(f) {
  return {
    id: String(f.id),
    name: String(f.name ?? ""),
    color: String(f.color ?? CLUSTER_PALETTE[0]),
    enabled: f.enabled !== false,
    representativeTokenId: f.representativeTokenId ? String(f.representativeTokenId) : null,
    clusterIds: Array.isArray(f.clusterIds) ? f.clusterIds.map(String) : [],
    tokenIds: Array.isArray(f.tokenIds) ? f.tokenIds.map(String) : [],
    dispositionFilter: normalizeDispositionFilter(f.dispositionFilter),
    initiative: typeof f.initiative === "number" && Number.isFinite(f.initiative) ? f.initiative : null,
    autoSuccession: f.autoSuccession !== false,
    syncEndTurn: f.syncEndTurn !== false,
    syncStartTurn: f.syncStartTurn !== false,
    allowClusterOverflow: Boolean(f.allowClusterOverflow),
    collapsed: Boolean(f.collapsed),
    notes: String(f.notes ?? "")
  };
}

/**
 * Normalize scene factions and enforce exclusivity:
 * - Each faction has a unique id.
 * - Each clusterId belongs to at most one faction.
 * - Each loose tokenId belongs to at most one faction.
 */
export function normalizeFactions(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const seenIds = new Set();
  const claimedClusters = new Set();
  const claimedTokens = new Set();
  const result = [];

  for (let i = 0; i < list.length; i += 1) {
    const src = list[i];
    if (!src || typeof src !== "object") continue;

    let id = typeof src.id === "string" && src.id.trim() ? src.id.trim() : generateId();
    while (seenIds.has(id)) id = generateId();
    seenIds.add(id);

    const name = typeof src.name === "string" && src.name.trim()
      ? src.name.trim()
      : locFaction("CI.Faction.DefaultName", { index: result.length + 1 }, `Faction ${result.length + 1}`);
    const color = typeof src.color === "string" && /^#[0-9a-fA-F]{6}$/.test(src.color.trim())
      ? src.color.trim()
      : CLUSTER_PALETTE[result.length % CLUSTER_PALETTE.length];

    const clusterIds = [];
    for (const cid of Array.isArray(src.clusterIds) ? src.clusterIds : []) {
      const clean = typeof cid === "string" ? cid.trim() : "";
      if (!clean || claimedClusters.has(clean)) continue;
      claimedClusters.add(clean);
      clusterIds.push(clean);
    }

    const tokenIds = [];
    for (const tid of Array.isArray(src.tokenIds) ? src.tokenIds : []) {
      const clean = typeof tid === "string" ? tid.trim() : "";
      if (!clean || claimedTokens.has(clean)) continue;
      claimedTokens.add(clean);
      tokenIds.push(clean);
    }

    const representativeTokenId = typeof src.representativeTokenId === "string" && src.representativeTokenId.trim()
      ? src.representativeTokenId.trim()
      : null;

    result.push({
      id,
      name,
      color,
      enabled: src.enabled !== false,
      representativeTokenId,
      clusterIds,
      tokenIds,
      dispositionFilter: normalizeDispositionFilter(src.dispositionFilter),
      initiative: typeof src.initiative === "number" && Number.isFinite(src.initiative) ? src.initiative : null,
      autoSuccession: src.autoSuccession !== false,
      syncEndTurn: src.syncEndTurn !== false,
      syncStartTurn: src.syncStartTurn !== false,
      allowClusterOverflow: Boolean(src.allowClusterOverflow),
      collapsed: Boolean(src.collapsed),
      notes: typeof src.notes === "string" ? src.notes : ""
    });
  }

  return result;
}

export function createFaction(factions, options = {}) {
  const next = factions.map(cloneFaction);
  const newFaction = {
    id: options.id || generateId(),
    name: (options.name && String(options.name).trim())
      || locFaction("CI.Faction.DefaultName", { index: next.length + 1 }, `Faction ${next.length + 1}`),
    color: options.color || pickNextFactionColor(next),
    enabled: options.enabled !== false,
    representativeTokenId: options.representativeTokenId ? String(options.representativeTokenId).trim() : null,
    clusterIds: [],
    tokenIds: [],
    dispositionFilter: normalizeDispositionFilter(options.dispositionFilter),
    initiative: typeof options.initiative === "number" && Number.isFinite(options.initiative) ? options.initiative : null,
    autoSuccession: options.autoSuccession !== false,
    syncEndTurn: options.syncEndTurn !== false,
    syncStartTurn: options.syncStartTurn !== false,
    allowClusterOverflow: Boolean(options.allowClusterOverflow),
    collapsed: Boolean(options.collapsed),
    notes: options.notes ? String(options.notes) : ""
  };
  next.push(newFaction);

  let working = next;
  if (Array.isArray(options.clusterIds)) {
    for (const cid of options.clusterIds) {
      working = assignClusterToFaction(working, newFaction.id, cid).factions;
    }
  }
  if (Array.isArray(options.tokenIds) && options.tokenIds.length > 0) {
    working = assignTokensToFaction(working, newFaction.id, options.tokenIds).factions;
  }

  const normalized = normalizeFactions(working);
  const created = normalized.find((f) => f.id === newFaction.id) ?? null;
  return { factions: normalized, faction: created };
}

export function updateFactionMeta(factions, factionId, patch = {}) {
  const next = factions.map((f) => {
    if (f.id !== factionId) return cloneFaction(f);
    const updated = cloneFaction(f);
    if (typeof patch.name === "string" && patch.name.trim()) updated.name = patch.name.trim();
    if (typeof patch.color === "string" && /^#[0-9a-fA-F]{6}$/.test(patch.color.trim())) {
      updated.color = patch.color.trim();
    }
    if (typeof patch.enabled === "boolean") updated.enabled = patch.enabled;
    if ("representativeTokenId" in patch) {
      updated.representativeTokenId = patch.representativeTokenId
        ? String(patch.representativeTokenId).trim()
        : null;
    }
    if (typeof patch.dispositionFilter === "string") {
      updated.dispositionFilter = normalizeDispositionFilter(patch.dispositionFilter);
    }
    if ("initiative" in patch) {
      updated.initiative = typeof patch.initiative === "number" && Number.isFinite(patch.initiative)
        ? patch.initiative
        : null;
    }
    if (typeof patch.autoSuccession === "boolean") updated.autoSuccession = patch.autoSuccession;
    if (typeof patch.syncEndTurn === "boolean") updated.syncEndTurn = patch.syncEndTurn;
    if (typeof patch.syncStartTurn === "boolean") updated.syncStartTurn = patch.syncStartTurn;
    if (typeof patch.allowClusterOverflow === "boolean") updated.allowClusterOverflow = patch.allowClusterOverflow;
    if (typeof patch.collapsed === "boolean") updated.collapsed = patch.collapsed;
    if (typeof patch.notes === "string") updated.notes = patch.notes;
    return updated;
  });
  return { factions: normalizeFactions(next) };
}

export function deleteFaction(factions, factionId) {
  return { factions: factions.filter((f) => f.id !== factionId).map(cloneFaction) };
}

export function assignClusterToFaction(factions, factionId, clusterId) {
  const cid = typeof clusterId === "string" ? clusterId.trim() : "";
  if (!cid || !factions.some((f) => f.id === factionId)) {
    return { factions: factions.map(cloneFaction), changed: false };
  }

  let changed = false;
  const next = factions.map((f) => {
    const copy = cloneFaction(f);
    if (copy.id === factionId) {
      if (!copy.clusterIds.includes(cid)) {
        copy.clusterIds.push(cid);
        changed = true;
      }
    } else if (copy.clusterIds.includes(cid)) {
      copy.clusterIds = copy.clusterIds.filter((id) => id !== cid);
      changed = true;
    }
    return copy;
  });
  return { factions: normalizeFactions(next), changed };
}

export function removeClusterFromFaction(factions, factionId, clusterId) {
  const cid = typeof clusterId === "string" ? clusterId.trim() : "";
  if (!cid) return { factions: factions.map(cloneFaction), changed: false };
  let changed = false;
  const next = factions.map((f) => {
    const copy = cloneFaction(f);
    if ((!factionId || copy.id === factionId) && copy.clusterIds.includes(cid)) {
      copy.clusterIds = copy.clusterIds.filter((id) => id !== cid);
      changed = true;
    }
    return copy;
  });
  return { factions: next, changed };
}

export function assignTokensToFaction(factions, factionId, tokenIds) {
  const ids = (Array.isArray(tokenIds) ? tokenIds : [tokenIds])
    .map((x) => (x ? String(x).trim() : ""))
    .filter(Boolean);
  if (ids.length === 0 || !factions.some((f) => f.id === factionId)) {
    return { factions: factions.map(cloneFaction), addedCount: 0 };
  }

  const idSet = new Set(ids);
  let addedCount = 0;
  const next = factions.map((f) => {
    const copy = cloneFaction(f);
    if (copy.id === factionId) {
      for (const tid of ids) {
        if (!copy.tokenIds.includes(tid)) {
          copy.tokenIds.push(tid);
          addedCount += 1;
        }
      }
    } else {
      copy.tokenIds = copy.tokenIds.filter((t) => !idSet.has(t));
      if (copy.representativeTokenId && idSet.has(copy.representativeTokenId)) {
        copy.representativeTokenId = null;
      }
    }
    return copy;
  });
  return { factions: normalizeFactions(next), addedCount };
}

export function removeTokenFromFaction(factions, factionId, tokenId) {
  const tid = typeof tokenId === "string" ? tokenId.trim() : "";
  if (!tid) return { factions: factions.map(cloneFaction), changed: false };
  let changed = false;
  const next = factions.map((f) => {
    const copy = cloneFaction(f);
    if (!factionId || copy.id === factionId) {
      if (copy.tokenIds.includes(tid)) {
        copy.tokenIds = copy.tokenIds.filter((t) => t !== tid);
        changed = true;
      }
      if (copy.representativeTokenId === tid) {
        copy.representativeTokenId = null;
        changed = true;
      }
    }
    return copy;
  });
  return { factions: next, changed };
}

export function setFactionRepresentative(factions, factionId, tokenId) {
  const tid = tokenId ? String(tokenId).trim() : null;
  const target = factions.find((f) => f.id === factionId);
  if (!target) return { factions: factions.map(cloneFaction), oldRepId: null, changed: false };
  const oldRepId = target.representativeTokenId;
  if (oldRepId === tid) {
    return { factions: factions.map(cloneFaction), oldRepId, changed: false };
  }
  const next = factions.map((f) => {
    if (f.id !== factionId) return cloneFaction(f);
    const copy = cloneFaction(f);
    copy.representativeTokenId = tid;
    return copy;
  });
  return { factions: normalizeFactions(next), oldRepId, changed: true };
}

export function findFactionByCluster(factions, clusterId) {
  if (!clusterId || !Array.isArray(factions)) return null;
  const cid = String(clusterId);
  for (const faction of factions) {
    if (Array.isArray(faction.clusterIds) && faction.clusterIds.includes(cid)) {
      return faction;
    }
  }
  return null;
}

export function findFactionByToken(factions, clusters, tokenId) {
  if (!tokenId || !Array.isArray(factions)) return null;
  const tid = String(tokenId);
  const clusterById = new Map();
  for (const c of Array.isArray(clusters) ? clusters : []) {
    clusterById.set(c.id, c);
  }

  for (const faction of factions) {
    if (faction.representativeTokenId === tid) {
      let owningCluster = null;
      for (const cid of faction.clusterIds ?? []) {
        const c = clusterById.get(cid);
        if (c && (c.leaderId === tid || c.memberIds.includes(tid) || c.fallenIds.includes(tid))) {
          owningCluster = c;
          break;
        }
      }
      return { faction, source: "representative", cluster: owningCluster };
    }
    for (const cid of faction.clusterIds ?? []) {
      const c = clusterById.get(cid);
      if (!c) continue;
      if (c.leaderId === tid || c.memberIds.includes(tid) || c.fallenIds.includes(tid)) {
        return { faction, source: "cluster", cluster: c };
      }
    }
    if (Array.isArray(faction.tokenIds) && faction.tokenIds.includes(tid)) {
      return { faction, source: "token", cluster: null };
    }
  }
  return null;
}

/**
 * Collect all unique token IDs belonging to a faction (deduplicated across representative,
 * all nested clusters' leaders/subordinates[/fallen], and loose faction tokens).
 */
export function collectFactionMemberTokenIds(faction, clusters = [], { includeFallen = false } = {}) {
  if (!faction || typeof faction !== "object") return [];
  const seen = new Set();
  const ordered = [];
  const push = (raw) => {
    const id = raw ? String(raw).trim() : "";
    if (!id || seen.has(id)) return;
    seen.add(id);
    ordered.push(id);
  };

  const clusterById = new Map();
  for (const c of Array.isArray(clusters) ? clusters : []) {
    clusterById.set(c.id, c);
  }

  if (faction.representativeTokenId) {
    push(faction.representativeTokenId);
  }

  for (const cid of Array.isArray(faction.clusterIds) ? faction.clusterIds : []) {
    const cluster = clusterById.get(cid);
    if (!cluster) continue;
    if (cluster.leaderId) push(cluster.leaderId);
    for (const mid of Array.isArray(cluster.memberIds) ? cluster.memberIds : []) {
      push(mid);
    }
    if (includeFallen) {
      for (const fid of Array.isArray(cluster.fallenIds) ? cluster.fallenIds : []) {
        push(fid);
      }
    }
  }

  for (const tid of Array.isArray(faction.tokenIds) ? faction.tokenIds : []) {
    push(tid);
  }

  return ordered;
}

/**
 * Pick the best living representative token for a faction.
 * Priority: current representative -> nested cluster leaders -> loose faction tokens -> cluster subordinates.
 * Within each group, conscious units take priority over unconscious ones.
 */
export function pickFactionRepresentative(
  faction,
  clusters = [],
  { isLivingFn = null, excludeTokenIds = [] } = {}
) {
  if (!faction || typeof faction !== "object") return null;
  const check = typeof isLivingFn === "function" ? isLivingFn : () => true;
  const excluded = excludeTokenIds instanceof Set ? excludeTokenIds : new Set(excludeTokenIds);

  const clusterById = new Map();
  for (const c of Array.isArray(clusters) ? clusters : []) {
    clusterById.set(c.id, c);
  }

  const orderedGroups = [];
  if (faction.representativeTokenId) {
    orderedGroups.push([faction.representativeTokenId]);
  }

  const clusterLeaders = [];
  const clusterSubs = [];
  for (const cid of Array.isArray(faction.clusterIds) ? faction.clusterIds : []) {
    const c = clusterById.get(cid);
    if (!c) continue;
    if (c.leaderId) clusterLeaders.push(c.leaderId);
    for (const mid of Array.isArray(c.memberIds) ? c.memberIds : []) {
      clusterSubs.push(mid);
    }
  }

  orderedGroups.push(clusterLeaders);
  orderedGroups.push(Array.isArray(faction.tokenIds) ? faction.tokenIds : []);
  orderedGroups.push(clusterSubs);

  let firstUnconscious = null;
  const seen = new Set();

  for (const group of orderedGroups) {
    for (const rawId of group) {
      const tid = rawId ? String(rawId).trim() : "";
      if (!tid || seen.has(tid) || excluded.has(tid)) continue;
      seen.add(tid);
      const status = check(tid);
      if (status === "conscious" || status === true) {
        return tid;
      }
      if (status === "unconscious" && !firstUnconscious) {
        firstUnconscious = tid;
      }
    }
  }

  return firstUnconscious;
}

/**
 * Aggregate deduplicated total HP and alive/total counts for a faction across
 * all nested clusters and loose tokens.
 */
export function computeFactionTotalHp(faction, clusters, sceneOrResolver, { isAliveFn = null } = {}) {
  if (!faction || typeof faction !== "object") {
    return { totalHpVal: null, totalHpMax: null, totalHpPct: 0, aliveCount: 0, totalCount: 0 };
  }

  const resolveToken = typeof sceneOrResolver === "function"
    ? sceneOrResolver
    : (tokenId) => {
        const td = sceneOrResolver?.tokens?.get?.(tokenId);
        if (!td) return null;
        const hp = td.actor?.system?.attributes?.hp ?? td.system?.attributes?.hp;
        const hpVal = typeof hp?.value === "number" && Number.isFinite(hp.value) ? hp.value : null;
        const hpMax = typeof hp?.max === "number" && Number.isFinite(hp.max) ? hp.max : null;
        const alive = typeof isAliveFn === "function"
          ? Boolean(isAliveFn(sceneOrResolver, tokenId))
          : (hpVal !== null ? hpVal > 0 : true);
        return { alive, hpVal, hpMax };
      };

  const activeIds = collectFactionMemberTokenIds(faction, clusters, { includeFallen: false });
  const allIdsWithFallen = collectFactionMemberTokenIds(faction, clusters, { includeFallen: true });
  const activeSet = new Set(activeIds);

  let hasNumericHp = false;
  let sumVal = 0;
  let sumMax = 0;
  let aliveCount = 0;
  let totalCount = 0;

  for (const tid of allIdsWithFallen) {
    const snap = resolveToken(tid);
    if (!snap) continue;
    const isActive = activeSet.has(tid);
    if (isActive) {
      totalCount += 1;
      if (snap.alive) aliveCount += 1;
    }
    const hpVal = typeof snap.hpVal === "number" && Number.isFinite(snap.hpVal) ? snap.hpVal : null;
    const hpMax = typeof snap.hpMax === "number" && Number.isFinite(snap.hpMax) ? snap.hpMax : null;
    if (hpVal !== null || hpMax !== null) hasNumericHp = true;
    if (hpMax !== null && hpMax > 0) sumMax += hpMax;
    if (isActive && snap.alive && hpVal !== null) {
      sumVal += Math.max(0, hpVal);
    }
  }

  if (!hasNumericHp) {
    return { totalHpVal: null, totalHpMax: null, totalHpPct: 0, aliveCount, totalCount };
  }

  const totalHpPct = sumMax > 0
    ? Math.max(0, Math.min(100, Math.round((sumVal / sumMax) * 100)))
    : 0;

  return {
    totalHpVal: sumVal,
    totalHpMax: sumMax,
    totalHpPct,
    aliveCount,
    totalCount
  };
}

export function pruneMissingFactionReferences(factions, validClusterIds, validTokenIds) {
  const validClusters = validClusterIds instanceof Set ? validClusterIds : new Set(validClusterIds);
  const validTokens = validTokenIds instanceof Set ? validTokenIds : new Set(validTokenIds);
  let changed = false;

  const next = factions.map((f) => {
    const copy = cloneFaction(f);
    const nextClusters = copy.clusterIds.filter((cid) => validClusters.has(cid));
    if (nextClusters.length !== copy.clusterIds.length) {
      copy.clusterIds = nextClusters;
      changed = true;
    }
    const nextTokens = copy.tokenIds.filter((tid) => validTokens.has(tid));
    if (nextTokens.length !== copy.tokenIds.length) {
      copy.tokenIds = nextTokens;
      changed = true;
    }
    if (copy.representativeTokenId && !validTokens.has(copy.representativeTokenId)) {
      copy.representativeTokenId = null;
      changed = true;
    }
    return copy;
  });

  return { factions: next, changed };
}

function classifyTokenDisposition(tokenDoc) {
  if (!tokenDoc) return FACTION_DISPOSITIONS.NEUTRAL;
  const actor = tokenDoc.actor;
  if (actor?.hasPlayerOwner || actor?.type === "character" || (tokenDoc.disposition ?? 0) >= 1) {
    return FACTION_DISPOSITIONS.FRIENDLY;
  }
  if ((tokenDoc.disposition ?? 0) <= -1) {
    return FACTION_DISPOSITIONS.HOSTILE;
  }
  return FACTION_DISPOSITIONS.NEUTRAL;
}

/**
 * Automatically group unassigned clusters and loose scene tokens into Friendly / Hostile / Neutral factions.
 */
export function buildAutoGroupedFactionsByDisposition(existingFactions = [], clusters = [], sceneTokens = []) {
  const tokenMap = new Map();
  for (const td of sceneTokens ?? []) {
    if (td?.id) tokenMap.set(String(td.id), td);
  }

  const clusterTokenSet = new Set();
  for (const c of clusters ?? []) {
    if (c.leaderId) clusterTokenSet.add(c.leaderId);
    for (const m of c.memberIds ?? []) clusterTokenSet.add(m);
    for (const f of c.fallenIds ?? []) clusterTokenSet.add(f);
  }

  const assignedClusters = new Set();
  const assignedTokens = new Set();
  for (const fac of existingFactions ?? []) {
    for (const cid of fac.clusterIds ?? []) assignedClusters.add(cid);
    for (const tid of fac.tokenIds ?? []) assignedTokens.add(tid);
  }

  const buckets = {
    [FACTION_DISPOSITIONS.FRIENDLY]: { clusterIds: [], tokenIds: [] },
    [FACTION_DISPOSITIONS.HOSTILE]: { clusterIds: [], tokenIds: [] },
    [FACTION_DISPOSITIONS.NEUTRAL]: { clusterIds: [], tokenIds: [] }
  };

  for (const c of clusters ?? []) {
    if (assignedClusters.has(c.id)) continue;
    const sampleId = c.leaderId ?? c.memberIds?.[0] ?? null;
    const disp = classifyTokenDisposition(sampleId ? tokenMap.get(sampleId) : null);
    buckets[disp].clusterIds.push(c.id);
  }

  for (const [tid, td] of tokenMap.entries()) {
    if (clusterTokenSet.has(tid) || assignedTokens.has(tid)) continue;
    const disp = classifyTokenDisposition(td);
    buckets[disp].tokenIds.push(tid);
  }

  const bucketDefs = [
    {
      key: FACTION_DISPOSITIONS.FRIENDLY,
      name: locFaction("CI.Faction.AutoFriendly", null, "Allies / Party"),
      color: "#2fb380"
    },
    {
      key: FACTION_DISPOSITIONS.HOSTILE,
      name: locFaction("CI.Faction.AutoHostile", null, "Hostile Forces"),
      color: "#d9485f"
    },
    {
      key: FACTION_DISPOSITIONS.NEUTRAL,
      name: locFaction("CI.Faction.AutoNeutral", null, "Neutral Forces"),
      color: "#d4a656"
    }
  ];

  let working = existingFactions.map(cloneFaction);
  let createdFactions = 0;
  let assignedCount = 0;

  for (const def of bucketDefs) {
    const bucket = buckets[def.key];
    if (bucket.clusterIds.length === 0 && bucket.tokenIds.length === 0) continue;

    let existing = working.find((f) => f.dispositionFilter === def.key);
    if (!existing) {
      const created = createFaction(working, {
        name: def.name,
        color: def.color,
        dispositionFilter: def.key,
        clusterIds: bucket.clusterIds,
        tokenIds: bucket.tokenIds
      });
      working = created.factions;
      createdFactions += 1;
      assignedCount += bucket.clusterIds.length + bucket.tokenIds.length;
    } else {
      for (const cid of bucket.clusterIds) {
        working = assignClusterToFaction(working, existing.id, cid).factions;
        assignedCount += 1;
      }
      if (bucket.tokenIds.length > 0) {
        const res = assignTokensToFaction(working, existing.id, bucket.tokenIds);
        working = res.factions;
        assignedCount += res.addedCount;
      }
    }
  }

  return { factions: normalizeFactions(working), createdFactions, assignedCount };
}

/* -------------------------------------------------------------------------- */
/*  Cross-Scene Faction Presets (GM-private scope: "user")                    */
/* -------------------------------------------------------------------------- */

function cloneFactionPreset(p) {
  return {
    id: String(p.id),
    name: String(p.name ?? ""),
    color: String(p.color ?? CLUSTER_PALETTE[0]),
    dispositionFilter: normalizeDispositionFilter(p.dispositionFilter),
    clusterPresetIds: Array.isArray(p.clusterPresetIds) ? p.clusterPresetIds.map(String) : [],
    actorUuids: Array.isArray(p.actorUuids) ? p.actorUuids.map(String) : [],
    autoSuccession: p.autoSuccession !== false,
    syncEndTurn: p.syncEndTurn !== false,
    syncStartTurn: p.syncStartTurn !== false,
    allowClusterOverflow: Boolean(p.allowClusterOverflow),
    notes: String(p.notes ?? "")
  };
}

export function normalizeFactionPresets(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const seen = new Set();
  const out = [];

  for (let i = 0; i < list.length; i += 1) {
    const src = list[i];
    if (!src || typeof src !== "object") continue;

    let id = typeof src.id === "string" && src.id.trim() ? src.id.trim() : generateId();
    while (seen.has(id)) id = generateId();
    seen.add(id);

    const name = typeof src.name === "string" && src.name.trim()
      ? src.name.trim()
      : locFaction("CI.Faction.DefaultName", { index: out.length + 1 }, `Faction ${out.length + 1}`);
    const color = typeof src.color === "string" && /^#[0-9a-fA-F]{6}$/.test(src.color.trim())
      ? src.color.trim()
      : CLUSTER_PALETTE[out.length % CLUSTER_PALETTE.length];

    const clusterPresetIds = [];
    const seenC = new Set();
    for (const cid of Array.isArray(src.clusterPresetIds) ? src.clusterPresetIds : []) {
      const clean = typeof cid === "string" ? cid.trim() : "";
      if (!clean || seenC.has(clean)) continue;
      seenC.add(clean);
      clusterPresetIds.push(clean);
    }

    const actorUuids = [];
    const seenA = new Set();
    for (const uuid of Array.isArray(src.actorUuids) ? src.actorUuids : []) {
      const clean = typeof uuid === "string" ? uuid.trim() : "";
      if (!clean || seenA.has(clean)) continue;
      seenA.add(clean);
      actorUuids.push(clean);
    }

    out.push({
      id,
      name,
      color,
      dispositionFilter: normalizeDispositionFilter(src.dispositionFilter),
      clusterPresetIds,
      actorUuids,
      autoSuccession: src.autoSuccession !== false,
      syncEndTurn: src.syncEndTurn !== false,
      syncStartTurn: src.syncStartTurn !== false,
      allowClusterOverflow: Boolean(src.allowClusterOverflow),
      notes: typeof src.notes === "string" ? src.notes : ""
    });
  }

  return out;
}

export function createFactionPreset(presets, options = {}) {
  const next = normalizeFactionPresets(presets).map(cloneFactionPreset);
  const preset = {
    id: options.id || generateId(),
    name: (options.name && String(options.name).trim())
      || locFaction("CI.Faction.DefaultName", { index: next.length + 1 }, `Faction ${next.length + 1}`),
    color: options.color || pickNextFactionColor(next),
    dispositionFilter: normalizeDispositionFilter(options.dispositionFilter),
    clusterPresetIds: Array.isArray(options.clusterPresetIds) ? options.clusterPresetIds.map(String) : [],
    actorUuids: Array.isArray(options.actorUuids) ? options.actorUuids.map(String) : [],
    autoSuccession: options.autoSuccession !== false,
    syncEndTurn: options.syncEndTurn !== false,
    syncStartTurn: options.syncStartTurn !== false,
    allowClusterOverflow: Boolean(options.allowClusterOverflow),
    notes: options.notes ? String(options.notes) : ""
  };
  next.push(preset);
  const normalized = normalizeFactionPresets(next);
  return { presets: normalized, preset: normalized.find((p) => p.id === preset.id) ?? null };
}

export function updateFactionPreset(presets, presetId, patch = {}) {
  const next = normalizeFactionPresets(presets).map((p) => {
    if (p.id !== presetId) return cloneFactionPreset(p);
    const updated = cloneFactionPreset(p);
    if (typeof patch.name === "string" && patch.name.trim()) updated.name = patch.name.trim();
    if (typeof patch.color === "string" && /^#[0-9a-fA-F]{6}$/.test(patch.color.trim())) {
      updated.color = patch.color.trim();
    }
    if (typeof patch.dispositionFilter === "string") {
      updated.dispositionFilter = normalizeDispositionFilter(patch.dispositionFilter);
    }
    if (Array.isArray(patch.clusterPresetIds)) updated.clusterPresetIds = patch.clusterPresetIds.map(String);
    if (Array.isArray(patch.actorUuids)) updated.actorUuids = patch.actorUuids.map(String);
    if (typeof patch.autoSuccession === "boolean") updated.autoSuccession = patch.autoSuccession;
    if (typeof patch.syncEndTurn === "boolean") updated.syncEndTurn = patch.syncEndTurn;
    if (typeof patch.syncStartTurn === "boolean") updated.syncStartTurn = patch.syncStartTurn;
    if (typeof patch.allowClusterOverflow === "boolean") updated.allowClusterOverflow = patch.allowClusterOverflow;
    if (typeof patch.notes === "string") updated.notes = patch.notes;
    return updated;
  });
  const normalized = normalizeFactionPresets(next);
  return { presets: normalized, preset: normalized.find((p) => p.id === presetId) ?? null };
}

export function deleteFactionPreset(presets, presetId) {
  return { presets: normalizeFactionPresets(presets).filter((p) => p.id !== presetId) };
}

/**
 * Instantiate scene factions from FactionPresets, matching scene tokens & clusters
 * by configured actorUuids and dispositionFilter.
 */
export function applyFactionPresetsToScene(existingFactions = [], presets = [], clusters = [], sceneTokens = []) {
  const normalizedPresets = normalizeFactionPresets(presets);
  let working = normalizeFactions(existingFactions);
  const tokenList = [...(sceneTokens ?? [])].filter((td) => td?.id);

  const clusterTokenSet = new Set();
  for (const c of clusters ?? []) {
    if (c.leaderId) clusterTokenSet.add(c.leaderId);
    for (const m of c.memberIds ?? []) clusterTokenSet.add(m);
    for (const f of c.fallenIds ?? []) clusterTokenSet.add(f);
  }

  let createdCount = 0;

  for (const preset of normalizedPresets) {
    let target = working.find((f) => f.name === preset.name);
    if (!target) {
      const res = createFaction(working, {
        name: preset.name,
        color: preset.color,
        dispositionFilter: preset.dispositionFilter,
        autoSuccession: preset.autoSuccession,
        syncEndTurn: preset.syncEndTurn,
        syncStartTurn: preset.syncStartTurn,
        allowClusterOverflow: Boolean(preset.allowClusterOverflow),
        notes: preset.notes
      });
      working = res.factions;
      target = res.faction;
      createdCount += 1;
    }
    if (!target) continue;

    const actorUuidSet = new Set(preset.actorUuids);
    if (actorUuidSet.size > 0) {
      const matchedTokenIds = [];
      for (const td of tokenList) {
        if (clusterTokenSet.has(td.id)) continue;
        const uuid = td.actor?.uuid ?? (td.actorId ? `Actor.${td.actorId}` : "");
        if (actorUuidSet.has(uuid) || (td.actorId && actorUuidSet.has(td.actorId))) {
          matchedTokenIds.push(td.id);
        }
      }
      if (matchedTokenIds.length > 0) {
        working = assignTokensToFaction(working, target.id, matchedTokenIds).factions;
      }
    }

    if (preset.dispositionFilter !== FACTION_DISPOSITIONS.MANUAL) {
      const tokenMap = new Map(tokenList.map((t) => [String(t.id), t]));
      for (const c of clusters ?? []) {
        if (findFactionByCluster(working, c.id)) continue;
        const sampleId = c.leaderId ?? c.memberIds?.[0] ?? null;
        if (classifyTokenDisposition(sampleId ? tokenMap.get(sampleId) : null) === preset.dispositionFilter) {
          working = assignClusterToFaction(working, target.id, c.id).factions;
        }
      }
      const dispTokenIds = [];
      for (const td of tokenList) {
        if (clusterTokenSet.has(td.id)) continue;
        if (findFactionByToken(working, clusters, td.id)) continue;
        if (classifyTokenDisposition(td) === preset.dispositionFilter) {
          dispTokenIds.push(td.id);
        }
      }
      if (dispTokenIds.length > 0) {
        working = assignTokensToFaction(working, target.id, dispTokenIds).factions;
      }
    }
  }

  return { factions: normalizeFactions(working), createdCount };
}
