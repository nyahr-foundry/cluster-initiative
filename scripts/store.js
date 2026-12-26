import { FLAG_KEY, INITIATIVE_MODES, MODULE_ID, SETTING_KEYS } from "./constants.js?v=1.2.3";
import { normalizeClusterPresets, normalizeClusters } from "./model.js?v=1.2.3";
import { normalizeFactionPresets, normalizeFactions } from "./faction-model.js?v=1.2.3";

const EMPTY_CLUSTERS = Object.freeze([]);
const EMPTY_FACTIONS = Object.freeze([]);
const EMPTY_PRESETS = Object.freeze([]);
const EMPTY_TOKEN_SET = Object.freeze(new Set());

const sceneQueues = new Map();
const optimisticCache = new Map();
const readCache = new Map();

const factionSceneQueues = new Map();
const factionOptimisticCache = new Map();
const factionReadCache = new Map();
let presetWriteQueue = Promise.resolve();
let factionPresetWriteQueue = Promise.resolve();
let cachedClusterPresetsSource = undefined;
let cachedClusterPresetsFrozen = EMPTY_PRESETS;
let cachedFactionPresetsSource = undefined;
let cachedFactionPresetsFrozen = EMPTY_PRESETS;

/**
 * Single primary active GM authority check (prevents dual-GM write races in multi-GM worlds).
 * Preserves compatibility with lightweight test mocks where `game.user` has only `{ isGM: true }`.
 */
export function isPrimaryActiveGm() {
  const user = globalThis.game?.user;
  if (!user) return true;
  if (!user.isGM) return false;
  if (user.isActiveGM === false) return false;
  const activeGm = globalThis.game?.users?.activeGM;
  if (activeGm && activeGm.id && user.id) {
    return activeGm.id === user.id;
  }
  return true;
}

// In-memory settings cache invalidated by `onChange` & `updateSetting` (avoids FVTT v14 DataModel.clean() hot-path hitches)
let boundSettingsRef = null;
const settingsValueCache = new Map();
const externalSettingsCache = new Map();
let settingsCacheHits = 0;
let settingsCacheMisses = 0;

let localWriteCount = 0;

function isSettingsCacheBound() {
  const settings = globalThis.game?.settings;
  return Boolean(settings && boundSettingsRef === settings);
}

/**
 * Bind the in-memory settings cache to the active `game.settings` instance
 * once `registerSettings()` has attached `onChange` invalidation hooks.
 */
export function bindSettingsCache(settingsObj = globalThis.game?.settings ?? null) {
  boundSettingsRef = settingsObj || null;
  settingsValueCache.clear();
  externalSettingsCache.clear();
  settingsCacheHits = 0;
  settingsCacheMisses = 0;
}

/**
 * Update or invalidate a cached module setting value (called from `onChange` / `updateSetting`).
 */
export function setCachedSettingValue(key, value) {
  if (!key) return;
  if (value === undefined) {
    settingsValueCache.delete(key);
  } else if (isSettingsCacheBound()) {
    settingsValueCache.set(key, value);
  }
}

/**
 * Invalidate one or all cached settings (module and external).
 */
export function invalidateSettingsCache(key = null) {
  if (!key) {
    settingsValueCache.clear();
    externalSettingsCache.clear();
    return;
  }
  settingsValueCache.delete(key);
  externalSettingsCache.delete(key);
}

/**
 * Invalidate the settings cache from Foundry's `updateSetting` hook payload.
 * Never writes raw `setting.value` directly because FVTT v14 `updateSetting` payloads
 * can bypass `game.settings.get()` DataModel/schema cleaning; the next read re-fetches once.
 */
export function handleSettingUpdated(setting) {
  const fullKey = typeof setting?.key === "string" ? setting.key : "";
  if (!fullKey) return;
  const modPrefix = `${MODULE_ID}.`;
  if (fullKey.startsWith(modPrefix)) {
    const subKey = fullKey.slice(modPrefix.length);
    settingsValueCache.delete(subKey);
    if (subKey === SETTING_KEYS.CLUSTER_PRESETS) {
      cachedClusterPresetsSource = undefined;
      cachedClusterPresetsFrozen = EMPTY_PRESETS;
    } else if (subKey === SETTING_KEYS.FACTION_PRESETS) {
      cachedFactionPresetsSource = undefined;
      cachedFactionPresetsFrozen = EMPTY_PRESETS;
    } else if (subKey === SETTING_KEYS.SCENE_FACTIONS) {
      factionReadCache.clear();
    }
    return;
  }
  if (externalSettingsCache.has(fullKey)) {
    externalSettingsCache.delete(fullKey);
  }
}

/**
 * Read a module setting using the `onChange`-invalidated cache when bound,
 * transparently falling back to direct `game.settings.get` in unregistered mocks.
 */
export function getCachedSetting(key, fallback) {
  const settings = globalThis.game?.settings;
  if (!settings || typeof settings.get !== "function") return fallback;

  if (boundSettingsRef === settings) {
    if (settingsValueCache.has(key)) {
      settingsCacheHits += 1;
      const cached = settingsValueCache.get(key);
      return cached !== undefined ? cached : fallback;
    }
    settingsCacheMisses += 1;
    try {
      const val = settings.get(MODULE_ID, key);
      if (val !== undefined) {
        settingsValueCache.set(key, val);
        return val;
      }
      return fallback;
    } catch {
      return fallback;
    }
  }

  try {
    const val = settings.get(MODULE_ID, key);
    return val !== undefined ? val : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Read an external system/module setting (e.g. `pf2e.automation.actorsDeadAtZero`)
 * with `updateSetting`-invalidated caching when bound.
 */
export function getCachedExternalSetting(namespace, key, fallback) {
  const settings = globalThis.game?.settings;
  if (!settings || typeof settings.get !== "function") return fallback;

  const fullKey = `${namespace}.${key}`;
  if (boundSettingsRef === settings) {
    if (externalSettingsCache.has(fullKey)) {
      settingsCacheHits += 1;
      const cached = externalSettingsCache.get(fullKey);
      return cached !== undefined ? cached : fallback;
    }
    settingsCacheMisses += 1;
    try {
      const val = settings.get(namespace, key);
      externalSettingsCache.set(fullKey, val);
      return val !== undefined ? val : fallback;
    } catch {
      return fallback;
    }
  }

  try {
    const val = settings.get(namespace, key);
    return val !== undefined ? val : fallback;
  } catch {
    return fallback;
  }
}

export function getStoreDiagnostics() {
  return {
    readCacheEntries: readCache.size,
    optimisticCacheEntries: optimisticCache.size,
    pendingSceneQueues: sceneQueues.size,
    settingsCacheBound: isSettingsCacheBound(),
    settingsCacheEntries: settingsValueCache.size + externalSettingsCache.size,
    settingsCacheHits,
    settingsCacheMisses
  };
}

export function getActiveScene(scene = null) {
  return scene ?? canvas?.scene ?? game.scenes?.active ?? null;
}

function readAllStoredScenes() {
  const val = getCachedSetting(SETTING_KEYS.SCENE_CLUSTERS, null);
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val;
  }
  return null;
}

function readRawSceneSource(targetScene) {
  const allStored = readAllStoredScenes();
  if (allStored && Object.prototype.hasOwnProperty.call(allStored, targetScene.id)) {
    return allStored[targetScene.id];
  }
  return targetScene.getFlag?.(MODULE_ID, FLAG_KEY);
}

function canUseWorldSettingStore() {
  try {
    return typeof game.settings?.set === "function" &&
      Boolean(game.settings?.settings?.has?.(`${MODULE_ID}.${SETTING_KEYS.SCENE_CLUSTERS}`));
  } catch {
    return false;
  }
}

function freezeNormalizedClusters(clusters) {
  if (!clusters || clusters.length === 0) return EMPTY_CLUSTERS;
  for (let i = 0; i < clusters.length; i += 1) {
    const c = clusters[i];
    Object.freeze(c.memberIds);
    Object.freeze(c.fallenIds);
    Object.freeze(c);
  }
  return Object.freeze(clusters);
}

function buildActiveTokenSet(clusters) {
  if (!clusters || clusters.length === 0) return EMPTY_TOKEN_SET;
  const set = new Set();
  for (let i = 0; i < clusters.length; i += 1) {
    const c = clusters[i];
    if (c.leaderId) set.add(c.leaderId);
    const members = c.memberIds;
    for (let j = 0; j < members.length; j += 1) {
      set.add(members[j]);
    }
  }
  return set;
}

function createCacheEntry(rawList, sceneRef = null, rawSource = undefined) {
  const normalized = freezeNormalizedClusters(normalizeClusters(rawList));
  const activeTokenSet = buildActiveTokenSet(normalized);
  return {
    sceneRef,
    rawSource,
    clusters: normalized,
    activeTokenSet
  };
}

function resolveSceneEntry(scene = null) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) return null;

  const key = targetScene.id;
  if (optimisticCache.has(key)) {
    return optimisticCache.get(key);
  }

  const rawSource = readRawSceneSource(targetScene);
  const cached = readCache.get(key);
  if (cached && cached.sceneRef === targetScene && cached.rawSource === rawSource) {
    return cached;
  }

  const entry = createCacheEntry(rawSource, targetScene, rawSource);
  readCache.set(key, entry);
  return entry;
}

export function isLocalSettingWriteActive() {
  return localWriteCount > 0;
}

export function invalidateStoreCache(sceneId = null, { keepSettingsCache = false } = {}) {
  if (sceneId) {
    optimisticCache.delete(sceneId);
    readCache.delete(sceneId);
    factionOptimisticCache.delete(sceneId);
    factionReadCache.delete(sceneId);
  } else {
    optimisticCache.clear();
    readCache.clear();
    factionOptimisticCache.clear();
    factionReadCache.clear();
    cachedClusterPresetsSource = undefined;
    cachedClusterPresetsFrozen = EMPTY_PRESETS;
    cachedFactionPresetsSource = undefined;
    cachedFactionPresetsFrozen = EMPTY_PRESETS;
    if (!keepSettingsCache) {
      settingsValueCache.delete(SETTING_KEYS.SCENE_CLUSTERS);
      settingsValueCache.delete(SETTING_KEYS.SCENE_FACTIONS);
      settingsValueCache.delete(SETTING_KEYS.CLUSTER_PRESETS);
      settingsValueCache.delete(SETTING_KEYS.FACTION_PRESETS);
      settingsValueCache.delete(SETTING_KEYS.INITIATIVE_MODE);
    }
  }
}

export function invalidateFactionStoreCache(sceneId = null, { keepSettingsCache = false } = {}) {
  if (sceneId) {
    factionOptimisticCache.delete(sceneId);
    factionReadCache.delete(sceneId);
  } else {
    factionOptimisticCache.clear();
    factionReadCache.clear();
    if (!keepSettingsCache) {
      settingsValueCache.delete(SETTING_KEYS.SCENE_FACTIONS);
    }
  }
}

export function getSceneClusters(scene = null) {
  const entry = resolveSceneEntry(scene);
  return entry ? entry.clusters : EMPTY_CLUSTERS;
}

/**
 * Zero-allocation O(1) lookup set containing all active cluster tokens (`leaderId` + `memberIds`)
 * on the target scene. Rebuilt only when the scene's cluster state changes.
 */
export function getSceneAssignedTokenSet(scene = null) {
  const entry = resolveSceneEntry(scene);
  return entry ? entry.activeTokenSet : EMPTY_TOKEN_SET;
}

async function persistSceneClusters(targetScene, normalized) {
  if (canUseWorldSettingStore()) {
    const prevAll = readAllStoredScenes() ?? {};
    const nextAll = { ...prevAll, [targetScene.id]: normalized };
    localWriteCount += 1;
    try {
      await game.settings.set(MODULE_ID, SETTING_KEYS.SCENE_CLUSTERS, nextAll);
      setCachedSettingValue(SETTING_KEYS.SCENE_CLUSTERS, nextAll);
    } finally {
      // Clear local write flag on next microtask after synchronous onChange fires
      setTimeout(() => {
        localWriteCount = Math.max(0, localWriteCount - 1);
      }, 0);
    }
    return;
  }

  // Fallback for environments where world setting is not registered (e.g. legacy mocks)
  if (typeof targetScene.setFlag === "function") {
    await targetScene.setFlag(MODULE_ID, FLAG_KEY, normalized);
  }
}

function commitPersistedEntry(targetScene, optimisticEntry) {
  const key = targetScene.id;
  if (optimisticCache.get(key) !== optimisticEntry) return;
  const latestRaw = readRawSceneSource(targetScene);
  readCache.set(key, {
    sceneRef: targetScene,
    rawSource: latestRaw,
    clusters: optimisticEntry.clusters,
    activeTokenSet: optimisticEntry.activeTokenSet
  });
  optimisticCache.delete(key);
}

/**
 * Apply mutation with immediate optimistic cache update and serialized background persistence.
 * Storing in a lightweight world setting avoids firing Foundry's heavy `updateScene` hook on large maps.
 */
export function enqueueSceneMutation(scene, mutatorFn, { onOptimistic } = {}) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) return Promise.resolve({ clusters: [], result: null });

  const key = targetScene.id;
  const current = getSceneClusters(targetScene);
  const rawOutcome = mutatorFn(current, targetScene);

  // Fast path: synchronous mutator updates optimistic cache in the same tick (0ms UI latency)
  if (rawOutcome && typeof rawOutcome.then !== "function") {
    if (!rawOutcome.save) {
      return Promise.resolve({ clusters: rawOutcome.clusters ?? current, result: rawOutcome.result ?? null });
    }
    const entry = createCacheEntry(rawOutcome.clusters, targetScene, undefined);
    optimisticCache.set(key, entry);
    readCache.delete(key);
    onOptimistic?.(entry.clusters);

    const prev = sceneQueues.get(key) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        try {
          await persistSceneClusters(targetScene, entry.clusters);
          commitPersistedEntry(targetScene, entry);
        } catch (err) {
          if (optimisticCache.get(key) === entry) {
            optimisticCache.delete(key);
          }
          readCache.delete(key);
          throw err;
        }
        return { clusters: entry.clusters, result: rawOutcome.result ?? null };
      });

    sceneQueues.set(key, run);
    return run;
  }

  // Async mutator fallback: serialize full read-modify-write per scene
  const prev = sceneQueues.get(key) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      const outcome = await rawOutcome;
      if (!outcome || !outcome.save) {
        return { clusters: outcome?.clusters ?? current, result: outcome?.result ?? null };
      }
      const entry = createCacheEntry(outcome.clusters, targetScene, undefined);
      optimisticCache.set(key, entry);
      readCache.delete(key);
      onOptimistic?.(entry.clusters);

      try {
        await persistSceneClusters(targetScene, entry.clusters);
        commitPersistedEntry(targetScene, entry);
      } catch (err) {
        if (optimisticCache.get(key) === entry) {
          optimisticCache.delete(key);
        }
        readCache.delete(key);
        throw err;
      }

      return { clusters: entry.clusters, result: outcome.result ?? null };
    });

  sceneQueues.set(key, run);
  return run;
}

export async function saveSceneClusters(scene, clusters) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) return [];
  const entry = createCacheEntry(clusters, targetScene, undefined);
  optimisticCache.set(targetScene.id, entry);
  readCache.delete(targetScene.id);
  await persistSceneClusters(targetScene, entry.clusters);
  commitPersistedEntry(targetScene, entry);
  return entry.clusters;
}

/* -------------------------------------------------------------------------- */
/*  GM-Private Presets Stores (scope: "user", restricted: true)               */
/* -------------------------------------------------------------------------- */

function freezeClusterPresets(list) {
  if (!list || list.length === 0) return EMPTY_PRESETS;
  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    if (Array.isArray(p.subordinates)) {
      for (let j = 0; j < p.subordinates.length; j += 1) {
        Object.freeze(p.subordinates[j]);
      }
      Object.freeze(p.subordinates);
    }
    Object.freeze(p);
  }
  return Object.freeze(list);
}

function freezeFactionPresets(list) {
  if (!list || list.length === 0) return EMPTY_PRESETS;
  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    Object.freeze(p.clusterPresetIds);
    Object.freeze(p.actorUuids);
    Object.freeze(p);
  }
  return Object.freeze(list);
}

export function getClusterPresets() {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return EMPTY_PRESETS;
  const raw = getCachedSetting(SETTING_KEYS.CLUSTER_PRESETS, null);
  if (raw === cachedClusterPresetsSource) return cachedClusterPresetsFrozen;
  cachedClusterPresetsSource = raw;
  cachedClusterPresetsFrozen = freezeClusterPresets(normalizeClusterPresets(raw));
  return cachedClusterPresetsFrozen;
}

export async function saveClusterPresets(presets) {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return EMPTY_PRESETS;
  const normalized = freezeClusterPresets(normalizeClusterPresets(presets));
  cachedClusterPresetsSource = normalized;
  cachedClusterPresetsFrozen = normalized;
  if (typeof globalThis.game?.settings?.set === "function") {
    await globalThis.game.settings.set(MODULE_ID, SETTING_KEYS.CLUSTER_PRESETS, normalized);
    setCachedSettingValue(SETTING_KEYS.CLUSTER_PRESETS, normalized);
  }
  return normalized;
}

export function mutateClusterPresets(mutatorFn) {
  if (globalThis.game?.user && !globalThis.game.user.isGM) {
    return Promise.resolve({ presets: EMPTY_PRESETS, result: null });
  }
  const run = presetWriteQueue
    .catch(() => {})
    .then(async () => {
      const current = getClusterPresets();
      const outcome = await mutatorFn(current);
      if (!outcome || !outcome.save) {
        return { presets: outcome?.presets ?? current, result: outcome?.result ?? null };
      }
      const saved = await saveClusterPresets(outcome.presets);
      return { presets: saved, result: outcome.result ?? null };
    });
  presetWriteQueue = run;
  return run;
}

export function getFactionPresets() {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return EMPTY_PRESETS;
  const raw = getCachedSetting(SETTING_KEYS.FACTION_PRESETS, null);
  if (raw === cachedFactionPresetsSource) return cachedFactionPresetsFrozen;
  cachedFactionPresetsSource = raw;
  cachedFactionPresetsFrozen = freezeFactionPresets(normalizeFactionPresets(raw));
  return cachedFactionPresetsFrozen;
}

export async function saveFactionPresets(presets) {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return EMPTY_PRESETS;
  const normalized = freezeFactionPresets(normalizeFactionPresets(presets));
  cachedFactionPresetsSource = normalized;
  cachedFactionPresetsFrozen = normalized;
  if (typeof globalThis.game?.settings?.set === "function") {
    await globalThis.game.settings.set(MODULE_ID, SETTING_KEYS.FACTION_PRESETS, normalized);
    setCachedSettingValue(SETTING_KEYS.FACTION_PRESETS, normalized);
  }
  return normalized;
}

export function mutateFactionPresets(mutatorFn) {
  if (globalThis.game?.user && !globalThis.game.user.isGM) {
    return Promise.resolve({ presets: EMPTY_PRESETS, result: null });
  }
  const run = factionPresetWriteQueue
    .catch(() => {})
    .then(async () => {
      const current = getFactionPresets();
      const outcome = await mutatorFn(current);
      if (!outcome || !outcome.save) {
        return { presets: outcome?.presets ?? current, result: outcome?.result ?? null };
      }
      const saved = await saveFactionPresets(outcome.presets);
      return { presets: saved, result: outcome.result ?? null };
    });
  factionPresetWriteQueue = run;
  return run;
}

/* -------------------------------------------------------------------------- */
/*  Scene Factions & Active Initiative Mode Store                             */
/* -------------------------------------------------------------------------- */

function freezeNormalizedFactions(factions) {
  if (!factions || factions.length === 0) return EMPTY_FACTIONS;
  for (let i = 0; i < factions.length; i += 1) {
    const f = factions[i];
    Object.freeze(f.clusterIds);
    Object.freeze(f.tokenIds);
    Object.freeze(f);
  }
  return Object.freeze(factions);
}

function readAllStoredFactions() {
  const val = getCachedSetting(SETTING_KEYS.SCENE_FACTIONS, null);
  if (val && typeof val === "object" && !Array.isArray(val)) return val;
  return null;
}

function readRawSceneFactionsSource(targetScene) {
  const all = readAllStoredFactions();
  if (all && Object.prototype.hasOwnProperty.call(all, targetScene.id)) {
    return all[targetScene.id];
  }
  return null;
}

function createFactionCacheEntry(rawList, sceneRef = null, rawSource = undefined) {
  return {
    sceneRef,
    rawSource,
    factions: freezeNormalizedFactions(normalizeFactions(rawList))
  };
}

export function getSceneFactions(scene = null) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) return EMPTY_FACTIONS;

  const key = targetScene.id;
  if (factionOptimisticCache.has(key)) {
    return factionOptimisticCache.get(key).factions;
  }

  const rawSource = readRawSceneFactionsSource(targetScene);
  const cached = factionReadCache.get(key);
  if (cached && cached.sceneRef === targetScene && cached.rawSource === rawSource) {
    return cached.factions;
  }

  const entry = createFactionCacheEntry(rawSource, targetScene, rawSource);
  factionReadCache.set(key, entry);
  return entry.factions;
}

async function persistSceneFactions(targetScene, normalized) {
  if (typeof globalThis.game?.settings?.set !== "function") return;
  const prevAll = readAllStoredFactions() ?? {};
  const nextAll = { ...prevAll, [targetScene.id]: normalized };
  localWriteCount += 1;
  try {
    await globalThis.game.settings.set(MODULE_ID, SETTING_KEYS.SCENE_FACTIONS, nextAll);
    setCachedSettingValue(SETTING_KEYS.SCENE_FACTIONS, nextAll);
  } finally {
    setTimeout(() => {
      localWriteCount = Math.max(0, localWriteCount - 1);
    }, 0);
  }
}

function commitPersistedFactionEntry(targetScene, optimisticEntry) {
  const key = targetScene.id;
  if (factionOptimisticCache.get(key) !== optimisticEntry) return;
  const latestRaw = readRawSceneFactionsSource(targetScene);
  factionReadCache.set(key, {
    sceneRef: targetScene,
    rawSource: latestRaw,
    factions: optimisticEntry.factions
  });
  factionOptimisticCache.delete(key);
}

export function enqueueFactionMutation(scene, mutatorFn, { onOptimistic } = {}) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) return Promise.resolve({ factions: EMPTY_FACTIONS, result: null });

  const key = targetScene.id;
  const current = getSceneFactions(targetScene);
  const rawOutcome = mutatorFn(current, targetScene);

  if (rawOutcome && typeof rawOutcome.then !== "function") {
    if (!rawOutcome.save) {
      return Promise.resolve({ factions: rawOutcome.factions ?? current, result: rawOutcome.result ?? null });
    }
    const entry = createFactionCacheEntry(rawOutcome.factions, targetScene, undefined);
    factionOptimisticCache.set(key, entry);
    factionReadCache.delete(key);
    onOptimistic?.(entry.factions);

    const prev = factionSceneQueues.get(key) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        try {
          await persistSceneFactions(targetScene, entry.factions);
          commitPersistedFactionEntry(targetScene, entry);
        } catch (err) {
          if (factionOptimisticCache.get(key) === entry) {
            factionOptimisticCache.delete(key);
          }
          factionReadCache.delete(key);
          throw err;
        }
        return { factions: entry.factions, result: rawOutcome.result ?? null };
      });
    factionSceneQueues.set(key, run);
    return run;
  }

  const prev = factionSceneQueues.get(key) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      const outcome = await rawOutcome;
      if (!outcome || !outcome.save) {
        return { factions: outcome?.factions ?? current, result: outcome?.result ?? null };
      }
      const entry = createFactionCacheEntry(outcome.factions, targetScene, undefined);
      factionOptimisticCache.set(key, entry);
      factionReadCache.delete(key);
      onOptimistic?.(entry.factions);

      try {
        await persistSceneFactions(targetScene, entry.factions);
        commitPersistedFactionEntry(targetScene, entry);
      } catch (err) {
        if (factionOptimisticCache.get(key) === entry) {
          factionOptimisticCache.delete(key);
        }
        factionReadCache.delete(key);
        throw err;
      }
      return { factions: entry.factions, result: outcome.result ?? null };
    });
  factionSceneQueues.set(key, run);
  return run;
}

export async function saveSceneFactions(scene, factions) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) return EMPTY_FACTIONS;
  const entry = createFactionCacheEntry(factions, targetScene, undefined);
  factionOptimisticCache.set(targetScene.id, entry);
  factionReadCache.delete(targetScene.id);
  await persistSceneFactions(targetScene, entry.factions);
  commitPersistedFactionEntry(targetScene, entry);
  return entry.factions;
}

export function getInitiativeMode() {
  const raw = getCachedSetting(SETTING_KEYS.INITIATIVE_MODE, INITIATIVE_MODES.CLUSTER);
  return raw === INITIATIVE_MODES.FACTION ? INITIATIVE_MODES.FACTION : INITIATIVE_MODES.CLUSTER;
}

export async function setInitiativeMode(mode) {
  const normalized = mode === INITIATIVE_MODES.FACTION
    ? INITIATIVE_MODES.FACTION
    : INITIATIVE_MODES.CLUSTER;
  if (typeof globalThis.game?.settings?.set === "function") {
    await globalThis.game.settings.set(MODULE_ID, SETTING_KEYS.INITIATIVE_MODE, normalized);
    setCachedSettingValue(SETTING_KEYS.INITIATIVE_MODE, normalized);
  }
  return normalized;
}
