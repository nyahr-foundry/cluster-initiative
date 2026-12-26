import { MODULE_ID, WAYPOINT_STRIDE_MODES } from "./constants.js?v=1.2.3";
import { normalizeStrideMode, normalizeWaypoint } from "./model.js?v=1.2.3";
import {
  getActiveScene,
  getSceneClusters,
  getSceneFactions,
  isPrimaryActiveGm
} from "./store.js?v=1.2.3";

const GRID_TYPES = Object.freeze({
  GRIDLESS: 0,
  SQUARE: 1,
  HEXODDR: 2,
  HEXEVENR: 3,
  HEXODDQ: 4,
  HEXEVENQ: 5
});

const SQUARE_DIRS = [
  { di: 0, dj: 1, diag: false },
  { di: 1, dj: 0, diag: false },
  { di: 0, dj: -1, diag: false },
  { di: -1, dj: 0, diag: false },
  { di: 1, dj: 1, diag: true },
  { di: 1, dj: -1, diag: true },
  { di: -1, dj: -1, diag: true },
  { di: -1, dj: 1, diag: true }
];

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

function isTokenAliveSimple(scene, tokenId) {
  if (!scene || !tokenId) return false;
  const td = scene.tokens?.get?.(tokenId);
  const actor = td?.actor;
  if (!actor) return false;
  if (actor.isDead) return false;
  if (actor.statuses?.has?.("dead") || actor.hasCondition?.("dead")) return false;
  const hp = actor.system?.attributes?.hp;
  if (hp && typeof hp.value === "number" && typeof hp.max === "number" && hp.max > 0 && hp.value <= 0) {
    if (!actor.hasPlayerOwner || actor.type === "npc") return false;
  }
  return true;
}

function cellKey(i, j) {
  return `${i}:${j}`;
}

function getFootprintKeys(i, j, w = 1, h = 1) {
  const keys = [];
  const wc = Math.max(1, Math.round(Number(w) || 1));
  const hc = Math.max(1, Math.round(Number(h) || 1));
  for (let r = 0; r < hc; r += 1) {
    for (let c = 0; c < wc; c += 1) {
      keys.push(cellKey(i + r, j + c));
    }
  }
  return keys;
}

function boxesOverlap(a, b, eps = 0.25) {
  return (
    a.x < b.x + b.width - eps &&
    a.x + a.width > b.x + eps &&
    a.y < b.y + b.height - eps &&
    a.y + a.height > b.y + eps
  );
}

/* -------------------------------------------------------------------------- */
/*  Pure ESM Speed, Budget Clamping & Non-Overlapping Destination Solver      */
/* -------------------------------------------------------------------------- */

/**
 * Resolve an actor's movement speed in feet (preferring `nyahrTokens.nav.resolveActorSpeed`).
 */
export function resolveTokenSpeedFeet(actor, { nyahrTokensNav = null, mode = "walk", fallbackFeet = 25 } = {}) {
  const nav = nyahrTokensNav ?? globalThis.nyahrTokens?.nav ?? null;
  if (actor && nav && typeof nav.resolveActorSpeed === "function") {
    try {
      const resolved = Number(nav.resolveActorSpeed(actor, mode));
      if (Number.isFinite(resolved) && resolved > 0) return resolved;
    } catch {}
  }

  const speed = actor?.system?.attributes?.speed;
  if (typeof speed === "number" && Number.isFinite(speed) && speed > 0) return speed;
  if (speed && typeof speed === "object") {
    if (mode !== "walk" && Array.isArray(speed.otherSpeeds)) {
      const other = speed.otherSpeeds.find((s) => s?.type === mode);
      const otherVal = Number(other?.total ?? other?.value);
      if (Number.isFinite(otherVal) && otherVal > 0) return otherVal;
    }
    const base = Number(speed.total ?? speed.value);
    if (Number.isFinite(base) && base > 0) return base;
  }
  const land = Number(actor?.attributes?.speed?.total ?? actor?.attributes?.speed?.value);
  if (Number.isFinite(land) && land > 0) return land;
  return Math.max(5, Number(fallbackFeet) || 25);
}

/**
 * Compute maximum allowed movement distance in feet for a stride mode (`"1"|"2"|"3"|"full"`).
 */
export function computeStrideBudgetFeet(speedFeet, strideMode = WAYPOINT_STRIDE_MODES.ONE) {
  const mode = normalizeStrideMode(strideMode);
  if (mode === WAYPOINT_STRIDE_MODES.FULL) return Number.POSITIVE_INFINITY;
  const speed = Math.max(0, Number(speedFeet) || 0);
  const actions = mode === WAYPOINT_STRIDE_MODES.THREE ? 3 : (mode === WAYPOINT_STRIDE_MODES.TWO ? 2 : 1);
  return speed * actions;
}

/**
 * Clamp a discrete grid path `[{ i, j, distance?, cost? }, ...]` to `maxFeet`
 * using PF2e alternating 5/10/5 diagonal accounting when `node.distance` is absent.
 */
export function clampGridPathToBudget(pathNodes, maxFeet, { gridDistance = 5 } = {}) {
  if (!Array.isArray(pathNodes) || pathNodes.length === 0) {
    return { clampedPath: [], finalNode: null, distanceUsed: 0, reachedEnd: true };
  }
  if (!Number.isFinite(maxFeet)) {
    const last = pathNodes[pathNodes.length - 1];
    const dist = typeof last.distance === "number" && Number.isFinite(last.distance)
      ? last.distance
      : computePathDistanceFeet(pathNodes, gridDistance);
    return {
      clampedPath: pathNodes.slice(),
      finalNode: last,
      distanceUsed: dist,
      reachedEnd: true
    };
  }

  const budget = Math.max(0, Number(maxFeet) || 0);
  const clamped = [pathNodes[0]];
  let diagParity = 0;
  let accumFeet = 0;
  const startBaseDist = typeof pathNodes[0].distance === "number" && Number.isFinite(pathNodes[0].distance)
    ? pathNodes[0].distance
    : null;

  for (let idx = 1; idx < pathNodes.length; idx += 1) {
    const prev = pathNodes[idx - 1];
    const curr = pathNodes[idx];
    let nextDist;

    if (startBaseDist !== null && typeof curr.distance === "number" && Number.isFinite(curr.distance)) {
      nextDist = Math.max(0, curr.distance - startBaseDist);
    } else {
      const isDiag = curr.i !== prev.i && curr.j !== prev.j;
      let stepCells = 1;
      if (isDiag) {
        stepCells = diagParity === 1 ? 2 : 1;
        diagParity ^= 1;
      }
      nextDist = accumFeet + stepCells * gridDistance;
    }

    if (nextDist > budget + 1e-6) {
      break;
    }
    accumFeet = nextDist;
    clamped.push(curr);
  }

  return {
    clampedPath: clamped,
    finalNode: clamped[clamped.length - 1],
    distanceUsed: accumFeet,
    reachedEnd: clamped.length === pathNodes.length
  };
}

function computePathDistanceFeet(pathNodes, gridDistance = 5) {
  let diagParity = 0;
  let total = 0;
  for (let idx = 1; idx < pathNodes.length; idx += 1) {
    const prev = pathNodes[idx - 1];
    const curr = pathNodes[idx];
    const isDiag = curr.i !== prev.i && curr.j !== prev.j;
    let stepCells = 1;
    if (isDiag) {
      stepCells = diagParity === 1 ? 2 : 1;
      diagParity ^= 1;
    }
    total += stepCells * gridDistance;
  }
  return total;
}

/**
 * Guarantee that intermediate stride-clamped destinations of multiple cluster members
 * strictly NEVER overlap each other or static occupied cells (front-rank priority).
 */
export function resolveNonOverlappingClampedDestinations(memberPlans, { gridAdapter = null, staticOccupiedKeys = null } = {}) {
  const claimed = new Set(staticOccupiedKeys ?? []);
  const resolved = [];

  const getKeysFor = (plan, node) => {
    if (gridAdapter && plan.footprint && typeof gridAdapter.getOccupiedAt === "function") {
      try {
        const occ = gridAdapter.getOccupiedAt(plan.footprint, node);
        if (Array.isArray(occ) && occ.length > 0) {
          return occ.map((c) => cellKey(c.i, c.j));
        }
      } catch {}
    }
    return getFootprintKeys(node.i, node.j, plan.width ?? 1, plan.height ?? 1);
  };

  for (const plan of memberPlans) {
    const path = Array.isArray(plan.clampedPath) && plan.clampedPath.length > 0
      ? plan.clampedPath
      : (plan.start ? [plan.start] : []);
    if (path.length === 0) continue;

    let chosenIdx = -1;
    for (let idx = path.length - 1; idx >= 0; idx -= 1) {
      const node = path[idx];
      const keys = getKeysFor(plan, node);
      if (!keys.some((k) => claimed.has(k))) {
        chosenIdx = idx;
        for (const k of keys) claimed.add(k);
        break;
      }
    }

    // If even start was overlapped (e.g. legacy stacked tokens), find nearest open neighbor at distance 1
    let finalPath;
    if (chosenIdx >= 0) {
      finalPath = path.slice(0, chosenIdx + 1);
    } else {
      finalPath = [path[0]];
      for (const k of getKeysFor(plan, path[0])) claimed.add(k);
    }

    const lastNode = finalPath[finalPath.length - 1];
    const startNode = finalPath[0];
    const moved = finalPath.length > 1 && (lastNode.i !== startNode.i || lastNode.j !== startNode.j);
    resolved.push({
      ...plan,
      clampedPath: finalPath,
      finalNode: lastNode,
      moved
    });
  }

  return resolved;
}

/* -------------------------------------------------------------------------- */
/*  Tier-2 Built-in Pure ESM Grid A* & Gridless Fallback Solvers              */
/* -------------------------------------------------------------------------- */

function getHexNeighbors(i, j, gridType) {
  if (gridType === GRID_TYPES.HEXODDR || gridType === GRID_TYPES.HEXEVENR) {
    const odd = (Math.abs(i) & 1) === 1;
    const shiftRight = gridType === GRID_TYPES.HEXODDR ? odd : !odd;
    const d = shiftRight ? 1 : -1;
    return [
      { di: 0, dj: 1, diag: false },
      { di: 0, dj: -1, diag: false },
      { di: -1, dj: 0, diag: false },
      { di: -1, dj: d, diag: false },
      { di: 1, dj: 0, diag: false },
      { di: 1, dj: d, diag: false }
    ];
  }
  const odd = (Math.abs(j) & 1) === 1;
  const shiftDown = gridType === GRID_TYPES.HEXODDQ ? odd : !odd;
  const d = shiftDown ? 1 : -1;
  return [
    { di: 1, dj: 0, diag: false },
    { di: -1, dj: 0, diag: false },
    { di: 0, dj: -1, diag: false },
    { di: d, dj: -1, diag: false },
    { di: 0, dj: 1, diag: false },
    { di: d, dj: 1, diag: false }
  ];
}

function runGridAStar({
  start,
  goal,
  width = 1,
  height = 1,
  gridType = GRID_TYPES.SQUARE,
  gridDistance = 5,
  bounds = null,
  isStepBlocked = null,
  reservedPathCells = null,
  maxExpanded = 1024
}) {
  const isHex = gridType >= GRID_TYPES.HEXODDR && gridType <= GRID_TYPES.HEXEVENQ;
  const inBounds = (i, j) => {
    if (!bounds) return true;
    return (
      i >= bounds.minI &&
      j >= bounds.minJ &&
      i + height - 1 <= bounds.maxI &&
      j + width - 1 <= bounds.maxJ
    );
  };

  if (start.i === goal.i && start.j === goal.j) {
    return { found: true, path: [{ i: start.i, j: start.j, distance: 0 }] };
  }

  const startKey = cellKey(start.i, start.j);
  const goalKey = cellKey(goal.i, goal.j);
  const open = [{ i: start.i, j: start.j, key: startKey, g: 0, f: 0, parity: 0 }];
  const bestG = new Map([[startKey, 0]]);
  const cameFrom = new Map();
  const distByKey = new Map([[startKey, 0]]);
  const closed = new Set();

  const heuristic = (i, j) => {
    const di = Math.abs(goal.i - i);
    const dj = Math.abs(goal.j - j);
    if (isHex) return (di + dj) * gridDistance * 0.85;
    const minD = Math.min(di, dj);
    const maxD = Math.max(di, dj);
    return (maxD + Math.floor(minD * 0.5)) * gridDistance;
  };

  open[0].f = heuristic(start.i, start.j);
  let expanded = 0;

  while (open.length > 0 && expanded < maxExpanded) {
    // Pop lowest f
    let bestIdx = 0;
    for (let k = 1; k < open.length; k += 1) {
      if (open[k].f < open[bestIdx].f) bestIdx = k;
    }
    const curr = open.splice(bestIdx, 1)[0];
    if (closed.has(curr.key)) continue;
    closed.add(curr.key);
    expanded += 1;

    if (curr.key === goalKey) {
      const path = [];
      let curKey = goalKey;
      let curNode = { i: curr.i, j: curr.j, distance: distByKey.get(goalKey) ?? 0 };
      path.push(curNode);
      while (cameFrom.has(curKey)) {
        const prev = cameFrom.get(curKey);
        curKey = prev.key;
        path.push({ i: prev.i, j: prev.j, distance: distByKey.get(curKey) ?? 0 });
      }
      path.reverse();
      return { found: true, path };
    }

    const dirs = isHex ? getHexNeighbors(curr.i, curr.j, gridType) : SQUARE_DIRS;
    for (const d of dirs) {
      const ni = curr.i + d.di;
      const nj = curr.j + d.dj;
      if (!inBounds(ni, nj)) continue;
      const nKey = cellKey(ni, nj);
      if (closed.has(nKey)) continue;
      if (typeof isStepBlocked === "function" && isStepBlocked(curr, { i: ni, j: nj }, { width, height })) {
        continue;
      }

      const stepCells = d.diag ? (curr.parity === 1 ? 2 : 1) : 1;
      const stepDist = stepCells * gridDistance;
      let penalty = 0;
      if (reservedPathCells && reservedPathCells.size > 0) {
        const fKeys = getFootprintKeys(ni, nj, width, height);
        for (const fk of fKeys) {
          penalty += (reservedPathCells.get(fk) ?? 0) * 6;
        }
      }

      const nextG = curr.g + stepDist + penalty;
      const nextDist = (distByKey.get(curr.key) ?? 0) + stepDist;
      const prevBest = bestG.get(nKey);
      if (prevBest === undefined || nextG < prevBest) {
        bestG.set(nKey, nextG);
        distByKey.set(nKey, nextDist);
        cameFrom.set(nKey, { i: curr.i, j: curr.j, key: curr.key });
        open.push({
          i: ni,
          j: nj,
          key: nKey,
          g: nextG,
          f: nextG + heuristic(ni, nj),
          parity: d.diag ? (curr.parity ^ 1) : curr.parity
        });
      }
    }
  }

  return { found: false, path: [{ i: start.i, j: start.j, distance: 0 }] };
}

function buildSpiralOffsets(target, maxRadius = 5) {
  const list = [{ i: target.i, j: target.j }];
  for (let r = 1; r <= maxRadius; r += 1) {
    const ring = [];
    for (let di = -r; di <= r; di += 1) {
      for (let dj = -r; dj <= r; dj += 1) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
        ring.push({ i: target.i + di, j: target.j + dj, distSq: di * di + dj * dj });
      }
    }
    ring.sort((a, b) => a.distSq - b.distSq);
    for (const c of ring) list.push({ i: c.i, j: c.j });
  }
  return list;
}

/**
 * Pure-JS fallback group path planner for gridded maps when `nyahr-tokens` is unavailable.
 */
export function planFallbackGridPaths({
  members = [],
  leaderTargetOffset,
  grid = {},
  sceneBounds = null,
  isStepBlocked = null,
  occupiedCellKeys = null,
  maxExpanded = 1024
} = {}) {
  const plansById = new Map();
  if (!leaderTargetOffset || !Array.isArray(members) || members.length === 0) {
    return { plansById, orderedPlans: [] };
  }

  const gridType = typeof grid.type === "number" ? grid.type : GRID_TYPES.SQUARE;
  const gridDistance = Math.max(1, Number(grid.distance) || 5);
  const leader = members.find((m) => m.isLeader) ?? members[0];
  const deltaI = leaderTargetOffset.i - leader.start.i;
  const deltaJ = leaderTargetOffset.j - leader.start.j;

  // Front-rank-first planning order along advance vector
  const order = members
    .map((m, idx) => ({
      member: m,
      idx,
      proj: m.start.i * deltaI + m.start.j * deltaJ
    }))
    .sort((a, b) => {
      if (b.proj !== a.proj) return b.proj - a.proj;
      if (a.member === leader) return -1;
      if (b.member === leader) return 1;
      return a.idx - b.idx;
    });

  const reservedDest = new Set(occupiedCellKeys ?? []);
  const reservedPathCells = new Map();

  for (const { member } of order) {
    const ideal = member.isLeader
      ? { i: leaderTargetOffset.i, j: leaderTargetOffset.j }
      : { i: leaderTargetOffset.i + (member.relI ?? 0), j: leaderTargetOffset.j + (member.relJ ?? 0) };

    let chosenPath = [{ i: member.start.i, j: member.start.j, distance: 0 }];
    let chosenTarget = { i: member.start.i, j: member.start.j };

    if (deltaI !== 0 || deltaJ !== 0) {
      const candidates = buildSpiralOffsets(ideal, 6);
      let attempts = 0;
      for (const cand of candidates) {
        if (attempts >= 12) break;
        const candKeys = getFootprintKeys(cand.i, cand.j, member.width ?? 1, member.height ?? 1);
        if (candKeys.some((k) => reservedDest.has(k))) continue;
        attempts += 1;
        const res = runGridAStar({
          start: member.start,
          goal: cand,
          width: member.width ?? 1,
          height: member.height ?? 1,
          gridType,
          gridDistance,
          bounds: sceneBounds,
          isStepBlocked,
          reservedPathCells,
          maxExpanded
        });
        if (res.found && res.path.length > 0) {
          chosenPath = res.path;
          chosenTarget = cand;
          break;
        }
      }
    }

    for (const fk of getFootprintKeys(chosenTarget.i, chosenTarget.j, member.width ?? 1, member.height ?? 1)) {
      reservedDest.add(fk);
    }
    for (let idx = 1; idx < chosenPath.length; idx += 1) {
      for (const fk of getFootprintKeys(chosenPath[idx].i, chosenPath[idx].j, member.width ?? 1, member.height ?? 1)) {
        reservedPathCells.set(fk, (reservedPathCells.get(fk) ?? 0) + 1);
      }
    }

    plansById.set(member.id, {
      id: member.id,
      member,
      path: chosenPath,
      target: chosenTarget,
      moved: chosenPath.length > 1
    });
  }

  return {
    plansById,
    orderedPlans: members.map((m) => plansById.get(m.id)).filter(Boolean)
  };
}

/**
 * Pure ESM gridless advance planner with formation preservation, stride-budget clamping,
 * wall ray-backoff, and strict zero-overlap AABB separation.
 */
export function planGridlessAdvance({
  members = [],
  waypoint,
  strideMode = WAYPOINT_STRIDE_MODES.ONE,
  gridSize = 100,
  gridDistance = 5,
  spacingPx = 6,
  occupiedBoxes = [],
  isSegmentBlocked = null,
  sceneRect = null
} = {}) {
  if (!waypoint || !Array.isArray(members) || members.length === 0) return [];

  const pxPerFoot = Math.max(1, (Number(gridSize) || 100) / Math.max(1, Number(gridDistance) || 5));
  const leader = members.find((m) => m.isLeader) ?? members[0];
  const leaderCx = leader.x + leader.pixelWidth * 0.5;
  const leaderCy = leader.y + leader.pixelHeight * 0.5;
  const vx = waypoint.x - leaderCx;
  const vy = waypoint.y - leaderCy;

  // Front-rank-first along movement vector
  const order = members
    .map((m, idx) => ({
      member: m,
      idx,
      proj: (m.x + m.pixelWidth * 0.5) * vx + (m.y + m.pixelHeight * 0.5) * vy
    }))
    .sort((a, b) => {
      if (b.proj !== a.proj) return b.proj - a.proj;
      if (a.member === leader) return -1;
      if (b.member === leader) return 1;
      return a.idx - b.idx;
    });

  const staticBoxes = (Array.isArray(occupiedBoxes) ? occupiedBoxes : []).slice();
  const claimedBoxes = [];
  const resultsById = new Map();

  const isInsideRect = (box) => {
    if (!sceneRect || !sceneRect.width || !sceneRect.height) return true;
    return (
      box.x >= (sceneRect.x || 0) - 0.5 &&
      box.y >= (sceneRect.y || 0) - 0.5 &&
      box.x + box.width <= (sceneRect.x || 0) + sceneRect.width + 0.5 &&
      box.y + box.height <= (sceneRect.y || 0) + sceneRect.height + 0.5
    );
  };

  for (const { member } of order) {
    const startCx = member.x + member.pixelWidth * 0.5;
    const startCy = member.y + member.pixelHeight * 0.5;
    const relX = startCx - leaderCx;
    const relY = startCy - leaderCy;
    const targetCx = member.isLeader ? waypoint.x : waypoint.x + relX;
    const targetCy = member.isLeader ? waypoint.y : waypoint.y + relY;

    const dx = targetCx - startCx;
    const dy = targetCy - startCy;
    const totalDistPx = Math.hypot(dx, dy);
    const budgetFeet = computeStrideBudgetFeet(member.speedFeet ?? 25, strideMode);
    const budgetPx = Number.isFinite(budgetFeet) ? budgetFeet * pxPerFoot : totalDistPx;
    const moveDistPx = Math.min(totalDistPx, budgetPx);

    let destCx = startCx;
    let destCy = startCy;

    if (moveDistPx > 0.5 && totalDistPx > 0.5) {
      const ux = dx / totalDistPx;
      const uy = dy / totalDistPx;
      const tryCandidate = (cx, cy) => {
        const box = {
          x: Math.round(cx - member.pixelWidth * 0.5),
          y: Math.round(cy - member.pixelHeight * 0.5),
          width: member.pixelWidth,
          height: member.pixelHeight
        };
        if (!isInsideRect(box)) return null;
        if (staticBoxes.some((b) => boxesOverlap(box, b))) return null;
        if (claimedBoxes.some((b) => boxesOverlap(box, b))) return null;
        if (typeof isSegmentBlocked === "function" && isSegmentBlocked(startCx, startCy, cx, cy)) {
          return null;
        }
        return { box, cx, cy };
      };

      // Step down along ray (100% -> 0%) with small lateral nudges if blocked
      let found = null;
      const fractions = [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1];
      const perpX = -uy;
      const perpY = ux;
      const lateralOffset = Math.max(member.pixelWidth, member.pixelHeight) + spacingPx;

      for (const frac of fractions) {
        const baseCx = startCx + ux * moveDistPx * frac;
        const baseCy = startCy + uy * moveDistPx * frac;
        found =
          tryCandidate(baseCx, baseCy) ??
          tryCandidate(baseCx + perpX * lateralOffset * 0.6, baseCy + perpY * lateralOffset * 0.6) ??
          tryCandidate(baseCx - perpX * lateralOffset * 0.6, baseCy - perpY * lateralOffset * 0.6);
        if (found) break;
      }

      if (found) {
        destCx = found.cx;
        destCy = found.cy;
      }
    }

    const finalBox = {
      x: Math.round(destCx - member.pixelWidth * 0.5),
      y: Math.round(destCy - member.pixelHeight * 0.5),
      width: member.pixelWidth,
      height: member.pixelHeight
    };
    claimedBoxes.push(finalBox);

    const moved = Math.abs(finalBox.x - member.x) > 0.5 || Math.abs(finalBox.y - member.y) > 0.5;
    resultsById.set(member.id, {
      id: member.id,
      member,
      finalTopLeft: { x: finalBox.x, y: finalBox.y },
      waypoints: moved ? [{ x: finalBox.x, y: finalBox.y, action: member.mode ?? "walk", snapped: false }] : [],
      moved
    });
  }

  return members.map((m) => resultsById.get(m.id)).filter(Boolean);
}

/* -------------------------------------------------------------------------- */
/*  Runtime Waypoint Advance Orchestrators (Tier-0 / Tier-1 / Tier-2)         */
/* -------------------------------------------------------------------------- */

function resolveTokenLevelId(tokenDoc) {
  return tokenDoc?.level?.id ?? tokenDoc?.level ?? tokenDoc?.flags?.levels?.elevation ?? null;
}

function resolveGridInfo(scene, gridOpt = null) {
  const rawGrid = gridOpt
    ?? (scene === globalThis.canvas?.scene ? globalThis.canvas?.grid : null)
    ?? scene?.grid
    ?? { type: GRID_TYPES.SQUARE, size: 100, distance: 5 };
  const type = typeof rawGrid.type === "number" ? rawGrid.type : GRID_TYPES.SQUARE;
  const size = Math.max(16, Number(rawGrid.size) || 100);
  const sizeX = Number(rawGrid.sizeX) || size;
  const sizeY = Number(rawGrid.sizeY) || size;
  const distance = Math.max(1, Number(rawGrid.distance) || 5);
  return { rawGrid, type, size, sizeX, sizeY, distance };
}

function offsetToTopLeftFallback(gridInfo, offset) {
  if (typeof gridInfo.rawGrid?.getTopLeftPoint === "function") {
    try {
      const pt = gridInfo.rawGrid.getTopLeftPoint(offset);
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        return { x: Math.round(pt.x), y: Math.round(pt.y) };
      }
    } catch {}
  }
  return {
    x: Math.round(offset.j * gridInfo.sizeX),
    y: Math.round(offset.i * gridInfo.sizeY)
  };
}

function pointToOffsetFallback(gridInfo, pt) {
  if (typeof gridInfo.rawGrid?.getOffset === "function") {
    try {
      const off = gridInfo.rawGrid.getOffset(pt);
      if (off && Number.isFinite(off.i) && Number.isFinite(off.j)) {
        return { i: Math.trunc(off.i), j: Math.trunc(off.j) };
      }
    } catch {}
  }
  return {
    i: Math.floor(pt.y / gridInfo.sizeY),
    j: Math.floor(pt.x / gridInfo.sizeX)
  };
}

function buildRuntimeSegmentCollisionFn(scene, customTester = null) {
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
  return null;
}

function buildV14WaypointsFromGridPath(clampedPath, gridAdapter, gridInfo, mode, levelId) {
  if (!Array.isArray(clampedPath) || clampedPath.length <= 1) return [];
  const out = [];
  for (let idx = 1; idx < clampedPath.length; idx += 1) {
    const node = clampedPath[idx];
    const tl = gridAdapter && typeof gridAdapter.getTopLeftPoint === "function"
      ? gridAdapter.getTopLeftPoint(node)
      : offsetToTopLeftFallback(gridInfo, node);
    const wp = {
      x: Math.round(tl.x),
      y: Math.round(tl.y),
      action: mode || "walk",
      snapped: true
    };
    if (levelId) wp.level = levelId;
    out.push(wp);
  }
  return out;
}

function getCommittedTokenCoords(tokenDoc) {
  return {
    x: Number(tokenDoc?._source?.x ?? tokenDoc?.x) || 0,
    y: Number(tokenDoc?._source?.y ?? tokenDoc?.y) || 0
  };
}

async function commitWaypointMoves(scene, moveEntries, { animate = true } = {}) {
  const actionable = moveEntries.filter((e) => e.moved && e.doc && e.finalTopLeft);
  if (actionable.length === 0) return { movedCount: 0, movedTokenIds: [], usedBatch: false };

  const preCoordsById = new Map();
  for (const entry of actionable) {
    if (entry.doc?.id) {
      preCoordsById.set(entry.doc.id, getCommittedTokenCoords(entry.doc));
    }
  }

  if (scene && typeof scene.moveTokens === "function") {
    const instructions = {};
    for (const entry of actionable) {
      const wps = Array.isArray(entry.waypoints) && entry.waypoints.length > 0
        ? entry.waypoints
        : [{ x: entry.finalTopLeft.x, y: entry.finalTopLeft.y, action: entry.mode || "walk", snapped: entry.snapped !== false }];
      instructions[entry.doc.id] = {
        waypoints: wps,
        constrainOptions: { ignoreWalls: false }
      };
    }

    try {
      await scene.moveTokens(instructions, {
        animate: Boolean(animate),
        panCamera: false
      });
      const reconciledIds = [];
      for (const entry of actionable) {
        const pre = preCoordsById.get(entry.doc.id);
        const post = getCommittedTokenCoords(entry.doc);
        if (pre && (Math.abs(post.x - pre.x) > 0.5 || Math.abs(post.y - pre.y) > 0.5)) {
          reconciledIds.push(entry.doc.id);
        }
      }
      const movedTokenIds = reconciledIds.length > 0 ? reconciledIds : actionable.map((e) => e.doc.id);
      return {
        movedCount: movedTokenIds.length,
        movedTokenIds,
        usedBatch: true
      };
    } catch (err) {
      console.warn(`[${MODULE_ID}] scene.moveTokens batch failed, falling back to per-token move`, err);
    }
  }

  const movedTokenIds = [];
  await Promise.all(actionable.map(async (entry) => {
    try {
      const pre = preCoordsById.get(entry.doc.id);
      if (typeof entry.doc.move === "function" && entry.waypoints?.length > 0) {
        const res = await entry.doc.move(entry.waypoints, {
          animate: Boolean(animate),
          panCamera: false,
          constrainOptions: { ignoreWalls: false }
        });
        const post = getCommittedTokenCoords(entry.doc);
        const sourceMoved = pre && (Math.abs(post.x - pre.x) > 0.5 || Math.abs(post.y - pre.y) > 0.5);
        if (res !== false || sourceMoved) movedTokenIds.push(entry.doc.id);
        return;
      }
      if (typeof entry.doc.update === "function") {
        await entry.doc.update(
          { x: entry.finalTopLeft.x, y: entry.finalTopLeft.y },
          { animate: Boolean(animate) }
        );
        movedTokenIds.push(entry.doc.id);
      }
    } catch (err) {
      console.warn(`[${MODULE_ID}] Failed to move token ${entry.doc.id} toward waypoint`, err);
    }
  }));

  return { movedCount: movedTokenIds.length, movedTokenIds, usedBatch: false };
}

/**
 * Advance all living same-level members of a cluster toward its configured waypoint.
 * Tier-0: `nyahrTokens.advanceGroupToPoint` (if present);
 * Tier-1: `nyahrTokens.nav` (`planGroupPaths` / `GridAdapter` / `NavGrid` / `resolveActorSpeed`);
 * Tier-2: Built-in pure ESM Grid A* / Gridless non-overlapping solver.
 * Commits atomically via Foundry v14 `scene.moveTokens(instructions, { animate: true })`.
 */
export async function advanceClusterToWaypoint(scene, clusterId, options = {}) {
  if (!isPrimaryActiveGm()) {
    return { ok: false, reason: "not-active-gm", tier: null, movedCount: 0, movedTokenIds: [], plans: [] };
  }

  const targetScene = getActiveScene(scene);
  if (!targetScene || !clusterId) {
    return { ok: false, reason: "invalid-target", tier: null, movedCount: 0, movedTokenIds: [], plans: [] };
  }

  const cluster = options.cluster ?? getSceneClusters(targetScene).find((c) => c.id === clusterId) ?? null;
  const waypoint = normalizeWaypoint(options.waypoint ?? cluster?.waypoint);
  if (!cluster || !waypoint) {
    return { ok: false, reason: "no-waypoint", tier: null, movedCount: 0, movedTokenIds: [], plans: [] };
  }

  const strideMode = normalizeStrideMode(options.strideMode ?? cluster.waypointStrideMode ?? WAYPOINT_STRIDE_MODES.ONE);
  const isAlive = typeof options.isAliveFn === "function" ? options.isAliveFn : isTokenAliveSimple;

  const candidateIds = [cluster.leaderId, ...(cluster.memberIds ?? [])].filter(Boolean);
  const seenIds = new Set();
  const livingDocs = [];
  for (const tid of candidateIds) {
    if (seenIds.has(tid)) continue;
    seenIds.add(tid);
    const td = targetScene.tokens?.get?.(tid);
    if (!td || !isAlive(targetScene, tid)) continue;
    if (waypoint.levelId) {
      const tokLevel = resolveTokenLevelId(td);
      if (tokLevel && tokLevel !== waypoint.levelId) continue;
    }
    livingDocs.push(td);
  }

  if (livingDocs.length === 0) {
    if (!options.silent) {
      globalThis.ui?.notifications?.warn?.(
        loc("CI.Notify.WaypointNoMove", { cluster: cluster.name }, `No units in cluster "${cluster.name}" could advance toward the waypoint.`)
      );
    }
    return { ok: false, reason: "no-living-units", tier: null, movedCount: 0, movedTokenIds: [], plans: [] };
  }

  const nyahrTokensApi = options.nyahrTokens ?? globalThis.nyahrTokens ?? null;

  // Tier-0: Direct high-level G2 nyahr-tokens hook (with FVTT v14 _source reconciliation for animated scene.moveTokens)
  if (nyahrTokensApi && typeof nyahrTokensApi.advanceGroupToPoint === "function") {
    try {
      const preCoordsById = new Map();
      for (const td of livingDocs) {
        preCoordsById.set(td.id, getCommittedTokenCoords(td));
      }
      const tokenObjects = livingDocs.map((td) => td.object ?? globalThis.canvas?.tokens?.get?.(td.id) ?? td);
      const directRes = await nyahrTokensApi.advanceGroupToPoint(tokenObjects, waypoint, {
        scene: targetScene,
        clusterId: cluster.id,
        strideMode,
        animate: options.animate !== false
      });

      let movedTokenIds = Array.isArray(directRes?.movedTokenIds)
        ? directRes.movedTokenIds.slice()
        : (directRes?.movedIds ? [...directRes.movedIds] : []);
      let movedCount = typeof directRes?.movedCount === "number"
        ? directRes.movedCount
        : (movedTokenIds.length > 0 ? movedTokenIds.length : (directRes?.ok === false ? 0 : livingDocs.length));

      // Reconcile committed doc._source coordinates when animated scene.moveTokens leaves interpolated doc.x/y unchanged
      if (movedCount === 0 || movedTokenIds.length === 0) {
        const reconciledIds = [];
        for (const td of livingDocs) {
          const pre = preCoordsById.get(td.id);
          if (!pre) continue;
          const post = getCommittedTokenCoords(td);
          if (Math.abs(post.x - pre.x) > 0.5 || Math.abs(post.y - pre.y) > 0.5) {
            reconciledIds.push(td.id);
          }
        }
        if (reconciledIds.length > 0) {
          movedTokenIds = reconciledIds;
          movedCount = reconciledIds.length;
        }
      }

      const ok = movedCount > 0 || directRes?.ok !== false;
      if (!options.silent && movedCount > 0) {
        globalThis.ui?.notifications?.info?.(
          loc("CI.Notify.WaypointAdvanced", { cluster: cluster.name, count: movedCount }, `Cluster "${cluster.name}" advanced ${movedCount} unit(s) toward waypoint.`)
        );
      }
      return {
        ok,
        tier: "nyahr-tokens-direct",
        movedCount,
        movedTokenIds,
        plans: directRes?.plans ?? []
      };
    } catch (err) {
      console.warn(`[${MODULE_ID}] nyahrTokens.advanceGroupToPoint failed, falling back to nav planner`, err);
    }
  }

  const gridInfo = resolveGridInfo(targetScene, options.grid);
  const livingIdSet = new Set(livingDocs.map((d) => d.id));
  const sceneRect = options.sceneRect
    ?? (targetScene === globalThis.canvas?.scene ? globalThis.canvas?.dimensions?.sceneRect : null)
    ?? targetScene.dimensions?.sceneRect
    ?? (Number(targetScene.width) > 0 && Number(targetScene.height) > 0
      ? { x: 0, y: 0, width: targetScene.width, height: targetScene.height }
      : null);

  // Tier-2 (Gridless): Pure ESM pixel-accurate formation advance with zero overlap
  if (gridInfo.type === GRID_TYPES.GRIDLESS) {
    const occupiedBoxes = [];
    for (const td of targetScene.tokens ?? []) {
      if (!td || livingIdSet.has(td.id)) continue;
      occupiedBoxes.push({
        x: Number(td.x) || 0,
        y: Number(td.y) || 0,
        width: Math.max(0.5, Number(td.width) || 1) * gridInfo.sizeX,
        height: Math.max(0.5, Number(td.height) || 1) * gridInfo.sizeY
      });
    }

    const members = livingDocs.map((td, idx) => {
      const mode = td.movementAction || "walk";
      return {
        id: td.id,
        doc: td,
        isLeader: td.id === cluster.leaderId || idx === 0,
        x: Number(td.x) || 0,
        y: Number(td.y) || 0,
        pixelWidth: Math.max(16, (Number(td.width) || 1) * gridInfo.sizeX),
        pixelHeight: Math.max(16, (Number(td.height) || 1) * gridInfo.sizeY),
        speedFeet: resolveTokenSpeedFeet(td.actor, { nyahrTokensNav: nyahrTokensApi?.nav, mode }),
        mode
      };
    });

    const isSegmentBlocked = buildRuntimeSegmentCollisionFn(targetScene, options.isSegmentBlocked);
    const gridlessPlans = planGridlessAdvance({
      members,
      waypoint,
      strideMode,
      gridSize: gridInfo.size,
      gridDistance: gridInfo.distance,
      spacingPx: options.spacingPx ?? 6,
      occupiedBoxes,
      isSegmentBlocked,
      sceneRect
    });

    const commitRes = await commitWaypointMoves(
      targetScene,
      gridlessPlans.map((p) => ({
        doc: p.member.doc,
        moved: p.moved,
        finalTopLeft: p.finalTopLeft,
        waypoints: p.waypoints,
        mode: p.member.mode,
        snapped: false
      })),
      { animate: options.animate !== false }
    );

    if (!options.silent && commitRes.movedCount > 0) {
      globalThis.ui?.notifications?.info?.(
        loc("CI.Notify.WaypointAdvanced", { cluster: cluster.name, count: commitRes.movedCount }, `Cluster "${cluster.name}" advanced ${commitRes.movedCount} unit(s) toward waypoint.`)
      );
    }
    return {
      ok: true,
      tier: "fallback-gridless",
      movedCount: commitRes.movedCount,
      movedTokenIds: commitRes.movedTokenIds,
      usedBatch: commitRes.usedBatch,
      plans: gridlessPlans
    };
  }

  // Static cells occupied by non-cluster living tokens on the scene
  const staticOccupiedKeys = new Set();
  for (const td of targetScene.tokens ?? []) {
    if (!td || livingIdSet.has(td.id)) continue;
    if (!isAlive(targetScene, td.id)) continue;
    const off = pointToOffsetFallback(gridInfo, {
      x: (Number(td.x) || 0) + gridInfo.sizeX * 0.5,
      y: (Number(td.y) || 0) + gridInfo.sizeY * 0.5
    });
    for (const k of getFootprintKeys(off.i, off.j, td.width ?? 1, td.height ?? 1)) {
      staticOccupiedKeys.add(k);
    }
  }

  const nav = nyahrTokensApi?.nav ?? null;
  const canUseNyahrTokensNav = Boolean(nav && typeof nav.planGroupPaths === "function");

  let tier = "fallback-grid";
  let gridAdapter = null;
  let memberPlansForClamp = [];

  if (canUseNyahrTokensNav) {
    try {
      const controller = nyahrTokensApi?.controller ?? null;
      const dims = targetScene === globalThis.canvas?.scene ? globalThis.canvas?.dimensions : targetScene.dimensions;
      gridAdapter = options.gridAdapter
        ?? (targetScene === globalThis.canvas?.scene && controller?.gridAdapter ? controller.gridAdapter : null)
        ?? (typeof nav.GridAdapter === "function" ? new nav.GridAdapter(gridInfo.rawGrid, dims ?? null) : null)
        ?? {
          distance: gridInfo.distance,
          sizeX: gridInfo.sizeX,
          sizeY: gridInfo.sizeY,
          getOffset: (pt) => pointToOffsetFallback(gridInfo, pt),
          getTopLeftPoint: (off) => offsetToTopLeftFallback(gridInfo, off),
          getTokenFootprint: (td) => ({
            anchor: pointToOffsetFallback(gridInfo, {
              x: (Number(td?.x) || 0) + gridInfo.sizeX * 0.5,
              y: (Number(td?.y) || 0) + gridInfo.sizeY * 0.5
            }),
            width: Math.max(1, Math.round(Number(td?.width) || 1)),
            height: Math.max(1, Math.round(Number(td?.height) || 1))
          }),
          getOccupiedAt: (fp, off) => {
            const cells = [];
            const wc = Math.max(1, Math.round(Number(fp?.width) || 1));
            const hc = Math.max(1, Math.round(Number(fp?.height) || 1));
            for (let r = 0; r < hc; r += 1) {
              for (let c = 0; c < wc; c += 1) {
                cells.push({ i: off.i + r, j: off.j + c });
              }
            }
            return cells;
          }
        };

      let navGrid = options.navGrid
        ?? (targetScene === globalThis.canvas?.scene && controller?.navGrid ? controller.navGrid : null);
      if (!navGrid && typeof nav.NavGrid === "function") {
        navGrid = new nav.NavGrid(null, gridAdapter, {
          enforceSceneBounds: Boolean(sceneRect),
          collisionTester: typeof options.isSegmentBlocked === "function"
            ? (_lvl, fromPt, toPt) => options.isSegmentBlocked(fromPt.x, fromPt.y, toPt.x, toPt.y)
            : null
        });
        const walls = targetScene.walls ? [...targetScene.walls] : [];
        navGrid.ensureLevel?.(waypoint.levelId ?? null, walls);
      } else if (!navGrid) {
        navGrid = { gridAdapter, enforceSceneBounds: false };
      }

      const leaderTargetOffset = gridAdapter.getOffset({ x: waypoint.x, y: waypoint.y });
      const leaderDoc = livingDocs.find((d) => d.id === cluster.leaderId) ?? livingDocs[0];
      const leaderFp = typeof gridAdapter.getTokenFootprint === "function"
        ? gridAdapter.getTokenFootprint(leaderDoc)
        : { anchor: gridAdapter.getOffset({ x: (Number(leaderDoc.x) || 0) + gridInfo.sizeX * 0.5, y: (Number(leaderDoc.y) || 0) + gridInfo.sizeY * 0.5 }), width: Number(leaderDoc.width) || 1, height: Number(leaderDoc.height) || 1 };
      const leaderStart = leaderFp.anchor;

      const navMembers = livingDocs.map((td) => {
        const isLeader = td.id === leaderDoc.id;
        const fp = isLeader
          ? leaderFp
          : (typeof gridAdapter.getTokenFootprint === "function"
            ? gridAdapter.getTokenFootprint(td)
            : { anchor: gridAdapter.getOffset({ x: (Number(td.x) || 0) + gridInfo.sizeX * 0.5, y: (Number(td.y) || 0) + gridInfo.sizeY * 0.5 }), width: Number(td.width) || 1, height: Number(td.height) || 1 });
        const mode = td.movementAction || "walk";
        const speedFeet = resolveTokenSpeedFeet(td.actor, { nyahrTokensNav: nav, mode });
        const modesList = typeof nav.resolveMovementModes === "function" ? nav.resolveMovementModes(td.actor) : [];
        const matchedMode = Array.isArray(modesList) ? modesList.find((m) => m.mode === mode) ?? modesList[0] : null;
        return {
          id: td.id,
          doc: td,
          isLeader,
          footprint: fp,
          start: { i: fp.anchor.i, j: fp.anchor.j },
          relI: fp.anchor.i - leaderStart.i,
          relJ: fp.anchor.j - leaderStart.j,
          width: Number(td.width) || 1,
          height: Number(td.height) || 1,
          mode,
          speedFeet,
          ranges: matchedMode?.ranges ?? [{ value: speedFeet, stage: 1, tier: 1 }],
          priorCost: 0,
          uncapped: true,
          maxDistanceCells: Number.POSITIVE_INFINITY
        };
      });

      const planResult = nav.planGroupPaths({
        members: navMembers,
        leaderTargetOffset,
        navGrid,
        gridAdapter,
        levelId: waypoint.levelId ?? null,
        ignoreWalls: false,
        configActions: globalThis.CONFIG?.Token?.movement?.actions ?? null
      });

      tier = "nyahr-tokens-nav";
      // Front-rank-first order for clamping de-confliction
      const deltaI = leaderTargetOffset.i - leaderStart.i;
      const deltaJ = leaderTargetOffset.j - leaderStart.j;
      const orderedMembers = navMembers.slice().sort((a, b) => {
        const projA = a.start.i * deltaI + a.start.j * deltaJ;
        const projB = b.start.i * deltaI + b.start.j * deltaJ;
        if (projB !== projA) return projB - projA;
        if (a.isLeader) return -1;
        if (b.isLeader) return 1;
        return 0;
      });

      memberPlansForClamp = orderedMembers.map((m) => {
        const plan = planResult?.plansById?.get?.(m.id);
        const fullPath = Array.isArray(plan?.path) && plan.path.length > 0 ? plan.path : [m.start];
        const budgetFeet = computeStrideBudgetFeet(m.speedFeet, strideMode);
        const clamped = clampGridPathToBudget(fullPath, budgetFeet, { gridDistance: gridInfo.distance });
        return {
          id: m.id,
          doc: m.doc,
          mode: m.mode,
          footprint: m.footprint,
          width: m.width,
          height: m.height,
          start: m.start,
          fullPath,
          clampedPath: clamped.clampedPath,
          distanceUsed: clamped.distanceUsed,
          reachedEnd: clamped.reachedEnd
        };
      });
    } catch (err) {
      console.warn(`[${MODULE_ID}] nyahrTokens.nav.planGroupPaths failed, falling back to built-in grid A*`, err);
      tier = "fallback-grid";
      gridAdapter = null;
      memberPlansForClamp = [];
    }
  }

  // Tier-2 (Gridded Fallback A*)
  if (memberPlansForClamp.length === 0) {
    tier = "fallback-grid";
    const leaderTargetOffset = pointToOffsetFallback(gridInfo, waypoint);
    const leaderDoc = livingDocs.find((d) => d.id === cluster.leaderId) ?? livingDocs[0];
    const leaderStart = pointToOffsetFallback(gridInfo, {
      x: (Number(leaderDoc.x) || 0) + gridInfo.sizeX * 0.5,
      y: (Number(leaderDoc.y) || 0) + gridInfo.sizeY * 0.5
    });

    const fallbackMembers = livingDocs.map((td) => {
      const isLeader = td.id === leaderDoc.id;
      const start = isLeader
        ? leaderStart
        : pointToOffsetFallback(gridInfo, {
            x: (Number(td.x) || 0) + gridInfo.sizeX * 0.5,
            y: (Number(td.y) || 0) + gridInfo.sizeY * 0.5
          });
      const mode = td.movementAction || "walk";
      return {
        id: td.id,
        doc: td,
        isLeader,
        start,
        relI: start.i - leaderStart.i,
        relJ: start.j - leaderStart.j,
        width: Math.max(1, Math.round(Number(td.width) || 1)),
        height: Math.max(1, Math.round(Number(td.height) || 1)),
        mode,
        speedFeet: resolveTokenSpeedFeet(td.actor, { nyahrTokensNav: nav, mode })
      };
    });

    const segBlocked = buildRuntimeSegmentCollisionFn(targetScene, options.isSegmentBlocked);
    const isStepBlocked = segBlocked
      ? (fromCell, toCell) => {
          const a = offsetToTopLeftFallback(gridInfo, fromCell);
          const b = offsetToTopLeftFallback(gridInfo, toCell);
          return segBlocked(
            a.x + gridInfo.sizeX * 0.5,
            a.y + gridInfo.sizeY * 0.5,
            b.x + gridInfo.sizeX * 0.5,
            b.y + gridInfo.sizeY * 0.5
          );
        }
      : null;

    const sceneBounds = sceneRect
      ? {
          minI: Math.floor((sceneRect.y || 0) / gridInfo.sizeY),
          minJ: Math.floor((sceneRect.x || 0) / gridInfo.sizeX),
          maxI: Math.floor(((sceneRect.y || 0) + sceneRect.height - 1) / gridInfo.sizeY),
          maxJ: Math.floor(((sceneRect.x || 0) + sceneRect.width - 1) / gridInfo.sizeX)
        }
      : null;

    const fb = planFallbackGridPaths({
      members: fallbackMembers,
      leaderTargetOffset,
      grid: { type: gridInfo.type, distance: gridInfo.distance },
      sceneBounds,
      isStepBlocked,
      occupiedCellKeys: staticOccupiedKeys
    });

    const deltaI = leaderTargetOffset.i - leaderStart.i;
    const deltaJ = leaderTargetOffset.j - leaderStart.j;
    const orderedMembers = fallbackMembers.slice().sort((a, b) => {
      const projA = a.start.i * deltaI + a.start.j * deltaJ;
      const projB = b.start.i * deltaI + b.start.j * deltaJ;
      if (projB !== projA) return projB - projA;
      if (a.isLeader) return -1;
      if (b.isLeader) return 1;
      return 0;
    });

    memberPlansForClamp = orderedMembers.map((m) => {
      const plan = fb.plansById.get(m.id);
      const fullPath = Array.isArray(plan?.path) && plan.path.length > 0 ? plan.path : [m.start];
      const budgetFeet = computeStrideBudgetFeet(m.speedFeet, strideMode);
      const clamped = clampGridPathToBudget(fullPath, budgetFeet, { gridDistance: gridInfo.distance });
      return {
        id: m.id,
        doc: m.doc,
        mode: m.mode,
        width: m.width,
        height: m.height,
        start: m.start,
        fullPath,
        clampedPath: clamped.clampedPath,
        distanceUsed: clamped.distanceUsed,
        reachedEnd: clamped.reachedEnd
      };
    });
  }

  const deconflicted = resolveNonOverlappingClampedDestinations(memberPlansForClamp, {
    gridAdapter,
    staticOccupiedKeys
  });

  const moveEntries = deconflicted.map((p) => {
    const finalTopLeft = gridAdapter && typeof gridAdapter.getTopLeftPoint === "function"
      ? gridAdapter.getTopLeftPoint(p.finalNode)
      : offsetToTopLeftFallback(gridInfo, p.finalNode);
    const waypoints = buildV14WaypointsFromGridPath(p.clampedPath, gridAdapter, gridInfo, p.mode, waypoint.levelId);
    return {
      doc: p.doc,
      moved: p.moved,
      finalTopLeft: { x: Math.round(finalTopLeft.x), y: Math.round(finalTopLeft.y) },
      waypoints,
      mode: p.mode,
      snapped: true
    };
  });

  const commitRes = await commitWaypointMoves(targetScene, moveEntries, { animate: options.animate !== false });

  if (!options.silent && commitRes.movedCount > 0) {
    globalThis.ui?.notifications?.info?.(
      loc("CI.Notify.WaypointAdvanced", { cluster: cluster.name, count: commitRes.movedCount }, `Cluster "${cluster.name}" advanced ${commitRes.movedCount} unit(s) toward waypoint.`)
    );
  }

  return {
    ok: true,
    tier,
    movedCount: commitRes.movedCount,
    movedTokenIds: commitRes.movedTokenIds,
    usedBatch: commitRes.usedBatch,
    plans: deconflicted
  };
}

/**
 * Advance every cluster inside `factionId` that has an active waypoint (sequentially to prevent cross-cluster collisions).
 */
export async function advanceFactionWaypoints(scene, factionId, options = {}) {
  if (!isPrimaryActiveGm()) {
    return { ok: false, reason: "not-active-gm", factionId, clusterResults: [], totalMovedCount: 0 };
  }
  const targetScene = getActiveScene(scene);
  if (!targetScene || !factionId) {
    return { ok: false, reason: "invalid-target", factionId, clusterResults: [], totalMovedCount: 0 };
  }

  const faction = getSceneFactions(targetScene).find((f) => f.id === factionId);
  if (!faction) {
    return { ok: false, reason: "faction-not-found", factionId, clusterResults: [], totalMovedCount: 0 };
  }

  const clusters = getSceneClusters(targetScene);
  const clusterById = new Map(clusters.map((c) => [c.id, c]));
  const clusterResults = [];
  let totalMovedCount = 0;

  for (const cid of faction.clusterIds ?? []) {
    const cluster = clusterById.get(cid);
    if (!cluster || !cluster.waypoint) continue;
    if (options.autoOnly && !cluster.autoAdvanceOnTurnStart) continue;
    const res = await advanceClusterToWaypoint(targetScene, cid, options);
    clusterResults.push({ clusterId: cid, ...res });
    totalMovedCount += res.movedCount ?? 0;
  }

  return {
    ok: true,
    factionId,
    clusterResults,
    totalMovedCount
  };
}
