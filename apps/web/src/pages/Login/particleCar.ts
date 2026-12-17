import type { Point } from "./particleModels";

const tau = Math.PI * 2;
type Vertex = [longitudinal: number, height: number, lateral: number];

export function makeCar(random: () => number): Point[] {
  const points: Point[] = [];
  function dot(x: number, height: number, z: number, light: number) {
    points.push({ x, y: 0.61 - height, z, light: light * (0.64 + random() * 0.5) });
  }

  function seam(light: number, vertices: Vertex[]) {
    for (let i = 1; i < vertices.length; i++) {
      const [x, h, z] = vertices[i - 1];
      const [dx, dh, dz] = vertices[i].map((value, k) => value - vertices[i - 1][k]);
      const steps = Math.ceil(Math.hypot(dx, dh, dz) * 70);
      for (let j = 0; j < steps; j++) {
        const t = j / steps;
        dot(x + dx * t, h + dh * t, z + dz * t, light);
      }
    }
  }

  const sections = [
    [-2.34, 0.88, 0.83, 0.63, 0.84],
    [-2.12, 0.96, 0.88, 0.65, 0.87],
    [-1.5, 1.02, 0.91, 0.61, 0.94],
    [-1.04, 0.99, 0.856, 0.565, 1.058],
    [-0.65, 0.94, 0.83, 0.56, 1.116],
    [-0.22, 0.92, 0.804, 0.565, 1.123],
    [0.13, 0.915, 0.79, 0.597, 1.093],
    [0.95, 0.96, 0.76, 0.742, 0.76],
    [1.29, 0.985, 0.78, 0.65, 0.701],
    [1.65, 0.97, 0.7, 0.56, 0.651],
    [2.04, 0.941, 0.535, 0.427, 0.568],
    [2.38, 0.88, 0.441, 0.36, 0.477],
  ];
  const axles = [-1.47, 1.24];
  const nose = (z: number) => 2.38 - 0.29 * Math.abs(z) ** 2;
  for (let i = 0; i <= 236; i++) {
    const x = -2.34 + 0.02 * i;
    const k = sections.findIndex(([end], j) => j > 0 && x <= end + 0.0001);
    const a = sections[k - 1],
      b = sections[k];
    const t = (x - a[0]) / (b[0] - a[0]);
    const [, w, ridge, rail, roof] = a.map((v, j) => v + t * (b[j] - v));
    const dist = Math.min(Math.abs(x - axles[0]), Math.abs(x - axles[1]));
    const arch = dist < 0.392 ? 0.365 + Math.sqrt(0.392 ** 2 - dist ** 2) : 0.117;
    for (let j = -43; j <= 43; j++) {
      const z = (w * j) / 43,
        u = Math.abs(z);
      if (x > nose(u)) continue;
      const side = Math.max(0, (u - rail) / (w - rail));
      let h = roof + (ridge - roof) * side + 0.022 * Math.max(0, 1 - (u / rail) ** 2);
      let light = 0.46 + 0.24 * side;
      if (x > 0.12 && x < 0.98 && u < rail - 0.018 && x < 0.98 - u * u * 0.16) {
        light = 0.095 + 0.17 * Math.cos(6 * z - 2 * x) ** 8;
      } else if (x < -0.76 && x > -2.09 && u < rail * 0.86) {
        light = i % 10 === 0 ? 0.82 : 0.125;
        h -= 0.038;
      } else if (
        side > 0.032 &&
        side < 0.77 &&
        x > -1.32 &&
        x < 0.855 &&
        u < w - 0.082 &&
        Math.abs(x + 0.615) > 0.032
      ) {
        if (random() < 0.6) continue;
        light = 0.125;
      }
      if (x > 1.48 && x < 2.16 && u > 0.66 - 0.155 * (x - 1.48) && u < 0.685 + 0.39 * (2.16 - x))
        continue;
      if (x > 0.94 && Math.abs(u - rail) < 0.015) light = 0.9;
      if (j % 3 && i % 4 && random() < 0.64) continue;
      dot(x, h, z, light);
    }

    if (arch >= ridge) continue;
    for (let j = 0; j < 32; j++) {
      const v = j / 31;
      if (j !== 0 && j !== 31 && random() < 0.37) continue;
      const h = ridge * (1 - v) + arch * v;
      if (x < -0.34 - 0.53 * (h - 0.24) && x > -0.7 - 0.62 * (h - 0.24) && h > 0.24 && h < 0.75)
        continue;
      if (x > nose(w)) continue;
      const fold = Math.max(0, 1 - Math.abs(h - (0.23 + 0.175 * (x + 0.63))) * 9);
      const z = w - 0.044 * Math.sin(v * Math.PI) - 0.035 * fold;
      dot(x, h, z, j === 0 ? 0.86 : 0.24 + 0.3 * (1 - v) ** 7 + 0.25 * fold + 0.28 * v ** 7);
    }
  }

  for (const s of [-1, 1]) {
    if (s === 1)
      seam(
        0.9,
        sections.slice(0, -1).map(([x, w, h]) => [x, h, s * w]),
      );
    seam(
      0.8,
      sections.slice(2, 8).map(([x, , , rail, h]) => [x, h, s * rail]),
    );
    seam(0.86, [
      [0.95, 0.76, s * 0.74],
      [1.68, 0.648, s * 0.55],
      [2.09, 0.56, s * 0.405],
      [2.18, 0.533, s * 0.243],
      [2.19, 0.538, 0],
    ]);
    seam(0.7, [
      [0.12, 1.09, s * 0.596],
      [0.12, 1.12, 0],
    ]);
    seam(0.65, [
      [0.96, 0.76, s * 0.69],
      [1.025, 0.77, 0],
    ]);
    if (s === 1) {
      seam(0.7, [
        [-1.095, 0.14, s * 0.99],
        [-0.38, 0.15, s * 0.94],
        [0.84, 0.14, s * 0.956],
      ]);
      seam(0.69, [
        [0.7, 0.78, s * 0.95],
        [0.735, 0.27, s * 0.898],
        [-0.335, 0.245, s * 0.9],
        [-0.64, 0.76, s * 0.956],
        [-1.014, 0.735, s * 1.002],
        [-0.7, 0.223, s * 0.943],
        [-0.38, 0.15, s * 0.94],
      ]);
      seam(0.78, [
        [-1.28, 0.897, s * 0.931],
        [-0.53, 0.817, s * 0.86],
        [0.77, 0.79, s * 0.901],
      ]);
    }
    seam(0.77, [
      [0.694, 0.799, s * 0.87],
      [0.602, 0.892, s * 1.08],
      [0.45, 0.892, s * 1.115],
      [0.46, 0.85, s * 1.123],
      [0.649, 0.855, s * 1.07],
      [0.602, 0.892, s * 1.08],
    ]);
    if (s === 1)
      seam(0.78, [
        [-2.3, 0.746, s * 0.94],
        [-2.035, 0.758, s * 0.982],
      ]);
    seam(0.62, [
      [1.48, 0.748, s * 0.93],
      [2.077, 0.535, s * 0.825],
      [2.173, 0.493, s * 0.604],
      [2.04, 0.596, s * 0.56],
      [1.48, 0.748, s * 0.93],
    ]);
    for (let j = 0; j < 3; j++) {
      const h = 0.009 * j;
      const joint: Vertex = [1.921, 0.626 + h, s * 0.735];
      seam(1.16, [[1.647, 0.703 + h, s * 0.867], joint, [2.076, 0.544 + h, s * 0.667]]);
      seam(1.16, [joint, [1.922, 0.63 + h, s * 0.604]]);
    }
    seam(0.84, [
      [2.38, 0.121, 0],
      [2.359, 0.116, s * 0.352],
      [2.229, 0.123, s * 0.82],
      [2.084, 0.137, s * 0.943],
    ]);
    seam(0.79, [
      [2.35, 0.405, s * 0.285],
      [2.262, 0.388, s * 0.678],
      [2.15, 0.2, s * 0.862],
      [2.23, 0.188, s * 0.457],
      [2.35, 0.405, s * 0.285],
    ]);
    seam(0.56, [
      [2.362, 0.153, s * 0.367],
      [2.333, 0.392, s * 0.305],
      [2.36, 0.414, 0],
    ]);
  }
  for (let i = -53; i <= 53; i++) {
    const z = i * 0.017,
      u = Math.abs(z);
    for (let j = 0; j <= 23; j++) {
      const h = 0.113 + j * 0.016;
      if (h > 0.475 + 0.038 * u) continue;
      const grille = h < 0.4 && h > 0.145 && u < 0.4 - 0.23 * (h - 0.14);
      const intake =
        u > 0.447 - (h - 0.19) * 0.78 && u < 0.865 - (h - 0.19) * 0.9 && h > 0.19 && h < 0.39;
      if (grille || intake) {
        if (j % 3 === 0) dot(nose(z) - 0.105, h, z, 0.07);
        continue;
      }
      dot(
        nose(z) - 0.038 * Math.sin((j / 23) * Math.PI),
        h,
        z,
        j === 0 ? 0.86 : 0.33 + 0.22 * (j / 23),
      );
    }
  }
  for (const axle of axles) {
    const z = axle < 0 ? 1.022 : 0.987;
    const rim = (r: number, a: number): Vertex => [
      axle + r * Math.cos(a),
      0.368 + r * Math.sin(a),
      z,
    ];
    for (let i = 0; i < 142; i++) {
      const a = (i * tau) / 142;
      for (const r of [0.363, 0.326, 0.278, 0.248, 0.071, 0.042])
        dot(...rim(r, a), r === 0.278 ? 0.84 : 0.36);
      if (i < 71) dot(...rim(0.394, a), 0.8);
      for (let k = 0; k < 4; k++) dot(...rim(0.285 + random() * 0.076, a), 0.12 + random() * 0.16);
    }
    for (let i = 0; i < 5; i++) {
      const a = (tau * i) / 5;
      for (const side of [-1, 1]) {
        seam(0.73, [
          rim(0.052, a + side * 0.12),
          rim(0.143, a + side * 0.095),
          rim(0.277, a + side * 0.33),
        ]);
        seam(0.48, [rim(0.082, a + side * 0.22), rim(0.266, a + side * 0.485)]);
      }
    }
  }
  return points;
}
