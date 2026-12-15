import { projectSchool, proximity, type Water } from "./particleWater";
import { azimuth, elevation } from "./particleCity";
import type { Scene, Subject } from "./particleModels";

export type XY = [number, number];
export type Bounds = { corners: XY[]; start: number; end: number; opacity?: number };
export type Pixel = {
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  anchorX: number;
  anchorY: number;
  vx: number;
  vy: number;
  delay: number;
  light: number;
  oldLight: number;
};

export function createCloud(size: number): Pixel[] {
  return Array.from({ length: size }, () => ({
    x: 0,
    y: 0,
    targetX: 0,
    targetY: 0,
    anchorX: 0,
    anchorY: 0,
    vx: 0,
    vy: 0,
    delay: 0,
    light: 0,
    oldLight: 0,
  }));
}

export function projectCloud(
  cloud: Pixel[],
  scene: Scene,
  subjects: Subject[],
  time: number,
  pointer: XY,
  extents: XY = [3.11, 3.6],
  water: Water = { school: [] },
  dt = 0,
): Bounds[] {
  let cursor = 0;
  if (scene.annotation === "segment") {
    const city = scene.dimension === "3D";
    const sin = Math.sin(azimuth),
      cos = Math.cos(azimuth);
    return subjects.map(({ points }) => {
      const start = cursor;
      let highest: XY = [0, Infinity];
      for (const { x, y, z, light } of points) {
        const pixel = cloud[cursor++];
        pixel.light = light;
        pixel.targetX = city ? x * cos - z * sin : x;
        pixel.targetY = city
          ? y * Math.cos(elevation) + (x * sin + z * cos) * Math.sin(elevation)
          : y;
        if (pixel.targetY < highest[1]) highest = [pixel.targetX, pixel.targetY];
      }
      return { start, end: cursor, corners: [highest] };
    });
  }
  const car = scene.name === "跑车";
  if (scene.name === "鱼群") return projectSchool(cloud, subjects, water, time, dt, extents);
  const jelly = scene.name === "水母群";
  return subjects.map(({ points, x, y, size: baseSize, tailLength = 0 }, id) => {
    const start = cursor;
    const closeness = jelly ? proximity(baseSize) : 1;
    const approach = jelly ? 0.105 * Math.sin(time * 0.169 + id * 2.71) : 0;
    const size = jelly ? baseSize * (0.84 + 0.26 * closeness + approach) : baseSize;
    const exposure = jelly ? proximity(size) : 1;
    const phase = time * (jelly ? 2.1 + 0.52 / baseSize : 1.28 + 0.37 / size) + id * 2.41;
    const swim = Math.sin(phase);
    const yaw = car ? 0.757 + 0.237 * Math.sin(time * 0.55) + pointer[0] * 0.27 : phase * 0.28;
    const pitch = car
      ? 0.222 + 0.047 * Math.cos(time * 0.64) + pointer[1] * 0.15
      : 0.13 + 0.17 * Math.sin(phase * 0.23);
    const sin = Math.sin(yaw),
      cos = Math.cos(yaw);
    const up = Math.sin(pitch),
      front = Math.cos(pitch);
    let cx = x,
      cy = y,
      heading = 0;
    if (jelly) {
      const roam = Math.min(1, Math.max(0, (baseSize - 0.49) / 0.46));
      const rise = time * (0.147 + 0.096 * closeness) + id * 2.35 + 0.29 * y;
      const drift = time * (0.157 + 0.109 * closeness) + 1.86 * id;
      const lane = (x / 3.05) * (1 - 0.72 * roam);
      const band = (y / 1.72) * (1 - 0.97 * roam);
      const reach = extents[0] - size * 0.64;
      const span = 0.258 + 0.722 * roam;
      cx = reach * (lane + Math.min(1 - Math.abs(lane), span) * Math.sin(drift));
      const mid = 0.5 * (tailLength - 0.74) * size;
      const travel = extents[1] - (tailLength + 0.74) * size * 0.5;
      cy =
        -mid +
        travel * (band + Math.min(1 - Math.abs(band), span) * Math.sin(rise)) +
        size * (0.135 * Math.cos(phase) - 0.024 * Math.sin(phase * 2));
      heading = 0.31 * Math.cos(drift) + 0.097 * Math.sin(phase * 0.56);
    } else if (car) {
      cx -= 0.105;
      cy -= 0.103;
    } else {
      cx += 0.044 * swim;
      cy += 0.056 * swim;
    }
    const turn = Math.sin(heading),
      forward = Math.cos(heading);
    const contraction = (0.5 + 0.5 * swim) ** 2;
    const beat = time * 5.15 + 0.44 * Math.sin(time * 2.1);
    const bank = 0.074 * Math.sin(time * 1.64);
    if (scene.name === "蝴蝶") cy += 0.036 * Math.sin(beat - 0.68);
    function project(u: number, v: number, w: number): XY {
      const z = u * sin + w * cos;
      const scale = (size * 10) / (10 - z * front + v * up);
      return [cx + (u * cos - w * sin) * scale, cy + (v * front + z * up) * scale];
    }

    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity,
      near = -Infinity,
      far = Infinity;
    for (const point of points) {
      let u = point.x,
        v = point.y,
        w = point.z;
      if (jelly) {
        const trailing = Math.max(0, v);
        const lag = trailing * 2.26;
        const rim = Math.max(0, 1 + v * 1.74);
        const squeeze = trailing > 0 ? Math.max(0, 1 - 3.5 * trailing) : rim * rim;
        const radius = 1.045 - contraction * (0.055 + 0.215 * squeeze);
        u *= radius;
        w *= radius;
        if (v < 0) {
          v *= 1 + contraction * 0.126;
        } else {
          const wave = phase - lag;
          u +=
            trailing *
            (0.154 * Math.sin(wave + point.z * 3.3) + 0.055 * Math.cos(2.12 * wave + point.x * 9));
          w += trailing * 0.124 * Math.cos(wave + point.x * 3.76);
          v *= 1 - 0.055 * Math.sin(wave);
        }
        v += 0.052 * contraction * squeeze;
        const along = u * cos - w * sin;
        const depth = u * sin + w * cos;
        const tilt = along * forward - v * turn;
        v = v * forward + along * turn;
        u = tilt * cos + depth * sin;
        w = depth * cos - tilt * sin;
      } else if (point.wing) {
        const side = Math.sign(u),
          span = Math.max(0, Math.abs(u) - 0.042);
        const phase = beat - span * 0.215 - (point.wing === "hind" ? 0.36 : 0);
        const angle = 0.801 * (0.5 - 0.5 * Math.cos(phase)) ** 1.25 - 0.072 + side * bank;
        const depth = span * Math.sin(angle);
        const perspective = 8 / (8 - depth);
        u = side * (0.042 + span * Math.cos(angle)) * perspective;
        v = (v * 0.937 + depth * 0.098 - Math.abs(u) * 0.027) * perspective;
      }

      const pixel = cloud[cursor++];
      pixel.light = point.light * (0.675 + 0.325 * exposure);
      if (scene.dimension === "3D") {
        [pixel.targetX, pixel.targetY] = project(u, v, w);
      } else {
        pixel.targetX = cx + u * size;
        pixel.targetY = cy + v * size;
      }
      left = Math.min(left, u);
      top = Math.min(top, v);
      right = Math.max(right, u);
      bottom = Math.max(bottom, v);
      near = Math.max(near, w);
      far = Math.min(far, w);
    }

    const pad = 0.072;
    const rect: XY[] = [
      [left - pad, top - pad],
      [right + pad, top - pad],
      [right + pad, bottom + pad],
      [left - pad, bottom + pad],
    ];
    const corners =
      scene.dimension === "2D"
        ? rect.map(([u, v]): XY => [cx + u * size, cy + v * size])
        : [far - pad, near + pad].flatMap((w) => rect.map(([u, v]) => project(u, v, w)));
    return { corners, start, end: cursor, opacity: 0.49 + 0.51 * exposure };
  });
}

export function explode(cloud: Pixel[], random = Math.random) {
  for (const pixel of cloud) {
    pixel.oldLight = pixel.light;
    const angle = Math.atan2(pixel.y, pixel.x) + (random() - 0.5) * 2.55;
    const speed = 1.6 + random() ** 2 * 10;
    pixel.vx = Math.cos(angle) * speed;
    pixel.vy = Math.sin(angle) * speed - 1.4;
    pixel.delay = 0.27 + random() * 0.26;
  }
}

export const burstDuration = 1.6;

export function integrate(cloud: Pixel[], elapsed: number, delta: number) {
  const steps = Math.max(1, Math.ceil(delta * 120));
  const dt = delta / steps;
  for (const p of cloud) {
    const dx = (p.targetX - p.anchorX) / steps;
    const dy = (p.targetY - p.anchorY) / steps;
    for (let step = 0; step < steps; step++) {
      const sinceCapture = elapsed + step * dt - p.delay;
      if (sinceCapture < 0) {
        p.vx -= 2.3 * p.vx * dt;
        p.vy += (5.8 - 2.3 * p.vy) * dt;
      } else {
        const follow = Math.min(1, sinceCapture / 0.14);
        p.vx += (138 * (p.anchorX + dx * step - p.x) - 19 * p.vx) * dt;
        p.vy += (138 * (p.anchorY + dy * step - p.y) - 19 * p.vy) * dt;
        p.x += dx * follow;
        p.y += dy * follow;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
    p.anchorX = p.targetX;
    p.anchorY = p.targetY;
  }
}
