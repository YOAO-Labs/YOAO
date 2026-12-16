import type { Subject } from "./particleModels";
import type { Bounds, Pixel, XY } from "./particleMotion";

type FishPose = {
  x: number;
  y: number;
  size: number;
  vx: number;
  vy: number;
  yaw: number;
  heading: number;
};
export type Water = { school: FishPose[] };

export function proximity(size: number) {
  return Math.min(1, Math.max(0, (size - 0.3) / 0.85));
}

export function schoolPoses(
  subjects: Subject[],
  time: number,
  [halfWidth, halfHeight]: XY,
  previous: FishPose[] = [],
  dt = 0,
) {
  const school = subjects.map(({ x, y, size }, id) => {
    const reach = Math.max(0.25, halfWidth - size * 0.5);
    const start = Math.asin(Math.max(-1, Math.min(1, Math.sin((x / reach) * 1.41) / 0.988)));
    const near = proximity(size);
    const speed = 0.295 + 0.19 * near + 0.033 * Math.sin(id);
    const riseSpeed = 0.26 + 0.2 * near;
    const course = (id % 3 ? start : Math.PI - start) + time * speed;
    const lane = y / 1.47;
    const current = time * riseSpeed + id * 2.4;
    const wave = 2 * course + y * 1.67;
    const travel = Math.max(0.25, halfHeight - size * 0.34);
    const arc = 0.988 * Math.sin(course);
    const cx = (reach * Math.asin(arc)) / 1.41;
    const amplitude = 0.63 - 0.42 * Math.abs(lane);
    const cy = travel * (0.73 * lane + amplitude * Math.sin(current) + 0.095 * Math.sin(wave));
    const vx = (reach * 0.988 * Math.cos(course) * speed) / (1.41 * Math.sqrt(1 - arc * arc));
    const vy = travel * (amplitude * riseSpeed * Math.cos(current) + 0.19 * speed * Math.cos(wave));
    const vz = 0.74 * Math.sin(course) + 0.29 * Math.cos(current);
    const last = previous[id];
    return {
      x: last?.x ?? cx,
      y: last?.y ?? cy,
      size: size * (0.878 + 0.261 * near - 0.135 * Math.cos(course) + 0.055 * Math.sin(current)),
      vx: last?.vx ?? vx,
      vy: last?.vy ?? vy,
      dx: vx + 1.7 * (cx - (last?.x ?? cx)),
      dy: vy + 1.7 * (cy - (last?.y ?? cy)),
      vz,
      yaw: 0,
      heading: 0,
    };
  });

  for (let i = 0; i < school.length; i++) {
    const a = school[i];
    for (let j = 0; j < i; j++) {
      const b = school[j];
      const x = a.x - b.x,
        y = a.y - b.y;
      const vx = a.vx - b.vx,
        vy = a.vy - b.vy;
      const approach = Math.min(
        0.54,
        Math.max(0, -(x * vx + y * vy) / (vx * vx + vy * vy + 0.001)),
      );
      const nx = x + approach * vx,
        ny = y + approach * vy;
      const distance = Math.hypot(nx, ny);
      const span = a.size + b.size;
      const clearance = span * 0.475;
      if (distance >= clearance) continue;
      const strength = (clearance - distance) * 5.6 * (1 - 0.82 * approach);
      const fx = (strength * nx) / (distance + 0.006);
      const fy = (strength * ny) / (distance + 0.006);
      a.dx += (fx * b.size) / span;
      a.dy += (fy * b.size) / span;
      b.dx -= (fx * a.size) / span;
      b.dy -= (fy * a.size) / span;
    }
  }
  const response = 1 - Math.exp(-dt * 9);
  for (const [id, p] of school.entries()) {
    p.vx += (p.dx - p.vx) * response;
    p.vy += (p.dy - p.vy) * response;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.yaw = Math.atan2(p.vz, p.vx);
    p.heading = Math.atan2(p.vy, Math.hypot(p.vx, p.vz) + 0.3) * 0.76;
    const last = previous[id];
    if (last) {
      const angle = p.yaw - last.yaw;
      const delta = Math.atan2(Math.sin(angle), Math.cos(angle));
      const limit = dt * (3.25 + 0.7 / p.size);
      p.yaw = last.yaw + Math.max(-limit, Math.min(limit, delta));
      p.heading = last.heading + (p.heading - last.heading) * response;
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < school.length; i++) {
      const a = school[i];
      for (let j = 0; j < i; j++) {
        const b = school[j];
        const dx = a.x - b.x,
          dy = a.y - b.y;
        const span = a.size + b.size;
        const min = 0.374 * span;
        if (dx * dx + dy * dy >= min * min) continue;
        const distance = Math.hypot(dx, dy);
        const push = (min - distance) / span;
        const px = distance ? (push * dx) / distance : 0,
          py = distance ? (push * dy) / distance : push;
        a.x += px * b.size;
        a.y += py * b.size;
        b.x -= px * a.size;
        b.y -= py * a.size;
      }
      const xMax = halfWidth - 0.33 * a.size,
        yMax = halfHeight - 0.25 * a.size;
      a.x = Math.min(xMax, Math.max(-xMax, a.x));
      a.y = Math.min(yMax, Math.max(-yMax, a.y));
    }
  }
  return school;
}

export function projectSchool(
  cloud: Pixel[],
  subjects: Subject[],
  water: Water,
  time: number,
  dt: number,
  extents: XY,
): Bounds[] {
  water.school = schoolPoses(subjects, time, extents, water.school, dt);
  let cursor = 0;
  return subjects.map(({ points }, id) => {
    const { x, y, size, yaw, heading } = water.school[id];
    const exposure = proximity(size);
    const phase = time * (5.1 + 1.42 / subjects[id].size) + id * 2.41;
    const roll = 0.18 * Math.cos(phase * 0.43) + 0.22 * Math.sin(yaw);
    const sr = Math.sin(roll),
      cr = Math.cos(roll);
    const sp = Math.sin(heading),
      cp = Math.cos(heading);
    const sy = Math.sin(yaw),
      cy = Math.cos(yaw);
    const start = cursor;
    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity;
    for (const point of points) {
      const { x: u, y: v, z: w, normal } = point;
      const tail = Math.max(0, 0.33 - u);
      const beat = Math.sin(phase + u * 5.8);
      const lateral = w + tail * tail * 0.249 * beat;
      const vertical = v * cr - lateral * sr;
      const side = v * sr + lateral * cr;
      const along = (u + tail * tail * 0.032 * beat * beat) * cp - vertical * sp;
      const depth = along * sy + side * cy;
      const scale = (size * 4.8) / (4.8 - depth);
      const p = cloud[cursor++];
      p.targetX = x + (along * cy - side * sy) * scale;
      p.targetY = y + (u * sp + vertical * cp) * scale;
      p.light = point.light;
      if (normal) {
        const [nx, ny, nz] = normal;
        const down = ny * cr - nz * sr;
        const facing = (nx * cp - down * sp) * sy + (ny * sr + nz * cr) * cy;
        const highlight = Math.max(0, 0.67 * facing - 0.73 * (nx * sp + down * cp));
        const shade = 0.63 + 0.61 * highlight + 0.32 * highlight ** 12;
        p.light = facing < -0.15 ? 0 : Math.min(1, point.light * shade);
      }
      p.light *= 0.66 + 0.34 * exposure;
      left = Math.min(left, p.targetX);
      right = Math.max(right, p.targetX);
      top = Math.min(top, p.targetY);
      bottom = Math.max(bottom, p.targetY);
    }
    const pad = 0.045 * size;
    const corners: XY[] = [
      [left - pad, top - pad],
      [right + pad, top - pad],
      [right + pad, bottom + pad],
      [left - pad, bottom + pad],
    ];
    return { start, end: cursor, corners, opacity: 0.39 + 0.61 * exposure };
  });
}
