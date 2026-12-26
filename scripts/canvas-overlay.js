import { MODULE_ID, SETTING_KEYS } from "./constants.js?v=1.2.3";
import { findClusterByToken } from "./model.js?v=1.2.3";
import { getCachedSetting, getSceneClusters } from "./store.js?v=1.2.3";
import { isTokenAlive } from "./combat-sync.js?v=1.2.3";

export const OVERLAY_CONTAINER_NAME = "cluster-initiative-overlay-layer";
export const LINKS_GRAPHICS_NAME = "ci-cluster-links";
export const BADGES_GRAPHICS_NAME = "ci-cluster-badges";

let overlayContainer = null;
let linksGraphics = null;
let badgesGraphics = null;

let windowHoveredClusterId = null;
let canvasHoveredTokenId = null;
const hookControlledTokenIds = new Set();
let managerWindowOpen = false;
let canvasDropCallback = null;

let scheduledRefreshPending = false;
let scheduledRafId = null;

// Reference-keyed O(1) lookup set of token IDs belonging to any cluster in the active scene
let cachedClustersRef = null;
let cachedClusterTokenIds = new Set();

// Track canvas token dragging so tokens can be dropped directly onto the Cluster Manager window
let activeCanvasDrag = false;
let lastPointerClient = { x: -1, y: -1 };
let lastHoveredDropzone = null;
let pointerListenersInstalled = false;
const wrappedTokenDragPrototypes = new WeakSet();

// GM-only one-click canvas point picker state (waypoint placement & preset deployment)
let activePointPicker = null;

function getSetting(key, fallback) {
  return getCachedSetting(key, fallback);
}

export function getBadgeScale() {
  const key = SETTING_KEYS.BADGE_SCALE ?? "badgeScale";
  const raw = Number(getSetting(key, 1.0));
  if (!Number.isFinite(raw) || raw <= 0) return 1.0;
  return Math.min(3.0, Math.max(0.4, raw));
}

function isLinkTriggerOnHoverEnabled() {
  const key = SETTING_KEYS.LINK_TRIGGER_ON_HOVER ?? "linkTriggerOnHover";
  return Boolean(getSetting(key, true));
}

function hexToPixiColor(hex) {
  if (typeof hex !== "string") return 0xd4a656;
  const parsed = Number.parseInt(hex.replace("#", ""), 16);
  return Number.isFinite(parsed) ? parsed : 0xd4a656;
}

function getClusterTokenIdSet(scene) {
  const clusters = getSceneClusters(scene);
  if (clusters === cachedClustersRef) {
    return cachedClusterTokenIds;
  }
  const nextSet = new Set();
  for (let i = 0; i < clusters.length; i += 1) {
    const c = clusters[i];
    if (c.leaderId) nextSet.add(c.leaderId);
    const members = c.memberIds;
    for (let j = 0; j < members.length; j += 1) {
      nextSet.add(members[j]);
    }
    const fallen = c.fallenIds;
    if (Array.isArray(fallen)) {
      for (let k = 0; k < fallen.length; k += 1) {
        nextSet.add(fallen[k]);
      }
    }
  }
  cachedClustersRef = clusters;
  cachedClusterTokenIds = nextSet;
  return nextSet;
}

function cancelScheduledCanvasOverlayRefresh() {
  if (scheduledRafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
    try {
      globalThis.cancelAnimationFrame(scheduledRafId);
    } catch {}
  }
  scheduledRafId = null;
  scheduledRefreshPending = false;
}

/**
 * Coalesce high-frequency token refresh/update hooks into at most one overlay redraw per animation frame.
 */
export function scheduleCanvasOverlayRefresh() {
  if (scheduledRefreshPending) return;
  scheduledRefreshPending = true;

  const raf = globalThis.requestAnimationFrame;
  if (typeof raf === "function") {
    scheduledRafId = raf(() => {
      scheduledRefreshPending = false;
      scheduledRafId = null;
      refreshCanvasOverlay();
    });
    return;
  }

  queueMicrotask(() => {
    if (!scheduledRefreshPending) return;
    scheduledRefreshPending = false;
    refreshCanvasOverlay();
  });
}

export function setCanvasDropHandler(fn) {
  canvasDropCallback = fn;
}

export function setManagerWindowOpen(isOpen) {
  const next = Boolean(isOpen);
  if (managerWindowOpen === next) {
    refreshCanvasOverlay();
    return;
  }
  managerWindowOpen = next;
  refreshCanvasOverlay();
}

export function setHighlightedCluster(clusterId) {
  const next = clusterId || null;
  if (windowHoveredClusterId === next) return;
  windowHoveredClusterId = next;
  refreshCanvasOverlay();
}

export function getCanvasOverlayState() {
  return {
    managerWindowOpen,
    windowHoveredClusterId,
    canvasHoveredTokenId,
    controlledTokenIds: getControlledTokenIds()
  };
}

export function getCanvasOverlayDiagnostics() {
  const dragTarget = resolveTokenDragTarget();
  return {
    overlayMounted: Boolean(overlayContainer && !overlayContainer.destroyed),
    overlayVisible: Boolean(overlayContainer && !overlayContainer.destroyed && overlayContainer.visible),
    managerWindowOpen,
    scheduledRefreshPending,
    cachedClusterTokenCount: cachedClusterTokenIds.size,
    dragBridgeInstalled: Boolean(dragTarget?.proto && wrappedTokenDragPrototypes.has(dragTarget.proto)),
    pointPickerActive: Boolean(activePointPicker)
  };
}

export function resetCanvasOverlayState() {
  cancelCanvasPointPicker({ silent: true });
  cancelScheduledCanvasOverlayRefresh();
  windowHoveredClusterId = null;
  canvasHoveredTokenId = null;
  hookControlledTokenIds.clear();
  cachedClustersRef = null;
  cachedClusterTokenIds = new Set();
  managerWindowOpen = false;
  destroyCanvasOverlay();
}

function clearDropzoneHighlight() {
  if (lastHoveredDropzone) {
    lastHoveredDropzone.classList.remove("ci-drop-active", "ci-canvas-drop-active");
    lastHoveredDropzone = null;
  }
}

function extractClientCoords(event) {
  const candidates = [
    event?.nativeEvent,
    event?.originalEvent,
    event?.data?.originalEvent,
    event?.interactionData?.originEvent,
    event
  ];
  for (const src of candidates) {
    if (src && typeof src.clientX === "number" && typeof src.clientY === "number") {
      return { x: src.clientX, y: src.clientY };
    }
  }
  return lastPointerClient.x >= 0 ? { ...lastPointerClient } : null;
}

function findDropzoneAtPoint(clientX, clientY) {
  if (!managerWindowOpen) return null;
  if (typeof clientX !== "number" || typeof clientY !== "number" || clientX < 0 || clientY < 0) {
    return null;
  }
  const el = globalThis.document?.elementFromPoint?.(clientX, clientY);
  if (!el) return null;
  return el.closest("[data-cluster-dropzone], [data-faction-dropzone]");
}

function updateCanvasDragHover(clientX, clientY) {
  if (!activeCanvasDrag || !managerWindowOpen) {
    clearDropzoneHighlight();
    return;
  }
  const zone = findDropzoneAtPoint(clientX, clientY);
  if (zone === lastHoveredDropzone) return;
  clearDropzoneHighlight();
  if (zone) {
    zone.classList.add("ci-drop-active", "ci-canvas-drop-active");
    lastHoveredDropzone = zone;
  }
}

function collectDraggedTokenIds(tokenObj, event) {
  const ids = new Set();
  const targets = event?.interactionData?.targets;
  if (Array.isArray(targets) && targets.length > 0) {
    for (const t of targets) {
      if (t?.document?.id) ids.add(t.document.id);
      else if (t?.id) ids.add(t.id);
    }
  }
  if (ids.size === 0 && tokenObj?.controlled && globalThis.canvas?.tokens?.controlled?.length > 0) {
    for (const t of globalThis.canvas.tokens.controlled) {
      if (t?.document?.id) ids.add(t.document.id);
    }
  }
  if (ids.size === 0 && tokenObj?.document?.id) {
    ids.add(tokenObj.document.id);
  }
  return [...ids];
}

/**
 * Resolve canonical base Token prototype (`foundry.canvas.placeables.Token.prototype`) so
 * libWrapper shares one conflict-detection & priority chain with `nyahr-tokens` and `multi-token-edit`.
 * Falls back to `CONFIG.Token.objectClass.prototype` only in minimal headless test mocks.
 */
export function resolveTokenDragTarget() {
  const baseProto = globalThis.foundry?.canvas?.placeables?.Token?.prototype;
  if (baseProto) {
    return {
      proto: baseProto,
      targetPrefix: "foundry.canvas.placeables.Token.prototype"
    };
  }
  const subclassProto = globalThis.CONFIG?.Token?.objectClass?.prototype;
  if (subclassProto) {
    return {
      proto: subclassProto,
      targetPrefix: "CONFIG.Token.objectClass.prototype"
    };
  }
  return null;
}

/**
 * Install canvas-to-window direct Token drag-and-drop bridge.
 * Dropping a canvas token over a Cluster Manager dropzone assigns it without moving the token on the map.
 */
export function installCanvasDragBridge() {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return;

  if (!pointerListenersInstalled && globalThis.game?.user?.isGM && typeof globalThis.window?.addEventListener === "function") {
    pointerListenersInstalled = true;

    // Track pointer position only during active canvas drags; skip hit-testing completely when manager window is closed
    globalThis.window?.addEventListener?.("pointermove", (ev) => {
      if (!activeCanvasDrag) return;
      lastPointerClient.x = ev.clientX;
      lastPointerClient.y = ev.clientY;
      if (managerWindowOpen) {
        updateCanvasDragHover(ev.clientX, ev.clientY);
      }
    }, { passive: true, capture: true });

    globalThis.window?.addEventListener?.("pointerup", (ev) => {
      if (!activeCanvasDrag) return;
      lastPointerClient.x = ev.clientX;
      lastPointerClient.y = ev.clientY;
    }, { passive: true, capture: true });
  }

  const resolved = resolveTokenDragTarget();
  if (!resolved || wrappedTokenDragPrototypes.has(resolved.proto)) return;
  const { proto: targetProto, targetPrefix } = resolved;

  const lwActive = globalThis.game?.modules?.get?.("lib-wrapper")?.active;
  const useLibWrapper = Boolean(
    lwActive !== false && typeof globalThis.libWrapper?.register === "function"
  );

  const onDragStart = function (wrapped, event, ...rest) {
    activeCanvasDrag = true;
    return wrapped.call(this, event, ...rest);
  };

  const onDragCancel = function (wrapped, event, ...rest) {
    activeCanvasDrag = false;
    clearDropzoneHighlight();
    const res = wrapped.call(this, event, ...rest);
    if (globalThis.game?.user?.isGM && globalThis.canvas?.ready) {
      scheduleCanvasOverlayRefresh();
    }
    return res;
  };

  const onDragDrop = function (wrapped, event, ...rest) {
    const coords = managerWindowOpen ? extractClientCoords(event) : null;
    const zone = coords ? findDropzoneAtPoint(coords.x, coords.y) : null;
    activeCanvasDrag = false;
    clearDropzoneHighlight();

    if (zone && canvasDropCallback) {
      const clusterId = zone.dataset.clusterId;
      const role = zone.dataset.clusterDropzone;
      const factionId = zone.dataset.factionId;
      const factionRole = zone.dataset.factionDropzone;
      const tokenIds = collectDraggedTokenIds(this, event);
      if (clusterId && role && tokenIds.length > 0) {
        try {
          this._onDragLeftCancel?.(event, ...rest);
        } catch {}
        Promise.resolve(canvasDropCallback({ clusterId, role, tokenIds })).catch((err) => {
          console.error(`[${MODULE_ID}] Canvas drop callback failed`, err);
        });
        if (globalThis.game?.user?.isGM && globalThis.canvas?.ready) {
          scheduleCanvasOverlayRefresh();
        }
        return false;
      }
      if (factionId && factionRole && tokenIds.length > 0) {
        try {
          this._onDragLeftCancel?.(event, ...rest);
        } catch {}
        Promise.resolve(canvasDropCallback({ factionId, role: "faction-token", tokenIds })).catch((err) => {
          console.error(`[${MODULE_ID}] Canvas faction drop callback failed`, err);
        });
        if (globalThis.game?.user?.isGM && globalThis.canvas?.ready) {
          scheduleCanvasOverlayRefresh();
        }
        return false;
      }
    }

    const res = wrapped.call(this, event, ...rest);
    if (globalThis.game?.user?.isGM && globalThis.canvas?.ready) {
      scheduleCanvasOverlayRefresh();
    }
    return res;
  };

  if (useLibWrapper) {
    try {
      globalThis.libWrapper.register(MODULE_ID, `${targetPrefix}._onDragLeftStart`, onDragStart, "WRAPPER");
      globalThis.libWrapper.register(MODULE_ID, `${targetPrefix}._onDragLeftCancel`, onDragCancel, "WRAPPER");
      globalThis.libWrapper.register(MODULE_ID, `${targetPrefix}._onDragLeftDrop`, onDragDrop, "MIXED");
      wrappedTokenDragPrototypes.add(targetProto);
      return;
    } catch (err) {
      console.warn(`[${MODULE_ID}] libWrapper registration failed, falling back to prototype wrap`, err);
    }
  }

  // Fallback without lib-wrapper
  const origStart = targetProto._onDragLeftStart;
  const origCancel = targetProto._onDragLeftCancel;
  const origDrop = targetProto._onDragLeftDrop;

  if (typeof origStart === "function") {
    targetProto._onDragLeftStart = function (event, ...rest) {
      return onDragStart.call(this, origStart, event, ...rest);
    };
  }
  if (typeof origCancel === "function") {
    targetProto._onDragLeftCancel = function (event, ...rest) {
      return onDragCancel.call(this, origCancel, event, ...rest);
    };
  }
  if (typeof origDrop === "function") {
    targetProto._onDragLeftDrop = function (event, ...rest) {
      return onDragDrop.call(this, origDrop, event, ...rest);
    };
  }
  wrappedTokenDragPrototypes.add(targetProto);
}

/* -------------------------------------------------------------------------- */
/*  PIXI Canvas Cluster Markers & Tactical Squad Link Lines                   */
/* -------------------------------------------------------------------------- */

function markCanvasOverlayDirty(container = overlayContainer) {
  if (container && !container.destroyed) {
    container.renderDirty = true;
  }
  if (globalThis.canvas?.interface) {
    globalThis.canvas.interface.renderDirty = true;
  }
}

function ensureOverlayContainer() {
  const cvs = globalThis.canvas;
  if (!cvs?.ready || !cvs.interface) return null;

  if (overlayContainer && !overlayContainer.destroyed && overlayContainer.parent !== cvs.interface) {
    overlayContainer.removeChildren().forEach((c) => c.destroy?.({ children: true }));
    overlayContainer.parent?.removeChild?.(overlayContainer);
    overlayContainer.destroy?.({ children: true });
    overlayContainer = null;
    linksGraphics = null;
    badgesGraphics = null;
  }

  if (!overlayContainer || overlayContainer.destroyed) {
    const existing = cvs.interface.children?.find((c) => c.name === OVERLAY_CONTAINER_NAME && !c.destroyed);
    if (existing) {
      overlayContainer = existing;
    } else {
      overlayContainer = new PIXI.Container();
      overlayContainer.name = OVERLAY_CONTAINER_NAME;
      overlayContainer.eventMode = "none";
      overlayContainer.interactiveChildren = false;
      cvs.interface.addChild(overlayContainer);
    }
  }

  if (!linksGraphics || linksGraphics.destroyed || linksGraphics.parent !== overlayContainer) {
    const existingLinks = overlayContainer.children?.find((c) => c.name === LINKS_GRAPHICS_NAME && !c.destroyed);
    if (existingLinks) {
      linksGraphics = existingLinks;
    } else {
      linksGraphics = new PIXI.Graphics();
      linksGraphics.name = LINKS_GRAPHICS_NAME;
      linksGraphics.eventMode = "none";
      overlayContainer.addChild(linksGraphics);
    }
  }

  if (!badgesGraphics || badgesGraphics.destroyed || badgesGraphics.parent !== overlayContainer) {
    const existingBadges = overlayContainer.children?.find((c) => c.name === BADGES_GRAPHICS_NAME && !c.destroyed);
    if (existingBadges) {
      badgesGraphics = existingBadges;
    } else {
      badgesGraphics = new PIXI.Graphics();
      badgesGraphics.name = BADGES_GRAPHICS_NAME;
      badgesGraphics.eventMode = "none";
      overlayContainer.addChild(badgesGraphics);
    }
  }

  return overlayContainer;
}

function hideOverlayContainer() {
  if (overlayContainer && !overlayContainer.destroyed) {
    linksGraphics?.clear?.();
    badgesGraphics?.clear?.();
    overlayContainer.visible = false;
    overlayContainer.renderable = false;
    markCanvasOverlayDirty(overlayContainer);
  }
}

export function destroyCanvasOverlay() {
  cancelCanvasPointPicker({ silent: true });
  cancelScheduledCanvasOverlayRefresh();
  if (overlayContainer && !overlayContainer.destroyed) {
    overlayContainer.removeChildren().forEach((c) => c.destroy?.({ children: true }));
    overlayContainer.parent?.removeChild?.(overlayContainer);
    overlayContainer.destroy?.({ children: true });
  }
  overlayContainer = null;
  linksGraphics = null;
  badgesGraphics = null;
  markCanvasOverlayDirty(null);
}

/* -------------------------------------------------------------------------- */
/*  GM-Only One-Click Canvas Point Picker (Waypoints & Preset Placement)      */
/* -------------------------------------------------------------------------- */

function localizeOverlayText(key, fallback) {
  const i18n = globalThis.game?.i18n;
  if (i18n && typeof i18n.localize === "function") {
    const out = i18n.localize(key);
    if (out && out !== key) return out;
  }
  return fallback;
}

function clientToCanvasWorldPoint(cvs, clientX, clientY) {
  if (!cvs) return null;
  if (typeof cvs.canvasCoordinatesFromClient === "function") {
    const pt = cvs.canvasCoordinatesFromClient({ x: clientX, y: clientY });
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      return { x: Math.round(pt.x), y: Math.round(pt.y) };
    }
  }
  const view = cvs.app?.view ?? cvs.app?.canvas ?? globalThis.document?.getElementById?.("board") ?? null;
  const rect = view?.getBoundingClientRect?.();
  const localX = rect ? clientX - rect.left : clientX;
  const localY = rect ? clientY - rect.top : clientY;
  if (typeof cvs.stage?.toLocal === "function") {
    const pt = cvs.stage.toLocal({ x: localX, y: localY });
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      return { x: Math.round(pt.x), y: Math.round(pt.y) };
    }
  }
  return { x: Math.round(localX), y: Math.round(localY) };
}

function resolveActiveLevelId(cvs) {
  return cvs?.level?.id ?? cvs?.scene?.levels?.active?.id ?? null;
}

export function isCanvasPointPickerActive() {
  return Boolean(activePointPicker);
}

export function cancelCanvasPointPicker({ silent = false } = {}) {
  const current = activePointPicker;
  if (!current) return false;
  activePointPicker = null;
  try {
    current.abortController?.abort();
  } catch {}
  if (current.bannerEl && typeof current.bannerEl.remove === "function") {
    try {
      current.bannerEl.remove();
    } catch {}
  }
  if (current.boardEl && current.boardEl.style) {
    current.boardEl.style.cursor = current.prevCursor ?? "";
  }
  if (!silent && typeof current.onCancel === "function") {
    try {
      current.onCancel();
    } catch (err) {
      console.error(`[${MODULE_ID}] Canvas point picker cancel handler failed`, err);
    }
  }
  return true;
}

/**
 * Start a GM-only one-click canvas coordinate picker (ESC / right-click / banner button cancels).
 * Installs zero `pointermove` listeners and cleans up automatically on pick, cancel, or `canvasTearDown`.
 */
export function startCanvasPointPicker({
  mode = "waypoint",
  label = "",
  color = "#d4a656",
  allowAdvanceOnPick = false,
  defaultAdvanceOnPick = false,
  onPick = null,
  onCancel = null
} = {}) {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return false;

  const cvs = globalThis.canvas;
  if (!cvs?.ready || !cvs.scene) {
    globalThis.ui?.notifications?.warn?.(localizeOverlayText("CI.Notify.NoScene", "No active scene available."));
    return false;
  }

  cancelCanvasPointPicker({ silent: true });

  const boardEl = cvs.app?.view ?? cvs.app?.canvas ?? globalThis.document?.getElementById?.("board") ?? null;
  if (!boardEl || typeof boardEl.addEventListener !== "function") {
    return false;
  }

  const abortController = typeof AbortController === "function" ? new AbortController() : null;
  const signal = abortController?.signal;
  const listenerOpts = signal ? { signal } : undefined;
  const captureOpts = signal ? { signal, capture: true } : { capture: true };

  const prevCursor = boardEl.style?.cursor ?? "";
  if (boardEl.style) {
    boardEl.style.cursor = "crosshair";
  }

  const showAdvanceToggle = Boolean(allowAdvanceOnPick && mode === "waypoint");
  let bannerEl = null;
  let advanceCb = null;
  const doc = globalThis.document;
  if (doc?.body && typeof doc.createElement === "function") {
    bannerEl = doc.createElement("div");
    bannerEl.className = "ci-canvas-picker-hud";
    bannerEl.dataset.pickerMode = String(mode || "waypoint");
    bannerEl.style?.setProperty?.("--ci-picker-color", String(color || "#d4a656"));

    if (typeof bannerEl.addEventListener === "function") {
      bannerEl.addEventListener("pointerdown", (ev) => {
        ev.stopPropagation?.();
      }, listenerOpts);
      bannerEl.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
      }, listenerOpts);
    }

    const dot = doc.createElement("span");
    dot.className = "ci-picker-dot";
    if (dot.style) dot.style.background = String(color || "#d4a656");

    const textWrap = doc.createElement("div");
    textWrap.className = "ci-picker-text";
    const titleEl = doc.createElement("strong");
    titleEl.className = "ci-picker-label";
    titleEl.textContent = label || localizeOverlayText("CI.UI.PickerDefaultLabel", "Select a point on the canvas");
    const hintEl = doc.createElement("span");
    hintEl.className = "ci-picker-hint";
    hintEl.textContent = localizeOverlayText("CI.UI.PickerHint", "Left-click map to place · Right-click or Esc to cancel");
    textWrap.appendChild(titleEl);
    textWrap.appendChild(hintEl);

    bannerEl.appendChild(dot);
    bannerEl.appendChild(textWrap);

    if (showAdvanceToggle) {
      const autoMoveLabel = doc.createElement("label");
      autoMoveLabel.className = "ci-picker-auto-move";
      advanceCb = doc.createElement("input");
      advanceCb.type = "checkbox";
      advanceCb.dataset.pickerAdvance = "1";
      advanceCb.checked = Boolean(defaultAdvanceOnPick);
      const autoMoveText = doc.createElement("span");
      autoMoveText.textContent = localizeOverlayText("CI.UI.PickerAdvanceOnPick", "Move all on place");
      autoMoveLabel.appendChild(advanceCb);
      autoMoveLabel.appendChild(autoMoveText);
      bannerEl.appendChild(autoMoveLabel);
    }

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "ci-picker-cancel";
    cancelBtn.dataset.action = "cancel-picker";
    cancelBtn.textContent = localizeOverlayText("CI.UI.Cancel", "Cancel");
    cancelBtn.addEventListener("click", (ev) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      cancelCanvasPointPicker({ silent: false });
    }, listenerOpts);

    bannerEl.appendChild(cancelBtn);
    doc.body.appendChild(bannerEl);
  }

  const state = {
    mode,
    label,
    color,
    allowAdvanceOnPick: showAdvanceToggle,
    defaultAdvanceOnPick: Boolean(defaultAdvanceOnPick),
    onPick,
    onCancel,
    abortController,
    bannerEl,
    advanceCb,
    boardEl,
    prevCursor
  };
  activePointPicker = state;

  boardEl.addEventListener("pointerdown", (ev) => {
    if (activePointPicker !== state) return;
    if (ev.target?.closest?.(".ci-canvas-picker-hud")) return;
    if (ev.button === 2) {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      cancelCanvasPointPicker({ silent: false });
      return;
    }
    if (ev.button !== 0) return;

    const worldPt = clientToCanvasWorldPoint(globalThis.canvas ?? cvs, ev.clientX ?? 0, ev.clientY ?? 0);
    if (!worldPt) return;

    ev.preventDefault?.();
    ev.stopPropagation?.();

    const advanceImmediately = advanceCb
      ? Boolean(advanceCb.checked)
      : Boolean(showAdvanceToggle && defaultAdvanceOnPick);
    const levelId = resolveActiveLevelId(globalThis.canvas ?? cvs);
    cancelCanvasPointPicker({ silent: true });

    if (typeof onPick === "function") {
      Promise.resolve(onPick({
        x: worldPt.x,
        y: worldPt.y,
        levelId,
        advanceImmediately
      })).catch((err) => {
        console.error(`[${MODULE_ID}] Canvas point picker callback failed`, err);
      });
    }
  }, captureOpts);

  boardEl.addEventListener("contextmenu", (ev) => {
    if (activePointPicker !== state) return;
    ev.preventDefault?.();
    ev.stopPropagation?.();
    cancelCanvasPointPicker({ silent: false });
  }, captureOpts);

  if (typeof globalThis.window?.addEventListener === "function") {
    globalThis.window.addEventListener("keydown", (ev) => {
      if (activePointPicker !== state) return;
      if (ev.key === "Escape") {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        cancelCanvasPointPicker({ silent: false });
      }
    }, captureOpts);
  }

  return true;
}

/**
 * Resolve the live visual Token object on canvas, preferring an active drag preview clone (`tok._preview`)
 * so badges and squad links smoothly follow tokens while they are being dragged.
 */
export function resolveDisplayTokenObject(cvs, tokenId) {
  if (!tokenId) return null;
  const tok = cvs?.tokens?.get?.(tokenId) ?? null;
  if (!tok) return null;

  const preview = tok._preview;
  if (preview && preview.visible !== false && !preview.destroyed) {
    if (preview.w != null || preview.width != null) {
      return preview;
    }
    return {
      x: typeof preview.x === "number" ? preview.x : tok.x,
      y: typeof preview.y === "number" ? preview.y : tok.y,
      w: tok.w ?? tok.width ?? 100,
      h: tok.h ?? tok.height ?? 100,
      visible: true,
      destroyed: false
    };
  }

  return tok.visible ? tok : null;
}

function getControlledTokenIds() {
  const ids = new Set();
  const controlledList = globalThis.canvas?.tokens?.controlled;
  if (Array.isArray(controlledList)) {
    for (const tok of controlledList) {
      const tid = tok?.document?.id ?? tok?.id;
      if (tid) ids.add(String(tid));
    }
  }
  for (const tid of hookControlledTokenIds) {
    const tok = globalThis.canvas?.tokens?.get?.(tid);
    if (tok && tok.controlled === false) continue;
    ids.add(tid);
  }
  return [...ids];
}

function resolveActiveClusterIds(clusters) {
  const active = new Set();
  if (windowHoveredClusterId) {
    active.add(String(windowHoveredClusterId));
  }

  if (isLinkTriggerOnHoverEnabled()) {
    if (canvasHoveredTokenId) {
      const hoveredMatch = findClusterByToken(clusters, canvasHoveredTokenId);
      if (hoveredMatch?.cluster?.id) {
        active.add(hoveredMatch.cluster.id);
      }
    }
    for (const tid of getControlledTokenIds()) {
      const controlledMatch = findClusterByToken(clusters, tid);
      if (controlledMatch?.cluster?.id) {
        active.add(controlledMatch.cluster.id);
      }
    }
  }

  return active;
}

/**
 * Compute adaptive badge geometry scaled to token pixel dimensions and client badgeScale setting.
 */
export function computeBadgeMetrics(tokenObj, { role = "member", scale = 1.0, emphasized = false } = {}) {
  const tokenW = Number(tokenObj?.w ?? tokenObj?.width) || 100;
  const tokenH = Number(tokenObj?.h ?? tokenObj?.height) || 100;
  const tokenX = Number(tokenObj?.x) || 0;
  const tokenY = Number(tokenObj?.y) || 0;
  const baseSize = Math.max(48, Math.min(tokenW, tokenH));
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1.0;

  const ratio = role === "leader"
    ? (emphasized ? 0.20 : 0.17)
    : (emphasized ? 0.145 : 0.12);

  const radius = baseSize * ratio * safeScale;
  const cx = tokenX + tokenW - radius * 0.85;
  const cy = tokenY + radius * 0.85;

  return {
    baseSize,
    scale: safeScale,
    radius,
    cx,
    cy
  };
}

function getTokenCenterAndSize(tokenObj) {
  const w = Number(tokenObj?.w ?? tokenObj?.width) || 100;
  const h = Number(tokenObj?.h ?? tokenObj?.height) || 100;
  let x = 0;
  let y = 0;
  let cx = w * 0.5;
  let cy = h * 0.5;

  if (typeof tokenObj?.x === "number" && typeof tokenObj?.y === "number") {
    x = tokenObj.x;
    y = tokenObj.y;
    cx = x + w * 0.5;
    cy = y + h * 0.5;
  } else if (typeof tokenObj?.center?.x === "number" && typeof tokenObj?.center?.y === "number") {
    cx = tokenObj.center.x;
    cy = tokenObj.center.y;
    x = cx - w * 0.5;
    y = cy - h * 0.5;
  }

  const baseSize = Math.max(48, Math.min(w, h));
  const minDim = Math.min(w, h);
  return { x, y, w, h, cx, cy, baseSize, minDim };
}

function drawCrownBadge(graphics, cx, cy, radius, colorHex, { emphasized = false, alphaScale = 1, alive = true } = {}) {
  const color = alive ? hexToPixiColor(colorHex) : 0x525866;

  // 1. Dark shadow backdrop disc (plus crisp outer glow rim when emphasized)
  if (emphasized && alive) {
    graphics.lineStyle(Math.max(1.6, radius * 0.10), 0xffffff, 0.88 * alphaScale);
  } else {
    graphics.lineStyle(0);
  }
  graphics.beginFill(0x07090e, (emphasized ? 0.80 : 0.70) * alphaScale);
  graphics.drawCircle(cx, cy, radius * 1.16);
  graphics.endFill();

  // 2. Main cluster-colored emblem disc with dark outer border
  graphics.lineStyle(Math.max(1.8, radius * 0.13), 0x0d1016, (alive ? 0.96 : 0.75) * alphaScale);
  graphics.beginFill(color, (alive ? 0.96 : 0.60) * alphaScale);
  graphics.drawCircle(cx, cy, radius);
  graphics.endFill();

  // 3. Light inner bevel highlight ring
  graphics.lineStyle(
    Math.max(1.0, radius * 0.068),
    0xffffff,
    (alive ? (emphasized ? 0.78 : 0.55) : 0.22) * alphaScale
  );
  graphics.drawCircle(cx, cy, radius * 0.78);

  // 4. Sharp 3-point vector crown silhouette with high-contrast dark outline
  const s = radius * 0.50;
  graphics.lineStyle(Math.max(1.1, radius * 0.085), 0x0d1016, (alive ? 0.95 : 0.65) * alphaScale);
  graphics.beginFill(alive ? 0xfffbeb : 0x9ca3af, (alive ? 0.96 : 0.55) * alphaScale);
  graphics.moveTo(cx - s * 0.88, cy + s * 0.56);
  graphics.lineTo(cx - s * 1.04, cy - s * 0.38);
  graphics.lineTo(cx - s * 0.44, cy + s * 0.06);
  graphics.lineTo(cx, cy - s * 0.72);
  graphics.lineTo(cx + s * 0.44, cy + s * 0.06);
  graphics.lineTo(cx + s * 1.04, cy - s * 0.38);
  graphics.lineTo(cx + s * 0.88, cy + s * 0.56);
  graphics.closePath();
  graphics.endFill();
}

function drawSubordinateBadge(graphics, cx, cy, radius, colorHex, { emphasized = false, alphaScale = 1, alive = true } = {}) {
  const color = hexToPixiColor(colorHex);

  // 1. Dark shadow backdrop disc (plus crisp outer glow rim when emphasized)
  if (emphasized && alive) {
    graphics.lineStyle(Math.max(1.4, radius * 0.10), 0xffffff, 0.82 * alphaScale);
  } else {
    graphics.lineStyle(0);
  }
  graphics.beginFill(0x07090e, (alive ? 0.68 : 0.42) * alphaScale);
  graphics.drawCircle(cx, cy, radius * 1.16);
  graphics.endFill();

  // 2. Main cluster-colored squad disc with dark outer border
  graphics.lineStyle(Math.max(1.5, radius * 0.14), 0x0d1016, (alive ? 0.96 : 0.70) * alphaScale);
  graphics.beginFill(alive ? color : 0x4b5262, (alive ? 0.94 : 0.52) * alphaScale);
  graphics.drawCircle(cx, cy, radius);
  graphics.endFill();

  // 3. Secondary inner highlight ring
  graphics.lineStyle(
    Math.max(1.0, radius * 0.07),
    0xffffff,
    (alive ? (emphasized ? 0.72 : 0.46) : 0.18) * alphaScale
  );
  graphics.drawCircle(cx, cy, radius * 0.74);

  // 4. Inner tactical diamond emblem
  const d = radius * 0.42;
  graphics.lineStyle(Math.max(1.0, radius * 0.08), 0x0d1016, (alive ? 0.90 : 0.52) * alphaScale);
  graphics.beginFill(alive ? 0xffffff : 0x9ca3af, (alive ? 0.92 : 0.45) * alphaScale);
  graphics.moveTo(cx, cy - d);
  graphics.lineTo(cx + d, cy);
  graphics.lineTo(cx, cy + d);
  graphics.lineTo(cx - d, cy);
  graphics.closePath();
  graphics.endFill();
}

function drawClusterTacticalLinks(linksGfx, leaderObj, livingSubObjs, colorInt, { emphasized = false, dimmed = false } = {}) {
  if (!leaderObj || leaderObj.visible === false || livingSubObjs.length === 0) return;

  const leaderGeom = getTokenCenterAndSize(leaderObj);
  const lx = leaderGeom.cx;
  const ly = leaderGeom.cy;

  // Soft tactical perimeter ring around the Leader when not dimmed
  if (!dimmed) {
    const leaderRingR = leaderGeom.minDim * 0.46;
    linksGfx.lineStyle(Math.max(3.0, leaderGeom.baseSize * 0.042), 0x07090e, emphasized ? 0.52 : 0.28);
    linksGfx.drawCircle(lx, ly, leaderRingR);
    linksGfx.lineStyle(Math.max(2.0, leaderGeom.baseSize * 0.024), colorInt, emphasized ? 0.82 : 0.42);
    linksGfx.drawCircle(lx, ly, leaderRingR);
  }

  for (const subObj of livingSubObjs) {
    const subGeom = getTokenCenterAndSize(subObj);
    const sx = subGeom.cx;
    const sy = subGeom.cy;

    // Soft tactical perimeter ring around each living Subordinate when not dimmed
    if (!dimmed) {
      const subRingR = subGeom.minDim * 0.45;
      linksGfx.lineStyle(Math.max(2.4, subGeom.baseSize * 0.034), 0x07090e, emphasized ? 0.44 : 0.22);
      linksGfx.drawCircle(sx, sy, subRingR);
      linksGfx.lineStyle(Math.max(1.5, subGeom.baseSize * 0.018), colorInt, emphasized ? 0.68 : 0.32);
      linksGfx.drawCircle(sx, sy, subRingR);
    }

    const dx = sx - lx;
    const dy = sy - ly;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) continue;

    const ux = dx / dist;
    const uy = dy / dist;
    const startTrim = Math.min(dist * 0.20, leaderGeom.baseSize * 0.18);
    const endTrim = Math.min(dist * 0.20, subGeom.baseSize * 0.18);

    const x1 = lx + ux * startTrim;
    const y1 = ly + uy * startTrim;
    const x2 = sx - ux * endTrim;
    const y2 = sy - uy * endTrim;
    const segLen = Math.hypot(x2 - x1, y2 - y1);

    const avgBase = (leaderGeom.baseSize + subGeom.baseSize) * 0.5;
    const coreWidth = Math.max(2.0, Math.min(8.0, avgBase * (emphasized ? 0.032 : 0.022)));
    const arrowLen = segLen >= 20 ? Math.max(8.0, Math.min(22.0, avgBase * (emphasized ? 0.11 : 0.085))) : 0;

    const lineEndX = arrowLen > 0 ? x2 - ux * (arrowLen * 0.65) : x2;
    const lineEndY = arrowLen > 0 ? y2 - uy * (arrowLen * 0.65) : y2;

    // Dark casing stroke under the link line
    linksGfx.lineStyle(coreWidth + 3.0, 0x07090e, dimmed ? 0.18 : (emphasized ? 0.82 : 0.50));
    linksGfx.moveTo(x1, y1);
    linksGfx.lineTo(lineEndX, lineEndY);

    // Cluster-colored bright core line
    linksGfx.lineStyle(coreWidth, colorInt, dimmed ? 0.16 : (emphasized ? 0.94 : 0.62));
    linksGfx.moveTo(x1, y1);
    linksGfx.lineTo(lineEndX, lineEndY);

    // Leader-side origin node
    linksGfx.lineStyle(Math.max(1.2, coreWidth * 0.45), 0x07090e, dimmed ? 0.20 : (emphasized ? 0.88 : 0.55));
    linksGfx.beginFill(colorInt, dimmed ? 0.18 : (emphasized ? 0.95 : 0.65));
    linksGfx.drawCircle(x1, y1, coreWidth * 1.15);
    linksGfx.endFill();

    // Directional arrowhead pointing toward the subordinate
    if (arrowLen > 0) {
      const px = -uy;
      const py = ux;
      const halfW = arrowLen * 0.54;
      linksGfx.lineStyle(Math.max(1.2, coreWidth * 0.42), 0x07090e, dimmed ? 0.20 : (emphasized ? 0.90 : 0.58));
      linksGfx.beginFill(colorInt, dimmed ? 0.18 : (emphasized ? 0.96 : 0.68));
      linksGfx.moveTo(x2, y2);
      linksGfx.lineTo(x2 - ux * arrowLen + px * halfW, y2 - uy * arrowLen + py * halfW);
      linksGfx.lineTo(x2 - ux * (arrowLen * 0.72), y2 - uy * (arrowLen * 0.72));
      linksGfx.lineTo(x2 - ux * arrowLen - px * halfW, y2 - uy * arrowLen - py * halfW);
      linksGfx.closePath();
      linksGfx.endFill();
    }
  }
}

function isWaypointVisibleOnActiveLevel(cvs, waypoint) {
  if (!waypoint || typeof waypoint !== "object") return false;
  const wx = Number(waypoint.x);
  const wy = Number(waypoint.y);
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return false;
  const activeLevelId = cvs?.level?.id ?? null;
  if (waypoint.levelId && activeLevelId && String(waypoint.levelId) !== String(activeLevelId)) {
    return false;
  }
  return true;
}

function drawDashedSegment(gfx, x1, y1, x2, y2, dashLen = 12, gapLen = 7) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const total = Math.hypot(dx, dy);
  if (total < 2) return;
  const ux = dx / total;
  const uy = dy / total;
  let dist = 0;
  while (dist < total) {
    const segEnd = Math.min(total, dist + dashLen);
    gfx.moveTo(x1 + ux * dist, y1 + uy * dist);
    gfx.lineTo(x1 + ux * segEnd, y1 + uy * segEnd);
    dist = segEnd + gapLen;
  }
}

function drawClusterWaypoint(linksGfx, leaderObj, waypoint, colorInt, { emphasized = false, dimmed = false, gridSize = 100 } = {}) {
  const wx = Number(waypoint?.x);
  const wy = Number(waypoint?.y);
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return;

  const safeGrid = Math.max(40, Math.min(200, Number(gridSize) || 100));
  const reticleR = Math.max(13, Math.min(28, safeGrid * (emphasized ? 0.24 : 0.20)));
  const alpha = dimmed ? 0.28 : (emphasized ? 0.96 : 0.80);

  // Dashed guidance vector from cluster leader to target waypoint
  if (leaderObj && leaderObj.visible !== false) {
    const leaderGeom = getTokenCenterAndSize(leaderObj);
    const lx = leaderGeom.cx;
    const ly = leaderGeom.cy;
    const dx = wx - lx;
    const dy = wy - ly;
    const dist = Math.hypot(dx, dy);

    if (dist > reticleR + 12) {
      const ux = dx / dist;
      const uy = dy / dist;
      const startTrim = Math.min(dist * 0.20, leaderGeom.baseSize * 0.24);
      const endTrim = reticleR + 6;
      const x1 = lx + ux * startTrim;
      const y1 = ly + uy * startTrim;
      const x2 = wx - ux * endTrim;
      const y2 = wy - uy * endTrim;
      const coreW = emphasized ? 3.2 : 2.4;

      linksGfx.lineStyle(coreW + 2.8, 0x07090e, alpha * 0.78);
      drawDashedSegment(linksGfx, x1, y1, x2, y2, 12, 7);

      linksGfx.lineStyle(coreW, colorInt, alpha);
      drawDashedSegment(linksGfx, x1, y1, x2, y2, 12, 7);

      // Directional arrowhead pointing into the reticle
      const arrowLen = emphasized ? 15 : 12;
      const px = -uy;
      const py = ux;
      const halfW = arrowLen * 0.52;
      linksGfx.lineStyle(1.4, 0x07090e, alpha * 0.90);
      linksGfx.beginFill(colorInt, alpha);
      linksGfx.moveTo(x2 + ux * 3, y2 + uy * 3);
      linksGfx.lineTo(x2 - ux * arrowLen + px * halfW, y2 - uy * arrowLen + py * halfW);
      linksGfx.lineTo(x2 - ux * (arrowLen * 0.68), y2 - uy * (arrowLen * 0.68));
      linksGfx.lineTo(x2 - ux * arrowLen - px * halfW, y2 - uy * arrowLen - py * halfW);
      linksGfx.closePath();
      linksGfx.endFill();
    }
  }

  // Tactical waypoint target reticle
  linksGfx.lineStyle(emphasized ? 5.2 : 4.2, 0x07090e, alpha * 0.80);
  linksGfx.beginFill(0x07090e, alpha * 0.22);
  linksGfx.drawCircle(wx, wy, reticleR);
  linksGfx.endFill();

  linksGfx.lineStyle(emphasized ? 2.8 : 2.2, colorInt, alpha);
  linksGfx.drawCircle(wx, wy, reticleR);

  linksGfx.lineStyle(1.4, 0xffffff, alpha * 0.70);
  linksGfx.drawCircle(wx, wy, reticleR * 0.48);

  // Cardinal crosshair ticks
  const innerTick = reticleR * 0.62;
  const outerTick = reticleR * 1.32;
  const ticks = [
    [wx, wy - innerTick, wx, wy - outerTick],
    [wx, wy + innerTick, wx, wy + outerTick],
    [wx - innerTick, wy, wx - outerTick, wy],
    [wx + innerTick, wy, wx + outerTick, wy]
  ];
  linksGfx.lineStyle(3.8, 0x07090e, alpha * 0.85);
  for (const [ax, ay, bx, by] of ticks) {
    linksGfx.moveTo(ax, ay);
    linksGfx.lineTo(bx, by);
  }
  linksGfx.lineStyle(1.9, colorInt, alpha);
  for (const [ax, ay, bx, by] of ticks) {
    linksGfx.moveTo(ax, ay);
    linksGfx.lineTo(bx, by);
  }

  // Center beacon dot
  linksGfx.lineStyle(1.2, 0x07090e, alpha * 0.90);
  linksGfx.beginFill(colorInt, alpha);
  linksGfx.drawCircle(wx, wy, Math.max(2.6, reticleR * 0.16));
  linksGfx.endFill();
}

export function refreshCanvasOverlay() {
  const cvs = globalThis.canvas;
  if (!globalThis.game?.user?.isGM || !cvs?.ready || !cvs.scene) {
    destroyCanvasOverlay();
    return;
  }

  const clusters = getSceneClusters(cvs.scene);
  if (clusters.length === 0) {
    hideOverlayContainer();
    return;
  }

  const activeClusterIds = resolveActiveClusterIds(clusters);
  const hasActiveClusters = activeClusterIds.size > 0;

  const showMarkers = Boolean(getSetting(SETTING_KEYS.SHOW_CANVAS_MARKERS, true));
  const showLinksEnabled = Boolean(getSetting(SETTING_KEYS.SHOW_CANVAS_LINKS, true));
  const anyLinksVisible = showLinksEnabled && (managerWindowOpen || hasActiveClusters);
  const anyWaypointsVisible = clusters.some((c) => isWaypointVisibleOnActiveLevel(cvs, c.waypoint));

  if (!showMarkers && !anyLinksVisible && !anyWaypointsVisible) {
    hideOverlayContainer();
    return;
  }

  const container = ensureOverlayContainer();
  if (!container || !linksGraphics || !badgesGraphics) return;

  container.visible = true;
  container.renderable = true;
  linksGraphics.clear?.();
  badgesGraphics.clear?.();

  const badgeScale = getBadgeScale();
  const gridSize = cvs.grid?.size ?? 100;

  for (const cluster of clusters) {
    const emphasized = activeClusterIds.has(cluster.id);
    const dimmed = managerWindowOpen && hasActiveClusters && !emphasized;
    const badgeAlphaScale = dimmed ? 0.42 : (hasActiveClusters && !emphasized ? 0.78 : 1.0);
    const colorInt = hexToPixiColor(cluster.color);

    const leaderObj = resolveDisplayTokenObject(cvs, cluster.leaderId);
    const drawClusterLinks = showLinksEnabled && (managerWindowOpen || emphasized);

    if (drawClusterLinks && leaderObj) {
      const livingSubObjs = [];
      for (const mid of cluster.memberIds) {
        if (!isTokenAlive(cvs.scene, mid)) continue;
        const subObj = resolveDisplayTokenObject(cvs, mid);
        if (!subObj) continue;
        livingSubObjs.push(subObj);
      }
      drawClusterTacticalLinks(linksGraphics, leaderObj, livingSubObjs, colorInt, {
        emphasized,
        dimmed
      });
    }

    if (isWaypointVisibleOnActiveLevel(cvs, cluster.waypoint)) {
      drawClusterWaypoint(linksGraphics, leaderObj, cluster.waypoint, colorInt, {
        emphasized,
        dimmed,
        gridSize
      });
    }

    if (showMarkers) {
      if (leaderObj) {
        const leaderAlive = isTokenAlive(cvs.scene, cluster.leaderId);
        const metrics = computeBadgeMetrics(leaderObj, {
          role: "leader",
          scale: badgeScale,
          emphasized
        });
        drawCrownBadge(badgesGraphics, metrics.cx, metrics.cy, metrics.radius, cluster.color, {
          emphasized,
          alphaScale: badgeAlphaScale,
          alive: leaderAlive
        });
      }

      for (const mid of cluster.memberIds) {
        const subObj = resolveDisplayTokenObject(cvs, mid);
        if (!subObj) continue;
        const alive = isTokenAlive(cvs.scene, mid);
        const metrics = computeBadgeMetrics(subObj, {
          role: "member",
          scale: badgeScale,
          emphasized
        });
        drawSubordinateBadge(badgesGraphics, metrics.cx, metrics.cy, metrics.radius, cluster.color, {
          emphasized,
          alphaScale: badgeAlphaScale,
          alive
        });
      }
    }
  }

  markCanvasOverlayDirty(container);
}

export function selectClusterTokensOnCanvas(scene, cluster, { livingOnly = true, panToLeader = false } = {}) {
  const cvs = globalThis.canvas;
  if (!cvs?.ready || !scene || cvs.scene?.id !== scene.id || !cluster) return 0;

  const ids = [];
  if (cluster.leaderId && (!livingOnly || isTokenAlive(scene, cluster.leaderId))) {
    ids.push(cluster.leaderId);
  }
  for (const mid of cluster.memberIds) {
    if (!livingOnly || isTokenAlive(scene, mid)) ids.push(mid);
  }

  cvs.tokens?.releaseAll?.();
  hookControlledTokenIds.clear();
  let count = 0;
  for (const tid of ids) {
    const tok = cvs.tokens?.get?.(tid);
    if (tok) {
      tok.control?.({ releaseOthers: false });
      hookControlledTokenIds.add(String(tid));
      count += 1;
    }
  }

  if (panToLeader && cluster.leaderId) {
    const leaderObj = resolveDisplayTokenObject(cvs, cluster.leaderId);
    if (leaderObj) {
      const geom = getTokenCenterAndSize(leaderObj);
      cvs.animatePan?.({ x: geom.cx, y: geom.cy, duration: 250 });
    }
  }

  refreshCanvasOverlay();
  return count;
}

export function selectFactionTokensOnCanvas(
  scene,
  faction,
  clusters = [],
  { livingOnly = true, panToRepresentative = false } = {}
) {
  const cvs = globalThis.canvas;
  if (!cvs?.ready || !scene || cvs.scene?.id !== scene.id || !faction) return 0;

  const clusterById = new Map((Array.isArray(clusters) ? clusters : []).map((c) => [c.id, c]));
  const seen = new Set();
  const ids = [];
  const pushIfValid = (tid) => {
    if (!tid) return;
    const sid = String(tid);
    if (seen.has(sid)) return;
    seen.add(sid);
    if (!livingOnly || isTokenAlive(scene, sid)) {
      ids.push(sid);
    }
  };

  for (const cid of faction.clusterIds || []) {
    const c = clusterById.get(cid);
    if (!c) continue;
    pushIfValid(c.leaderId);
    for (const mid of c.memberIds || []) pushIfValid(mid);
  }
  for (const tid of faction.tokenIds || []) {
    pushIfValid(tid);
  }

  cvs.tokens?.releaseAll?.();
  hookControlledTokenIds.clear();
  let count = 0;
  for (const tid of ids) {
    const tok = cvs.tokens?.get?.(tid);
    if (tok) {
      tok.control?.({ releaseOthers: false });
      hookControlledTokenIds.add(tid);
      count += 1;
    }
  }

  if (panToRepresentative) {
    const focusId = faction.representativeTokenId || ids[0] || null;
    const focusObj = focusId ? resolveDisplayTokenObject(cvs, focusId) : null;
    if (focusObj) {
      const geom = getTokenCenterAndSize(focusObj);
      cvs.animatePan?.({ x: geom.cx, y: geom.cy, duration: 250 });
    }
  }

  refreshCanvasOverlay();
  return count;
}

export function registerCanvasOverlayHooks() {
  if (globalThis.game?.user && !globalThis.game.user.isGM) return;
  Hooks.on("canvasReady", () => {
    cancelScheduledCanvasOverlayRefresh();
    canvasHoveredTokenId = null;
    hookControlledTokenIds.clear();
    cachedClustersRef = null;
    cachedClusterTokenIds = new Set();
    installCanvasDragBridge();
    refreshCanvasOverlay();
  });

  Hooks.on("canvasTearDown", () => {
    canvasHoveredTokenId = null;
    hookControlledTokenIds.clear();
    cachedClustersRef = null;
    cachedClusterTokenIds = new Set();
    destroyCanvasOverlay();
  });

  Hooks.on("hoverToken", (token, hovered) => {
    if (!globalThis.game?.user?.isGM || !globalThis.canvas?.scene) return;
    const tokenId = token?.document?.id ?? token?.id ?? null;
    if (!tokenId) return;

    const tid = String(tokenId);
    let nextHoveredId = canvasHoveredTokenId;
    if (hovered) {
      const tokenSet = getClusterTokenIdSet(globalThis.canvas.scene);
      nextHoveredId = tokenSet.has(tid) ? tid : null;
    } else if (canvasHoveredTokenId === tid) {
      nextHoveredId = null;
    }

    if (nextHoveredId !== canvasHoveredTokenId) {
      canvasHoveredTokenId = nextHoveredId;
      refreshCanvasOverlay();
    }
  });

  Hooks.on("controlToken", (token, controlled) => {
    if (!globalThis.game?.user?.isGM || !globalThis.canvas?.scene) return;
    const tokenId = token?.document?.id ?? token?.id ?? null;
    if (tokenId) {
      if (controlled) {
        hookControlledTokenIds.add(String(tokenId));
      } else {
        hookControlledTokenIds.delete(String(tokenId));
      }
    }
    refreshCanvasOverlay();
  });

  Hooks.on("refreshToken", (token, flags) => {
    if (!globalThis.game?.user?.isGM || !globalThis.canvas?.scene) return;
    const tid = token?.document?.id ?? token?.id;
    if (!tid) return;

    const tokenSet = getClusterTokenIdSet(globalThis.canvas.scene);
    if (!tokenSet.has(String(tid))) return;

    if (flags && typeof flags === "object") {
      let hasAnyFlag = false;
      for (const _k in flags) {
        hasAnyFlag = true;
        break;
      }
      if (
        hasAnyFlag &&
        !flags.refreshPosition &&
        !flags.refreshSize &&
        !flags.refreshVisibility &&
        !flags.refreshState &&
        !flags.refreshMesh
      ) {
        return;
      }
    }

    scheduleCanvasOverlayRefresh();
  });

  Hooks.on("updateToken", (tokenDoc) => {
    if (!globalThis.game?.user?.isGM || !globalThis.canvas?.scene || tokenDoc?.parent?.id !== globalThis.canvas.scene.id) {
      return;
    }
    const tid = tokenDoc?.id;
    if (tid && !getClusterTokenIdSet(globalThis.canvas.scene).has(String(tid))) {
      return;
    }
    scheduleCanvasOverlayRefresh();
  });

  Hooks.on("createToken", () => {
    if (globalThis.game?.user?.isGM) scheduleCanvasOverlayRefresh();
  });

  Hooks.on("deleteToken", (tokenDoc) => {
    if (!globalThis.game?.user?.isGM || !globalThis.canvas?.scene) return;
    const deletedId = tokenDoc?.id;
    if (deletedId) {
      if (canvasHoveredTokenId === String(deletedId)) canvasHoveredTokenId = null;
      hookControlledTokenIds.delete(String(deletedId));
    }
    refreshCanvasOverlay();
  });
}
