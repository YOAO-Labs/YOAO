import type { Point, Subject } from "./particleModels";

export const azimuth = 0.62,
  elevation = 0.45;
const ground = 0.55,
  half = 2.02;
const buildings = [
  ["北岸大厦", -1.43, -1.26, 0.62, 0.66, 1.34, 6],
  ["天际中心", -0.52, -0.83, 0.65, 0.64, 1.75, 8],
  ["东港大厦", 0.59, -1.24, 0.67, 0.71, 1.56, 6],
  ["观景塔", 1.38, -1.03, 0.52, 0.55, 1.16, 5],
  ["汇景广场", -1.42, -0.29, 0.61, 0.52, 0.96, 5],
  ["图书馆", -0.57, -0.12, 0.51, 0.46, 0.52, 4],
  ["创新中心", 0.64, -0.18, 0.63, 0.54, 1.03, 7],
  ["艺术中心", 1.42, -0.17, 0.49, 0.48, 0.62, 4],
  ["滨河公寓", -1.3, 0.97, 0.71, 0.64, 0.69, 5],
  ["绿洲酒店", -0.59, 1.44, 0.48, 0.53, 0.51, 4],
  ["展览馆", 0.6, 1.0, 0.63, 0.61, 0.47, 5],
  ["南岸大厦", 1.42, 1.26, 0.61, 0.66, 0.83, 6],
] as const;
const fraction = (n: number) => n - Math.floor(n);
const edge = (n: number) => Math.abs(n - Math.round(n));

export function makeCity(count: number, random: () => number): Subject[] {
  const base: Subject = { points: [], x: 0, y: 0, size: 1, label: "街道", color: "#bad1df" };
  const subjects = [base];
  const glass = ["#c1dcee", "#f6dcb3", "#a6dcdb", "#d2cced"];
  const solids: {
    left: number;
    right: number;
    top: number;
    bottom: number;
    back: number;
    front: number;
  }[] = [];
  const patches: {
    end: number;
    samples: number;
    subject: Subject;
    sample: (u: number, v: number) => Point;
  }[] = [];
  let weight = 0;
  function patch(subject: Subject, area: number, sample: (u: number, v: number) => Point) {
    weight += area;
    patches.push({ end: weight, samples: 0, subject, sample });
  }
  patch(base, 11, (u, v) => {
    const x = (2 * u - 1) * half,
      z = (2 * v - 1) * half;
    const dx = Math.abs(x - 0.08),
      dz = Math.abs(z - 0.42);
    const road = Math.min(dx, dz);
    const crossing =
      (dx < 0.13 && dz > 0.16 && dz < 0.255 && fraction(x / 0.033) < 0.5) ||
      (dz < 0.13 && dx > 0.16 && dx < 0.255 && fraction(z / 0.033) < 0.5);
    const lane =
      (dx < 0.01 && dz > 0.27 && fraction(z / 0.23) < 0.45) ||
      (dz < 0.01 && dx > 0.27 && fraction(x / 0.23) < 0.45);
    const rim = Math.max(Math.abs(x), Math.abs(z)) > half - 0.026;
    const light =
      crossing || rim
        ? 0.93
        : lane || Math.abs(road - 0.16) < 0.01
          ? 0.7
          : road < 0.15
            ? 0.07
            : 0.24;
    return { x, y: ground, z, light: light + 0.065 * random(), normal: [0, -1, 0] };
  });
  for (const side of [
    { axis: "z" as const, sign: 1, normal: [0, 0, 1] as [number, number, number] },
    { axis: "z" as const, sign: -1, normal: [0, 0, -1] as [number, number, number] },
    { axis: "x" as const, sign: 1, normal: [1, 0, 0] as [number, number, number] },
    { axis: "x" as const, sign: -1, normal: [-1, 0, 0] as [number, number, number] },
  ]) {
    patch(base, 0.72, (u, v) => ({
      x: side.axis === "z" ? (2 * u - 1) * half : side.sign * half,
      y: ground + 0.107 * v,
      z: side.axis === "z" ? side.sign * half : (2 * u - 1) * half,
      light: 0.2 + 0.34 * (1 - v),
      normal: side.normal,
    }));
  }

  function box(
    subject: Subject,
    x: number,
    z: number,
    w: number,
    d: number,
    bottom: number,
    h: number,
    columns: number,
  ) {
    const left = x - w / 2,
      back = z - d / 2,
      top = bottom - h;
    solids.push({ left, right: left + w, top, bottom, back, front: back + d });
    const floors = Math.max(1, Math.round(h / 0.09));
    patch(subject, w * d * 1.4, (u, v) => ({
      x: left + w * u,
      y: top,
      z: back + d * v,
      light: (Math.min(edge(u), edge(v)) < 0.044 ? 0.88 : 0.48) + 0.15 * random(),
      normal: [0, -1, 0],
    }));
    const faces: Array<{
      area: number;
      seed: number;
      normal: [number, number, number];
      pos: (u: number, v: number) => [number, number, number];
    }> = [
      {
        area: w * h,
        seed: 0,
        normal: [0, 0, 1],
        pos: (u, v) => [left + w * u, top + h * v, back + d],
      },
      {
        area: w * h,
        seed: 3,
        normal: [0, 0, -1],
        pos: (u, v) => [left + w * (1 - u), top + h * v, back],
      },
      {
        area: d * h,
        seed: 5,
        normal: [1, 0, 0],
        pos: (u, v) => [left + w, top + h * v, back + d * (1 - u)],
      },
      {
        area: d * h,
        seed: 7,
        normal: [-1, 0, 0],
        pos: (u, v) => [left, top + h * v, back + d * u],
      },
    ];
    for (const face of faces) {
      patch(subject, face.area, (u, v) => {
        const column = u * columns,
          floor = v * floors;
        const windowFrame = edge(column) < 0.082 || edge(floor) < 0.093;
        const lit =
          (Math.floor(column) * 17 + Math.floor(floor) * 13 + columns + face.seed * 7) % 11 < 3;
        const light = windowFrame ? 0.78 : 0.16 + (lit ? 0.34 : 0);
        const [px, py, pz] = face.pos(u, v);
        return {
          x: px,
          y: py,
          z: pz,
          light: light + 0.12 * random(),
          normal: face.normal,
        };
      });
    }
  }
  for (const [label, x, z, w, d, h, columns] of buildings) {
    const subject: Subject = {
      points: [],
      x: 0,
      y: 0,
      size: 1,
      label,
      color: glass[(subjects.length - 1) % glass.length],
    };
    subjects.push(subject);
    box(subject, x, z, w, d, ground, 0.095, columns);
    box(subject, x, z, 0.89 * w, 0.89 * d, ground - 0.095, h - 0.095, columns);
    const top = ground - h;
    if (columns === 8) {
      box(subject, x, z, w * 0.61, d * 0.62, top, 0.15, 4);
      box(subject, x, z, w * 0.36, d * 0.37, top - 0.15, 0.08, 2);
      box(subject, x, z, 0.035, 0.035, top - 0.23, 0.15, 1);
    } else
      box(
        subject,
        x - 0.13 * w,
        z - 0.12 * d,
        w * 0.34,
        d * 0.32,
        top,
        columns > 5 ? 0.12 : 0.055,
        2,
      );
  }

  const start = random(),
    startU = random(),
    startV = random();
  const eps = 1e-4;
  for (let i = 0, accepted = 0; accepted < count; i++) {
    const target = fraction(start + i * 0.8191725134) * weight;
    const patch = patches.find(({ end }) => target < end)!;
    const j = patch.samples++;
    const point = patch.sample(
      fraction(startU + j * 0.754877666),
      fraction(startV + j * 0.569840291),
    );
    const { x, y, z } = point;
    const inside = solids.some(
      ({ left, right, top, bottom, back, front }) =>
        x > left + eps &&
        x < right - eps &&
        y > top + eps &&
        y < bottom + eps &&
        z > back + eps &&
        z < front - eps,
    );
    if (inside) continue;
    patch.subject.points.push(point);
    accepted++;
  }
  return subjects;
}
