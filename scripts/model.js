import {
  CLUSTER_PALETTE,
  FORMATION_TYPES,
  WAYPOINT_STRIDE_MODES
} from "./constants.js?v=1.2.3";

let fallbackCounter = 0;

const VALID_STRIDE_MODES = new Set(Object.values(WAYPOINT_STRIDE_MODES));
const VALID_FORMATIONS = new Set(Object.values(FORMATION_TYPES));

export function normalizeStrideMode(raw) {
  const s = String(raw ?? WAYPOINT_STRIDE_MODES.ONE).trim().toLowerCase();
  return VALID_STRIDE_MODES.has(s) ? s : WAYPOINT_STRIDE_MODES.ONE;
}

export function normalizeWaypoint(raw) {
  if (!raw || typeof raw !== "object") return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    levelId: typeof raw.levelId === "string" && raw.levelId.trim() ? raw.levelId.trim() : null,
    label: typeof raw.label === "string" ? raw.label.trim() : ""
  };
}

export function normalizeFormationType(raw) {
  const s = String(raw ?? FORMATION_TYPES.COMPACT).trim().toLowerCase();
  return VALID_FORMATIONS.has(s) ? s : FORMATION_TYPES.COMPACT;
}

export function normalizeClusterPreset(raw, index = 0) {
  const src = raw && typeof raw === "object" ? raw : {};
  const id = typeof src.id === "string" && src.id.trim() ? src.id.trim() : generateId();
  const name = typeof src.name === "string" && src.name.trim()
    ? src.name.trim()
    : locModel("CI.Preset.DefaultName", { index: index + 1 }, `Preset ${index + 1}`);
  const color = typeof src.color === "string" && /^#[0-9a-fA-F]{6}$/.test(src.color.trim())
    ? src.color.trim()
    : CLUSTER_PALETTE[index % CLUSTER_PALETTE.length];
  const leaderActorUuid = typeof src.leaderActorUuid === "string" && src.leaderActorUuid.trim()
    ? src.leaderActorUuid.trim()
    : null;
  const leaderName = typeof src.leaderName === "string" ? src.leaderName.trim() : "";
  const leaderImg = typeof src.leaderImg === "string" ? src.leaderImg.trim() : "";

  const subordinates = [];
  const rawSubs = Array.isArray(src.subordinates) ? src.subordinates : [];
  for (let i = 0; i < rawSubs.length; i += 1) {
    const sub = rawSubs[i];
    if (!sub || typeof sub !== "object") continue;
    const actorUuid = typeof sub.actorUuid === "string" ? sub.actorUuid.trim() : "";
    if (!actorUuid) continue;
    const count = Math.max(1, Math.min(200, Math.trunc(Number(sub.count) || 1)));
    subordinates.push({
      actorUuid,
      name: typeof sub.name === "string" ? sub.name.trim() : "",
      img: typeof sub.img === "string" ? sub.img.trim() : "",
      count
    });
  }

  return {
    id,
    name,
    color,
    leaderActorUuid,
    leaderName,
    leaderImg,
    subordinates,
    formation: normalizeFormationType(src.formation),
    autoSuccession: src.autoSuccession !== false,
    syncEndTurn: src.syncEndTurn !== false,
    syncStartTurn: src.syncStartTurn !== false,
    overflowDamage: src.overflowDamage !== false,
    autoAdvanceOnTurnStart: Boolean(src.autoAdvanceOnTurnStart),
    waypointStrideMode: normalizeStrideMode(src.waypointStrideMode),
    notes: typeof src.notes === "string" ? src.notes : ""
  };
}

export function normalizeClusterPresets(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const src = list[i];
    if (!src || typeof src !== "object") continue;
    const norm = normalizeClusterPreset(src, out.length);
    while (seen.has(norm.id)) norm.id = generateId();
    seen.add(norm.id);
    out.push(norm);
  }
  return out;
}

function locModel(key, data, enFallback) {
  const i18n = globalThis?.game?.i18n;
  if (i18n) {
    const out = data && typeof i18n.format === "function"
      ? i18n.format(key, data)
      : (typeof i18n.localize === "function" ? i18n.localize(key) : key);
    if (typeof out === "string" && out && out !== key) return out;
  }
  return enFallback;
}

function generateId() {
  if (typeof globalThis?.foundry?.utils?.randomID === "function") {
    return globalThis.foundry.utils.randomID();
  }
  fallbackCounter += 1;
  return `ci_${Date.now().toString(36)}_${fallbackCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function cloneCluster(c) {
  return {
    id: String(c.id),
    name: String(c.name ?? ""),
    color: String(c.color ?? CLUSTER_PALETTE[0]),
    leaderId: c.leaderId ? String(c.leaderId) : null,
    memberIds: Array.isArray(c.memberIds) ? c.memberIds.map(String) : [],
    fallenIds: Array.isArray(c.fallenIds) ? c.fallenIds.map(String) : [],
    collapsed: Boolean(c.collapsed),
    autoSuccession: c.autoSuccession !== false,
    syncEndTurn: c.syncEndTurn !== false,
    syncStartTurn: c.syncStartTurn !== false,
    overflowDamage: c.overflowDamage !== false,
    waypoint: normalizeWaypoint(c.waypoint),
    waypointStrideMode: normalizeStrideMode(c.waypointStrideMode),
    autoAdvanceOnTurnStart: Boolean(c.autoAdvanceOnTurnStart),
    notes: String(c.notes ?? "")
  };
}

export function pickNextColor(clusters = []) {
  const used = new Set(clusters.map((c) => c.color));
  for (const hex of CLUSTER_PALETTE) {
    if (!used.has(hex)) return hex;
  }
  return CLUSTER_PALETTE[clusters.length % CLUSTER_PALETTE.length];
}

/**
 * Normalize clusters array and enforce invariants:
 * - Each cluster has valid fields and unique id.
 * - Each tokenId appears at most once across ALL clusters (leader > member > fallen).
 */
export function normalizeClusters(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const seenClusterIds = new Set();
  const claimedTokens = new Set();
  const result = [];

  for (let i = 0; i < list.length; i += 1) {
    const src = list[i];
    if (!src || typeof src !== "object") continue;

    let id = typeof src.id === "string" && src.id.trim() ? src.id.trim() : generateId();
    while (seenClusterIds.has(id)) id = generateId();
    seenClusterIds.add(id);

    const name = typeof src.name === "string" && src.name.trim()
      ? src.name.trim()
      : locModel("CI.Model.DefaultClusterName", { index: result.length + 1 }, `Cluster ${result.length + 1}`);
    const color = typeof src.color === "string" && /^#[0-9a-fA-F]{6}$/.test(src.color.trim())
      ? src.color.trim()
      : CLUSTER_PALETTE[result.length % CLUSTER_PALETTE.length];

    let leaderId = typeof src.leaderId === "string" && src.leaderId.trim() ? src.leaderId.trim() : null;
    if (leaderId) {
      if (claimedTokens.has(leaderId)) {
        leaderId = null;
      } else {
        claimedTokens.add(leaderId);
      }
    }

    const memberIds = [];
    for (const mid of Array.isArray(src.memberIds) ? src.memberIds : []) {
      const clean = typeof mid === "string" ? mid.trim() : "";
      if (!clean || claimedTokens.has(clean)) continue;
      claimedTokens.add(clean);
      memberIds.push(clean);
    }

    const fallenIds = [];
    for (const fid of Array.isArray(src.fallenIds) ? src.fallenIds : []) {
      const clean = typeof fid === "string" ? fid.trim() : "";
      if (!clean || claimedTokens.has(clean)) continue;
      claimedTokens.add(clean);
      fallenIds.push(clean);
    }

    result.push({
      id,
      name,
      color,
      leaderId,
      memberIds,
      fallenIds,
      collapsed: Boolean(src.collapsed),
      autoSuccession: src.autoSuccession !== false,
      syncEndTurn: src.syncEndTurn !== false,
      syncStartTurn: src.syncStartTurn !== false,
      overflowDamage: src.overflowDamage !== false,
      waypoint: normalizeWaypoint(src.waypoint),
      waypointStrideMode: normalizeStrideMode(src.waypointStrideMode),
      autoAdvanceOnTurnStart: Boolean(src.autoAdvanceOnTurnStart),
      notes: typeof src.notes === "string" ? src.notes : ""
    });
  }

  return result;
}

export function findClusterByToken(clusters, tokenId) {
  if (!tokenId) return null;
  const id = String(tokenId);
  for (const cluster of clusters) {
    if (cluster.leaderId === id) return { cluster, role: "leader" };
    if (cluster.memberIds.includes(id)) return { cluster, role: "member" };
    if (cluster.fallenIds.includes(id)) return { cluster, role: "fallen" };
  }
  return null;
}

export function getAllAssignedTokenIds(clusters) {
  const set = new Set();
  for (const c of clusters) {
    if (c.leaderId) set.add(c.leaderId);
    for (const m of c.memberIds) set.add(m);
    for (const f of c.fallenIds) set.add(f);
  }
  return set;
}

export function createCluster(clusters, options = {}) {
  const next = clusters.map(cloneCluster);
  const newCluster = {
    id: options.id || generateId(),
    name: (options.name && String(options.name).trim())
      || locModel("CI.Model.DefaultClusterName", { index: next.length + 1 }, `Cluster ${next.length + 1}`),
    color: options.color || pickNextColor(next),
    leaderId: null,
    memberIds: [],
    fallenIds: [],
    collapsed: false,
    autoSuccession: options.autoSuccession !== false,
    syncEndTurn: options.syncEndTurn !== false,
    syncStartTurn: options.syncStartTurn !== false,
    overflowDamage: options.overflowDamage !== false,
    waypoint: normalizeWaypoint(options.waypoint),
    waypointStrideMode: normalizeStrideMode(options.waypointStrideMode),
    autoAdvanceOnTurnStart: Boolean(options.autoAdvanceOnTurnStart),
    notes: options.notes ? String(options.notes) : ""
  };
  next.push(newCluster);

  let working = next;
  if (options.leaderId) {
    working = setClusterLeader(working, newCluster.id, options.leaderId).clusters;
  }
  if (Array.isArray(options.memberIds) && options.memberIds.length > 0) {
    working = addClusterMembers(working, newCluster.id, options.memberIds).clusters;
  }

  const created = working.find((c) => c.id === newCluster.id);
  return { clusters: normalizeClusters(working), cluster: created };
}

export function deleteCluster(clusters, clusterId) {
  const next = clusters.filter((c) => c.id !== clusterId).map(cloneCluster);
  return { clusters: next };
}

export function updateClusterMeta(clusters, clusterId, patch = {}) {
  const next = clusters.map((c) => {
    if (c.id !== clusterId) return cloneCluster(c);
    const updated = cloneCluster(c);
    if (typeof patch.name === "string" && patch.name.trim()) updated.name = patch.name.trim();
    if (typeof patch.color === "string" && /^#[0-9a-fA-F]{6}$/.test(patch.color.trim())) {
      updated.color = patch.color.trim();
    }
    if (typeof patch.collapsed === "boolean") updated.collapsed = patch.collapsed;
    if (typeof patch.autoSuccession === "boolean") updated.autoSuccession = patch.autoSuccession;
    if (typeof patch.syncEndTurn === "boolean") updated.syncEndTurn = patch.syncEndTurn;
    if (typeof patch.syncStartTurn === "boolean") updated.syncStartTurn = patch.syncStartTurn;
    if (typeof patch.overflowDamage === "boolean") updated.overflowDamage = patch.overflowDamage;
    if ("waypoint" in patch) updated.waypoint = normalizeWaypoint(patch.waypoint);
    if (typeof patch.waypointStrideMode === "string") {
      updated.waypointStrideMode = normalizeStrideMode(patch.waypointStrideMode);
    }
    if (typeof patch.autoAdvanceOnTurnStart === "boolean") {
      updated.autoAdvanceOnTurnStart = patch.autoAdvanceOnTurnStart;
    }
    if (typeof patch.notes === "string") updated.notes = patch.notes;
    return updated;
  });
  return { clusters: next };
}

export function setClusterWaypoint(clusters, clusterId, waypoint, options = {}) {
  const normalizedWp = normalizeWaypoint(waypoint);
  let changed = false;
  const next = clusters.map((c) => {
    if (c.id !== clusterId) return cloneCluster(c);
    const updated = cloneCluster(c);
    updated.waypoint = normalizedWp;
    if (typeof options.waypointStrideMode === "string") {
      updated.waypointStrideMode = normalizeStrideMode(options.waypointStrideMode);
    }
    if (typeof options.autoAdvanceOnTurnStart === "boolean") {
      updated.autoAdvanceOnTurnStart = options.autoAdvanceOnTurnStart;
    }
    changed = true;
    return updated;
  });
  return { clusters: next, changed };
}

export function clearClusterWaypoint(clusters, clusterId) {
  let changed = false;
  const next = clusters.map((c) => {
    if (c.id !== clusterId) return cloneCluster(c);
    const updated = cloneCluster(c);
    if (updated.waypoint !== null) changed = true;
    updated.waypoint = null;
    return updated;
  });
  return { clusters: next, changed };
}

export function removeTokenFromAllClusters(clusters, tokenId) {
  const id = String(tokenId);
  const next = clusters.map((c) => {
    const copy = cloneCluster(c);
    if (copy.leaderId === id) copy.leaderId = null;
    copy.memberIds = copy.memberIds.filter((m) => m !== id);
    copy.fallenIds = copy.fallenIds.filter((f) => f !== id);
    return copy;
  });
  return { clusters: next };
}

export function removeTokenFromCluster(clusters, clusterId, tokenId) {
  const id = String(tokenId);
  const next = clusters.map((c) => {
    if (c.id !== clusterId) return cloneCluster(c);
    const copy = cloneCluster(c);
    if (copy.leaderId === id) copy.leaderId = null;
    copy.memberIds = copy.memberIds.filter((m) => m !== id);
    copy.fallenIds = copy.fallenIds.filter((f) => f !== id);
    return copy;
  });
  return { clusters: next };
}

/**
 * Assign a token as leader of clusterId.
 * Automatically removes tokenId from any other cluster / role.
 * If demotePrevious is true and there was a different leader, moves previous leader into memberIds.
 */
export function setClusterLeader(clusters, clusterId, tokenId, { demotePrevious = true, previousIsDead = false } = {}) {
  const tid = String(tokenId);
  const targetExists = clusters.some((c) => c.id === clusterId);
  if (!targetExists || !tid) {
    return { clusters: clusters.map(cloneCluster), oldLeaderId: null, changed: false };
  }

  const prevTarget = clusters.find((c) => c.id === clusterId);
  if (prevTarget.leaderId === tid) {
    return { clusters: clusters.map(cloneCluster), oldLeaderId: tid, changed: false };
  }

  const oldLeaderId = prevTarget.leaderId;
  const cleaned = removeTokenFromAllClusters(clusters, tid).clusters;

  const next = cleaned.map((c) => {
    if (c.id !== clusterId) return c;
    const copy = cloneCluster(c);
    if (oldLeaderId && oldLeaderId !== tid) {
      if (previousIsDead) {
        if (!copy.fallenIds.includes(oldLeaderId)) copy.fallenIds.unshift(oldLeaderId);
      } else if (demotePrevious) {
        if (!copy.memberIds.includes(oldLeaderId)) copy.memberIds.unshift(oldLeaderId);
      }
    }
    copy.leaderId = tid;
    copy.memberIds = copy.memberIds.filter((m) => m !== tid);
    copy.fallenIds = copy.fallenIds.filter((f) => f !== tid);
    return copy;
  });

  return { clusters: normalizeClusters(next), oldLeaderId, changed: true };
}

/**
 * Add one or more tokens as subordinates of clusterId.
 * Removes each token from any other cluster/role first (including demoting this cluster's leader if dragged here).
 */
export function addClusterMembers(clusters, clusterId, tokenIds) {
  const ids = (Array.isArray(tokenIds) ? tokenIds : [tokenIds])
    .map((x) => (x ? String(x).trim() : ""))
    .filter(Boolean);
  if (ids.length === 0 || !clusters.some((c) => c.id === clusterId)) {
    return { clusters: clusters.map(cloneCluster), addedCount: 0 };
  }

  let working = clusters.map(cloneCluster);
  for (const tid of ids) {
    working = removeTokenFromAllClusters(working, tid).clusters;
  }

  let addedCount = 0;
  working = working.map((c) => {
    if (c.id !== clusterId) return c;
    const copy = cloneCluster(c);
    for (const tid of ids) {
      if (!copy.memberIds.includes(tid)) {
        copy.memberIds.push(tid);
        addedCount += 1;
      }
    }
    return copy;
  });

  return { clusters: normalizeClusters(working), addedCount };
}

/**
 * Pick a random eligible subordinate to succeed a fallen leader.
 * isLivingFn(tokenId) => "conscious" | "unconscious" | true | false
 * Prioritizes conscious living subordinates over unconscious-but-not-dead ones.
 */
export function handleLeaderDeathSuccession(clusters, clusterId, { isLivingFn, rng = Math.random, recordFallen = true } = {}) {
  const target = clusters.find((c) => c.id === clusterId);
  if (!target) {
    return { clusters: clusters.map(cloneCluster), oldLeaderId: null, newLeaderId: null, wipedOut: false };
  }

  const oldLeaderId = target.leaderId;
  const check = typeof isLivingFn === "function" ? isLivingFn : () => true;

  const tier1 = [];
  const tier2 = [];
  for (const mid of target.memberIds) {
    const status = check(mid);
    if (status === "conscious" || status === true) {
      tier1.push(mid);
    } else if (status === "unconscious") {
      tier2.push(mid);
    }
  }

  const pool = tier1.length > 0 ? tier1 : tier2;
  if (pool.length === 0) {
    // Cluster wiped out: keep oldLeaderId so GM still sees who represented it, or mark wipedOut
    return {
      clusters: clusters.map(cloneCluster),
      oldLeaderId,
      newLeaderId: null,
      wipedOut: true
    };
  }

  const pickIndex = Math.min(pool.length - 1, Math.max(0, Math.floor(rng() * pool.length)));
  const newLeaderId = pool[pickIndex];

  const next = clusters.map((c) => {
    if (c.id !== clusterId) return cloneCluster(c);
    const copy = cloneCluster(c);
    if (oldLeaderId && recordFallen && !copy.fallenIds.includes(oldLeaderId)) {
      copy.fallenIds.unshift(oldLeaderId);
    }
    copy.leaderId = newLeaderId;
    copy.memberIds = copy.memberIds.filter((m) => m !== newLeaderId && m !== oldLeaderId);
    copy.fallenIds = copy.fallenIds.filter((f) => f !== newLeaderId);
    return copy;
  });

  return {
    clusters: normalizeClusters(next),
    oldLeaderId,
    newLeaderId,
    wipedOut: false
  };
}

/**
 * Manually pick a random living subordinate to become the new leader.
 * If the previous leader is still alive, demote it to memberIds; otherwise record in fallenIds.
 */
export function randomizeClusterLeader(clusters, clusterId, { isLivingFn, rng = Math.random } = {}) {
  const target = clusters.find((c) => c.id === clusterId);
  if (!target) return { clusters: clusters.map(cloneCluster), oldLeaderId: null, newLeaderId: null };

  const check = typeof isLivingFn === "function" ? isLivingFn : () => true;
  const oldLeaderId = target.leaderId;
  const oldLeaderStatus = oldLeaderId ? check(oldLeaderId) : false;
  const oldLeaderAlive = oldLeaderStatus === "conscious" || oldLeaderStatus === "unconscious" || oldLeaderStatus === true;

  const tier1 = [];
  const tier2 = [];
  for (const mid of target.memberIds) {
    const status = check(mid);
    if (status === "conscious" || status === true) tier1.push(mid);
    else if (status === "unconscious") tier2.push(mid);
  }
  const pool = tier1.length > 0 ? tier1 : tier2;
  if (pool.length === 0) {
    return { clusters: clusters.map(cloneCluster), oldLeaderId, newLeaderId: null };
  }

  const idx = Math.min(pool.length - 1, Math.max(0, Math.floor(rng() * pool.length)));
  const newLeaderId = pool[idx];

  const { clusters: updated } = setClusterLeader(clusters, clusterId, newLeaderId, {
    demotePrevious: oldLeaderAlive,
    previousIsDead: Boolean(oldLeaderId && !oldLeaderAlive)
  });

  return { clusters: updated, oldLeaderId, newLeaderId };
}

export function restoreFallenMember(clusters, clusterId, tokenId) {
  const tid = String(tokenId);
  const next = clusters.map((c) => {
    if (c.id !== clusterId) return cloneCluster(c);
    const copy = cloneCluster(c);
    if (!copy.fallenIds.includes(tid)) return copy;
    copy.fallenIds = copy.fallenIds.filter((f) => f !== tid);
    if (!copy.leaderId) {
      copy.leaderId = tid;
    } else if (!copy.memberIds.includes(tid)) {
      copy.memberIds.push(tid);
    }
    return copy;
  });
  return { clusters: normalizeClusters(next) };
}

export function clearFallenMembers(clusters, clusterId) {
  const next = clusters.map((c) => {
    if (c.id !== clusterId) return cloneCluster(c);
    const copy = cloneCluster(c);
    copy.fallenIds = [];
    return copy;
  });
  return { clusters: next };
}

export function pruneMissingTokens(clusters, existingTokenIds) {
  const valid = existingTokenIds instanceof Set ? existingTokenIds : new Set(existingTokenIds);
  let changed = false;
  const next = clusters.map((c) => {
    const copy = cloneCluster(c);
    if (copy.leaderId && !valid.has(copy.leaderId)) {
      copy.leaderId = null;
      changed = true;
    }
    const filteredMembers = copy.memberIds.filter((m) => valid.has(m));
    if (filteredMembers.length !== copy.memberIds.length) {
      copy.memberIds = filteredMembers;
      changed = true;
    }
    const filteredFallen = copy.fallenIds.filter((f) => valid.has(f));
    if (filteredFallen.length !== copy.fallenIds.length) {
      copy.fallenIds = filteredFallen;
      changed = true;
    }
    return copy;
  });
  return { clusters: next, changed };
}

/**
 * Group candidate token descriptors [{ id, groupKey, label }] with >= 2 tokens per groupKey
 * into new clusters (first token becomes leader, rest become subordinates).
 */
export function buildAutoGroupedClusters(clusters, descriptors) {
  const buckets = new Map();
  for (const desc of descriptors) {
    if (!desc?.id) continue;
    const key = String(desc.groupKey || desc.label || "").trim();
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key, { label: desc.label || key, ids: [] });
    buckets.get(key).ids.push(String(desc.id));
  }

  let working = clusters.map(cloneCluster);
  let createdClusters = 0;
  let groupedTokens = 0;

  for (const [, bucket] of buckets.entries()) {
    if (bucket.ids.length < 2) continue;
    const [leaderId, ...memberIds] = bucket.ids;
    const res = createCluster(working, {
      name: locModel("CI.Model.AutoGroupClusterName", { label: bucket.label }, `${bucket.label} Cluster`),
      leaderId,
      memberIds
    });
    working = res.clusters;
    createdClusters += 1;
    groupedTokens += bucket.ids.length;
  }

  return { clusters: normalizeClusters(working), createdClusters, groupedTokens };
}

/**
 * Aggregate total cluster HP across existing scene members (leaderId, memberIds, fallenIds; deduplicated):
 * - totalHpVal: sum of Math.max(0, hp.value) for living active members (leaderId + memberIds where alive === true),
 *               or null if no existing cluster member on the scene has numeric HP.
 * - totalHpMax: sum of hp.max for ALL existing cluster members on the scene (leaderId + memberIds + fallenIds),
 *               preserving full max HP denominator after subordinate deaths or leader succession.
 * - totalHpPct: totalHpMax > 0 ? Math.max(0, Math.min(100, Math.round((totalHpVal / totalHpMax) * 100))) : 0.
 *
 * `sceneOrResolver` may be either:
 *   - a callback `(tokenId, role) => ({ alive: boolean, hpVal: number|null, hpMax: number|null } | null)`, or
 *   - a Foundry `Scene` (with `.tokens.get(tokenId)`), optionally paired with `{ isAliveFn(scene, tokenId) }`.
 */
export function computeClusterTotalHp(cluster, sceneOrResolver, { isAliveFn = null } = {}) {
  if (!cluster || typeof cluster !== "object") {
    return { totalHpVal: null, totalHpMax: null, totalHpPct: 0 };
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

  const seen = new Set();
  let hasNumericHp = false;
  let sumVal = 0;
  let sumMax = 0;

  const activeIds = [cluster.leaderId, ...(Array.isArray(cluster.memberIds) ? cluster.memberIds : [])];
  for (const rawId of activeIds) {
    const tid = rawId ? String(rawId) : "";
    if (!tid || seen.has(tid)) continue;
    seen.add(tid);
    const snap = resolveToken(tid, "active");
    if (!snap) continue;
    const hpVal = typeof snap.hpVal === "number" && Number.isFinite(snap.hpVal) ? snap.hpVal : null;
    const hpMax = typeof snap.hpMax === "number" && Number.isFinite(snap.hpMax) ? snap.hpMax : null;
    if (hpVal !== null || hpMax !== null) hasNumericHp = true;
    if (hpMax !== null && hpMax > 0) sumMax += hpMax;
    if (snap.alive && hpVal !== null) {
      sumVal += Math.max(0, hpVal);
    }
  }

  const fallenIds = Array.isArray(cluster.fallenIds) ? cluster.fallenIds : [];
  for (const rawId of fallenIds) {
    const tid = rawId ? String(rawId) : "";
    if (!tid || seen.has(tid)) continue;
    seen.add(tid);
    const snap = resolveToken(tid, "fallen");
    if (!snap) continue;
    const hpVal = typeof snap.hpVal === "number" && Number.isFinite(snap.hpVal) ? snap.hpVal : null;
    const hpMax = typeof snap.hpMax === "number" && Number.isFinite(snap.hpMax) ? snap.hpMax : null;
    if (hpVal !== null || hpMax !== null) hasNumericHp = true;
    if (hpMax !== null && hpMax > 0) sumMax += hpMax;
  }

  if (!hasNumericHp) {
    return { totalHpVal: null, totalHpMax: null, totalHpPct: 0 };
  }

  const totalHpPct = sumMax > 0
    ? Math.max(0, Math.min(100, Math.round((sumVal / sumMax) * 100)))
    : 0;

  return {
    totalHpVal: sumVal,
    totalHpMax: sumMax,
    totalHpPct
  };
}
