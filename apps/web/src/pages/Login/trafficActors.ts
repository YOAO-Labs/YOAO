import {
  Drawing,
  dimensions,
  projectStreet,
  type Approach,
  type RoadUser,
  type StreetCamera,
} from "./trafficGeometry";
import { vehicleProfiles, wheelRadius, type Car } from "./trafficVehicles";

const tau = Math.PI * 2;
const pedalRadius = 0.165;
const stride = 1.58;

function wheel(drawing: Drawing, index: number, z: number, bike: boolean) {
  drawing.bone = index;
  const radius = bike ? 0.31 : wheelRadius;
  for (const r of [radius, radius - (bike ? 0.033 : 0.09)]) {
    drawing.add(2.3, r === radius ? 0.36 : 0.89, (u) => [
      r * Math.cos(u * tau),
      r * Math.sin(u * tau),
      z,
    ]);
  }
  for (let i = 0; i < (bike ? 10 : 5); i++) {
    const a = (i * tau) / (bike ? 10 : 5);
    const r = bike ? 0.28 : 0.23;
    drawing.line(bike ? 0.32 : 0.72, [0, 0, z], [r * Math.cos(a), r * Math.sin(a), z]);
  }
  drawing.bone = undefined;
}

export function vehiclePoints(kind: Car, count: number, random: () => number) {
  const car = new Drawing();
  const van = kind === "厢式货车";
  const [length, , width] = dimensions[kind];
  const axle = length * 0.31;
  const profile = vehicleProfiles[kind];
  for (let i = 1; i < profile.length; i++) {
    const [x, w, belt, rail, roof] = profile[i - 1];
    const [next, nw, nb, nr, nh] = profile[i];
    const span = next - x;
    const top = roof - Math.min(0.095, (roof - belt) * 0.38);
    const nt = nh - Math.min(0.095, (nh - nb) * 0.38);
    for (const side of [-1, 1]) {
      car.line(0.49, [x, top, side * rail], [next, nt, side * nr]);
      car.line(0.44, [x, belt, side * (w - 0.042)], [next, nb, side * (nw - 0.042)]);
    }
    car.add(span * 5, 0.14, (u, v) => [
      x + span * u,
      roof + (nh - roof) * u - 0.085 * (2 * v - 1) ** 2,
      (2 * v - 1) * (rail + (nr - rail) * u),
    ]);
    if (Math.abs(Math.abs(x) - axle) > 0.47) {
      car.add(span * 3, 0.16, (u, v) => [
        x + span * u,
        0.29 + v * (belt - 0.31),
        w + (nw - w) * u - 0.025,
      ]);
    }
  }
  const side = width / 2 - 0.025;
  for (const s of [-1, 1]) {
    const mx = van ? 1.74 : 0.83,
      my = van ? 1.26 : 0.965;
    const outer = (width / 2 + 0.065) * s;
    car.line(0.85, [mx, my - 0.06, s * width * 0.44], [mx, my, outer], [mx - 0.16, my, outer]);
    car.add(0.32, 0.48, (u, v) => [mx - 0.16 * u, my + 0.088 * v, outer]);
    const handle = van ? 0.74 : 0.58 * s - 0.64;
    const y = van ? 1.07 : 0.797;
    car.line(0.69, [handle, y, side], [handle + 0.15, y, side]);
    car.add(1.18, 0.56, (u) => [
      s * axle + 0.41 * Math.cos(Math.PI * u),
      wheelRadius + 0.41 * Math.sin(Math.PI * u),
      side,
    ]);
    wheel(car, s < 0 ? 0 : 1, side, false);
  }
  car.line(0.54, [-axle + 0.42, 0.21, side], [axle - 0.42, 0.21, side]);
  const pillar = van ? 0.54 : -0.27;
  car.line(0.42, [pillar, 0.23, side], [pillar, van ? 1.15 : 0.91, side + 0.012]);
  return car.points(count, random);
}

export function personPoints(riding: boolean, count: number, random: () => number) {
  const person = new Drawing();
  if (riding) {
    wheel(person, 0, 0, true);
    wheel(person, 1, 0, true);
    person.line(0.89, [-0.62, 0.31, 0], [-0.18, 0.88, 0], [0.02, 0.35, 0], [-0.62, 0.31, 0]);
    person.line(0.94, [-0.18, 0.82, 0], [0.46, 0.85, 0], [0.02, 0.35, 0]);
    person.line(0.8, [0.62, 0.31, 0], [0.43, 1.07, 0], [0.49, 1.07, 0]);
    person.line(0.8, [-0.28, 0.91, 0], [-0.08, 0.91, 0]);
  }
  function limb(index: number, weight: number, light: number, radius: number, width: number) {
    person.bone = index;
    person.add(weight, light, (u, v) => {
      const taper = index === 3 ? Math.sqrt(4 * u * (1 - u)) : 0.84 + 0.16 * Math.sin(u * Math.PI);
      return [u, radius * taper * Math.cos(tau * v), width * taper * Math.sin(tau * v)];
    });
  }
  limb(2, 8, 0.67, 0.13, 0.195);
  limb(3, 3.2, 0.85, riding ? 0.15 : 0.116, 0.105);
  for (const i of [4, 9]) {
    limb(i, 2.6, 0.48, 0.089, 0.079);
    limb(i + 1, 2.2, 0.44, 0.063, 0.06);
    limb(i + 2, 1.3, 0.86, 0.047, 0.05);
    limb(i + 3, 1.6, 0.71, 0.06, 0.058);
    limb(i + 4, 1.3, 0.76, 0.045, 0.045);
  }
  return person.points(count, random);
}

type Bone = { x: number; y: number; z: number; dx: number; dy: number; cos: number; sin: number };

export type Placement = {
  kind: RoadUser;
  direction: Approach;
  distance: number;
  x: number;
  z: number;
  dx: number;
  dz: number;
  bones: Bone[];
  depth: number;
};

export function maskPerson(
  ctx: CanvasRenderingContext2D,
  placement: Placement,
  camera: StreetCamera,
  focal: number,
  centerX: number,
  centerY: number,
) {
  const { x, z, dx, dz, bones, depth } = placement;
  const p = { targetX: 0, targetY: 0, depth: 0 };
  function vertex(u: number, h: number, v: number) {
    projectStreet(camera, focal, x + u * dx - v * dz, h, z + u * dz + v * dx, p);
    ctx.lineTo(centerX + p.targetX, centerY + p.targetY);
  }
  ctx.lineCap = "round";
  ctx.strokeStyle = "#020508";
  for (let i = 2; i < bones.length; i++) {
    const b = bones[i];
    ctx.beginPath();
    vertex(b.x, b.y, b.z);
    vertex(b.x + b.dx, b.y + b.dy, b.z);
    ctx.lineWidth = ((i === 2 ? 0.27 : i === 3 ? 0.19 : 0.105) * focal) / depth;
    ctx.stroke();
  }
  ctx.lineCap = "butt";
}

export function pose(kind: RoadUser, distance: number): Bone[] {
  const riding = kind === "骑行者";
  const bones: Bone[] = [];
  if (kind !== "行人") {
    const y = riding ? 0.31 : wheelRadius;
    const axle = riding ? 0.62 : dimensions[kind][0] * 0.31;
    const cos = Math.cos(distance / y),
      sin = -Math.sin(distance / y);
    for (const x of [-axle, axle]) bones.push({ x, y, z: 0, cos, sin, dx: cos, dy: sin });
    if (!riding) return bones;
  }
  function segment(index: number, x: number, y: number, z: number, tx: number, ty: number) {
    const dx = tx - x,
      dy = ty - y;
    const length = Math.hypot(dx, dy);
    bones[index] = { x, y, z, dx, dy, cos: dx / length, sin: dy / length };
  }
  const cycle = distance / (riding ? 4.5 : stride);
  const bob = (riding ? 0.009 : 0.028) * Math.cos(2 * tau * cycle);
  const hipX = riding ? -0.17 : 0;
  const hipY = riding ? 0.98 : 0.895 + bob;
  const sx = riding ? 0.18 : 0.045 + 0.012 * Math.sin(2 * tau * cycle),
    sy = hipY + (riding ? 0.4 + bob : 0.56);
  segment(2, hipX, hipY - 0.04, 0, sx, sy + 0.04);
  segment(3, sx + (riding ? 0.105 : 0), sy + 0.055, 0, sx + (riding ? 0.18 : 0.025), sy + 0.335);
  for (const side of [-1, 1]) {
    const i = side < 0 ? 4 : 9;
    const t = cycle + side * 0.25 - Math.floor(cycle + side * 0.25);
    const a = tau * t;
    const swing = Math.max(0, 2 * t - 1);
    const ankleX = riding
      ? pedalRadius * Math.cos(a)
      : stride * (0.25 - t + swing * swing * (3 - 2 * swing));
    const ankleY = riding
      ? 0.41 - pedalRadius * Math.sin(a)
      : 0.083 + 0.165 * Math.sin(Math.PI * swing) ** 2;
    const dx = ankleX - hipX,
      dy = ankleY - hipY;
    const bend = Math.sqrt(Math.max(0, 0.46 ** 2 / (dx * dx + dy * dy) - 0.25));
    const kneeX = hipX + dx / 2 - dy * bend,
      kneeY = hipY + dy / 2 + dx * bend;
    segment(i, hipX + (riding ? 0 : 0.034 * Math.cos(a)), hipY, side * 0.1, kneeX, kneeY);
    segment(i + 1, kneeX, kneeY, side * 0.1, ankleX, ankleY);
    const toeLift = riding ? 0 : -0.068 * Math.sin(2 * Math.PI * swing) * Math.sin(Math.PI * swing);
    segment(i + 2, ankleX - 0.07, ankleY, side * 0.1, ankleX + 0.17, ankleY - 0.033 + toeLift);
    const arm = riding ? 0 : -Math.cos(a);
    const shoulder = sx + arm * 0.044;
    const elbow = shoulder + (riding ? 0.08 : arm * 0.13 - 0.035);
    segment(i + 3, shoulder, sy, side * 0.195, elbow, sy - 0.26);
    segment(
      i + 4,
      elbow,
      sy - 0.26,
      side * 0.195,
      riding ? 0.48 : elbow + arm * 0.15 + 0.1,
      riding ? 1.07 : sy - 0.5 + 0.075 * arm,
    );
  }
  return bones;
}
