import type { Point, Subject } from "./particleModels";
import type { XY } from "./particleMotion";

const columns = 520;

function profile(knots: XY[], jaggedness: number): XY[] {
  let k = 1;
  return Array.from({ length: columns + 1 }, (_, i) => {
    const x = (i / columns - 0.5) * 5.5;
    while (x > knots[k][0]) k++;
    const [ax, ay] = knots[k - 1],
      [bx, by] = knots[k];
    const rough =
      Math.sin(13 * x) +
      0.46 * Math.sin(49 * x) +
      0.27 * Math.sin(116 * x) +
      0.17 * Math.cos(192 * x);
    return [x, ay + ((by - ay) * (x - ax)) / (bx - ax) + rough * jaggedness];
  });
}

export function makeLandscape(count: number, random: () => number): Subject[] {
  const scene: Subject[] = [];
  const tones = {
    月亮: "#ffe1ad",
    雪山: "#bdd6f6",
    山脊: "#cbc4eb",
    松林: "#a0d6c0",
    湖面: "#a7cedf",
  };
  let remaining = count;
  function sample(
    label: keyof typeof tones,
    share: number,
    outline: XY[],
    point: (t: number) => Point,
  ) {
    const n = share ? Math.round(share * count) : remaining;
    scene.push({
      label,
      color: tones[label],
      x: 0,
      y: 0,
      size: 1,
      outline,
      points: Array.from({ length: n }, (_, i) => point((i + random()) / n)),
    });
    remaining -= n;
  }
  const moon = (angle: number, r = 0.57): XY => [
    0.93 + r * Math.cos(angle),
    -1.105 + r * Math.sin(angle),
  ];
  sample(
    "月亮",
    0.117,
    Array.from({ length: 128 }, (_, i) => moon((i * Math.PI) / 64)),
    (t) => {
      const [x, y] = moon(t * 2 * Math.PI, 0.57 * (random() < 0.1 ? 1 : Math.sqrt(random())));
      const maria = Math.sin(12 * x + 3 * Math.sin(7 * y)) + Math.cos(9 * y + Math.sin(18 * x));
      return { x, y, z: 0, light: 0.69 + 0.23 * random() - 0.16 * maria };
    },
  );
  const peaks = profile(
    [
      [-2.75, 0.26],
      [-2.18, -0.391],
      [-1.92, -0.286],
      [-1.43, -0.819],
      [-1.2, -0.69],
      [-0.635, -1.337],
      [-0.34, -0.93],
      [0.139, -0.472],
      [0.36, -0.61],
      [1.12, -0.109],
      [1.86, -0.551],
      [2.08, -0.38],
      [2.32, -0.543],
      [2.75, 0.18],
    ],
    0.039,
  );
  const hills = profile(
    [
      [-2.75, 0.36],
      [-2.18, 0.025],
      [-1.47, 0.21],
      [-1.02, 0.031],
      [-0.62, 0.1],
      [0.1, -0.052],
      [0.72, 0.251],
      [1.49, 0.061],
      [2.28, -0.102],
      [2.75, 0.37],
    ],
    0.023,
  );
  const forest = profile(
    [
      [-2.75, 0.48],
      [-2.54, 0.345],
      [-1.9, 0.52],
      [-1.15, 0.312],
      [0.14, 0.513],
      [1.54, 0.34],
      [2.13, 0.184],
      [2.75, 0.455],
    ],
    0.013,
  );
  for (let i = 0; i < columns; i += 5) {
    const tree = (0.04 + random() * 0.11) * (1 + 0.24 * Math.abs(forest[i][0]));
    for (let j = 0; j < 5; j++) forest[i + j][1] -= tree * (1 - Math.abs(j - 2) / 3);
  }
  const shore = profile(
    [
      [-2.75, 0.626],
      [2.75, 0.626],
    ],
    0.004,
  );
  const lake = shore.map(
    ([x]): XY => [x, 0.63 + 1.034 * Math.sqrt(Math.max(0, 1 - (x / 2.75) ** 2))],
  );
  function layer(
    label: keyof typeof tones,
    share: number,
    top: XY[],
    bottom: XY[],
    shade: (x: number, y: number, v: number) => number,
  ) {
    const outline = top.concat([...bottom].reverse());
    sample(label, share, outline, (t) => {
      const col = t * columns,
        i = Math.floor(col),
        u = col - i;
      const edge = (line: XY[]) => line[i][1] + u * (line[i + 1][1] - line[i][1]);
      const x = (t - 0.5) * 5.5;
      const v = random() ** 1.28;
      const y = edge(top) * (1 - v) + edge(bottom) * v;
      return { x, y, z: 0, light: Math.max(0.02, shade(x, y, v)) };
    });
  }
  layer("雪山", 0.395, peaks, hills, (x, y, v) => {
    const face = x + 0.65 - 0.24 * (y + 1.32);
    const crag =
      Math.sin(24 * face + 14 * y + 2 * Math.sin(7 * x - y)) + 0.62 * Math.cos(51 * x + 23 * y);
    const snow = v < 0.18 + 0.22 * crag - 0.12 * y;
    const light = face > 0 || Math.sin(5 * x + 2 * y) > 0.12;
    return (v < 0.015 ? 0.91 : (snow ? 0.69 : 0.18) * (light ? 1 : 0.53)) + 0.18 * random();
  });
  layer("山脊", 0.105, hills, forest, (_, __, v) => 0.17 + 0.39 * v + 0.13 * random());
  layer("松林", 0.107, forest, shore, (_, __, v) => (v < 0.045 ? 0.76 : 0.103 + 0.24 * random()));
  layer("湖面", 0, shore, lake, (x, y, v) => {
    const glint = Math.exp(-(((x - 0.93) / (0.23 + 0.27 * v)) ** 2));
    const ripple = Math.cos(142 * y + 2 * Math.sin(5 * x) + 0.7 * Math.cos(22 * x));
    return (
      (1 - v * v) * (0.164 + 0.19 * random() + 0.24 * ripple + glint * (0.51 + 0.38 * ripple)) +
      (v < 0.012 ? 0.44 : 0)
    );
  });
  return scene;
}
