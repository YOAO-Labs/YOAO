import type { Water } from "./particleWater";
import { buildScenes, scenes } from "./particleModels";
import {
  burstDuration,
  createCloud,
  explode,
  integrate,
  projectCloud,
  type Bounds,
  type XY,
} from "./particleMotion";

const levels = [48, 80, 116, 149, 185, 215, 238, 255];
function palette(color: string) {
  const channels = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
  return levels.map((level) => "rgb(" + channels.map((c) => Math.round(level * c)).join(",") + ")");
}
const white = palette("#ffffff");

function drawBox(ctx: CanvasRenderingContext2D, corners: XY[]) {
  ctx.save();
  ctx.strokeStyle = "#fff";
  ctx.fillStyle = "#fff";
  ctx.lineWidth = 1.2;
  const depth = corners.length === 8;
  for (let i = 0; i < corners.length; i++) {
    const [x, y] = corners[i];
    const next = i % 4 === 3 ? i - 3 : i + 1;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(...corners[next]);
    if (depth && i < 4) {
      ctx.moveTo(x, y);
      ctx.lineTo(...corners[i + 4]);
    }
    ctx.stroke();
    ctx.fillRect(x - 2.3, y - 2.3, 4.6, 4.6);
  }
  ctx.restore();
}

export function startStage(canvas: HTMLCanvasElement, update: (index: number) => void) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const glow = (() => {
    const sprite = document.createElement("canvas");
    sprite.width = sprite.height = 64;
    const brush = sprite.getContext("2d")!;
    const gradient = brush.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, "#ffffff1c");
    gradient.addColorStop(0.32, "#ffffff07");
    gradient.addColorStop(1, "#ffffff00");
    brush.fillStyle = gradient;
    brush.fillRect(0, 0, 64, 64);
    return sprite;
  })();
  const models = buildScenes();
  const inks = models.map((group) => group.map(({ color }) => (color ? palette(color) : white)));
  const cloud = createCloud(models[0][0].points.length);
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const selected = new Set<number>();
  let index = 0;
  let bounds: Bounds[] = [];
  let time = 0,
    dwellTimer = 0,
    burst: number | null = null;
  let frame = 0,
    last = 0;
  let needsResize = true;
  let width = 0,
    height = 0,
    centerY = 0,
    scale = 1;
  const pointer: XY = [0, 0];
  const aim: XY = [0, 0];
  const water: Water = { school: [] };

  const extents: XY = [0, 0];
  function screen([x, y]: XY): XY {
    return [width / 2 + x * scale, centerY + y * scale];
  }

  function traceRegion(outline: XY[]) {
    const path = new Path2D();
    path.moveTo(...screen(outline[0]));
    for (let i = 1; i < outline.length; i++) path.lineTo(...screen(outline[i]));
    path.closePath();
    return path;
  }

  function render(context: CanvasRenderingContext2D) {
    context.clearRect(0, 0, width, height);

    const dispersed = burst === null ? 0 : Math.sin((Math.PI * burst) / burstDuration) ** 2;
    const alpha = 0.86 - 0.21 * dispersed;
    const settled = burst === null ? 1 : Math.min(1, burst / 0.8);
    context.globalCompositeOperation = "lighter";
    const dotSize = Math.max(0.55, Math.min(scale / 100, 1.8));
    const segment = scenes[index].annotation === "segment" && burst === null;
    let owner = 0;
    let highlight = false;
    let colors = white;
    for (let i = 0; i < cloud.length; i++) {
      if (i === 0 || i === bounds[owner].end) {
        while (i >= bounds[owner].end) owner++;
        if (segment) {
          highlight = selected.has(owner);
          context.globalAlpha = highlight ? 1 : selected.size ? 0.28 : 0.91;
          colors = highlight ? inks[index][owner] : white;
        } else {
          const opacity = bounds[owner].opacity ?? 1;
          context.globalAlpha = alpha * (1 - (1 - opacity) * settled);
        }
      }
      const p = cloud[i];
      if (burst === null) {
        p.x = p.targetX;
        p.y = p.targetY;
      }
      const outgoing = burst !== null && burst < p.delay;
      const light = highlight ? 0.56 + 0.54 * p.light : outgoing ? p.oldLight : p.light;
      if (light <= 0) continue;
      const level = Math.min(7, Math.floor(light * 7));
      const size = dotSize * (0.74 + light * 0.95 + dispersed * 0.42);
      const x = width / 2 + p.x * scale,
        y = centerY + p.y * scale;
      if (!segment && i % 7 === 0 && light > 0.76) {
        const radius = dotSize * (light > 1 ? 42 : 18);
        context.drawImage(glow, x - radius, y - radius, radius * 2, radius * 2);
      }
      context.fillStyle = colors[level];
      context.fillRect(x, y, size, size);
    }
    context.globalCompositeOperation = "source-over";
    context.globalAlpha = 1;
    for (const id of selected) {
      const { outline, color } = models[index][id];
      const corners = bounds[id].corners.map(screen);
      if (!segment) {
        drawBox(context, corners);
        continue;
      }
      if (outline) {
        const region = traceRegion(outline);
        context.fillStyle = color + "40";
        context.strokeStyle = color!;
        context.lineWidth = 1.2;
        context.fill(region);
        context.stroke(region);
      }
    }
  }

  function advance(direction: number) {
    water.school = [];
    selected.clear();
    index = (index + direction + scenes.length) % scenes.length;
    clearTimeout(dwellTimer);
    dwellTimer = 0;
    if (motion.matches) {
      burst = null;
    } else {
      explode(cloud);
      burst = 0;
    }
    update(index);
    requestDraw();
  }

  function tick(now: number) {
    frame = 0;
    if (needsResize) resize();
    const elapsed = last ? (now - last) / 1000 : 0;
    const dt = Math.min(elapsed, 0.08);
    last = now;
    if (!motion.matches) {
      time += dt;
      const response = 1 - Math.exp(-dt * 5);
      for (const k of [0, 1]) pointer[k] += (aim[k] - pointer[k]) * response;
    }
    bounds = projectCloud(cloud, scenes[index], models[index], time, pointer, extents, water, dt);
    if (burst !== null) {
      integrate(cloud, burst, dt);
      burst += dt;
      if (burst >= burstDuration) burst = null;
    }
    if (ctx) render(ctx);
    if (burst === null && !dwellTimer) {
      dwellTimer = window.setTimeout(() => advance(1), 30_000);
    }
    if (!motion.matches && (burst !== null || scenes[index].annotation === "box")) requestDraw();
    else last = 0;
  }

  function requestDraw() {
    if (!frame) frame = requestAnimationFrame(tick);
  }

  function resize() {
    water.school = [];
    needsResize = false;
    const ratio = Math.min(devicePixelRatio, 2);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    centerY = height / 2;
    scale = Math.min(width / 6.22, height / 4.36);
    extents[0] = width / (2 * scale);
    extents[1] = height / (2 * scale);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  function pick(x: number, y: number) {
    if (scenes[index].name === "山景" && ctx) {
      const ratio = ctx.getTransform().a;
      return models[index].findIndex(
        ({ outline }) => outline && ctx.isPointInPath(traceRegion(outline), x * ratio, y * ratio),
      );
    }
    let distance = Math.max(10, scale * 0.12) ** 2;
    let hit = -1;
    for (const [id, box] of bounds.entries()) {
      for (let i = box.start; i < box.end; i++) {
        const p = cloud[i];
        const d = (width / 2 + p.x * scale - x) ** 2 + (centerY + p.y * scale - y) ** 2;
        if (d < distance) {
          distance = d;
          hit = id;
        }
      }
    }
    return hit;
  }

  function select(event: MouseEvent) {
    if (burst !== null || !bounds.length) return;
    const id = event.detail ? pick(event.offsetX, event.offsetY) : Math.floor(bounds.length / 2);
    if (id < 0) selected.clear();
    else if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    requestDraw();
  }

  function move(event: PointerEvent) {
    if (motion.matches || event.pointerType !== "mouse") return;
    aim[0] = event.offsetX / width - 0.5;
    aim[1] = event.offsetY / height - 0.5;
  }
  function leave() {
    aim[0] = aim[1] = 0;
  }
  function preferenceChanged() {
    water.school = [];
    if (motion.matches) burst = null;
    last = 0;
    requestDraw();
  }
  const observer = new ResizeObserver(() => {
    needsResize = true;
    requestDraw();
  });
  observer.observe(canvas);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerleave", leave);
  motion.addEventListener("change", preferenceChanged);
  requestDraw();
  return {
    advance,
    select,
    destroy() {
      clearTimeout(dwellTimer);
      cancelAnimationFrame(frame);
      observer.disconnect();
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerleave", leave);
      motion.removeEventListener("change", preferenceChanged);
    },
  };
}
