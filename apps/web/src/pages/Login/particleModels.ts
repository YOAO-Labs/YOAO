import { makeCar } from "./particleCar";
import { makeCity } from "./particleCity";
import { makeLandscape } from "./particleLandscape";
import type { XY } from "./particleMotion";

export type Point = {
  x: number;
  y: number;
  z: number;
  light: number;
  normal?: [number, number, number];
  wing?: "fore" | "hind";
};
export const scenes = [
  { name: "跑车", dimension: "3D", annotation: "box" },
  { name: "鱼群", dimension: "2D", annotation: "box" },
  { name: "蝴蝶", dimension: "2D", annotation: "box" },
  { name: "水母群", dimension: "3D", annotation: "box" },
  { name: "山景", dimension: "2D", annotation: "segment" },
  { name: "街区", dimension: "3D", annotation: "segment" },
] as const;
export type Scene = (typeof scenes)[number];
export type Subject = {
  points: Point[];
  x: number;
  y: number;
  size: number;
  label: string;
  tailLength?: number;
  color?: string;
  outline?: XY[];
};
const tau = Math.PI * 2;

function makeFish(count: number, random: () => number, species: string): Point[] {
  const points: Point[] = [];
  const angel = species === "神仙鱼",
    sail = species === "旗鱼",
    veil = species === "长尾金鱼";
  const height = angel ? 0.272 : veil ? 0.188 : sail ? 0.086 : 0.117;
  const width = angel ? 0.086 : veil ? 0.151 : sail ? 0.071 : 0.092;
  const tail = angel ? -0.235 : veil ? -0.194 : -0.342;
  const nose = sail ? 0.314 : angel ? 0.384 : veil ? 0.413 : 0.48;
  const eye = nose - (sail ? 0.071 : 0.093);
  function profile(t: number) {
    return Math.sin(Math.PI * t ** (angel ? 1.07 : 1.32)) ** 0.68;
  }

  for (let i = 0; i < count; i++) {
    const share = i / count;
    const side = i % 2 ? 1 : -1;
    const s = random(),
      t = Math.sqrt(random());
    const ray = 0.245 + 0.38 * Math.cos(s * 29) ** 8 + 0.14 * random();
    if (share < (veil ? 0.245 : 0.13)) {
      const span = veil ? 0.295 : angel ? 0.17 : sail ? 0.195 : 0.144;
      const fork = veil ? 0.244 + 0.191 * s + 0.039 * Math.sin(s * 9) : 0.078 + 0.12 * s ** 1.9;
      const x = tail + 0.028 - t * fork;
      const y = side * (s * span * t + 0.019 * (1 - t));
      const z = (veil ? 0.095 : 0.022) * t * Math.sin(4 * s + side * t * s * 1.7);
      points.push({ x, y, z, light: ray + 0.1 * t });
    } else if (share < (veil ? 0.307 : angel ? 0.332 : 0.245)) {
      const upper = angel ? side === 1 : i % 4 !== 0;
      const crest = angel ? 0.326 : sail && upper ? 0.174 : height * (upper ? 0.76 : 0.36);
      const root = upper ? 0.212 : 0.044;
      const base = root + (tail * 0.91 - root) * s;
      const arch = profile((base - tail) / (nose - tail));
      const x = base - (angel ? 0.246 : 0.097) * t * (1 - s);
      const y =
        (upper ? -1 : 1) *
        (height * arch * 0.9 + crest * t * (0.12 + 0.88 * Math.sin(Math.PI * s ** 0.74) ** 0.9));
      points.push({ x, y, z: 0.021 * t * Math.sin(7 * s), light: ray });
    } else if (share < (veil ? 0.388 : angel ? 0.398 : 0.31)) {
      const x = nose - 0.184 - t * (0.147 + 0.094 * s);
      const y = height * (0.042 + t * (0.87 * s + 0.15));
      const z = side * (width * 0.93 + t * (0.086 - 0.047 * s));
      points.push({ x, y, z, light: ray * 0.82 });
    } else if (sail && share < 0.343) {
      points.push({
        x: nose - 0.037 + 0.287 * s,
        y: -0.034 * s + 0.021 * (t - 0.6) * (1 - s),
        z: 0.013 * side * (1 - s),
        light: 0.62,
      });
    } else {
      const iris = share > 0.979;
      const a = random() * tau;
      const x = iris ? eye + 0.019 * Math.cos(a) : tail + (nose - tail) * s;
      const f = (x - tail) / (nose - tail);
      const r = profile(f);
      const h = 0.014 + height * r;
      const w = 0.009 + width * r;
      const y = iris ? -0.034 + 0.019 * Math.sin(a) : h * Math.sin(a);
      const z = iris
        ? side * (w * Math.sqrt(Math.max(0, 1 - (y / h) ** 2)) + 0.006)
        : w * Math.cos(a);
      const lateral = Math.abs(y / h + 0.15 - 0.1 * Math.sin(f * 6));
      let light = 0.424 + 0.183 * random() + 0.213 * Math.max(0, 1 - 5 * lateral);
      if (angel && Math.cos(30 * x + 2 * y) > 0.28) light *= 0.32;
      if (veil && Math.sin(20 * x + 3 * Math.cos(16 * y)) > 0.42) light *= 0.66;
      if (Math.abs(x - eye + 0.083 + 1.65 * y * y) < 0.009) light *= 0.12;
      if (Math.hypot(x - eye, y + 0.034) < 0.035) light = 0;
      if (iris) light = 0.99;
      const slope =
        (profile(Math.min(1, f + 0.006)) - profile(Math.max(0, f - 0.006))) /
        (0.012 * (nose - tail));
      const nx = -slope * width,
        ny = (y / h) * (w / h),
        nz = z / w;
      const length = Math.hypot(nx, ny, nz);
      points.push({ x, y, z, light, normal: [nx / length, ny / length, nz / length] });
    }
  }
  return points;
}

const forewing = [
  [0.024, -0.22],
  [0.54, -0.79],
  [1.21, -1.223],
  [1.792, -1.473],
  [2.24, -1.59],
  [2.395, -1.602],
  [2.301, -1.421],
  [2.283, -1.292],
  [2.18, -1.15],
  [2.153, -1.02],
  [2.042, -0.844],
  [2.003, -0.741],
  [1.871, -0.544],
  [1.82, -0.416],
  [1.682, -0.264],
  [1.624, -0.154],
  [1.456, -0.058],
  [1.352, 0.026],
  [1.165, 0.07],
  [0.69, 0.087],
  [0.1, 0.068],
];
const hindwing = [
  [0.046, -0.007],
  [0.85, -0.034],
  [1.486, -0.114],
  [1.602, 0.11],
  [1.51, 0.249],
  [1.546, 0.418],
  [1.402, 0.515],
  [1.398, 0.717],
  [1.22, 0.778],
  [1.159, 0.966],
  [1.046, 1.026],
  [1.112, 1.235],
  [1.335, 1.75],
  [1.249, 1.789],
  [0.994, 1.45],
  [0.836, 1.19],
  [0.724, 1.321],
  [0.608, 1.225],
  [0.445, 1.257],
  [0.352, 1.094],
  [0.228, 1.018],
  [0.115, 0.688],
  [0.045, 0.212],
];

function butterfly(count: number, random: () => number) {
  const points: Point[] = [];
  for (let i = 0; i < count; i += 2) {
    const t = random();
    let x: number, y: number, light: number;
    let wing: Point["wing"];
    if (i < count * 0.051) {
      const antenna = t < 0.33;
      x = antenna
        ? 0.412 * (1 - t / 0.33) ** 1.56
        : random() * (0.049 + 0.036 * Math.sin(8 * (t - 0.33)) ** 2) * (1.12 - t * 0.55);
      y = antenna ? -1.031 + 1.92 * t : -0.394 + 1.78 * (t - 0.33);
      light = antenna ? 0.78 : 0.34 + 0.49 * Math.cos(y * 25) ** 4;
    } else {
      const front = i < count * 0.61;
      wing = front ? "fore" : "hind";
      const margin = front ? forewing : hindwing;
      const n = t * (margin.length - 1),
        j = Math.floor(n),
        u = n - j;
      const [ax, ay] = margin[j],
        [bx, by] = margin[j + 1];
      const r = random() < 0.061 ? 0.997 : Math.sqrt(random());
      const root = front ? -0.121 : 0.065;
      x = 0.041 + r * (ax + u * (bx - ax) - 0.041);
      y = root + r * (ay + u * (by - ay) - root);
      const angle = Math.atan2(y - root, x);
      const vein = Math.abs(Math.sin((front ? angle * 15 : angle * 11) + 0.65 * r));
      const rim = r > 0.764;
      const spot = ((r - 0.88) / 0.047) ** 2 + (vein / 0.71) ** 2 < 1;
      const band = Math.abs(r - 0.639 - 0.025 * Math.sin(angle * 8)) < 0.07;
      const eye = Math.hypot((x - 0.59) / 0.132, (y - 0.995) / 0.102);
      light = (rim ? 0.1 : 0.21) + 0.23 * random();
      if (!rim && vein > 0.19) light += (front ? 0.21 : 0.28) + 0.11 * Math.cos(angle * 41) ** 4;
      if (vein < 0.17 || r < 0.303) light *= 0.24;
      if ((band && vein > 0.28) || spot || r > 0.979) light = 0.93;
      if (Math.abs(y) < 0.11 && x > 0.15) light *= 0.49;
      if (!front && eye < 1.07) light = eye > 0.69 ? 1 : 0.036;
    }
    points.push({ x, y, z: 0, light, wing });
    if (i + 1 < count) points.push({ x: -x, y, z: 0, light, wing });
  }
  return points;
}

function jellyfish(count: number, random: () => number, species: string): Point[] {
  const points: Point[] = [];
  const moon = species === "海月水母";
  const mane = species === "狮鬃水母";
  const width = moon ? 0.71 : mane ? 0.625 : 0.413;
  const height = moon ? 0.327 : mane ? 0.511 : 0.628;
  const ribs = moon ? 16 : mane ? 24 : 12;
  const tentacles = moon ? 42 : mane ? 32 : 11;
  for (let i = 0; i < count; i++) {
    const t = random();
    const sample = i / count;
    let a = random() * tau;
    if (sample < 0.445) {
      const rim = sample > 0.345;
      const canal = sample < 0.093;
      if (canal) a = (((i % ribs) + 0.095 * Math.sin(5 * t) + 0.021 * random()) * tau) / ribs;
      const latitude = rim ? 0.92 + 0.12 * t : 1 - Math.cos(t * 1.56);
      const fold = Math.cos(a * ribs);
      const r =
        width * Math.sqrt(latitude * (2 - latitude)) * (1 + (0.023 * fold - 0.035) * latitude ** 4);
      const y = height * (latitude - 1) + latitude ** 4 * (0.026 * fold + 0.013 * Math.sin(a * 7));
      const light = rim
        ? 0.63 + 0.24 * random()
        : canal
          ? 0.421 + 0.19 * random()
          : 0.083 + 0.245 * random() + 0.18 * (1 - latitude) ** 3;
      points.push({ x: r * Math.cos(a), y, z: r * Math.sin(a), light });
    } else if (sample < 0.545) {
      const lobe = ((i % 4) * Math.PI) / 2;
      const loop = t * 5.26 - 2.63;
      const radial = width * (0.309 + 0.17 * Math.cos(loop));
      const lateral = width * (0.174 * Math.sin(loop) + 0.05 * (random() - 0.5));
      points.push({
        x: Math.cos(lobe) * radial - Math.sin(lobe) * lateral,
        z: Math.sin(lobe) * radial + Math.cos(lobe) * lateral,
        y: -height * (0.41 + 0.16 * Math.sin(loop * 0.7)) + 0.02 * random(),
        light: 0.32 + 0.27 * random(),
      });
    } else if (sample < 0.758) {
      const arm = i % 4;
      const fold = 0.5 + 0.5 * Math.cos(46 * t + arm);
      const edge = random() - 0.5;
      a = (arm * Math.PI) / 2 + 1.43 * t + 0.52 * Math.sin(t * 9 + arm) + edge * 1.58;
      const r =
        width * (0.136 + 0.18 * t + edge * (0.16 + 0.24 * fold) + 0.067 * Math.cos(21 * t + arm));
      const y = t * (moon ? 0.48 : mane ? 1.02 : 0.84) * (0.76 + 0.08 * arm);
      points.push({
        x: r * Math.cos(a),
        y,
        z: r * Math.sin(a),
        light: 0.24 + 0.28 * fold + 0.28 * Math.abs(edge) - 0.14 * t,
      });
    } else {
      const strand = i % tentacles;
      a = (strand * tau) / tentacles;
      const length = (moon ? 0.35 : mane ? 1.94 : 1.64) * (0.53 + 0.47 * Math.cos(a * 5.5) ** 2);
      const r = width * (0.944 - 0.51 * t + 0.062 * Math.sin(10 * t + 4 * a));
      const y = length * t;
      const curl = 0.037 * Math.sin(t * 19 + 3 * a) * Math.sin(Math.PI * t);
      points.push({
        x: r * Math.cos(a) + curl,
        y,
        z: r * Math.sin(a) - curl,
        light: 0.15 + (1 - 0.71 * t) * (0.27 + 0.32 * Math.cos(3 * a) ** 2),
      });
    }
  }
  return points;
}

type Pose = [x: number, y: number, size: number, species: string];
const shoal: Pose[] = [
  [-2.36, 0.52, 0.36, "银鲹"],
  [-2.05, 0.14, 0.69, "银鲹"],
  [-1.61, -0.21, 0.48, "银鲹"],
  [-2.29, -0.45, 0.42, "银鲹"],
  [-1.74, -0.79, 0.81, "神仙鱼"],
  [-1.32, -1.28, 0.46, "银鲹"],
  [-0.76, -0.93, 0.61, "银鲹"],
  [-0.22, -1.37, 0.45, "银鲹"],
  [0.41, -0.99, 1.25, "旗鱼"],
  [1.18, -1.41, 0.41, "银鲹"],
  [1.83, -1.12, 0.78, "银鲹"],
  [2.36, -0.69, 0.41, "银鲹"],
  [-0.49, -0.12, 1.61, "长尾金鱼"],
  [0.65, -0.29, 0.47, "银鲹"],
  [1.52, -0.18, 1.03, "神仙鱼"],
  [2.31, 0.145, 0.61, "银鲹"],
  [-1.7, 0.67, 0.68, "神仙鱼"],
  [-0.96, 0.62, 0.34, "银鲹"],
  [0.12, 0.63, 1.19, "旗鱼"],
  [0.96, 0.48, 0.37, "银鲹"],
  [1.65, 0.88, 0.86, "长尾金鱼"],
  [-1.1, 1.34, 0.59, "银鲹"],
  [-0.37, 1.14, 0.36, "银鲹"],
  [0.442, 1.34, 0.82, "银鲹"],
  [1.03, 1.06, 0.32, "银鲹"],
];
const bells: Pose[] = [
  [-2.06, -0.46, 0.68, "灯塔水母"],
  [-0.25, -1.27, 0.39, "海月水母"],
  [-1.58, 0.94, 0.77, "海月水母"],
  [-0.45, -0.49, 1.32, "狮鬃水母"],
  [2.07, -1.22, 0.33, "灯塔水母"],
  [0.55, 0.47, 0.48, "灯塔水母"],
  [1.36, -0.54, 0.95, "海月水母"],
  [1.96, 0.56, 0.575, "狮鬃水母"],
  [-2.31, -1.24, 0.32, "灯塔水母"],
  [-1.98, 1.22, 0.45, "狮鬃水母"],
  [0.11, -0.46, 0.52, "海月水母"],
  [2.17, 1.29, 0.415, "海月水母"],
  [-2.13, 0.29, 0.38, "灯塔水母"],
  [-0.36, 1.26, 0.58, "狮鬃水母"],
  [2.21, -0.43, 0.43, "灯塔水母"],
];

export function buildScenes(random = Math.random): Subject[][] {
  const car = makeCar(random);
  const count = car.length;
  function group(poses: Pose[], make: typeof makeFish) {
    const total = poses.reduce((sum, [, , size]) => sum + size * size, 0);
    let remaining = count;
    return poses.map(([x, y, size, species], index) => {
      const n = index === poses.length - 1 ? remaining : Math.round((count * size * size) / total);
      remaining -= n;
      const points = make(n, random, species);
      const tailLength =
        make === jellyfish ? points.reduce((max, p) => Math.max(max, p.y), 0) : undefined;
      return { x, y, size, label: species + " " + (index + 1), points, tailLength };
    });
  }
  return [
    [{ x: 0, y: 0, size: 1, label: "Aventador · 3D", points: car }],
    group(shoal, makeFish),
    [{ x: 0, y: -0.123, size: 0.929, label: "凤蝶 · 2D", points: butterfly(count, random) }],
    group(bells, jellyfish),
    makeLandscape(count, random),
    makeCity(count, random),
  ];
}
