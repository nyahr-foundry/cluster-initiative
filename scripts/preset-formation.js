import {
  CLUSTER_PALETTE,
  FORMATION_TYPES,
  MODULE_ID,
  WAYPOINT_STRIDE_MODES
} from "./constants.js?v=1.2.3";
import {
  createCluster,
  normalizeClusterPreset,
  normalizeClusterPresets,
  normalizeFormationType,
  normalizeStrideMode,
  pickNextColor
} from "./model.js?v=1.2.3";
import { assignClusterToFaction } from "./faction-model.js?v=1.2.3";
import {
  enqueueFactionMutation,
  enqueueSceneMutation,
  getActiveScene,
  isPrimaryActiveGm
} from "./store.js?v=1.2.3";

export {
  normalizeClusterPreset,
  normalizeClusterPresets,
  normalizeFormationType
};

const SQRT3 = Math.sqrt(3);
const GRID_TYPES = Object.freeze({
  GRIDLESS: 0,
  SQUARE: 1,
  HEXODDR: 2,
  HEXEVENR: 3,
  HEXODDQ: 4,
  HEXEVENQ: 5
});

function loc(key, data = null, enFallback = "") {
  const i18n = globalThis?.game?.i18n;
  if (i18n) {
    const out = data && typeof i18n.format === "function"
      ? i18n.format(key, data)
      : (typeof i18n.localize === "function" ? i18n.localize(key) : key);
    if (typeof out === "string" && out && out !== key) return out;
  }
  return enFallback || key;
}

/* -------------------------------------------------------------------------- */
/*  Pure Cluster Preset CRUD                                                  */
/* -------------------------------------------------------------------------- */

export function createClusterPreset(presets, options = {}) {
  const current = normalizeClusterPresets(presets);
  const preset = normalizeClusterPreset({
    ...options,
    color: options.color || pickNextColor(current)
  }, current.length);
  const next = normalizeClusterPresets([...current, preset]);
  return {
    presets: next,
    preset: next.find((p) => p.id === preset.id) ?? next[next.length - 1] ?? null
  };
}

export function updateClusterPreset(presets, presetId, patch = {}) {
  const current = normalizeClusterPresets(presets);
  const next = current.map((p, idx) => {
    if (p.id !== presetId) return p;
    return normalizeClusterPreset({
      ...p,
      ...patch,
      id: p.id
    }, idx);
  });
  const normalized = normalizeClusterPresets(next);
  return {
    presets: normalized,
    preset: normalized.find((p) => p.id === presetId) ?? null
  };
}

export function deleteClusterPreset(presets, presetId) {
  return {
    presets: normalizeClusterPresets(presets).filter((p) => p.id !== presetId)
  };
}

function resolveBaseActorUuid(tokenDoc) {
  if (!tokenDoc) return null;
  if (tokenDoc.actorId) return `Actor.${tokenDoc.actorId}`;
  const actor = tokenDoc.actor;
  if (actor?.id && !actor.isToken) return actor.uuid ?? `Actor.${actor.id}`;
  if (actor?.baseActor?.uuid) return actor.baseActor.uuid;
  if (actor?.uuid && !String(actor.uuid).includes(".Token.")) return actor.uuid;
  return null;
}

/**
 * Snapshot an existing scene cluster into a reusable cross-scene ClusterPreset.
 */
export function buildPresetFromSceneCluster(cluster, scene) {
  if (!cluster || !scene) return null;
  const leaderToken = cluster.leaderId ? scene.tokens?.get?.(cluster.leaderId) : null;
  const leaderUuid = resolveBaseActorUuid(leaderToken);
  const leaderActor = leaderToken?.actor ?? null;

  const subBuckets = new Map();
  for (const mid of cluster.memberIds ?? []) {
    const td = scene.tokens?.get?.(mid);
    const uuid = resolveBaseActorUuid(td);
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

  return normalizeClusterPreset({
    name: cluster.name,
    color: cluster.color || CLUSTER_PALETTE[0],
    leaderActorUuid: leaderUuid,
    leaderName: leaderActor?.name || leaderToken?.name || "",
    leaderImg: leaderToken?.texture?.src || leaderActor?.img || "",
    subordinates: [...subBuckets.values()],
    formation: FORMATION_TYPES.COMPACT,
    autoSuccession: cluster.autoSuccession !== false,
    syncEndTurn: cluster.syncEndTurn !== false,
    syncStartTurn: cluster.syncStartTurn !== false,
    overflowDamage: cluster.overflowDamage !== false,
    autoAdvanceOnTurnStart: Boolean(cluster.autoAdvanceOnTurnStart),
    waypointStrideMode: normalizeStrideMode(cluster.waypointStrideMode ?? WAYPOINT_STRIDE_MODES.ONE),
    notes: cluster.notes ?? ""
  });
}

/* -------------------------------------------------------------------------- */
/*  Zero-Overlap Auto-Formation Placement Engine (Pure ESM)                   */
/* -------------------------------------------------------------------------- */

function boxesOverlap(a, b, eps = 0.25) {
  return (
    a.x < b.x + b.width - eps &&
    a.x + a.width > b.x + eps &&
    a.y < b.y + b.height - eps &&
    a.y + a.height > b.y + eps
  );
}

function isBoxInsideRect(box, rect) {
  if (!rect) return true;
  const rx = Number(rect.x) || 0;
  const ry = Number(rect.y) || 0;
  const rw = Number(rect.width) || 0;
  const rh = Number(rect.height) || 0;
  if (rw <= 0 || rh <= 0) return true;
  return (
    box.x >= rx - 0.5 &&
    box.y >= ry - 0.5 &&
    box.x + box.width <= rx + rw + 0.5 &&
    box.y + box.height <= ry + rh + 0.5
  );
}

function isHexGridType(type) {
  return (
    type === GRID_TYPES.HEXODDR ||
    type === GRID_TYPES.HEXEVENR ||
    type === GRID_TYPES.HEXODDQ ||
    type === GRID_TYPES.HEXEVENQ
  );
}

function normalizeGridSpec(grid = {}) {
  const type = typeof grid?.type === "number" ? grid.type : GRID_TYPES.SQUARE;
  const size = Math.max(16, Number(grid?.size) || 100);
  const isHex = isHexGridType(type);
  const isRowHex = type === GRID_TYPES.HEXODDR || type === GRID_TYPES.HEXEVENR;

  let sizeX = Number(grid?.sizeX) || size;
  let sizeY = Number(grid?.sizeY) || size;
  if (isHex && (!grid?.sizeX || !grid?.sizeY)) {
    if (isRowHex) {
      // Pointy-top rows
      sizeX = size;
      sizeY = (size * 2) / SQRT3;
    } else {
      // Flat-top columns
      sizeX = (size * 2) / SQRT3;
      sizeY = size;
    }
  }

  return {
    type,
    size,
    sizeX,
    sizeY,
    isHex,
    isRowHex,
    raw: grid
  };
}

function gridOffsetToTopLeft(gridSpec, i, j) {
  if (typeof gridSpec.raw?.getTopLeftPoint === "function") {
    try {
      const pt = gridSpec.raw.getTopLeftPoint({ i, j });
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        return { x: Math.round(pt.x), y: Math.round(pt.y) };
      }
    } catch {}
  }

  if (gridSpec.isHex) {
    const { type, sizeX, sizeY } = gridSpec;
    if (type === GRID_TYPES.HEXODDR || type === GRID_TYPES.HEXEVENR) {
      const parity = type === GRID_TYPES.HEXODDR ? (Math.abs(i) & 1) : (1 - (Math.abs(i) & 1));
      const x = (j + 0.5 * parity) * sizeX;
      const y = i * (sizeY * 0.75);
      return { x: Math.round(x), y: Math.round(y) };
    }
    const parity = type === GRID_TYPES.HEXODDQ ? (Math.abs(j) & 1) : (1 - (Math.abs(j) & 1));
    const x = j * (sizeX * 0.75);
    const y = (i + 0.5 * parity) * sizeY;
    return { x: Math.round(x), y: Math.round(y) };
  }

  return {
    x: Math.round(j * gridSpec.sizeX),
    y: Math.round(i * gridSpec.sizeY)
  };
}

function pointToGridOffset(gridSpec, x, y) {
  if (typeof gridSpec.raw?.getOffset === "function") {
    try {
      const off = gridSpec.raw.getOffset({ x, y });
      if (off && Number.isFinite(off.i) && Number.isFinite(off.j)) {
        return { i: Math.trunc(off.i), j: Math.trunc(off.j) };
      }
    } catch {}
  }

  if (gridSpec.isHex) {
    const { type, sizeX, sizeY } = gridSpec;
    if (type === GRID_TYPES.HEXODDR || type === GRID_TYPES.HEXEVENR) {
      const i = Math.floor(y / (sizeY * 0.75));
      const parity = type === GRID_TYPES.HEXODDR ? (Math.abs(i) & 1) : (1 - (Math.abs(i) & 1));
      const j = Math.floor(x / sizeX - 0.5 * parity);
      return { i, j };
    }
    const j = Math.floor(x / (sizeX * 0.75));
    const parity = type === GRID_TYPES.HEXODDQ ? (Math.abs(j) & 1) : (1 - (Math.abs(j) & 1));
    const i = Math.floor(y / sizeY - 0.5 * parity);
    return { i, j };
  }

  return {
    i: Math.floor(y / gridSpec.sizeY),
    j: Math.floor(x / gridSpec.sizeX)
  };
}

function generateGridCandidateOffsets(formation, unitCount, maxRadius = 12) {
  const candidates = [];
  const seen = new Set();
  const add = (di, dj) => {
    const key = `${di},${dj}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ di, dj });
  };

  const form = normalizeFormationType(formation);
  const colsPerRow = Math.max(5, Math.min(12, Math.ceil(Math.sqrt(Math.max(4, unitCount)) * 2)));

  if (form === FORMATION_TYPES.LINE) {
    // Front battle line centered on leader, alternating right/left, then rear ranks
    const maxRows = Math.max(4, Math.ceil(unitCount / colsPerRow) + 4);
    const halfSpan = Math.ceil(colsPerRow / 2);
    for (let row = 0; row < maxRows; row += 1) {
      add(row, 0);
      for (let d = 1; d <= halfSpan; d += 1) {
        add(row, d);
        add(row, -d);
      }
    }
  } else if (form === FORMATION_TYPES.WEDGE) {
    // V-formation: leader at apex (0,0), flanks fanning back (+di, +-dj), then interior fill
    add(0, 0);
    const maxDepth = Math.max(6, Math.ceil(unitCount / 2) + 4);
    for (let rank = 1; rank <= maxDepth; rank += 1) {
      add(rank, -rank);
      add(rank, rank);
      // Fill interior behind flanks for dense squads
      for (let dj = 1; dj < rank; dj += 1) {
        add(rank, -dj);
        add(rank, dj);
      }
      if (rank >= 2) add(rank, 0);
    }
  }

  // Always append compact spiral fallback up to maxRadius
  add(0, 0);
  for (let r = 1; r <= maxRadius; r += 1) {
    const ring = [];
    for (let di = -r; di <= r; di += 1) {
      for (let dj = -r; dj <= r; dj += 1) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
        ring.push({ di, dj, distSq: di * di + dj * dj });
      }
    }
    ring.sort((a, b) => a.distSq - b.distSq || a.di - b.di || a.dj - b.dj);
    for (const item of ring) add(item.di, item.dj);
  }

  return candidates;
}

function checkWallUnobstructed(anchorPt, box, isSegmentBlocked, isPointBlocked, gridSpec = null) {
  const cx = box.x + box.width * 0.5;
  const cy = box.y + box.height * 0.5;
  if (typeof isPointBlocked === "function" && isPointBlocked(cx, cy)) {
    return false;
  }
  if (typeof isSegmentBlocked === "function") {
    const distSq = (cx - anchorPt.x) ** 2 + (cy - anchorPt.y) ** 2;
    if (distSq > 4 && isSegmentBlocked(anchorPt.x, anchorPt.y, cx, cy)) {
      return false;
    }
    const cellW = gridSpec?.sizeX ?? 100;
    const cellH = gridSpec?.sizeY ?? 100;
    // For multi-cell units, verify quadrants don't straddle a blocking wall across center
    if (box.width > cellW * 1.1 || box.height > cellH * 1.1) {
      const insetX = box.width * 0.35;
      const insetY = box.height * 0.35;
      const pts = [
        [cx - insetX, cy - insetY],
        [cx + insetX, cy - insetY],
        [cx - insetX, cy + insetY],
        [cx + insetX, cy + insetY]
      ];
      for (const [px, py] of pts) {
        if (isSegmentBlocked(cx, cy, px, py)) return false;
      }
    }
  }
  return true;
}

function computeGridlessPlacements({
  anchor,
  units,
  formation,
  gridSpec,
  sceneRect,
  occupiedBoxes,
  isSegmentBlocked,
  isPointBlocked,
  spacingPx
}) {
  const gap = Math.max(0, Number.isFinite(spacingPx) ? spacingPx : 6);
  const placedBoxes = [];
  const placements = [];

  const normUnits = units.map((u, idx) => {
    const wUnits = Math.max(0.5, Number(u?.width) || 1);
    const hUnits = Math.max(0.5, Number(u?.height) || 1);
    const pw = Math.max(16, Number(u?.pixelWidth) || Math.round(wUnits * gridSpec.size));
    const ph = Math.max(16, Number(u?.pixelHeight) || Math.round(hUnits * gridSpec.size));
    return {
      key: u?.key ?? `u_${idx}`,
      role: u?.role === "leader" ? "leader" : "member",
      width: wUnits,
      height: hUnits,
      pixelWidth: pw,
      pixelHeight: ph
    };
  });

  // Sort leader first, then largest footprints first for tighter zero-overlap packing
  const orderedIndices = normUnits.map((_, i) => i).sort((a, b) => {
    if (normUnits[a].role === "leader" && normUnits[b].role !== "leader") return -1;
    if (normUnits[b].role === "leader" && normUnits[a].role !== "leader") return 1;
    const areaA = normUnits[a].pixelWidth * normUnits[a].pixelHeight;
    const areaB = normUnits[b].pixelWidth * normUnits[b].pixelHeight;
    return areaB - areaA || a - b;
  });

  const maxW = Math.max(...normUnits.map((u) => u.pixelWidth), gridSpec.size);
  const maxH = Math.max(...normUnits.map((u) => u.pixelHeight), gridSpec.size);
  const pitchX = maxW + gap;
  const pitchY = maxH + gap;
  const maxRadius = Math.max(8, Math.ceil(Math.sqrt(normUnits.length)) + 6);
  const slotOffsets = generateGridCandidateOffsets(formation, normUnits.length, maxRadius);
  const anchorPt = { x: Number(anchor?.x) || 0, y: Number(anchor?.y) || 0 };

  const resultsByIndex = new Array(normUnits.length);

  for (const unitIdx of orderedIndices) {
    const u = normUnits[unitIdx];
    const unitPitchX = Math.max(u.pixelWidth + gap, Math.min(pitchX, u.pixelWidth + gap));
    const unitPitchY = Math.max(u.pixelHeight + gap, Math.min(pitchY, u.pixelHeight + gap));
    const stepX = Math.max(unitPitchX, (u.pixelWidth + maxW) * 0.5 + gap);
    const stepY = Math.max(unitPitchY, (u.pixelHeight + maxH) * 0.5 + gap);

    const tryFindSlot = (requireWallClear) => {
      for (const { di, dj } of slotOffsets) {
        const cx = Math.round(anchorPt.x + dj * stepX);
        const cy = Math.round(anchorPt.y + di * stepY);
        const box = {
          x: Math.round(cx - u.pixelWidth * 0.5),
          y: Math.round(cy - u.pixelHeight * 0.5),
          width: u.pixelWidth,
          height: u.pixelHeight
        };
        if (!isBoxInsideRect(box, sceneRect)) continue;
        if (occupiedBoxes.some((ob) => boxesOverlap(box, ob))) continue;
        if (placedBoxes.some((pb) => boxesOverlap(box, pb))) continue;
        if (requireWallClear && !checkWallUnobstructed(anchorPt, box, isSegmentBlocked, isPointBlocked, gridSpec)) {
          continue;
        }
        return { box, cx, cy };
      }
      return null;
    };

    let chosen = tryFindSlot(true) ?? tryFindSlot(false);
    if (!chosen) {
      // Guaranteed non-overlapping linear escape beyond all placed boxes
      let x = Math.round(anchorPt.x - u.pixelWidth * 0.5);
      const y = Math.round(anchorPt.y - u.pixelHeight * 0.5);
      for (let step = 0; step < 200; step += 1) {
        const box = { x, y, width: u.pixelWidth, height: u.pixelHeight };
        if (!occupiedBoxes.some((ob) => boxesOverlap(box, ob)) && !placedBoxes.some((pb) => boxesOverlap(box, pb))) {
          chosen = { box, cx: x + u.pixelWidth * 0.5, cy: y + u.pixelHeight * 0.5 };
          break;
        }
        x += u.pixelWidth + gap;
      }
    }

    placedBoxes.push(chosen.box);
    resultsByIndex[unitIdx] = {
      key: u.key,
      role: u.role,
      x: chosen.box.x,
      y: chosen.box.y,
      width: u.width,
      height: u.height,
      pixelWidth: u.pixelWidth,
      pixelHeight: u.pixelHeight,
      centerX: chosen.cx,
      centerY: chosen.cy
    };
  }

  for (let i = 0; i < resultsByIndex.length; i += 1) {
    placements.push(resultsByIndex[i]);
  }
  return placements;
}

/**
 * Compute zero-overlap world-pixel token placements for a formation on Square, Hex, or Gridless maps.
 * Guarantees no two placed units overlap each other or existing `occupiedBoxes`, and respects walls & bounds.
 */
export function computeFormationPlacements({
  anchor = { x: 0, y: 0 },
  units = [],
  formation = FORMATION_TYPES.COMPACT,
  grid = {},
  sceneRect = null,
  occupiedBoxes = [],
  isSegmentBlocked = null,
  isPointBlocked = null,
  spacingPx = 6
} = {}) {
  if (!Array.isArray(units) || units.length === 0) return [];

  const gridSpec = normalizeGridSpec(grid);
  const cleanOccupied = (Array.isArray(occupiedBoxes) ? occupiedBoxes : [])
    .filter((b) => b && Number.isFinite(b.x) && Number.isFinite(b.y) && Number(b.width) > 0 && Number(b.height) > 0);

  if (gridSpec.type === GRID_TYPES.GRIDLESS) {
    return computeGridlessPlacements({
      anchor,
      units,
      formation,
      gridSpec,
      sceneRect,
      occupiedBoxes: cleanOccupied,
      isSegmentBlocked,
      isPointBlocked,
      spacingPx
    });
  }

  const anchorPt = { x: Number(anchor?.x) || 0, y: Number(anchor?.y) || 0 };
  const anchorOffset = pointToGridOffset(gridSpec, anchorPt.x, anchorPt.y);
  const anchorTopLeft = gridOffsetToTopLeft(gridSpec, anchorOffset.i, anchorOffset.j);
  const anchorCenter = {
    x: anchorTopLeft.x + gridSpec.sizeX * 0.5,
    y: anchorTopLeft.y + gridSpec.sizeY * 0.5
  };

  const normUnits = units.map((u, idx) => {
    const wCells = Math.max(1, Math.round(Number(u?.width) || 1));
    const hCells = Math.max(1, Math.round(Number(u?.height) || 1));
    return {
      key: u?.key ?? `u_${idx}`,
      role: u?.role === "leader" ? "leader" : "member",
      width: wCells,
      height: hCells,
      pixelWidth: Math.round(wCells * gridSpec.sizeX),
      pixelHeight: Math.round(hCells * gridSpec.sizeY)
    };
  });

  // Place leader first, then larger footprints first to avoid fragmenting open spaces
  const orderedIndices = normUnits.map((_, i) => i).sort((a, b) => {
    if (normUnits[a].role === "leader" && normUnits[b].role !== "leader") return -1;
    if (normUnits[b].role === "leader" && normUnits[a].role !== "leader") return 1;
    const areaA = normUnits[a].width * normUnits[a].height;
    const areaB = normUnits[b].width * normUnits[b].height;
    return areaB - areaA || a - b;
  });

  const maxFootprint = Math.max(...normUnits.map((u) => Math.max(u.width, u.height)), 1);
  const maxRadius = Math.max(10, Math.ceil(Math.sqrt(normUnits.length)) * maxFootprint + 8);
  const candidateOffsets = generateGridCandidateOffsets(formation, normUnits.length, maxRadius);

  const reservedCells = new Set();
  const placedBoxes = [];
  const resultsByIndex = new Array(normUnits.length);

  const getFootprintCellKeys = (baseI, baseJ, wCells, hCells) => {
    const keys = [];
    for (let r = 0; r < hCells; r += 1) {
      for (let c = 0; c < wCells; c += 1) {
        keys.push(`${baseI + r}:${baseJ + c}`);
      }
    }
    return keys;
  };

  // For hex grids, use slightly inset collision box (0.86x) for adjacent hexes while enforcing strict cell uniqueness
  const hexOverlapEps = gridSpec.isHex ? Math.round(Math.min(gridSpec.sizeX, gridSpec.sizeY) * 0.28) : 0.25;

  for (const unitIdx of orderedIndices) {
    const u = normUnits[unitIdx];
    const pitchScale = u.role === "leader" ? 1 : Math.max(1, Math.min(u.width, u.height));

    const tryFindCell = (requireWallClear, requireBounds) => {
      for (let k = 0; k < candidateOffsets.length; k += 1) {
        const raw = candidateOffsets[k];
        // Scale primary formation slots by footprint for large units, fall back to fine 1-cell steps
        const stepOffsets = pitchScale > 1
          ? [{ di: raw.di * pitchScale, dj: raw.dj * pitchScale }, raw]
          : [raw];

        for (const { di, dj } of stepOffsets) {
          const ci = anchorOffset.i + di;
          const cj = anchorOffset.j + dj;
          const keys = getFootprintCellKeys(ci, cj, u.width, u.height);
          if (keys.some((ck) => reservedCells.has(ck))) continue;

          const tl = gridOffsetToTopLeft(gridSpec, ci, cj);
          const box = {
            x: tl.x,
            y: tl.y,
            width: u.pixelWidth,
            height: u.pixelHeight
          };

          if (requireBounds && !isBoxInsideRect(box, sceneRect)) continue;
          if (cleanOccupied.some((ob) => boxesOverlap(box, ob, hexOverlapEps))) continue;
          if (placedBoxes.some((pb) => boxesOverlap(box, pb, hexOverlapEps))) continue;
          if (requireWallClear && !checkWallUnobstructed(anchorCenter, box, isSegmentBlocked, isPointBlocked, gridSpec)) {
            continue;
          }
          return { ci, cj, keys, box };
        }
      }
      return null;
    };

    let chosen = tryFindCell(true, true) ?? tryFindCell(false, true) ?? tryFindCell(false, false);
    if (!chosen) {
      // Unconditional horizontal escape outside occupied cells
      let cj = anchorOffset.j;
      const ci = anchorOffset.i;
      for (let step = 0; step < 300; step += 1) {
        const keys = getFootprintCellKeys(ci, cj, u.width, u.height);
        if (!keys.some((ck) => reservedCells.has(ck))) {
          const tl = gridOffsetToTopLeft(gridSpec, ci, cj);
          const box = { x: tl.x, y: tl.y, width: u.pixelWidth, height: u.pixelHeight };
          if (!cleanOccupied.some((ob) => boxesOverlap(box, ob, hexOverlapEps))) {
            chosen = { ci, cj, keys, box };
            break;
          }
        }
        cj += u.width;
      }
    }

    for (const ck of chosen.keys) reservedCells.add(ck);
    placedBoxes.push(chosen.box);
    resultsByIndex[unitIdx] = {
      key: u.key,
      role: u.role,
      x: chosen.box.x,
      y: chosen.box.y,
      width: u.width,
      height: u.height,
      pixelWidth: u.pixelWidth,
      pixelHeight: u.pixelHeight,
      centerX: Math.round(chosen.box.x + chosen.box.width * 0.5),
      centerY: Math.round(chosen.box.y + chosen.box.height * 0.5),
      gridRow: chosen.ci,
      gridCol: chosen.cj
    };
  }

  return resultsByIndex;
}

/* -------------------------------------------------------------------------- */
/*  Runtime Preset Spawner (Single Atomic createEmbeddedDocuments + Cluster)  */
/* -------------------------------------------------------------------------- */

function buildRuntimeWallTester(scene, customTester = null) {
  if (typeof customTester === "function") return customTester;
  const moveBackend = globalThis.CONFIG?.Canvas?.polygonBackends?.move;
  if (moveBackend && typeof moveBackend.testCollision === "function") {
    return (ax, ay, bx, by) => {
      try {
        return Boolean(moveBackend.testCollision({ x: ax, y: ay }, { x: bx, y: by }, { type: "move", mode: "any" }));
      } catch {
        return false;
      }
    };
  }
  const navGrid = globalThis.nyahrTokens?.controller?.navGrid;
  if (navGrid && typeof navGrid._isSegmentBlocked === "function") {
    const levelId = scene?.activeLevel?.id ?? globalThis.canvas?.level?.id ?? null;
    return (ax, ay, bx, by) => {
      try {
        return Boolean(navGrid._isSegmentBlocked(levelId ?? "__default__", ax, ay, bx, by));
      } catch {
        return false;
      }
    };
  }
  return null;
}

async function resolveActorByUuid(uuid, resolveActorFn = null) {
  if (!uuid) return null;
  if (typeof resolveActorFn === "function") {
    return resolveActorFn(uuid);
  }
  if (typeof globalThis.fromUuid === "function") {
    try {
      const doc = await globalThis.fromUuid(uuid);
      if (doc) return doc;
    } catch {}
  }
  const stripped = String(uuid).startsWith("Actor.") ? String(uuid).slice(6) : String(uuid);
  return globalThis.game?.actors?.get?.(stripped) ?? null;
}

async function buildTokenCreatePayload(actor, placement, scene) {
  const baseData = typeof actor?.getTokenDocument === "function"
    ? (await actor.getTokenDocument({ x: placement.x, y: placement.y }))?.toObject?.() ?? null
    : null;

  if (baseData && typeof baseData === "object") {
    baseData.x = placement.x;
    baseData.y = placement.y;
    return baseData;
  }

  const proto = actor?.prototypeToken ?? {};
  const textureSrc = proto.texture?.src ?? actor?.img ?? "icons/svg/mystery-man.svg";
  return {
    name: proto.name || actor?.name || "Token",
    actorId: actor?.id ?? null,
    actorLink: Boolean(proto.actorLink),
    disposition: proto.disposition ?? -1,
    width: placement.width,
    height: placement.height,
    x: placement.x,
    y: placement.y,
    texture: { src: textureSrc },
    ...(scene?.activeLevel?.id ? { level: scene.activeLevel.id } : {})
  };
}

function collectSceneOccupiedBoxes(scene, gridSpec) {
  const boxes = [];
  for (const td of scene?.tokens ?? []) {
    if (!td) continue;
    const x = Number(td.x);
    const y = Number(td.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const w = Math.max(0.5, Number(td.width) || 1) * gridSpec.sizeX;
    const h = Math.max(0.5, Number(td.height) || 1) * gridSpec.sizeY;
    boxes.push({ x, y, width: w, height: h });
  }
  return boxes;
}

/**
 * Spawn a ClusterPreset onto `scene` centered around `anchorPoint`:
 * 1. Resolves leader + subordinate actors and their prototype token footprints.
 * 2. Computes zero-overlap formation placements avoiding existing tokens & walls.
 * 3. Creates all tokens atomically via a single `scene.createEmbeddedDocuments("Token", payloads)`.
 * 4. Creates the cluster binding leader + subordinates and optionally assigns it to `factionId`.
 */
export async function spawnPresetClusterAt(scene, preset, anchorPoint, options = {}) {
  if (!isPrimaryActiveGm()) {
    return { ok: false, reason: "not-active-gm", cluster: null, tokens: [], placements: [] };
  }
  const targetScene = getActiveScene(scene);
  if (!targetScene || !preset) {
    return { ok: false, reason: "invalid-target", cluster: null, tokens: [], placements: [] };
  }

  const normPreset = normalizeClusterPreset(preset);
  const unitSpecs = [];

  if (normPreset.leaderActorUuid) {
    const leaderActor = await resolveActorByUuid(normPreset.leaderActorUuid, options.resolveActorFn);
    if (leaderActor) {
      unitSpecs.push({
        key: "leader",
        role: "leader",
        actor: leaderActor,
        width: Number(leaderActor.prototypeToken?.width) || 1,
        height: Number(leaderActor.prototypeToken?.height) || 1
      });
    }
  }

  let subIdx = 0;
  for (const sub of normPreset.subordinates) {
    const subActor = await resolveActorByUuid(sub.actorUuid, options.resolveActorFn);
    if (!subActor) continue;
    for (let k = 0; k < sub.count; k += 1) {
      unitSpecs.push({
        key: `sub_${subIdx}`,
        role: unitSpecs.length === 0 ? "leader" : "member",
        actor: subActor,
        width: Number(subActor.prototypeToken?.width) || 1,
        height: Number(subActor.prototypeToken?.height) || 1
      });
      subIdx += 1;
    }
  }

  if (unitSpecs.length === 0) {
    globalThis.ui?.notifications?.warn?.(loc("CI.Notify.PresetEmpty", null, "Preset has no valid actors configured."));
    return { ok: false, reason: "empty-preset", cluster: null, tokens: [], placements: [] };
  }

  const gridSource = options.grid
    ?? (targetScene === globalThis.canvas?.scene ? globalThis.canvas?.grid : null)
    ?? targetScene.grid
    ?? { type: GRID_TYPES.SQUARE, size: 100 };
  const gridSpec = normalizeGridSpec(gridSource);
  const sceneRect = options.sceneRect
    ?? (targetScene === globalThis.canvas?.scene ? globalThis.canvas?.dimensions?.sceneRect : null)
    ?? targetScene.dimensions?.sceneRect
    ?? (Number(targetScene.width) > 0 && Number(targetScene.height) > 0
      ? { x: 0, y: 0, width: targetScene.width, height: targetScene.height }
      : null);

  const occupiedBoxes = collectSceneOccupiedBoxes(targetScene, gridSpec);
  const isSegmentBlocked = buildRuntimeWallTester(targetScene, options.isSegmentBlocked);

  const placements = computeFormationPlacements({
    anchor: anchorPoint,
    units: unitSpecs,
    formation: options.formation ?? normPreset.formation,
    grid: gridSource,
    sceneRect,
    occupiedBoxes,
    isSegmentBlocked,
    isPointBlocked: options.isPointBlocked ?? null,
    spacingPx: options.spacingPx ?? 6
  });

  const tokenPayloads = [];
  for (let i = 0; i < unitSpecs.length; i += 1) {
    tokenPayloads.push(await buildTokenCreatePayload(unitSpecs[i].actor, placements[i], targetScene));
  }

  const createdTokens = await targetScene.createEmbeddedDocuments("Token", tokenPayloads);
  const tokenDocs = Array.isArray(createdTokens) ? createdTokens : [];
  const createdIds = tokenDocs.map((td) => td?.id).filter(Boolean);

  if (createdIds.length === 0) {
    return { ok: false, reason: "token-create-failed", cluster: null, tokens: [], placements };
  }

  const [leaderId, ...memberIds] = createdIds;
  let createdCluster = null;
  await enqueueSceneMutation(targetScene, (clusters) => {
    const res = createCluster(clusters, {
      name: options.name ?? normPreset.name,
      color: options.color ?? normPreset.color,
      leaderId,
      memberIds,
      autoSuccession: normPreset.autoSuccession,
      syncEndTurn: normPreset.syncEndTurn,
      syncStartTurn: normPreset.syncStartTurn,
      overflowDamage: normPreset.overflowDamage,
      autoAdvanceOnTurnStart: normPreset.autoAdvanceOnTurnStart,
      waypointStrideMode: normPreset.waypointStrideMode,
      notes: normPreset.notes
    });
    createdCluster = res.cluster;
    return { save: true, clusters: res.clusters };
  });

  if (createdCluster && options.factionId) {
    await enqueueFactionMutation(targetScene, (factions) => {
      const res = assignClusterToFaction(factions, options.factionId, createdCluster.id);
      return { save: res.changed, factions: res.factions };
    });
  }

  if (createdCluster && !options.silent) {
    globalThis.ui?.notifications?.info?.(
      loc("CI.Notify.PresetSpawned", {
        cluster: createdCluster.name,
        count: createdIds.length
      }, `Spawned cluster "${createdCluster.name}" (${createdIds.length} tokens).`)
    );
  }

  return {
    ok: true,
    cluster: createdCluster,
    tokens: tokenDocs,
    placements,
    moduleId: MODULE_ID
  };
}
