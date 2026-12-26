import {
  DAMAGE_PIPELINE_PHASES,
  INITIATIVE_MODES,
  MODULE_ID,
  MODULE_VERSION,
  SETTING_KEYS
} from "./constants.js?v=1.2.3";
import { ClusterInitiativeApp } from "./app.js?v=1.2.3";
import { createClusterSettingsMenuClass, openClusterSettingsPanel } from "./settings-panel.js?v=1.2.3";
import {
  consolidateClusterCombatants,
  consolidateFactionCombatants,
  ensureClusterLeaderInCombat,
  ensureFactionInCombat,
  enterAllFactionsInCombat,
  getCombatSyncDiagnostics,
  installCombatWrappers,
  isTokenAlive,
  registerCombatSyncHooks,
  runFactionSuccession,
  runSuccessionForCluster,
  switchInitiativeMode,
  transferCombatantSlot
} from "./combat-sync.js?v=1.2.3";
import {
  getCanvasOverlayDiagnostics,
  installCanvasDragBridge,
  refreshCanvasOverlay,
  registerCanvasOverlayHooks,
  selectClusterTokensOnCanvas,
  startCanvasPointPicker
} from "./canvas-overlay.js?v=1.2.3";
import { registerTrackerUiHooks } from "./tracker-ui.js?v=1.2.3";
import {
  addClusterMembers,
  clearClusterWaypoint,
  computeClusterTotalHp,
  createCluster,
  deleteCluster,
  findClusterByToken,
  getAllAssignedTokenIds,
  setClusterLeader,
  setClusterWaypoint,
  updateClusterMeta
} from "./model.js?v=1.2.3";
import {
  assignClusterToFaction,
  assignTokensToFaction,
  computeFactionTotalHp,
  createFaction,
  createFactionPreset,
  deleteFaction,
  deleteFactionPreset,
  removeClusterFromFaction,
  updateFactionPreset
} from "./faction-model.js?v=1.2.3";
import {
  buildPresetFromSceneCluster,
  createClusterPreset,
  deleteClusterPreset,
  spawnPresetClusterAt,
  updateClusterPreset
} from "./preset-formation.js?v=1.2.3";
import {
  advanceClusterToWaypoint,
  advanceFactionWaypoints
} from "./waypoint-nav.js?v=1.2.3";
import {
  bindSettingsCache,
  enqueueFactionMutation,
  enqueueSceneMutation,
  getActiveScene,
  getCachedSetting,
  getClusterPresets,
  getFactionPresets,
  getInitiativeMode,
  getSceneClusters,
  getSceneFactions,
  getStoreDiagnostics,
  handleSettingUpdated,
  invalidateFactionStoreCache,
  invalidateStoreCache,
  isLocalSettingWriteActive,
  mutateClusterPresets,
  mutateFactionPresets,
  setCachedSettingValue,
  setInitiativeMode
} from "./store.js?v=1.2.3";

let managerApp = null;
let renderDebounceTimer = null;
let pendingCombatTrackerRefresh = false;

function getSetting(key, fallback) {
  return getCachedSetting(key, fallback);
}

function formatLoc(key, data = null, fallback = null) {
  const i18n = globalThis.game?.i18n;
  if (i18n) {
    const out = data && typeof i18n.format === "function"
      ? i18n.format(key, data)
      : (typeof i18n.localize === "function" ? i18n.localize(key) : key);
    if (out && out !== key) return out;
  }
  return fallback !== null ? fallback : key;
}

async function clearClusterWaypointAndRefresh(clusterId, scene = null) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) return;
  await enqueueSceneMutation(targetScene, (clusters) => {
    const res = clearClusterWaypoint(clusters, clusterId);
    return { save: res.changed, clusters: res.clusters };
  });
  refreshCanvasOverlay();
  if (managerApp?.rendered) managerApp.render();
  if (globalThis.game?.combat) globalThis.ui?.combat?.render();
  scheduleUiRefresh({ includeCombatTracker: true, delayMs: 40 });
}

async function setClusterStrideModeAndRefresh(clusterId, strideMode, scene = null) {
  const targetScene = getActiveScene(scene);
  if (!targetScene || !clusterId) return;
  await enqueueSceneMutation(targetScene, (clusters) => {
    const prev = clusters.find((c) => c.id === clusterId);
    if (!prev) return { save: false, clusters };
    const { clusters: next } = updateClusterMeta(clusters, clusterId, {
      waypointStrideMode: String(strideMode)
    });
    const updated = next.find((c) => c.id === clusterId);
    return {
      save: Boolean(updated && updated.waypointStrideMode !== prev.waypointStrideMode),
      clusters: next
    };
  });
  scheduleUiRefresh({ includeCombatTracker: true, delayMs: 40 });
}

function pickClusterWaypoint(clusterId, options = {}) {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return false;
  const targetScene = getActiveScene(options.scene ?? null);
  const cluster = targetScene ? getSceneClusters(targetScene).find((c) => c.id === clusterId) : null;
  if (!targetScene || !cluster) return false;

  const label = options.label || formatLoc(
    "CI.UI.PickerWaypointLabel",
    { name: cluster.name },
    `Place Waypoint for "${cluster.name}"`
  );

  return startCanvasPointPicker({
    mode: "waypoint",
    label,
    color: options.color || cluster.color,
    allowAdvanceOnPick: options.allowAdvanceOnPick !== false,
    defaultAdvanceOnPick: Boolean(options.defaultAdvanceOnPick),
    onCancel: typeof options.onCancel === "function" ? options.onCancel : null,
    onPick: async (pt) => {
      await enqueueSceneMutation(targetScene, (clusters) => {
        const res = setClusterWaypoint(clusters, clusterId, {
          x: pt.x,
          y: pt.y,
          levelId: pt.levelId ?? null
        });
        return { save: res.changed, clusters: res.clusters };
      });
      globalThis.ui?.notifications?.info?.(formatLoc(
        "CI.Notify.WaypointSet",
        {
          cluster: cluster.name,
          x: Math.round(pt.x),
          y: Math.round(pt.y)
        },
        `Set waypoint for cluster "${cluster.name}" at (${Math.round(pt.x)}, ${Math.round(pt.y)}).`
      ));
      refreshCanvasOverlay();
      if (managerApp?.rendered) managerApp.render();
      if (globalThis.game?.combat) globalThis.ui?.combat?.render();
      scheduleUiRefresh({ includeCombatTracker: true, delayMs: 40 });

      if (pt.advanceImmediately) {
        const advRes = await advanceClusterToWaypoint(targetScene, clusterId, { isAliveFn: isTokenAlive });
        if (advRes?.movedCount > 0) {
          globalThis.ui?.notifications?.info?.(formatLoc(
            "CI.Notify.WaypointAdvanced",
            { cluster: cluster.name, count: advRes.movedCount },
            `Cluster "${cluster.name}" advanced ${advRes.movedCount} unit(s) toward waypoint.`
          ));
          scheduleUiRefresh({ includeCombatTracker: false, delayMs: 60 });
        } else {
          globalThis.ui?.notifications?.warn?.(formatLoc(
            "CI.Notify.WaypointNoMove",
            { cluster: cluster.name },
            `No units in cluster "${cluster.name}" could advance toward the waypoint.`
          ));
        }
      }

      if (typeof options.onPick === "function") {
        await options.onPick(pt);
      }
    }
  });
}

function getOrCreateManagerApp() {
  if (!managerApp) {
    managerApp = new ClusterInitiativeApp();
  }
  return managerApp;
}

export function openManagerApp(focusClusterId = null, options = {}) {
  if (!game.user?.isGM) {
    ui.notifications?.warn(game.i18n?.localize?.("CI.Notify.GmOnly") || "GM only.");
    return null;
  }
  const app = getOrCreateManagerApp();
  if (options?.tab && typeof app.setActiveTab === "function") {
    app.setActiveTab(options.tab);
  }
  if (focusClusterId) {
    app.focusCluster(focusClusterId);
  } else {
    app.render({ force: true });
  }
  return app;
}

export function toggleManagerApp() {
  if (!game.user?.isGM) return null;
  if (managerApp?.rendered) {
    managerApp.close();
    return null;
  }
  return openManagerApp();
}

function scheduleUiRefresh({ includeCombatTracker = true, delayMs = 120 } = {}) {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return;
  if (includeCombatTracker) pendingCombatTrackerRefresh = true;
  if (renderDebounceTimer) clearTimeout(renderDebounceTimer);
  renderDebounceTimer = setTimeout(() => {
    const shouldRefreshTracker = pendingCombatTrackerRefresh;
    renderDebounceTimer = null;
    pendingCombatTrackerRefresh = false;
    if (globalThis.game?.user && !globalThis.game.user.isGM) return;
    if (managerApp?.rendered) {
      managerApp.render();
    }
    refreshCanvasOverlay();
    if (shouldRefreshTracker) {
      ui.combat?.render();
    }
  }, delayMs);
}

function doesActorBelongToAnyCluster(actor) {
  if (!actor) return false;

  // Synthetic token actor directly references its parent scene & token document
  const directToken = actor.token;
  if (directToken?.id && directToken.parent) {
    const clusters = getSceneClusters(directToken.parent);
    if (findClusterByToken(clusters, directToken.id)) return true;
  }

  // Also inspect active combat scene and active canvas scene for linked/synthetic matches
  const candidateScenes = new Set();
  const combatScene = (game.combat ?? game.combats?.viewed)?.scene;
  if (combatScene) candidateScenes.add(combatScene);
  const activeScene = getActiveScene();
  if (activeScene) candidateScenes.add(activeScene);

  for (const scene of candidateScenes) {
    const clusters = getSceneClusters(scene);
    if (!clusters.length) continue;
    const assignedIds = getAllAssignedTokenIds(clusters);
    for (const tid of assignedIds) {
      const td = scene.tokens?.get?.(tid);
      if (td && (td.actorId === actor.id || td.actor?.id === actor.id)) {
        return true;
      }
    }
  }
  return false;
}

export function registerSettings() {
  bindSettingsCache(game.settings);

  // Hidden lightweight per-scene cluster store (avoids triggering Foundry's heavy updateScene hook)
  game.settings.register(MODULE_ID, SETTING_KEYS.SCENE_CLUSTERS, {
    scope: "world",
    config: false,
    type: Object,
    default: {},
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.SCENE_CLUSTERS, value);
      if (isLocalSettingWriteActive()) return;
      invalidateStoreCache(null, { keepSettingsCache: value !== undefined });
      scheduleUiRefresh({ includeCombatTracker: true, delayMs: 40 });
    }
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.SHOW_CONTROL_BUTTON, {
    name: "CI.Settings.ShowControlButton.Name",
    hint: "CI.Settings.ShowControlButton.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.SHOW_CONTROL_BUTTON, value);
      if (game.user?.isGM) ui.controls?.render();
    }
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.SHOW_CANVAS_MARKERS, {
    name: "CI.Settings.ShowCanvasMarkers.Name",
    hint: "CI.Settings.ShowCanvasMarkers.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.SHOW_CANVAS_MARKERS, value);
      if (game.user?.isGM) refreshCanvasOverlay();
    }
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.BADGE_SCALE, {
    name: "CI.Settings.BadgeScale.Name",
    hint: "CI.Settings.BadgeScale.Hint",
    scope: "client",
    config: false,
    type: Number,
    range: { min: 0.6, max: 2.0, step: 0.1 },
    default: 1.0,
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.BADGE_SCALE, value);
      if (game.user?.isGM) {
        refreshCanvasOverlay();
        managerApp?.syncBadgeScaleDisplay?.();
      }
    }
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.SHOW_CANVAS_LINKS, {
    name: "CI.Settings.ShowCanvasLinks.Name",
    hint: "CI.Settings.ShowCanvasLinks.Hint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.SHOW_CANVAS_LINKS, value);
      if (game.user?.isGM) refreshCanvasOverlay();
    }
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.LINK_TRIGGER_ON_HOVER, {
    name: "CI.Settings.LinkTriggerOnHover.Name",
    hint: "CI.Settings.LinkTriggerOnHover.Hint",
    scope: "client",
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.LINK_TRIGGER_ON_HOVER, value);
      if (game.user?.isGM) refreshCanvasOverlay();
    }
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.ENLIST_LEADER_ON_SUB_COMBAT, {
    name: "CI.Settings.EnlistLeaderOnSubordinateCombat.Name",
    hint: "CI.Settings.EnlistLeaderOnSubordinateCombat.Hint",
    scope: "world",
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => setCachedSettingValue(SETTING_KEYS.ENLIST_LEADER_ON_SUB_COMBAT, value)
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.SYNC_FRIGHTENED, {
    name: "CI.Settings.SyncFrightened.Name",
    hint: "CI.Settings.SyncFrightened.Hint",
    scope: "world",
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => setCachedSettingValue(SETTING_KEYS.SYNC_FRIGHTENED, value)
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.SYNC_START_TURN, {
    name: "CI.Settings.SyncStartTurn.Name",
    hint: "CI.Settings.SyncStartTurn.Hint",
    scope: "world",
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => setCachedSettingValue(SETTING_KEYS.SYNC_START_TURN, value)
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.SYNC_STUNNED, {
    name: "CI.Settings.SyncStunned.Name",
    hint: "CI.Settings.SyncStunned.Hint",
    scope: "world",
    config: false,
    type: Boolean,
    default: false,
    onChange: (value) => setCachedSettingValue(SETTING_KEYS.SYNC_STUNNED, value)
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.POST_SUCCESSION_CHAT, {
    name: "CI.Settings.PostSuccessionChat.Name",
    hint: "CI.Settings.PostSuccessionChat.Hint",
    scope: "world",
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => setCachedSettingValue(SETTING_KEYS.POST_SUCCESSION_CHAT, value)
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.POST_END_TURN_DIGEST, {
    name: "CI.Settings.PostEndTurnDigest.Name",
    hint: "CI.Settings.PostEndTurnDigest.Hint",
    scope: "world",
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => setCachedSettingValue(SETTING_KEYS.POST_END_TURN_DIGEST, value)
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.OVERFLOW_DAMAGE, {
    name: "CI.Settings.OverflowDamage.Name",
    hint: "CI.Settings.OverflowDamage.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    onChange: (value) => setCachedSettingValue(SETTING_KEYS.OVERFLOW_DAMAGE, value)
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.POST_OVERFLOW_CHAT, {
    name: "CI.Settings.PostOverflowChat.Name",
    hint: "CI.Settings.PostOverflowChat.Hint",
    scope: "world",
    config: false,
    type: Boolean,
    default: true,
    onChange: (value) => setCachedSettingValue(SETTING_KEYS.POST_OVERFLOW_CHAT, value)
  });

  // v1.3.0 GM-private cross-scene presets (scope: "user", restricted: true — zero PL F12 leakage)
  game.settings.register(MODULE_ID, SETTING_KEYS.CLUSTER_PRESETS, {
    scope: "user",
    config: false,
    restricted: true,
    type: Array,
    default: [],
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.CLUSTER_PRESETS, value);
      if (game.user?.isGM && managerApp?.rendered) {
        scheduleUiRefresh({ includeCombatTracker: false, delayMs: 40 });
      }
    }
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.FACTION_PRESETS, {
    scope: "user",
    config: false,
    restricted: true,
    type: Array,
    default: [],
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.FACTION_PRESETS, value);
      if (game.user?.isGM && managerApp?.rendered) {
        scheduleUiRefresh({ includeCombatTracker: false, delayMs: 40 });
      }
    }
  });

  // v1.3.0 per-scene wargame factions & active initiative mode (config: false)
  game.settings.register(MODULE_ID, SETTING_KEYS.SCENE_FACTIONS, {
    scope: "world",
    config: false,
    type: Object,
    default: {},
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.SCENE_FACTIONS, value);
      if (isLocalSettingWriteActive()) return;
      invalidateFactionStoreCache(null, { keepSettingsCache: value !== undefined });
      scheduleUiRefresh({ includeCombatTracker: true, delayMs: 40 });
    }
  });

  game.settings.register(MODULE_ID, SETTING_KEYS.INITIATIVE_MODE, {
    scope: "world",
    config: false,
    type: String,
    default: INITIATIVE_MODES.CLUSTER,
    onChange: (value) => {
      setCachedSettingValue(SETTING_KEYS.INITIATIVE_MODE, value);
      scheduleUiRefresh({ includeCombatTracker: true, delayMs: 40 });
    }
  });

  game.settings.registerMenu?.(MODULE_ID, "settingsMenu", {
    name: "CI.SettingsMenu.Name",
    label: "CI.SettingsMenu.Label",
    hint: "CI.SettingsMenu.Hint",
    icon: "fa-solid fa-sliders",
    type: createClusterSettingsMenuClass(),
    restricted: false
  });
}

/**
 * Pure read-only JSON summary of clusters on the target scene for MCP inspection.
 */
export function getSceneClusterSummary(scene = null) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) {
    return { sceneId: null, clusterCount: 0, clusters: [] };
  }
  const clusters = getSceneClusters(targetScene);
  return {
    sceneId: targetScene.id ?? null,
    clusterCount: clusters.length,
    clusters: clusters.map((c) => {
      const activeIds = [c.leaderId, ...c.memberIds].filter(Boolean);
      const aliveCount = activeIds.filter((tid) => isTokenAlive(targetScene, tid)).length;
      const hp = computeClusterTotalHp(c, targetScene, { isAliveFn: isTokenAlive });
      return {
        id: c.id,
        name: c.name,
        color: c.color,
        leaderId: c.leaderId,
        memberCount: c.memberIds.length,
        fallenCount: c.fallenIds.length,
        aliveCount,
        totalCount: activeIds.length,
        totalHpVal: hp.totalHpVal,
        totalHpMax: hp.totalHpMax,
        totalHpPct: hp.totalHpPct,
        autoSuccession: Boolean(c.autoSuccession),
        overflowDamage: c.overflowDamage !== false,
        hasWaypoint: Boolean(c.waypoint),
        waypoint: c.waypoint ?? null,
        waypointStrideMode: c.waypointStrideMode,
        autoAdvanceOnTurnStart: Boolean(c.autoAdvanceOnTurnStart)
      };
    })
  };
}

/**
 * Pure read-only JSON summary of wargame factions on the target scene for MCP inspection.
 */
export function getSceneFactionSummary(scene = null) {
  const targetScene = getActiveScene(scene);
  if (!targetScene) {
    return { sceneId: null, initiativeMode: getInitiativeMode(), factionCount: 0, factions: [] };
  }
  const clusters = getSceneClusters(targetScene);
  const factions = getSceneFactions(targetScene);
  return {
    sceneId: targetScene.id ?? null,
    initiativeMode: getInitiativeMode(),
    factionCount: factions.length,
    factions: factions.map((f) => {
      const hp = computeFactionTotalHp(f, clusters, targetScene, { isAliveFn: isTokenAlive });
      return {
        id: f.id,
        name: f.name,
        color: f.color,
        enabled: f.enabled !== false,
        representativeTokenId: f.representativeTokenId,
        clusterCount: f.clusterIds.length,
        looseTokenCount: f.tokenIds.length,
        aliveCount: hp.aliveCount,
        totalCount: hp.totalCount,
        totalHpVal: hp.totalHpVal,
        totalHpMax: hp.totalHpMax,
        totalHpPct: hp.totalHpPct,
        dispositionFilter: f.dispositionFilter
      };
    })
  };
}

/**
 * Standardized read-only zero-side-effect health diagnostic for `nyahr-hub` and MCP tooling.
 */
export function buildHealthCheckReport() {
  const mod = globalThis.game?.modules?.get?.(MODULE_ID);
  const version = String(mod?.version || MODULE_VERSION);
  const activeScene = getActiveScene();
  const activeSceneClusters = activeScene ? getSceneClusters(activeScene) : [];
  const activeSceneFactions = activeScene ? getSceneFactions(activeScene) : [];
  const activeSceneAssignedTokens = getAllAssignedTokenIds(activeSceneClusters).size;
  const storeDiag = getStoreDiagnostics();
  const combatDiag = getCombatSyncDiagnostics();
  const overlayDiag = getCanvasOverlayDiagnostics();

  const warnings = [];
  const lwMod = globalThis.game?.modules?.get?.("lib-wrapper");
  if (lwMod && !lwMod.active) {
    warnings.push("Optional module 'lib-wrapper' is installed but inactive; fallback prototype wrappers are in use.");
  }
  if (combatDiag.overflowApplyDepth > 0) {
    warnings.push(`Active overflowApplyDepth=${combatDiag.overflowApplyDepth}.`);
  }
  if (combatDiag.inFlightSuccessions > 0) {
    warnings.push(`Leader succession currently in flight (${combatDiag.inFlightSuccessions}).`);
  }
  const hasActorApplyDamage = Boolean(globalThis.CONFIG?.Actor?.documentClass?.prototype?.applyDamage);
  if (hasActorApplyDamage && !combatDiag.wrappersInstalled.applyDamage) {
    warnings.push("Actor applyDamage wrapper is not installed on current CONFIG.Actor.documentClass.");
  }

  return {
    ok: combatDiag.overflowApplyDepth === 0,
    moduleId: MODULE_ID,
    version,
    activeTickers: 0,
    webglContexts: 0,
    wrappers: combatDiag.wrappersInstalled,
    damagePipeline: {
      role: "post-overflow",
      phase: DAMAGE_PIPELINE_PHASES.OVERFLOW,
      wrapsApplyDamage: true,
      registered: Boolean(combatDiag.wrappersInstalled.applyDamage),
      supportsPhaseGuard: true,
      supportsReentrancyGuard: true
    },
    activeSceneClusters: activeSceneClusters.length,
    activeSceneFactions: activeSceneFactions.length,
    initiativeMode: getInitiativeMode(),
    activeSceneAssignedTokens,
    cacheStats: {
      entries: storeDiag.readCacheEntries + storeDiag.optimisticCacheEntries,
      readCacheEntries: storeDiag.readCacheEntries,
      optimisticCacheEntries: storeDiag.optimisticCacheEntries,
      settingsCacheBound: storeDiag.settingsCacheBound,
      settingsCacheEntries: storeDiag.settingsCacheEntries,
      settingsCacheHits: storeDiag.settingsCacheHits,
      settingsCacheMisses: storeDiag.settingsCacheMisses,
      executedTurnKeys: combatDiag.executedTurnKeys,
      cachedClusterTokenCount: overlayDiag.cachedClusterTokenCount,
      overlayMounted: overlayDiag.overlayMounted
    },
    warnings
  };
}

/**
 * Construct and attach the frozen public API on both `game.modules.get("cluster-initiative").api`
 * and `globalThis.nyahrClusterInitiative`.
 */
export function exposePublicApi() {
  const api = Object.freeze({
    open: (clusterId = null, opts = {}) => openManagerApp(clusterId, opts),
    openFactions: () => openManagerApp(null, { tab: "factions" }),
    openPresets: () => openManagerApp(null, { tab: "presets" }),
    openSettings: (opts = {}) => openClusterSettingsPanel(opts),
    toggle: () => toggleManagerApp(),
    getClusters: (scene = null) => getSceneClusters(scene),
    getClusterTotalHp: (clusterId, scene = null) => {
      const targetScene = getActiveScene(scene);
      const cluster = getSceneClusters(targetScene).find((c) => c.id === clusterId);
      return cluster ? computeClusterTotalHp(cluster, targetScene, { isAliveFn: isTokenAlive }) : null;
    },
    findTokenCluster: (tokenId, scene = null) => findClusterByToken(getSceneClusters(scene), tokenId),
    isTokenAlive: (tokenId, scene = null) => isTokenAlive(getActiveScene(scene), tokenId),
    createCluster: async ({ name, color, leaderId, memberIds, overflowDamage, scene = null } = {}) => {
      const targetScene = getActiveScene(scene);
      if (!targetScene) return null;
      let created = null;
      await enqueueSceneMutation(targetScene, (clusters) => {
        const res = createCluster(clusters, { name, color, leaderId, memberIds, overflowDamage });
        created = res.cluster;
        return { save: true, clusters: res.clusters };
      });
      if (created) await consolidateClusterCombatants(targetScene, created.id);
      scheduleUiRefresh();
      return created;
    },
    deleteCluster: async (clusterId, scene = null) => {
      const targetScene = getActiveScene(scene);
      if (!targetScene) return;
      await enqueueSceneMutation(targetScene, (clusters) => ({
        save: true,
        clusters: deleteCluster(clusters, clusterId).clusters
      }));
      await enqueueFactionMutation(targetScene, (factions) => {
        const res = removeClusterFromFaction(factions, null, clusterId);
        return { save: res.changed, factions: res.factions };
      });
      scheduleUiRefresh();
    },
    setLeader: async (clusterId, tokenId, scene = null) => {
      const targetScene = getActiveScene(scene);
      if (!targetScene) return;
      let oldLeaderId = null;
      await enqueueSceneMutation(targetScene, (clusters) => {
        const res = setClusterLeader(clusters, clusterId, tokenId);
        oldLeaderId = res.oldLeaderId;
        return { save: true, clusters: res.clusters };
      });
      if (oldLeaderId && oldLeaderId !== tokenId) {
        await transferCombatantSlot(targetScene, oldLeaderId, tokenId);
      }
      await consolidateClusterCombatants(targetScene, clusterId);
      scheduleUiRefresh();
    },
    addMembers: async (clusterId, tokenIds, scene = null) => {
      const targetScene = getActiveScene(scene);
      if (!targetScene) return;
      await enqueueSceneMutation(targetScene, (clusters) => ({
        save: true,
        clusters: addClusterMembers(clusters, clusterId, tokenIds).clusters
      }));
      await consolidateClusterCombatants(targetScene, clusterId);
      scheduleUiRefresh();
    },
    enterCombat: (clusterId, scene = null, combat = null) =>
      ensureClusterLeaderInCombat(getActiveScene(scene), clusterId, combat),
    triggerSuccession: (clusterId, scene = null) =>
      runSuccessionForCluster(getActiveScene(scene), clusterId, { reason: "manual-api" }),
    selectCluster: (clusterId, scene = null) => {
      const targetScene = getActiveScene(scene);
      const cluster = getSceneClusters(targetScene).find((c) => c.id === clusterId);
      return cluster ? selectClusterTokensOnCanvas(targetScene, cluster, { panToLeader: true }) : 0;
    },
    // v1.3.0 Cluster Presets & Auto-Formation
    getPresets: () => getClusterPresets(),
    savePreset: async (presetData) => {
      let saved = null;
      await mutateClusterPresets((presets) => {
        const exists = presetData?.id && presets.some((p) => p.id === presetData.id);
        const res = exists
          ? updateClusterPreset(presets, presetData.id, presetData)
          : createClusterPreset(presets, presetData);
        saved = res.preset;
        return { save: true, presets: res.presets, result: saved };
      });
      return saved;
    },
    deletePreset: async (presetId) => {
      await mutateClusterPresets((presets) => ({
        save: true,
        presets: deleteClusterPreset(presets, presetId).presets
      }));
    },
    saveClusterAsPreset: async (clusterId, scene = null) => {
      const targetScene = getActiveScene(scene);
      const cluster = getSceneClusters(targetScene).find((c) => c.id === clusterId);
      if (!cluster || !targetScene) return null;
      const snap = buildPresetFromSceneCluster(cluster, targetScene);
      if (!snap) return null;
      let saved = null;
      await mutateClusterPresets((presets) => {
        const res = createClusterPreset(presets, snap);
        saved = res.preset;
        return { save: true, presets: res.presets, result: saved };
      });
      return saved;
    },
    spawnPresetAt: async (presetOrId, anchorPoint, options = {}) => {
      const targetScene = getActiveScene(options.scene ?? null);
      const preset = typeof presetOrId === "string"
        ? getClusterPresets().find((p) => p.id === presetOrId)
        : presetOrId;
      if (!targetScene || !preset) return { ok: false, reason: "preset-not-found" };
      const res = await spawnPresetClusterAt(targetScene, preset, anchorPoint, options);
      if (res.ok) scheduleUiRefresh();
      return res;
    },
    // v1.3.0 Waypoint Navigation
    setWaypoint: async (clusterId, waypoint, options = {}) => {
      const targetScene = getActiveScene(options.scene ?? null);
      if (!targetScene) return null;
      await enqueueSceneMutation(targetScene, (clusters) => {
        const res = setClusterWaypoint(clusters, clusterId, waypoint, options);
        return { save: res.changed, clusters: res.clusters };
      });
      scheduleUiRefresh({ includeCombatTracker: true, delayMs: 40 });
      return getSceneClusters(targetScene).find((c) => c.id === clusterId)?.waypoint ?? null;
    },
    clearWaypoint: async (clusterId, scene = null) => {
      await clearClusterWaypointAndRefresh(clusterId, scene);
    },
    pickWaypoint: (clusterId, options = {}) => pickClusterWaypoint(clusterId, options),
    advanceClusterToWaypoint: async (clusterId, options = {}) => {
      const targetScene = getActiveScene(options.scene ?? null);
      const res = await advanceClusterToWaypoint(targetScene, clusterId, {
        ...options,
        isAliveFn: isTokenAlive
      });
      if (res.movedCount > 0) scheduleUiRefresh({ includeCombatTracker: false, delayMs: 60 });
      return res;
    },
    advanceFactionWaypoints: async (factionId, options = {}) => {
      const targetScene = getActiveScene(options.scene ?? null);
      const res = await advanceFactionWaypoints(targetScene, factionId, {
        ...options,
        isAliveFn: isTokenAlive
      });
      if (res.totalMovedCount > 0) scheduleUiRefresh({ includeCombatTracker: false, delayMs: 60 });
      return res;
    },
    // v1.3.0 Parallel Wargame Faction Initiative
    getInitiativeMode: () => getInitiativeMode(),
    setInitiativeMode: (mode) => setInitiativeMode(mode),
    switchInitiativeMode: (mode, scene = null, combat = null) =>
      switchInitiativeMode(mode, getActiveScene(scene), combat),
    getFactions: (scene = null) => getSceneFactions(scene),
    createFaction: async (options = {}) => {
      const targetScene = getActiveScene(options.scene ?? null);
      if (!targetScene) return null;
      let created = null;
      await enqueueFactionMutation(targetScene, (factions) => {
        const res = createFaction(factions, options);
        created = res.faction;
        return { save: true, factions: res.factions };
      });
      if (created && getInitiativeMode() === INITIATIVE_MODES.FACTION) {
        await consolidateFactionCombatants(targetScene, created.id);
      }
      scheduleUiRefresh();
      return created;
    },
    deleteFaction: async (factionId, scene = null) => {
      const targetScene = getActiveScene(scene);
      if (!targetScene) return;
      await enqueueFactionMutation(targetScene, (factions) => ({
        save: true,
        factions: deleteFaction(factions, factionId).factions
      }));
      scheduleUiRefresh();
    },
    assignClusterToFaction: async (factionId, clusterId, scene = null) => {
      const targetScene = getActiveScene(scene);
      if (!targetScene) return;
      await enqueueFactionMutation(targetScene, (factions) => {
        const res = assignClusterToFaction(factions, factionId, clusterId);
        return { save: res.changed, factions: res.factions };
      });
      if (getInitiativeMode() === INITIATIVE_MODES.FACTION) {
        await consolidateFactionCombatants(targetScene, factionId);
      }
      scheduleUiRefresh();
    },
    assignTokensToFaction: async (factionId, tokenIds, scene = null) => {
      const targetScene = getActiveScene(scene);
      if (!targetScene) return;
      await enqueueFactionMutation(targetScene, (factions) => {
        const res = assignTokensToFaction(factions, factionId, tokenIds);
        return { save: res.addedCount > 0, factions: res.factions };
      });
      if (getInitiativeMode() === INITIATIVE_MODES.FACTION) {
        await consolidateFactionCombatants(targetScene, factionId);
      }
      scheduleUiRefresh();
    },
    enterFactionCombat: (factionId, scene = null, combat = null) =>
      ensureFactionInCombat(getActiveScene(scene), factionId, combat),
    enterAllFactionsInCombat: (scene = null, combat = null) =>
      enterAllFactionsInCombat(getActiveScene(scene), combat),
    triggerFactionSuccession: (factionId, scene = null) =>
      runFactionSuccession(getActiveScene(scene), factionId, { reason: "manual-api" }),
    getFactionPresets: () => getFactionPresets(),
    saveFactionPreset: async (presetData) => {
      let saved = null;
      await mutateFactionPresets((presets) => {
        const exists = presetData?.id && presets.some((p) => p.id === presetData.id);
        const res = exists
          ? updateFactionPreset(presets, presetData.id, presetData)
          : createFactionPreset(presets, presetData);
        saved = res.preset;
        return { save: true, presets: res.presets, result: saved };
      });
      return saved;
    },
    deleteFactionPreset: async (presetId) => {
      await mutateFactionPresets((presets) => ({
        save: true,
        presets: deleteFactionPreset(presets, presetId).presets
      }));
    },
    scheduleUiRefresh: (options = {}) => scheduleUiRefresh(options),
    mcp: Object.freeze({
      healthCheck: () => buildHealthCheckReport(),
      getSceneClusterSummary: (scene = null) => getSceneClusterSummary(scene),
      getSceneFactionSummary: (scene = null) => getSceneFactionSummary(scene)
    })
  });

  globalThis.nyahrClusterInitiative = api;
  const mod = globalThis.game?.modules?.get?.(MODULE_ID);
  if (mod) {
    mod.api = api;
  }
  return api;
}

if (typeof globalThis.Hooks !== "undefined") {
  Hooks.once("init", () => {
    registerSettings();

    game.keybindings.register(MODULE_ID, "toggleManager", {
      name: "CI.KeybindToggle",
      editable: [{ key: "KeyC", modifiers: ["Alt", "Shift"] }],
      restricted: true,
      onDown: () => {
        toggleManagerApp();
        return true;
      },
      precedence: CONST.KEYBINDING_PRECEDENCE.NORMAL
    });
  });

  Hooks.on("getSceneControlButtons", (controls) => {
    if (!game.user?.isGM) return;
    if (!getSetting(SETTING_KEYS.SHOW_CONTROL_BUTTON, true)) return;

    if (controls && !Array.isArray(controls) && controls.tokens?.tools) {
      controls.tokens.tools.clusterInitiative = {
        name: "clusterInitiative",
        title: "CI.ControlTitle",
        icon: "fa-solid fa-people-group",
        order: Object.keys(controls.tokens.tools).length + 1,
        button: true,
        visible: true,
        onChange: () => {
          toggleManagerApp();
        }
      };
    }
  });

  Hooks.once("setup", () => {
    // Register Actor.applyDamage / Combat.analyze wrappers in `setup` (strictly before `ready`),
    // placing cluster-initiative INNERMOST in libWrapper's LIFO stack behind nyahr-tactical-plates & nyahr-shields.
    installCombatWrappers();
    // Register GM-only Token._onDragLeft* drag-bridge wrappers on base Token prototype after nyahr-tokens (`init`).
    if (game.user?.isGM) {
      installCanvasDragBridge();
    }
    exposePublicApi();
  });

  Hooks.once("ready", () => {
    registerCombatSyncHooks({
      onClusterStateChanged: () => scheduleUiRefresh({ includeCombatTracker: true, delayMs: 60 })
    });

    Hooks.on("updateSetting", (setting) => {
      handleSettingUpdated(setting);
    });

    // GM-only UI overlays, Encounter Tracker badges, canvas drag bridge, and manager refresh hooks
    if (game.user?.isGM) {
      installCanvasDragBridge();
      registerCanvasOverlayHooks();
      registerTrackerUiHooks({
        onOpenManager: (clusterId, opts) => openManagerApp(clusterId, opts),
        onSwitchMode: (mode) => switchInitiativeMode(mode),
        onSetClusterWaypoint: (clusterId, scene, opts) =>
          pickClusterWaypoint(clusterId, { ...(opts ?? {}), scene }),
        onClearClusterWaypoint: (clusterId, scene) =>
          clearClusterWaypointAndRefresh(clusterId, scene),
        onSetClusterStride: (clusterId, strideMode, scene) =>
          setClusterStrideModeAndRefresh(clusterId, strideMode, scene),
        onAdvanceClusterWaypoint: async (clusterId, scene) => {
          const targetScene = getActiveScene(scene);
          const res = await advanceClusterToWaypoint(targetScene, clusterId, { isAliveFn: isTokenAlive });
          if (res?.movedCount > 0) scheduleUiRefresh({ includeCombatTracker: false, delayMs: 60 });
          return res;
        },
        onAdvanceFactionWaypoints: async (factionId, scene) => {
          const targetScene = getActiveScene(scene);
          const res = await advanceFactionWaypoints(targetScene, factionId, { isAliveFn: isTokenAlive });
          if (res?.totalMovedCount > 0) scheduleUiRefresh({ includeCombatTracker: false, delayMs: 60 });
          return res;
        }
      });

      if (canvas?.ready) {
        refreshCanvasOverlay();
      }

      Hooks.on("canvasReady", () => {
        if (managerApp?.rendered) managerApp.render();
      });

      // Only refresh open manager window when relevant token/actor/combat documents change
      const refreshManagerOnly = () => {
        if (managerApp?.rendered) {
          scheduleUiRefresh({ includeCombatTracker: false, delayMs: 160 });
        }
      };

      Hooks.on("createToken", refreshManagerOnly);
      Hooks.on("deleteToken", refreshManagerOnly);
      Hooks.on("createCombatant", refreshManagerOnly);
      Hooks.on("updateCombatant", refreshManagerOnly);
      Hooks.on("deleteCombatant", refreshManagerOnly);
      Hooks.on("updateCombat", refreshManagerOnly);
      Hooks.on("deleteCombat", refreshManagerOnly);

      Hooks.on("updateActor", (actor, changed) => {
        const hpChanged = foundry.utils.hasProperty(changed, "system.attributes.hp.value")
          || foundry.utils.hasProperty(changed, "system.attributes.hp.max");
        if (!hpChanged) return;

        const hasActiveCombat = Boolean(game.combat ?? game.combats?.viewed);
        const inCluster = doesActorBelongToAnyCluster(actor);
        if (!managerApp?.rendered && !(hasActiveCombat && inCluster)) return;

        scheduleUiRefresh({
          includeCombatTracker: Boolean(hasActiveCombat && inCluster),
          delayMs: 100
        });
      });

      const refreshOnConditionChange = (item) => {
        if (item?.type !== "condition" && item?.type !== "effect") return;
        const hasActiveCombat = Boolean(game.combat ?? game.combats?.viewed);
        const inCluster = item.type === "condition" && doesActorBelongToAnyCluster(item.parent);
        if (!managerApp?.rendered && !(hasActiveCombat && inCluster)) return;
        scheduleUiRefresh({
          includeCombatTracker: Boolean(hasActiveCombat && inCluster),
          delayMs: 120
        });
      };
      Hooks.on("createItem", refreshOnConditionChange);
      Hooks.on("deleteItem", refreshOnConditionChange);
      Hooks.on("updateItem", refreshOnConditionChange);
    }

    // Public API for macros and external module integration
    exposePublicApi();
  });
}
