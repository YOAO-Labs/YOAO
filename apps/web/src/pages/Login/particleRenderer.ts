import type { Water } from "./particleWater";
import { maskPerson } from "./trafficActors";
import { VehicleScanner } from "./trafficVehicles";
import { focalLength, homeView, streetCamera } from "./trafficGeometry";
import { ScanTile } from "./trafficRaster";
import { createStreet } from "./trafficStreet";
import { azimuth as defaultAzimuth, elevation as defaultElevation } from "./particleCity";
import { buildScenes, scenes, type Subject } from "./particleModels";
import {
  burstDuration,
  CITY_SPIN_SPEED,
  createCloud,
  explode,
  integrate,
  projectCloud,
  type Bounds,
  type ViewOrbit,
  type XY,
} from "./particleMotion";

const levels = [48, 80, 116, 149, 185, 215, 238, 255];
function palette(color: string) {
  const channels = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
  return levels.map((level) => "rgb(" + channels.map((c) => Math.round(level * c)).join(",") + ")");
}
const white = palette("#ffffff");
const defaultBoxColor = "#bdd6f6";
const boxEnterDuration = 0.36;
const boxInitialProgress = 0.02;

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value));
}

function easeOutCubic(value: number) {
  const inv = 1 - clamp01(value);
  return 1 - inv * inv * inv;
}

function drawEdge(ctx: CanvasRenderingContext2D, a: XY, b: XY, reveal: number) {
  if (reveal <= 0.001) return;
  if (reveal >= 0.999) {
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    return;
  }
  const half = 0.5 * reveal;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  ctx.moveTo(a[0], a[1]);
  ctx.lineTo(a[0] + dx * half, a[1] + dy * half);
  ctx.moveTo(b[0], b[1]);
  ctx.lineTo(b[0] - dx * half, b[1] - dy * half);
}

let cachedModels: Subject[][] | null = null;
let cachedInks: string[][][] | null = null;

function getSceneCache() {
  if (!cachedModels || !cachedInks) {
    cachedModels = buildScenes();
    cachedInks = cachedModels.map((group) =>
      group.map(({ color }) => (color ? palette(color) : white)),
    );
  }
  return { models: cachedModels, inks: cachedInks };
}

function createGlowSprite() {
  const sprite = document.createElement("canvas");
  sprite.width = sprite.height = 64;
  const brush = sprite.getContext("2d");
  if (!brush) return sprite;
  const gradient = brush.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, "#ffffff1c");
  gradient.addColorStop(0.32, "#ffffff07");
  gradient.addColorStop(1, "#ffffff00");
  brush.fillStyle = gradient;
  brush.fillRect(0, 0, 64, 64);
  return sprite;
}

function drawBox(
  ctx: CanvasRenderingContext2D,
  corners: XY[],
  color: string,
  progress: number,
  hovered: boolean,
  opacity = 1,
) {
  if (!corners.length) return;
  const t = clamp01(progress);
  const eased = easeOutCubic(t);
  const scaleFactor = 0.72 + 0.28 * eased;
  let scaled = corners;
  if (scaleFactor < 0.999) {
    let cx = 0;
    let cy = 0;
    for (const [x, y] of corners) {
      cx += x;
      cy += y;
    }
    cx /= corners.length;
    cy /= corners.length;
    scaled = corners.map(([x, y]) => [cx + (x - cx) * scaleFactor, cy + (y - cy) * scaleFactor]);
  }

  const edgeReveal = easeOutCubic(clamp01(t / 0.86));
  const vertexReveal = easeOutCubic(clamp01((t + 0.08) / 0.42));
  const fillReveal = easeOutCubic(clamp01((t - 0.3) / 0.7));
  const depth = scaled.length === 8;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.globalAlpha = opacity * (hovered ? 0.92 : 0.84) * (0.35 + 0.65 * eased);
  ctx.lineWidth = hovered ? 1.35 : 1.2;

  if (!depth && scaled.length === 4 && fillReveal > 0.001) {
    ctx.save();
    ctx.globalAlpha = (hovered ? 0.11 : 0.08) * fillReveal;
    ctx.beginPath();
    ctx.moveTo(...scaled[0]);
    for (let i = 1; i < 4; i++) ctx.lineTo(...scaled[i]);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  ctx.beginPath();
  for (let i = 0; i < scaled.length; i++) {
    const next = i % 4 === 3 ? i - 3 : i + 1;
    drawEdge(ctx, scaled[i], scaled[next], edgeReveal);
    if (depth && i < 4) {
      drawEdge(ctx, scaled[i], scaled[i + 4], edgeReveal);
    }
  }
  ctx.stroke();

  const vertexSize = (hovered ? 4.4 : 4.0) * vertexReveal;
  if (vertexSize > 0.2) {
    const halfVertex = vertexSize / 2;
    for (const [x, y] of scaled) {
      ctx.fillRect(x - halfVertex, y - halfVertex, vertexSize, vertexSize);
    }
  }
  ctx.restore();
}

const cuboidFaces = [
  [0, 1, 2, 3],
  [4, 5, 6, 7],
  [0, 1, 5, 4],
  [1, 2, 6, 5],
  [2, 3, 7, 6],
  [3, 0, 4, 7],
];

function insideCuboid(corners: XY[], x: number, y: number) {
  return cuboidFaces.some((face) => {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const [ax, ay] = corners[face[i]];
      const [bx, by] = corners[face[(i + 1) % 4]];
      const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
      if (cross * sign < 0) return false;
      if (cross) sign = cross;
    }
    return sign !== 0;
  });
}

export interface HoveredSubject {
  id: number;
  label: string;
  color: string;
}

export interface StageOptions {
  canvas: HTMLCanvasElement;
  anchor: HTMLElement;
  onSceneChange: (index: number) => void;
  onPauseChange?: (paused: boolean) => void;
  onReducedMotionChange?: (reduced: boolean) => void;
  onHoverChange?: (hovered: HoveredSubject | null) => void;
  onDraggingChange?: (dragging: boolean) => void;
}

type OrbitDrag = {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
};

export function startStage({
  canvas,
  anchor,
  onSceneChange,
  onPauseChange,
  onReducedMotionChange,
  onHoverChange,
  onDraggingChange,
}: StageOptions) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  let glow = createGlowSprite();
  let street: HTMLCanvasElement | undefined;
  const streetOrbit = { ...homeView };
  const streetTile = new ScanTile();
  const actorTile = new ScanTile();
  const scanner = new VehicleScanner();
  let camera = streetCamera(streetOrbit);
  let leavingStreet = false;
  const trafficOrder: number[] = [];
  const { models, inks } = getSceneCache();
  const cloud = createCloud(models[0].reduce((sum, subject) => sum + subject.points.length, 0));
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const selected = new Map<number, number>();

  let index = 0;
  let paused = false;
  let bounds: Bounds[] = [];
  let time = 0,
    dwellTimer = 0,
    burst: number | null = null;
  let frame = 0,
    last = 0;
  let needsResize = true;
  let canvasWidth = 0,
    canvasHeight = 0,
    stageX = 0,
    stageY = 0,
    stageWidth = 0,
    stageHeight = 0,
    centerX = 0,
    centerY = 0,
    scale = 1,
    currentRatio = 0;

  const pointer: XY = [0, 0];
  const aim: XY = [0, 0];
  const water: Water = { school: [] };
  const extents: XY = [0, 0];
  const cityOrbit: ViewOrbit = { azimuth: defaultAzimuth, elevation: defaultElevation };
  let orbitSpinTarget = 0;
  let drag: OrbitDrag | null = null;
  let suppressClick = false;
  let hoverPos: XY | null = null;
  let hoveredId = -1;
  let dismissedHoverId = -1;

  function isAnimating() {
    return !motion.matches && !paused;
  }

  function isCityScene() {
    return scenes[index].name === "街区";
  }

  function isStreetScene() {
    return scenes[index].name === "路口";
  }

  function moveStreet(azimuth: number, elevation: number) {
    streetOrbit.azimuth = Math.max(-0.95, Math.min(0.95, azimuth));
    streetOrbit.elevation = Math.max(0.23, Math.min(1.22, elevation));
    camera = streetCamera(streetOrbit);
    street = undefined;
    hoverPos = null;
    setHovered(-1);
    requestDraw();
  }

  function resetView() {
    if (isStreetScene()) moveStreet(homeView.azimuth, homeView.elevation);
  }

  function clearDwell() {
    if (!dwellTimer) return;
    clearTimeout(dwellTimer);
    dwellTimer = 0;
  }

  function ensureAnnotated(id: number) {
    if (id < 0 || selected.has(id)) return;
    selected.set(id, isAnimating() ? boxInitialProgress : 1);
  }

  function completePendingAnimations() {
    for (const [id, progress] of selected) {
      if (progress < 1) selected.set(id, 1);
    }
  }

  function setHovered(nextId: number) {
    if (nextId >= 0 && models[index][nextId]) {
      ensureAnnotated(nextId);
    }
    if (nextId === hoveredId) return;
    hoveredId = nextId;
    if (nextId < 0 || !models[index][nextId]) {
      onHoverChange?.(null);
      return;
    }
    const subject = models[index][nextId];
    onHoverChange?.({
      id: nextId,
      label: subject.label,
      color: subject.color ?? defaultBoxColor,
    });
  }

  function endDrag() {
    if (!drag) return;
    const wasMoved = drag.moved;
    if (wasMoved && anchor.hasPointerCapture?.(drag.pointerId)) {
      anchor.releasePointerCapture(drag.pointerId);
    }
    drag = null;
    delete anchor.dataset.dragging;
    if (wasMoved) {
      if (isStreetScene()) street = undefined;
      onDraggingChange?.(false);
    }
  }

  function screen([x, y]: XY): XY {
    return [centerX + x * scale, centerY + y * scale];
  }

  function traceRegion(outline: XY[], offset?: XY) {
    const ox = offset?.[0] ?? 0;
    const oy = offset?.[1] ?? 0;
    const path = new Path2D();
    path.moveTo(...screen([outline[0][0] + ox, outline[0][1] + oy]));
    for (let i = 1; i < outline.length; i++) {
      path.lineTo(...screen([outline[i][0] + ox, outline[i][1] + oy]));
    }
    path.closePath();
    return path;
  }

  function render(context: CanvasRenderingContext2D) {
    context.clearRect(0, 0, canvasWidth, canvasHeight);

    const dispersed = burst === null ? 0 : Math.sin((Math.PI * burst) / burstDuration) ** 2;
    const alpha = 0.86 - 0.21 * dispersed;
    const settled = burst === null ? 1 : Math.min(1, burst / 0.8);
    const intersection = scenes[index].name === "路口";
    const traffic = intersection && burst === null;
    const focal = focalLength(extents[1]) * scale;
    const streetAlpha = intersection
      ? burst === null
        ? 1
        : easeOutCubic((burst - 0.85) / (burstDuration - 0.85))
      : leavingStreet && burst !== null
        ? 1 - easeOutCubic(burst / 0.42)
        : 0;
    if (streetAlpha > 0) {
      street ??= createStreet(
        stageWidth,
        stageHeight,
        currentRatio,
        focal,
        camera,
        streetTile,
        !!drag?.moved,
      );
      context.globalAlpha = streetAlpha;
      context.drawImage(
        street,
        0,
        0,
        Math.ceil(stageWidth * currentRatio),
        Math.ceil(stageHeight * currentRatio),
        stageX,
        stageY,
        stageWidth,
        stageHeight,
      );
    }
    if (traffic) {
      context.save();
      context.beginPath();
      context.rect(stageX, stageY, stageWidth, stageHeight);
      context.clip();
      if (!trafficOrder.length) bounds.forEach((_, id) => trafficOrder.push(id));
      trafficOrder.sort(
        (a, b) =>
          (bounds[b].placement?.depth ?? Infinity) - (bounds[a].placement?.depth ?? Infinity),
      );
    }
    context.globalCompositeOperation = "lighter";
    const dotSize = Math.max(0.55, Math.min(scale / (traffic ? 150 : 100), 1.8));
    const segment = scenes[index].annotation === "segment" && burst === null;
    let maxSegEased = 0;
    if (segment && selected.size > 0) {
      for (const progress of selected.values()) {
        const eased = easeOutCubic(progress);
        if (eased > maxSegEased) maxSegEased = eased;
      }
    }
    for (let group = 0; group < bounds.length; group++) {
      const owner = traffic ? trafficOrder[group] : group;
      const { start, end, placement, opacity = 1 } = bounds[owner];
      if (traffic && placement) {
        const ratio = currentRatio;
        actorTile.beginActor(bounds[owner].corners, scale, centerX, centerY, ratio);
        context.globalCompositeOperation = "source-over";
        context.globalAlpha = opacity;
        const { kind } = placement;
        const person = kind === "行人" || kind === "骑行者";
        if (person) maskPerson(context, placement, camera, focal, centerX, centerY);
        else scanner.draw(actorTile, kind, placement, camera, focal, centerX, centerY);
        for (let i = start; i < end; i++) {
          const p = cloud[i];
          p.x = p.targetX;
          p.y = p.targetY;
          if (p.light <= 0) continue;
          const x = centerX + p.x * scale,
            y = centerY + p.y * scale;
          if (person) actorTile.point(x, y, 0xffe1be, p.light * ratio * 1.55);
          else actorTile.detail(x, y, p.depth, p.light);
        }
        if (person) context.globalCompositeOperation = "lighter";
        actorTile.composite(context);
        continue;
      }
      if (traffic && models[index][owner].traffic?.kind !== "signal") continue;
      let segEased = 0;
      let colors = white;
      if (segment) {
        const progress = selected.get(owner);
        segEased = progress === undefined ? 0 : easeOutCubic(progress);
        context.globalAlpha = segEased > 0 ? 0.91 + 0.09 * segEased : 0.91 - 0.63 * maxSegEased;
        colors = segEased > 0 ? inks[index][owner] : white;
      } else {
        if (models[index][owner].traffic?.kind === "signal") colors = inks[index][owner];
        context.globalAlpha = alpha * (1 - (1 - opacity) * settled);
      }
      for (let i = start; i < end; i++) {
        const p = cloud[i];
        if (burst === null) {
          p.x = p.targetX;
          p.y = p.targetY;
        }
        const outgoing = burst !== null && burst < p.delay;
        const baseLight = outgoing ? p.oldLight : p.light;
        if (!(baseLight > 0)) continue;
        const light =
          segEased > 0
            ? baseLight * (1 - segEased) + (0.56 + 0.54 * baseLight) * segEased
            : baseLight;
        const level = Math.max(0, Math.min(7, Math.floor(light * 7)));
        const size = dotSize * (0.74 + light * 0.95 + dispersed * 0.42);
        const x = centerX + p.x * scale,
          y = centerY + p.y * scale;
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (!segment && !traffic && i % 7 === 0 && light > 0.76) {
          const radius = dotSize * (light > 1 ? 42 : 18);
          context.drawImage(glow, x - radius, y - radius, radius * 2, radius * 2);
        }
        context.fillStyle = colors[level];
        context.fillRect(x, y, size, size);
      }
    }
    context.globalCompositeOperation = "source-over";
    context.globalAlpha = 1;

    if (burst === null) {
      for (const [id, progress] of selected) {
        const subject = models[index][id];
        if (!subject || !bounds[id]) continue;
        const color = subject.color ?? defaultBoxColor;
        const hovered = id === hoveredId;
        if (!segment) {
          const corners = bounds[id].corners.map(screen);
          drawBox(
            context,
            corners,
            color,
            progress,
            hovered,
            subject.traffic ? bounds[id].opacity : 1,
          );
          continue;
        }
        if (subject.outline) {
          const t = clamp01(progress);
          const eased = easeOutCubic(t);
          const fillReveal = easeOutCubic(clamp01((t - 0.12) / 0.88));
          const region = traceRegion(subject.outline, bounds[id].offset);
          context.save();
          context.fillStyle = color;
          context.strokeStyle = color;
          context.globalAlpha = 0.24 * fillReveal;
          context.fill(region);
          context.globalAlpha = (hovered ? 0.96 : 0.88) * eased;
          context.lineWidth = hovered ? 1.35 : 1.2;
          context.stroke(region);
          context.restore();
        }
      }
    }
    if (traffic) context.restore();
  }

  function goTo(targetIndex: number) {
    const next = ((targetIndex % scenes.length) + scenes.length) % scenes.length;
    if (next === index) return;
    endDrag();
    suppressClick = false;
    dismissedHoverId = -1;
    setHovered(-1);
    water.school = [];
    leavingStreet = isStreetScene();
    if (leavingStreet && burst === null && isAnimating() && bounds.length) {
      const road = bounds[0];
      for (let i = road.start; i < road.end; i++) {
        const p = cloud[i];
        p.x = p.targetX;
        p.y = p.targetY;
      }
    }
    index = next;
    if (isStreetScene()) resetView();
    selected.clear();
    cityOrbit.azimuth = defaultAzimuth;
    cityOrbit.elevation = defaultElevation;
    orbitSpinTarget = 0;
    clearDwell();
    if (!isAnimating() || !bounds.length) {
      burst = null;
    } else {
      explode(cloud);
      burst = 0;
    }
    onSceneChange(index);
    requestDraw();
  }

  function advance(direction: number) {
    goTo(index + direction);
  }

  function rotate(deltaAzimuth: number, deltaElevation = 0) {
    if (burst !== null) return;
    if (isStreetScene()) {
      clearDwell();
      moveStreet(streetOrbit.azimuth + deltaAzimuth, streetOrbit.elevation + deltaElevation);
      return;
    }
    if (!isCityScene()) return;
    clearDwell();
    cityOrbit.elevation = Math.max(0.22, Math.min(0.95, cityOrbit.elevation + deltaElevation));
    if (isAnimating()) {
      orbitSpinTarget += deltaAzimuth;
    } else {
      cityOrbit.azimuth += deltaAzimuth;
    }
    requestDraw();
  }

  function togglePause() {
    if (motion.matches) return;
    paused = !paused;
    if (paused) {
      clearDwell();
      burst = null;
      orbitSpinTarget = 0;
      completePendingAnimations();
      last = 0;
      aim[0] = 0;
      aim[1] = 0;
    } else {
      last = 0;
    }
    onPauseChange?.(paused);
    requestDraw();
  }

  function resize() {
    const canvasRect = canvas.getBoundingClientRect();
    const stageRect = anchor.getBoundingClientRect();
    const nextCanvasWidth = canvasRect.width || canvas.clientWidth;
    const nextCanvasHeight = canvasRect.height || canvas.clientHeight;
    const nextStageWidth = stageRect.width || anchor.clientWidth;
    const nextStageHeight = stageRect.height || anchor.clientHeight;

    if (
      !(nextCanvasWidth > 0) ||
      !(nextCanvasHeight > 0) ||
      !(nextStageWidth > 0) ||
      !(nextStageHeight > 0)
    ) {
      needsResize = true;
      return false;
    }

    const ratio = Math.min(devicePixelRatio || 1, 2);
    const stageSizeChanged =
      Math.abs(nextStageWidth - stageWidth) > 0.5 || Math.abs(nextStageHeight - stageHeight) > 0.5;
    if (stageSizeChanged) water.school = [];
    if (stageSizeChanged || currentRatio !== ratio) street = undefined;

    canvasWidth = nextCanvasWidth;
    canvasHeight = nextCanvasHeight;
    stageX = stageRect.left - canvasRect.left;
    stageY = stageRect.top - canvasRect.top;
    stageWidth = nextStageWidth;
    stageHeight = nextStageHeight;
    centerX = stageX + stageWidth / 2;
    centerY = stageY + stageHeight / 2;
    scale = Math.min(stageWidth / 6.22, stageHeight / 4.36);
    extents[0] = stageWidth / (2 * scale);
    extents[1] = stageHeight / (2 * scale);

    const backingWidth = Math.max(1, Math.round(canvasWidth * ratio));
    const backingHeight = Math.max(1, Math.round(canvasHeight * ratio));
    if (
      canvas.width !== backingWidth ||
      canvas.height !== backingHeight ||
      currentRatio !== ratio
    ) {
      canvas.width = backingWidth;
      canvas.height = backingHeight;
      currentRatio = ratio;
    }
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
    needsResize = false;
    return true;
  }

  function pick(x: number, y: number) {
    if (!bounds.length) return -1;
    const cx = x + stageX;
    const cy = y + stageY;
    if (scenes[index].name === "山景" && ctx) {
      const ratio = ctx.getTransform().a;
      return models[index].findIndex(
        ({ outline }, id) =>
          outline &&
          ctx.isPointInPath(traceRegion(outline, bounds[id]?.offset), cx * ratio, cy * ratio),
      );
    }
    const maxDist = Math.max(10, scale * 0.12);
    const maxDistSq = maxDist * maxDist;
    const city = isCityScene();
    const traffic = scenes[index].name === "路口";
    const isBox = scenes[index].annotation === "box";
    let bestDistance = maxDistSq;
    let bestDepth = -Infinity;
    let hit = -1;
    for (const [id, box] of bounds.entries()) {
      if (traffic) {
        if (
          box.placement &&
          insideCuboid(box.corners, (cx - centerX) / scale, (cy - centerY) / scale)
        ) {
          const depth = -box.placement.depth;
          if (depth > bestDepth) {
            bestDepth = depth;
            hit = id;
          }
        }
        continue;
      }
      if (isBox) {
        let minX = Infinity,
          maxX = -Infinity,
          minY = Infinity,
          maxY = -Infinity;
        for (const corner of box.corners) {
          const sx = centerX + corner[0] * scale;
          const sy = centerY + corner[1] * scale;
          if (sx < minX) minX = sx;
          if (sx > maxX) maxX = sx;
          if (sy < minY) minY = sy;
          if (sy > maxY) maxY = sy;
        }
        if (
          cx < minX - maxDist ||
          cx > maxX + maxDist ||
          cy < minY - maxDist ||
          cy > maxY + maxDist
        ) {
          continue;
        }
      }
      for (let i = box.start; i < box.end; i++) {
        const p = cloud[i];
        if (!(p.light > 0)) continue;
        const px = burst === null ? p.targetX : p.x;
        const py = burst === null ? p.targetY : p.y;
        const d = (centerX + px * scale - cx) ** 2 + (centerY + py * scale - cy) ** 2;
        if (city) {
          if (
            d < maxDistSq &&
            (p.depth > bestDepth + 0.08 ||
              (Math.abs(p.depth - bestDepth) <= 0.08 && d < bestDistance))
          ) {
            bestDepth = p.depth;
            bestDistance = d;
            hit = id;
          }
        } else if (d < bestDistance) {
          bestDistance = d;
          hit = id;
        }
      }
    }
    return hit;
  }

  function updateHover() {
    if (burst !== null || !hoverPos || drag?.moved) {
      setHovered(-1);
      return;
    }
    const hit = pick(hoverPos[0], hoverPos[1]);
    if (hit !== dismissedHoverId) dismissedHoverId = -1;
    setHovered(hit === dismissedHoverId ? -1 : hit);
  }

  function tick(now: number) {
    frame = 0;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    if ((needsResize || ratio !== currentRatio) && !resize()) return;

    const elapsed = last ? (now - last) / 1000 : 0;
    const dt = Math.max(0, Math.min(elapsed, 0.08));
    last = now;
    if (isAnimating()) {
      time += dt;
      const response = 1 - Math.exp(-dt * 5);
      for (const k of [0, 1]) {
        if (!Number.isFinite(pointer[k])) pointer[k] = 0;
        const target = Number.isFinite(aim[k]) ? aim[k] : 0;
        pointer[k] += (target - pointer[k]) * response;
      }
      if (isCityScene() && !drag?.moved) {
        cityOrbit.azimuth += dt * CITY_SPIN_SPEED;
        if (Math.abs(orbitSpinTarget) > 0.0005) {
          const step = orbitSpinTarget * (1 - Math.exp(-dt * 10));
          cityOrbit.azimuth += step;
          orbitSpinTarget -= step;
        } else {
          orbitSpinTarget = 0;
        }
      }
      if (dt > 0 && selected.size > 0) {
        for (const [id, progress] of selected) {
          if (progress < 1) {
            selected.set(id, Math.min(1, progress + dt / boxEnterDuration));
          }
        }
      }
    }
    bounds = projectCloud(
      cloud,
      scenes[index],
      models[index],
      time,
      pointer,
      extents,
      water,
      dt,
      isCityScene() ? cityOrbit : isStreetScene() ? streetOrbit : undefined,
      isStreetScene() && !!street && burst === null,
    );
    if (burst !== null) {
      integrate(cloud, burst, dt);
      burst += dt;
      if (burst >= burstDuration) burst = null;
    }
    updateHover();
    if (ctx) render(ctx);
    if (burst === null && !dwellTimer && isAnimating() && !document.hidden && !drag?.moved) {
      dwellTimer = window.setTimeout(() => advance(1), 30_000);
    }
    if (isAnimating() && !document.hidden) {
      requestDraw();
    } else {
      last = 0;
    }
  }

  function requestDraw() {
    if (!frame) frame = requestAnimationFrame(tick);
  }

  function select(event: MouseEvent) {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (burst !== null || !bounds.length) return;
    const id = event.detail
      ? pick(event.offsetX, event.offsetY)
      : scenes[index].name === "路口"
        ? bounds.findIndex((box) => box.corners.length > 0)
        : Math.floor(bounds.length / 2);
    if (id < 0) {
      selected.clear();
      dismissedHoverId = -1;
    } else if (selected.has(id)) {
      selected.delete(id);
      dismissedHoverId = id;
      setHovered(-1);
    } else {
      ensureAnnotated(id);
      dismissedHoverId = -1;
    }
    requestDraw();
  }

  function down(event: PointerEvent) {
    if ((!isCityScene() && !isStreetScene()) || burst !== null || drag) return;
    suppressClick = false;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
    };
  }

  function move(event: PointerEvent) {
    if (drag && event.pointerId === drag.pointerId) {
      const dx = event.clientX - drag.lastX;
      const dy = event.clientY - drag.lastY;
      if (
        !drag.moved &&
        Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= 4
      ) {
        drag.moved = true;
        anchor.dataset.dragging = "true";
        anchor.setPointerCapture?.(event.pointerId);
        clearDwell();
        orbitSpinTarget = 0;
        setHovered(-1);
        onDraggingChange?.(true);
      }
      if (drag.moved) {
        drag.lastX = event.clientX;
        drag.lastY = event.clientY;
        if (isStreetScene()) {
          moveStreet(streetOrbit.azimuth + dx * 0.004, streetOrbit.elevation + dy * 0.004);
          return;
        }
        cityOrbit.azimuth -= dx * 0.0085;
        cityOrbit.elevation = Math.max(0.22, Math.min(0.95, cityOrbit.elevation + dy * 0.0055));
        requestDraw();
      }
      return;
    }
    if (event.pointerType !== "mouse") return;
    if (stageWidth <= 0 || stageHeight <= 0) return;
    hoverPos = [event.offsetX, event.offsetY];
    if (isAnimating()) {
      const nx = event.offsetX / stageWidth - 0.5;
      const ny = event.offsetY / stageHeight - 0.5;
      if (Number.isFinite(nx) && Number.isFinite(ny)) {
        aim[0] = Math.max(-0.5, Math.min(0.5, nx));
        aim[1] = Math.max(-0.5, Math.min(0.5, ny));
      }
    } else if (burst === null) {
      updateHover();
      requestDraw();
    }
  }

  function up(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const wasMoved = drag.moved;
    endDrag();
    if (wasMoved) {
      suppressClick = true;
      requestDraw();
    }
  }

  function leave() {
    aim[0] = aim[1] = 0;
    hoverPos = null;
    dismissedHoverId = -1;
    setHovered(-1);
    if (!isAnimating()) requestDraw();
  }

  function preferenceChanged() {
    water.school = [];
    if (motion.matches) {
      clearDwell();
      burst = null;
      orbitSpinTarget = 0;
      completePendingAnimations();
      aim[0] = 0;
      aim[1] = 0;
    }
    last = 0;
    onReducedMotionChange?.(motion.matches);
    requestDraw();
  }

  function visibilityChanged() {
    if (document.hidden) {
      endDrag();
      clearDwell();
      cancelAnimationFrame(frame);
      frame = 0;
      last = 0;
      return;
    }
    needsResize = true;
    last = 0;
    requestDraw();
  }

  function contextLost(event: Event) {
    event.preventDefault();
    endDrag();
    clearDwell();
    cancelAnimationFrame(frame);
    frame = 0;
    last = 0;
  }

  function contextRestored() {
    glow = createGlowSprite();
    street = undefined;
    needsResize = true;
    last = 0;
    requestDraw();
  }

  resize();
  onReducedMotionChange?.(motion.matches);

  const observer = new ResizeObserver(() => {
    needsResize = true;
    requestDraw();
  });
  observer.observe(canvas);
  observer.observe(anchor);
  anchor.addEventListener("pointerdown", down);
  anchor.addEventListener("pointermove", move);
  anchor.addEventListener("pointerup", up);
  anchor.addEventListener("pointercancel", up);
  anchor.addEventListener("pointerleave", leave);
  motion.addEventListener("change", preferenceChanged);
  document.addEventListener("visibilitychange", visibilityChanged);
  canvas.addEventListener("contextlost", contextLost);
  canvas.addEventListener("contextrestored", contextRestored);
  requestDraw();

  return {
    advance,
    goTo,
    rotate,
    resetView,
    select,
    togglePause,
    destroy() {
      endDrag();
      clearDwell();
      cancelAnimationFrame(frame);
      observer.disconnect();
      anchor.removeEventListener("pointerdown", down);
      anchor.removeEventListener("pointermove", move);
      anchor.removeEventListener("pointerup", up);
      anchor.removeEventListener("pointercancel", up);
      anchor.removeEventListener("pointerleave", leave);
      motion.removeEventListener("change", preferenceChanged);
      document.removeEventListener("visibilitychange", visibilityChanged);
      canvas.removeEventListener("contextlost", contextLost);
      canvas.removeEventListener("contextrestored", contextRestored);
    },
  };
}
