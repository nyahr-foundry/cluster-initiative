import { INITIATIVE_MODES, WAYPOINT_STRIDE_MODES } from "./constants.js?v=1.2.3";
import { getInitiativeMode, getSceneClusters, getSceneFactions } from "./store.js?v=1.2.3";
import { computeClusterTotalHp } from "./model.js?v=1.2.3";
import { collectFactionMemberTokenIds, computeFactionTotalHp } from "./faction-model.js?v=1.2.3";
import { isTokenAlive } from "./combat-sync.js?v=1.2.3";
import { selectClusterTokensOnCanvas, selectFactionTokensOnCanvas } from "./canvas-overlay.js?v=1.2.3";
import { advanceClusterToWaypoint, advanceFactionWaypoints } from "./waypoint-nav.js?v=1.2.3";

// Remembers the last chosen owned cluster per faction for the active-turn Faction Waypoint Banner
const lastSelectedClusterByFactionId = new Map();

function esc(v) {
  if (typeof globalThis.foundry?.utils?.escapeHTML === "function") {
    return globalThis.foundry.utils.escapeHTML(String(v ?? ""));
  }
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function loc(key, data = null, fallback = null) {
  const i18n = globalThis.game?.i18n;
  if (i18n) {
    const out = data && typeof i18n.format === "function"
      ? i18n.format(key, data)
      : (typeof i18n.localize === "function" ? i18n.localize(key) : key);
    if (out && out !== key) return out;
  }
  return fallback !== null ? fallback : key;
}

function hpStateClass(totalHpVal, totalHpPct) {
  if (totalHpVal === 0) return "is-depleted";
  if (totalHpPct <= 25) return "is-critical";
  if (totalHpPct <= 50) return "is-warning";
  return "is-healthy";
}

function formatWaypointCoords(waypoint) {
  if (!waypoint || !Number.isFinite(Number(waypoint.x)) || !Number.isFinite(Number(waypoint.y))) {
    return loc("CI.UI.WaypointUnset", null, "Not Set");
  }
  return `(${Math.round(Number(waypoint.x))}, ${Math.round(Number(waypoint.y))})`;
}

function createModeHeaderGroup(doc, { activeMode, onOpenManager, onSwitchMode, combat }) {
  const group = doc.createElement("span");
  group.className = "ci-tracker-mode-group";
  group.dataset.activeMode = activeMode;

  const isFaction = activeMode === INITIATIVE_MODES.FACTION;

  const clusterBtn = doc.createElement("button");
  clusterBtn.type = "button";
  clusterBtn.className = `inline-control ci-tracker-mode-btn ci-tracker-open-btn${isFaction ? "" : " is-active"}`;
  clusterBtn.dataset.ciMode = INITIATIVE_MODES.CLUSTER;
  const clusterTip = loc("CI.Tracker.ClusterModeTooltip");
  clusterBtn.dataset.tooltip = clusterTip;
  clusterBtn.title = clusterTip;
  clusterBtn.innerHTML = `<i class="fa-solid fa-people-group"></i><span>${esc(loc("CI.Tracker.ClusterModeBtn"))}</span>`;
  clusterBtn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (isFaction && typeof onSwitchMode === "function") {
      await onSwitchMode(INITIATIVE_MODES.CLUSTER);
    } else {
      onOpenManager?.(null, { tab: "clusters" });
    }
  });
  clusterBtn.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    onOpenManager?.(null, { tab: "clusters" });
  });

  const factionBtn = doc.createElement("button");
  factionBtn.type = "button";
  factionBtn.className = `inline-control ci-tracker-mode-btn ci-tracker-faction-btn${isFaction ? " is-active" : ""}`;
  factionBtn.dataset.ciMode = INITIATIVE_MODES.FACTION;
  const factionTip = loc("CI.Tracker.FactionModeTooltip");
  factionBtn.dataset.tooltip = factionTip;
  factionBtn.title = factionTip;
  factionBtn.innerHTML = `<i class="fa-solid fa-flag"></i><span>${esc(loc("CI.Tracker.FactionModeBtn"))}</span>`;
  factionBtn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!isFaction && typeof onSwitchMode === "function") {
      await onSwitchMode(INITIATIVE_MODES.FACTION);
      const targetScene = combat?.scene ?? globalThis.canvas?.scene ?? globalThis.game?.scenes?.active ?? null;
      if (targetScene && getSceneFactions(targetScene).length === 0) {
        onOpenManager?.(null, { tab: "factions" });
      }
    } else {
      onOpenManager?.(null, { tab: "factions" });
    }
  });
  factionBtn.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    onOpenManager?.(null, { tab: "factions" });
  });

  group.appendChild(clusterBtn);
  group.appendChild(factionBtn);
  return group;
}

function attachSafeClick(btn, onClick, errorLabel) {
  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    Promise.resolve(onClick?.()).catch((err) => {
      console.error(`[cluster-initiative] ${errorLabel}`, err);
    });
  });
}

function buildRowSetWaypointButton(doc, { title, shortLabel, compact = false, onClick }) {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = `ci-tracker-wp-btn ci-tracker-wp-set-btn${compact ? " is-compact" : ""}`;
  btn.title = title;
  btn.innerHTML = compact
    ? `<i class="fa-solid fa-crosshairs"></i>`
    : `<i class="fa-solid fa-crosshairs"></i><span>${esc(shortLabel)}</span>`;
  attachSafeClick(btn, onClick, "Tracker row set waypoint failed");
  return btn;
}

function buildRowAdvanceWaypointButton(doc, { title, label, onClick }) {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "ci-tracker-wp-btn ci-tracker-wp-adv-btn";
  btn.title = title;
  btn.innerHTML = `<i class="fa-solid fa-location-arrow"></i><span>${esc(label)}</span>`;
  attachSafeClick(btn, onClick, "Tracker row advance waypoint failed");
  return btn;
}

function buildRowClearWaypointButton(doc, { title, onClick }) {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "ci-tracker-wp-btn ci-tracker-wp-clr-btn";
  btn.title = title;
  btn.innerHTML = `<i class="fa-solid fa-xmark"></i>`;
  attachSafeClick(btn, onClick, "Tracker row clear waypoint failed");
  return btn;
}

function mountTurnWaypointBanner(root, bannerEl) {
  const listEl = root.querySelector("ol.combat-tracker, ol#combat-tracker");
  if (listEl?.parentNode && typeof listEl.parentNode.insertBefore === "function") {
    listEl.parentNode.insertBefore(bannerEl, listEl);
    return;
  }
  const headerEl = root.querySelector(".combat-tracker-header, header");
  if (headerEl?.parentNode && typeof headerEl.parentNode.insertBefore === "function") {
    headerEl.parentNode.insertBefore(bannerEl, headerEl.nextSibling ?? null);
    return;
  }
  root.appendChild(bannerEl);
}

function buildClusterTurnBanner(doc, { cluster, scene, callbacks }) {
  const bar = doc.createElement("div");
  bar.className = "ci-tracker-turn-wp-bar";
  bar.dataset.clusterId = cluster.id;
  bar.style?.setProperty?.("--ci-cluster-color", cluster.color || "#d4a656");

  const hasWp = Boolean(cluster.waypoint);

  const topRow = doc.createElement("div");
  topRow.className = "ci-turn-wp-top";
  topRow.innerHTML = [
    `<i class="fa-solid fa-bullseye"></i>`,
    `<span class="ci-turn-wp-prefix">${esc(loc("CI.Tracker.TurnWaypointPrefix", null, "Active Squad"))}</span>`,
    `<strong class="ci-turn-wp-name">${esc(cluster.name)}</strong>`,
    `<span class="ci-turn-wp-coords ${hasWp ? "is-set" : ""}">${esc(formatWaypointCoords(cluster.waypoint))}</span>`
  ].join("");

  const controlsRow = doc.createElement("div");
  controlsRow.className = "ci-turn-wp-controls";

  const setBtn = doc.createElement("button");
  setBtn.type = "button";
  setBtn.className = "ci-turn-wp-btn ci-turn-wp-set";
  setBtn.dataset.action = "turn-set-waypoint";
  setBtn.title = loc("CI.UI.SetWaypointHint", null, "Click a target point on the canvas");
  const setLabel = hasWp
    ? loc("CI.Tracker.MoveWaypointBtn", null, "Move Target")
    : loc("CI.Tracker.SetWaypointBtn", null, "Set Target");
  setBtn.innerHTML = `<i class="fa-solid fa-crosshairs"></i><span>${esc(setLabel)}</span>`;
  attachSafeClick(
    setBtn,
    () => callbacks.onSetClusterWaypoint?.(cluster.id, scene, {
      allowAdvanceOnPick: true,
      defaultAdvanceOnPick: true
    }),
    "Turn banner set cluster waypoint failed"
  );

  const strideSelect = doc.createElement("select");
  strideSelect.className = "ci-turn-wp-stride";
  strideSelect.dataset.action = "turn-stride";
  strideSelect.title = loc("CI.UI.StrideModeLabel", null, "Waypoint Stride Budget");
  const currentStride = String(cluster.waypointStrideMode || WAYPOINT_STRIDE_MODES.ONE);
  const strideOptions = [
    { value: WAYPOINT_STRIDE_MODES.ONE, label: loc("CI.UI.StrideOne", null, "1 Stride") },
    { value: WAYPOINT_STRIDE_MODES.TWO, label: loc("CI.UI.StrideTwo", null, "2 Strides") },
    { value: WAYPOINT_STRIDE_MODES.THREE, label: loc("CI.UI.StrideThree", null, "3 Strides") },
    { value: WAYPOINT_STRIDE_MODES.FULL, label: loc("CI.UI.StrideFull", null, "Direct") }
  ];
  for (const optDef of strideOptions) {
    const opt = doc.createElement("option");
    opt.value = optDef.value;
    opt.textContent = optDef.label;
    if (optDef.value === currentStride) opt.selected = true;
    strideSelect.appendChild(opt);
  }
  strideSelect.value = currentStride;
  strideSelect.addEventListener("change", (ev) => {
    ev.stopPropagation();
    Promise.resolve(callbacks.onSetClusterStride?.(cluster.id, strideSelect.value, scene)).catch((err) => {
      console.error("[cluster-initiative] Turn banner stride update failed", err);
    });
  });

  const advanceBtn = doc.createElement("button");
  advanceBtn.type = "button";
  advanceBtn.className = "ci-turn-wp-btn ci-turn-wp-advance";
  advanceBtn.dataset.action = "turn-advance-waypoint";
  advanceBtn.disabled = !hasWp;
  advanceBtn.title = loc("CI.UI.AdvanceClusterWaypoint", null, "Advance living cluster members toward waypoint");
  advanceBtn.innerHTML = `<i class="fa-solid fa-location-arrow"></i><span>${esc(loc("CI.Tracker.AdvanceAllBtn", null, "Advance All"))}</span>`;
  attachSafeClick(
    advanceBtn,
    () => (
      typeof callbacks.onAdvanceClusterWaypoint === "function"
        ? callbacks.onAdvanceClusterWaypoint(cluster.id, scene)
        : advanceClusterToWaypoint(scene, cluster.id, { isAliveFn: isTokenAlive })
    ),
    "Turn banner advance cluster waypoint failed"
  );

  controlsRow.appendChild(setBtn);
  controlsRow.appendChild(strideSelect);
  controlsRow.appendChild(advanceBtn);

  if (hasWp) {
    const clearBtn = doc.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "ci-turn-wp-btn ci-turn-wp-clear";
    clearBtn.dataset.action = "turn-clear-waypoint";
    clearBtn.title = loc("CI.UI.ClearWaypoint", null, "Clear Waypoint");
    clearBtn.innerHTML = `<i class="fa-solid fa-xmark"></i>`;
    attachSafeClick(
      clearBtn,
      () => callbacks.onClearClusterWaypoint?.(cluster.id, scene),
      "Turn banner clear cluster waypoint failed"
    );
    controlsRow.appendChild(clearBtn);
  }

  bar.appendChild(topRow);
  bar.appendChild(controlsRow);
  return bar;
}

function buildFactionTurnBanner(doc, { root, combat, faction, ownedClusters, scene, callbacks }) {
  const bar = doc.createElement("div");
  bar.className = "ci-tracker-turn-wp-bar is-faction-turn";
  bar.dataset.factionId = faction.id;
  bar.style?.setProperty?.("--ci-cluster-color", faction.color || "#d4a656");

  const rememberedId = lastSelectedClusterByFactionId.get(faction.id);
  const selectedCluster = ownedClusters.find((c) => c.id === rememberedId) ?? ownedClusters[0];
  if (selectedCluster) {
    lastSelectedClusterByFactionId.set(faction.id, selectedCluster.id);
  }

  const hasAnyWaypoint = ownedClusters.some((c) => Boolean(c.waypoint));
  const selectedHasWp = Boolean(selectedCluster?.waypoint);

  const topRow = doc.createElement("div");
  topRow.className = "ci-turn-wp-top";
  topRow.innerHTML = [
    `<i class="fa-solid fa-flag"></i>`,
    `<span class="ci-turn-wp-prefix">${esc(loc("CI.Tracker.FactionTurnWaypointPrefix", null, "Faction Turn"))}</span>`,
    `<strong class="ci-turn-wp-name">${esc(faction.name)}</strong>`
  ].join("");

  if (ownedClusters.length > 1) {
    const clusterSelect = doc.createElement("select");
    clusterSelect.className = "ci-turn-wp-cluster-select";
    clusterSelect.dataset.action = "turn-faction-cluster";
    for (const oc of ownedClusters) {
      const opt = doc.createElement("option");
      opt.value = oc.id;
      opt.textContent = `${oc.name} · ${formatWaypointCoords(oc.waypoint)}`;
      if (oc.id === selectedCluster.id) opt.selected = true;
      clusterSelect.appendChild(opt);
    }
    clusterSelect.value = selectedCluster.id;
    clusterSelect.addEventListener("change", (ev) => {
      ev.stopPropagation();
      lastSelectedClusterByFactionId.set(faction.id, clusterSelect.value);
      renderTrackerUiForElement(root, combat, callbacks);
    });
    topRow.appendChild(clusterSelect);
  } else if (selectedCluster) {
    const singleClusterSpan = doc.createElement("span");
    singleClusterSpan.className = "ci-turn-wp-subcluster";
    singleClusterSpan.textContent = selectedCluster.name;
    const coordsSpan = doc.createElement("span");
    coordsSpan.className = `ci-turn-wp-coords ${selectedHasWp ? "is-set" : ""}`;
    coordsSpan.textContent = formatWaypointCoords(selectedCluster.waypoint);
    topRow.appendChild(singleClusterSpan);
    topRow.appendChild(coordsSpan);
  }

  const controlsRow = doc.createElement("div");
  controlsRow.className = "ci-turn-wp-controls";

  const setBtn = doc.createElement("button");
  setBtn.type = "button";
  setBtn.className = "ci-turn-wp-btn ci-turn-wp-set";
  setBtn.dataset.action = "turn-set-waypoint";
  setBtn.title = loc("CI.UI.SetWaypointHint", null, "Click a target point on the canvas");
  const setLabel = selectedHasWp
    ? loc("CI.Tracker.MoveWaypointBtn", null, "Move Target")
    : loc("CI.Tracker.SetWaypointBtn", null, "Set Target");
  setBtn.innerHTML = `<i class="fa-solid fa-crosshairs"></i><span>${esc(setLabel)}</span>`;
  attachSafeClick(
    setBtn,
    () => callbacks.onSetClusterWaypoint?.(selectedCluster.id, scene, {
      allowAdvanceOnPick: true,
      defaultAdvanceOnPick: true
    }),
    "Turn banner set faction cluster waypoint failed"
  );

  const advanceBtn = doc.createElement("button");
  advanceBtn.type = "button";
  advanceBtn.className = "ci-turn-wp-btn ci-turn-wp-advance";
  advanceBtn.dataset.action = "turn-advance-waypoint";
  advanceBtn.disabled = !hasAnyWaypoint;
  advanceBtn.title = loc("CI.UI.AdvanceFactionWaypoints", null, "Advance all clusters in this faction toward their waypoints");
  advanceBtn.innerHTML = `<i class="fa-solid fa-location-arrow"></i><span>${esc(loc("CI.Tracker.AdvanceFactionAllBtn", null, "Advance All"))}</span>`;
  attachSafeClick(
    advanceBtn,
    () => (
      typeof callbacks.onAdvanceFactionWaypoints === "function"
        ? callbacks.onAdvanceFactionWaypoints(faction.id, scene)
        : advanceFactionWaypoints(scene, faction.id, { isAliveFn: isTokenAlive })
    ),
    "Turn banner advance faction waypoints failed"
  );

  controlsRow.appendChild(setBtn);
  controlsRow.appendChild(advanceBtn);

  if (selectedHasWp) {
    const clearBtn = doc.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "ci-turn-wp-btn ci-turn-wp-clear";
    clearBtn.dataset.action = "turn-clear-waypoint";
    clearBtn.title = loc("CI.UI.ClearWaypoint", null, "Clear Waypoint");
    clearBtn.innerHTML = `<i class="fa-solid fa-xmark"></i>`;
    attachSafeClick(
      clearBtn,
      () => callbacks.onClearClusterWaypoint?.(selectedCluster.id, scene),
      "Turn banner clear faction cluster waypoint failed"
    );
    controlsRow.appendChild(clearBtn);
  }

  bar.appendChild(topRow);
  bar.appendChild(controlsRow);
  return bar;
}

/**
 * Render all GM-only Cluster / Faction Initiative controls into a Combat Tracker DOM root:
 * 1) Header parallel mode buttons,
 * 2) Active-Turn Waypoint Tactical Banner (`.ci-tracker-turn-wp-bar`),
 * 3) Per-row Faction Representative / Cluster Leader badges with always-visible waypoint buttons.
 */
export function renderTrackerUiForElement(root, combat, callbacks = {}) {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return;
  if (!root) return;

  const doc = root.ownerDocument ?? globalThis.document;
  if (!doc || typeof doc.createElement !== "function") return;

  const {
    onOpenManager,
    onSwitchMode,
    onSetClusterWaypoint,
    onClearClusterWaypoint,
    onSetClusterStride,
    onAdvanceClusterWaypoint,
    onAdvanceFactionWaypoints
  } = callbacks;

  const activeMode = getInitiativeMode() === INITIATIVE_MODES.FACTION
    ? INITIATIVE_MODES.FACTION
    : INITIATIVE_MODES.CLUSTER;

  // 1. Parallel GM-only [Cluster Initiative] & [Faction Initiative] mode controls in tracker header
  const headerControls = root.querySelector(".encounter-controls, .combat-tracker-header .header-actions, header .controls");
  if (headerControls) {
    headerControls.querySelector(".ci-tracker-mode-group")?.remove();
    headerControls.querySelector(".ci-tracker-open-btn")?.remove();
    const modeGroup = createModeHeaderGroup(doc, { activeMode, onOpenManager, onSwitchMode, combat });
    headerControls.appendChild(modeGroup);
  }

  // 2. Always remove stale Active-Turn Waypoint Banner first (idempotent)
  const staleBars = root.querySelectorAll(".ci-tracker-turn-wp-bar");
  for (const stale of staleBars) stale.remove();

  if (!combat) return;

  // 2a. Mount Active-Turn Waypoint Tactical Banner if active combatant is a Faction Rep or Cluster Leader
  const activeCombatant = combat.combatant;
  if (activeCombatant?.tokenId && activeCombatant.sceneId) {
    const activeScene = globalThis.game?.scenes?.get?.(activeCombatant.sceneId) ?? combat.scene ?? null;
    if (activeScene) {
      const activeClusters = getSceneClusters(activeScene);
      const activeFactions = getSceneFactions(activeScene);
      let bannerMounted = false;

      if (activeMode === INITIATIVE_MODES.FACTION) {
        const activeFaction = activeFactions.find(
          (f) => f.enabled !== false && f.representativeTokenId === activeCombatant.tokenId
        );
        if (activeFaction) {
          bannerMounted = true;
          const ownedClusters = (activeFaction.clusterIds || [])
            .map((cid) => activeClusters.find((c) => c.id === cid))
            .filter(Boolean);
          if (ownedClusters.length > 0) {
            const banner = buildFactionTurnBanner(doc, {
              root,
              combat,
              faction: activeFaction,
              ownedClusters,
              scene: activeScene,
              callbacks
            });
            mountTurnWaypointBanner(root, banner);
          }
        }
      }

      if (!bannerMounted) {
        const activeCluster = activeClusters.find((c) => c.leaderId === activeCombatant.tokenId);
        if (activeCluster) {
          const banner = buildClusterTurnBanner(doc, {
            cluster: activeCluster,
            scene: activeScene,
            callbacks
          });
          mountTurnWaypointBanner(root, banner);
        }
      }
    }
  }

  // 3. Decorate combatant rows for active Faction representatives or Cluster leaders
  const rows = root.querySelectorAll("li.combatant[data-combatant-id]");
  for (const row of rows) {
    row.querySelector(".ci-tracker-badge")?.remove();
    const combatantId = row.dataset.combatantId;
    const combatant = combat.combatants?.get?.(combatantId);
    if (!combatant?.tokenId || !combatant.sceneId) continue;

    const scene = globalThis.game?.scenes?.get?.(combatant.sceneId) ?? combat.scene ?? null;
    if (!scene) continue;

    const clusters = getSceneClusters(scene);
    const factions = getSceneFactions(scene);
    const nameBlock = row.querySelector(".token-name, .combatant-name");
    const mountTarget = nameBlock || row;

    // 3a. Wargame Faction Mode badge on Faction Representative row
    if (activeMode === INITIATIVE_MODES.FACTION) {
      const faction = factions.find(
        (f) => f.enabled !== false && f.representativeTokenId === combatant.tokenId
      );
      if (faction) {
        const allIds = [...collectFactionMemberTokenIds(faction, clusters)];
        const aliveCount = allIds.filter((tid) => isTokenAlive(scene, tid)).length;
        const totalCount = allIds.length;
        const ownedClusters = (faction.clusterIds || [])
          .map((cid) => clusters.find((c) => c.id === cid))
          .filter(Boolean);
        const clusterCount = ownedClusters.length;
        const hasWaypoints = ownedClusters.some((c) => Boolean(c.waypoint));

        const { totalHpVal, totalHpMax, totalHpPct } = computeFactionTotalHp(faction, clusters, scene, {
          isAliveFn: isTokenAlive
        });
        const hasHp = totalHpVal !== null && totalHpMax !== null;
        const stateCls = hasHp ? hpStateClass(totalHpVal, totalHpPct) : "";

        const badge = doc.createElement("span");
        badge.className = `ci-tracker-badge ci-tracker-faction-badge ${hasHp ? "has-hp" : ""}`.trim();
        badge.style?.setProperty?.("--ci-cluster-color", faction.color);
        const hpTipLine = hasHp
          ? `\n${loc("CI.Faction.TotalHpTooltip", { val: totalHpVal, max: totalHpMax, pct: totalHpPct })}`
          : "";
        badge.title = `${faction.name} (${loc("CI.UI.AliveCount", { alive: aliveCount, total: totalCount })})${hpTipLine}\n${loc("CI.Faction.TrackerBadgeHint")}`;
        badge.innerHTML = [
          `<i class="fa-solid fa-flag"></i>`,
          `<span class="ci-tracker-name">${esc(faction.name)}</span>`,
          `<em>${aliveCount}/${totalCount}</em>`,
          clusterCount > 0
            ? `<span class="ci-tracker-sep">·</span><span class="ci-tracker-meta">${esc(loc("CI.Tracker.ClusterCountShort", { count: clusterCount }))}</span>`
            : "",
          hasHp
            ? `<span class="ci-tracker-sep">·</span><b class="ci-tracker-hp ${stateCls}">HP ${totalHpVal}/${totalHpMax}</b><span class="ci-tracker-hp-bar"><span class="ci-tracker-hp-fill ${stateCls}" style="width:${totalHpPct}%"></span></span>`
            : ""
        ].join("");

        if (ownedClusters.length > 0) {
          const targetCluster = ownedClusters.find((c) => !c.waypoint) ?? ownedClusters[0];
          badge.appendChild(buildRowSetWaypointButton(doc, {
            title: loc("CI.Tracker.RowSetWpTitle", null, "Set Waypoint"),
            shortLabel: loc("CI.Tracker.RowSetWpShort", null, "Target"),
            compact: hasWaypoints,
            onClick: () => onSetClusterWaypoint?.(targetCluster.id, scene, { allowAdvanceOnPick: true })
          }));

          if (hasWaypoints) {
            badge.appendChild(buildRowAdvanceWaypointButton(doc, {
              title: loc("CI.UI.AdvanceFactionWaypoints", null, "Advance all clusters"),
              label: loc("CI.Tracker.AdvanceFactionAllBtn", null, "Advance All"),
              onClick: () => (
                typeof onAdvanceFactionWaypoints === "function"
                  ? onAdvanceFactionWaypoints(faction.id, scene)
                  : advanceFactionWaypoints(scene, faction.id, { isAliveFn: isTokenAlive })
              )
            }));
          }
        }

        badge.addEventListener("click", (ev) => {
          if (ev.target?.closest?.(".ci-tracker-wp-btn")) return;
          ev.preventDefault();
          ev.stopPropagation();
          selectFactionTokensOnCanvas(scene, faction, clusters, { livingOnly: true, panToRepresentative: true });
        });

        badge.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          onOpenManager?.(faction.id, { tab: "factions" });
        });

        mountTarget.appendChild(badge);
        continue;
      }
    }

    // 3b. Cluster Leader badge (always-visible Set Waypoint + Advance/Clear when waypoint exists)
    const cluster = clusters.find((c) => c.leaderId === combatant.tokenId);
    if (!cluster) continue;

    const allIds = [cluster.leaderId, ...cluster.memberIds].filter(Boolean);
    const aliveCount = allIds.filter((tid) => isTokenAlive(scene, tid)).length;
    const totalCount = allIds.length;
    const { totalHpVal, totalHpMax, totalHpPct } = computeClusterTotalHp(cluster, scene, {
      isAliveFn: isTokenAlive
    });
    const hasHp = totalHpVal !== null && totalHpMax !== null;
    const stateCls = hasHp ? hpStateClass(totalHpVal, totalHpPct) : "";

    const badge = doc.createElement("span");
    badge.className = `ci-tracker-badge ${hasHp ? "has-hp" : ""}`.trim();
    badge.style?.setProperty?.("--ci-cluster-color", cluster.color);
    const hpTipLine = hasHp
      ? `\n${loc("CI.UI.TotalHpTooltip", { val: totalHpVal, max: totalHpMax, pct: totalHpPct })}`
      : "";
    badge.title = `${cluster.name} (${loc("CI.UI.AliveCount", { alive: aliveCount, total: totalCount })})${hpTipLine}\n${loc("CI.UI.TrackerBadgeHint")}`;
    badge.innerHTML = [
      `<i class="fa-solid fa-crown"></i>`,
      `<span class="ci-tracker-name">${esc(cluster.name)}</span>`,
      `<em>${aliveCount}/${totalCount}</em>`,
      hasHp
        ? `<span class="ci-tracker-sep">·</span><b class="ci-tracker-hp ${stateCls}">HP ${totalHpVal}/${totalHpMax}</b><span class="ci-tracker-hp-bar"><span class="ci-tracker-hp-fill ${stateCls}" style="width:${totalHpPct}%"></span></span>`
        : ""
    ].join("");

    const hasWaypoint = Boolean(cluster.waypoint);
    badge.appendChild(buildRowSetWaypointButton(doc, {
      title: loc("CI.Tracker.RowSetWpTitle", null, "Set Waypoint"),
      shortLabel: loc("CI.Tracker.RowSetWpShort", null, "Target"),
      compact: hasWaypoint,
      onClick: () => onSetClusterWaypoint?.(cluster.id, scene, { allowAdvanceOnPick: true })
    }));

    if (hasWaypoint) {
      badge.appendChild(buildRowAdvanceWaypointButton(doc, {
        title: loc("CI.UI.AdvanceClusterWaypoint", null, "Advance cluster"),
        label: loc("CI.UI.WaypointAdvanceShort", null, "Advance"),
        onClick: () => (
          typeof onAdvanceClusterWaypoint === "function"
            ? onAdvanceClusterWaypoint(cluster.id, scene)
            : advanceClusterToWaypoint(scene, cluster.id, { isAliveFn: isTokenAlive })
        )
      }));
      badge.appendChild(buildRowClearWaypointButton(doc, {
        title: loc("CI.UI.ClearWaypoint", null, "Clear Waypoint"),
        onClick: () => onClearClusterWaypoint?.(cluster.id, scene)
      }));
    }

    badge.addEventListener("click", (ev) => {
      if (ev.target?.closest?.(".ci-tracker-wp-btn")) return;
      ev.preventDefault();
      ev.stopPropagation();
      selectClusterTokensOnCanvas(scene, cluster, { livingOnly: true, panToLeader: true });
    });

    badge.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      onOpenManager?.(cluster.id, { tab: "clusters" });
    });

    mountTarget.appendChild(badge);
  }
}

/**
 * Inject parallel Cluster / Faction Initiative mode controls into Foundry v14's Encounter Tracker
 * header, mount Active-Turn Waypoint Tactical Banner, and render per-row badges with waypoint buttons (GM only).
 */
export function registerTrackerUiHooks(callbacks = {}) {
  Hooks.on("renderCombatTracker", (app, html) => {
    if (!game.user?.isGM) return;
    const root = (typeof HTMLElement !== "undefined" && html instanceof HTMLElement)
      ? html
      : (html?.[0] ?? html);
    if (!root) return;
    renderTrackerUiForElement(root, app?.viewed ?? game.combat, callbacks);
  });
}
