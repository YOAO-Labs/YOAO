import { ScanTile } from "./trafficRaster";
import {
  type StreetCamera,
  laneWidth,
  leftTurn,
  projectStreet,
  signalHeight,
  signalX,
  signalZ,
  stripes,
  turnRadius,
  turnSetback,
  type Vertex,
} from "./trafficGeometry";

function buildStreet() {
  let seed = 7321;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  let points = new Float32Array(4 * 131072);
  let cursor = 0;
  function dot(x: number, y: number, z: number, ink: number) {
    if (cursor === points.length) {
      const next = new Float32Array(points.length * 2);
      next.set(points);
      points = next;
    }
    points[cursor++] = x;
    points[cursor++] = y;
    points[cursor++] = z;
    points[cursor++] = ink;
  }

  function face(color: string, ...vertices: Vertex[]) {
    const ink = parseInt(color.slice(1), 16);
    const [x, y, z] = vertices[0];
    for (let i = 2; i < vertices.length; i++) {
      const [bx, by, bz] = vertices[i - 1];
      const [cx, cy, cz] = vertices[i];
      const ax = bx - x,
        ay = by - y,
        az = bz - z;
      const dx = cx - x,
        dy = cy - y,
        dz = cz - z;
      const area = Math.hypot(ay * dz - az * dy, az * dx - ax * dz, ax * dy - ay * dx) / 2;
      const density = y === 0 && by === 0 && cy === 0 ? 480 : area > 30 ? 105 : 235;
      const count = area * (density / Math.max(15, (z + bz + cz) / 3)) ** 2;
      for (let j = 0; j < count; j++) {
        let u = random(),
          v = random();
        if (u + v > 1) {
          u = 1 - u;
          v = 1 - v;
        }
        dot(x + u * ax + v * dx, y + u * ay + v * dy, z + u * az + v * dz, ink);
      }
    }
  }
  function line(color: string, thickness: number, ...vertices: Vertex[]) {
    const ink = parseInt(color.slice(1), 16);
    for (let i = 1; i < vertices.length; i++) {
      const [x, y, z] = vertices[i - 1];
      const [bx, by, bz] = vertices[i];
      const length = Math.hypot(bx - x, by - y, bz - z);
      const count = Math.ceil((length * (1 + thickness * 9) * 900) / Math.max(16, (z + bz) / 2));
      for (let j = 0; j < count; j++) {
        const t = j / count;
        dot(
          x + (bx - x) * t + (random() - 0.5) * thickness,
          y + (by - y) * t + (random() - 0.5) * thickness,
          z + (bz - z) * t + (random() - 0.5) * thickness,
          ink,
        );
      }
    }
  }
  function slab(color: string, x: number, z: number, w: number, d: number, y = 0) {
    face(color, [x, y, z], [x + w, y, z], [x + w, y, z + d], [x, y, z + d]);
  }
  function panel(color: string, x: number, y: number, z: number, w: number, h: number) {
    face(color, [x, y, z], [x + w, y, z], [x + w, y + h, z], [x, y + h, z]);
  }
  function box(x: number, z: number, w: number, d: number, h: number) {
    panel("#26303a", x, 0, z, w, h);
    const side = x > 0 ? x : x + w;
    face("#151d25", [side, 0, z], [side, h, z], [side, h, z + d], [side, 0, z + d]);
    slab("#53606c", x, z, w, d, h);
  }

  for (let i = 0; i < 14; i++) {
    const x = i * 7.5 - 48;
    const h = 8 + random() * 18;
    panel("#1e2b35", x, 0, 170, 7.3, h);
    for (let y = 3; y < h - 1; y += 2.8) {
      for (let k = 0; k < 3; k++) {
        panel(random() < 0.15 ? "#8a8877" : "#3e4a52", x + k * 2.2 + 0.6, y, 170, 1.5, 1);
      }
    }
  }

  panel("#111b24", -30, 5.2, 123, 60, 1.45);
  panel("#54616e", -30, 6.65, 123, 60, 0.24);
  for (const x of [-12, 12]) panel("#25303b", x, 0, 123, 1.2, 5.2);
  for (let x = -26; x < 27; x += 1.5) line("#53616d", 0.08, [x, 6.8, 123], [x, 7.6, 123]);
  line("#6c7a84", 0.14, [-26, 7.6, 123], [27, 7.6, 123]);
  for (const [x, z, w, d] of stripes) slab(z < 39 ? "#d5e2e6" : "#9daebb", x, z, w, d);
  for (const dir of [-1, 1]) {
    for (const lane of [0.5, 1.5, 2.5]) {
      const approach = dir > 0 ? 8.6 : 48.4;
      for (const start of dir > 0 ? [approach, 46, 68] : [approach, 66]) {
        const turn = start === approach ? Math.sign(lane - 1.5) : 0;
        const center = lane * laneWidth;
        const point = (x: number, z: number): Vertex => [dir * (center + x), 0, start + dir * z];
        const paint = "#ccd7dd";
        if (turn) {
          const p = (x: number, z: number) => point(turn * x, z);
          face(paint, p(-0.13, 0), p(0.13, 0), p(0.13, 2.84), p(-0.13, 3.15));
          face(paint, p(-0.13, 3.15), p(0.13, 2.84), p(0.67, 3.08), p(0.6, 3.48));
          face(paint, p(0.72, 2.78), p(1.53, 3.55), p(0.48, 4.15));
        } else {
          slab(paint, dir * (center - 0.14), start, dir * 0.28, dir * 2.48);
          face(paint, point(-0.59, 2.48), point(0.59, 2.48), point(0, 4.23));
        }
      }
    }

    for (const offset of [-laneWidth / 2, laneWidth / 2]) {
      const arcLength = ((turnRadius + offset) * Math.PI) / 2;
      const paint = offset < 0 ? "#d2b668" : "#aab9c0";
      function edge(s: number, side: number): Vertex {
        const { x, z, dx, dz } = leftTurn(dir, s, offset);
        return [x + dz * side, 0, z - dx * side];
      }
      const crossing = arcLength + 11.4 - turnSetback;
      for (let s = 2.3; s + 2 <= crossing; s += 4) {
        for (let j = 0; j < 4; j++) {
          const a = s + j * 0.5;
          const b = a + 0.5;
          face(paint, edge(a, -0.075), edge(a, 0.075), edge(b, 0.075), edge(b, -0.075));
        }
      }
    }
  }
  for (let z = 40; z < 118; z += 1.4) slab("#97875b", -0.18, z, 0.36, 1);

  function railing(x: number, start: number, end: number) {
    for (let z = start; z < end; z += 0.23) line("#647582", 0.032, [x, 0.21, z], [x, 0.89, z]);
    for (let z = start; z <= end; z += 2) {
      slab("#141b21", x - 0.11, z - 0.1, 0.22, 0.2);
      line("#8799a6", 0.096, [x, 0, z], [x, 1.04, z]);
      line("#c4d2df", 0.14, [x, 1, z], [x, 1.08, z]);
    }
    for (const h of [0.2, 0.9]) line("#96aab6", 0.062, [x, h, start], [x, h, end]);
  }
  function tree(x: number, z: number, h: number) {
    const radius = h * 0.41;
    line("#12171b", 0.39, [x, 0, z], [x + 0.06, h * 0.6, z]);
    line("#64706f", 0.07, [x - 0.13, 0, z], [x - 0.08, h * 0.6, z]);
    for (let i = 0; i < 12; i++) {
      const a = i * 2.4;
      const r = radius * Math.sqrt(i / 12);
      const cx = x + Math.sin(a) * r,
        cz = z + Math.cos(a) * r;
      const cy = h - r * 0.86 + random() * 0.65;
      line("#303b3a", 0.081, [x, h * 0.33, z], [cx, cy, cz]);
      const size = radius * (0.35 + 0.39 * random());
      const samples = Math.ceil(260 * (42 / z) ** 2);
      for (let j = 0; j < samples; j++) {
        const angle = random() * 2 * Math.PI;
        const dist = size * Math.sqrt(random());
        const dy = Math.sin(angle) * dist;
        const ink =
          random() + (dy / size) * 0.42 > 0.86 ? 0x99aca3 : random() > 0.45 ? 0x536b62 : 0x192e29;
        const depth = Math.sqrt(size * size - dist * dist);
        dot(cx + Math.cos(angle) * dist, cy + dy, cz + (2 * random() - 1) * depth, ink);
      }
    }
  }
  for (const s of [-1, 1]) {
    const x = 10.75 * s;
    for (const start of [7, 38.5]) {
      const end = start === 7 ? 18.5 : 117;
      line("#9caab1", 0.093, [x, 0.15, start], [x, 0.15, end]);
      line("#10191f", 0.065, [x, 0, start], [x, 0, end]);
      const curb: Vertex[] = [];
      for (let j = 0; j <= 12; j++) {
        const t = (Math.PI * j) / 24;
        curb.push([
          x + 3 * s * (1 - Math.cos(t)),
          0.13,
          start === 7 ? 18.5 + 3 * Math.sin(t) : 38.5 - 3 * Math.sin(t),
        ]);
      }
      const edge = start === 7 ? 21.5 : 35.5;
      curb.push([35 * s, 0.13, edge]);
      line("#9caab1", 0.092, ...curb);
    }
    for (let i = 0; i < 6; i++) {
      const z = 115 - i * 12.8;
      const bx = (17 + random() * 5) * s;
      const h = 11 + random() * 16;
      box(bx, z, 14 * s, 11.5, h);
      for (let y = 2.5; y < h - 1; y += 3.1) {
        line("#4e5b67", 0.15, [bx, y, z + 11], [bx, y, z], [bx + 14 * s, y, z]);
        for (let k = 0; k < 6; k++) {
          const wx = bx + (k * 2.16 + 0.64) * s;
          const wz = z + 0.5 + k * 1.81;
          panel(random() > 0.77 ? "#53616a" : "#0e161e", wx, y + 0.23, z, 1.62 * s, 1.73);
          face(
            random() > 0.9 ? "#5b6568" : "#303d48",
            [bx, y + 0.23, wz],
            [bx, y + 1.8, wz],
            [bx, y + 1.8, wz + 1.25],
            [bx, y + 0.23, wz + 1.25],
          );
        }
      }
    }
    for (let z = 93; z >= 37; z -= 11) tree(s * (18 + random() * 2), z, 8.5 + random() * 3);
    for (let z = 101; z > 36; z -= 7.6) {
      const tx = (14.8 + random() * 1.65) * s;
      tree(tx, z, 5.1 + random() * 2.8);
    }
    for (let z = 100; z >= 40; z -= 12) {
      const lx = x + 0.92 * s;
      line(
        "#89959c",
        0.102,
        [lx, 0, z],
        [lx, 7.2, z],
        [lx - 0.4 * s, 7.66, z],
        [lx - 1.91 * s, 7.94, z],
      );
      line("#d5e4ef", 0.169, [lx - 1.72 * s, 7.91, z], [lx - 2.58 * s, 7.91, z]);
      line("#38434b", 0.23, [lx, 0, z], [lx, 1.3, z]);
    }
    for (let z = 39; z < 79; z += 0.24) {
      const height = 0.47 + random() * 0.23;
      line("#3e5348", 0.35, [x + s * 2.74, 0.16, z], [x + s * 2.74, height, z]);
      line("#768878", 0.14, [x + s * 2.74, height, z], [x + s * 3.1, height, z]);
    }
    railing(x, 8, 18);
    railing(x, 39, 62);
    for (let i = 0; i < 12; i++) slab("#111a21", s * 10.15, 16.3 + i * 0.065, s * 0.33, 0.035);
  }
  railing(0, 40, 62);
  box(16.6, 38.5, 1.1, 0.92, 1.64);
  for (let i = 0; i < 6; i++) panel("#111b23", 16.78, 0.94 + i * 0.072, 38.5, 0.71, 0.029);
  for (const [x, z] of [
    [10.78, 18.22],
    [11.8, 38.6],
    [-10.9, 39.1],
  ]) {
    line("#939fa7", 0.078, [x, 0, z], [x, 2.57, z]);
    for (const y of [0.4, 0.9, 1.4]) line("#a45551", 0.09, [x, y, z], [x, y + 0.24, z]);
    const disc: Vertex[] = [];
    for (let j = 0; j < 24; j++) {
      const a = (j * Math.PI) / 12;
      disc.push([x + 0.32 * Math.cos(a), 2.48 + 0.32 * Math.sin(a), z]);
    }
    face("#345776", ...disc);
    line("#a9bfce", 0.019, ...disc, disc[0]);
    line("#d1dfeb", 0.064, [x + 0.14, 2.63, z], [x - 0.12, 2.34, z]);
    line("#d1dfeb", 0.057, [x - 0.12, 2.53, z], [x - 0.12, 2.34, z], [x + 0.07, 2.34, z]);
  }
  for (const x of [13.9, 17.9]) line("#94a1aa", 0.1, [x, 0, 48], [x, 3.05, 48]);
  panel("#101b22", 13.9, 0.6, 48, 4, 2.31);
  panel("#536570", 14.1, 0.69, 48, 1.2, 2.06);
  slab("#8a979f", 13.5, 47.5, 4.85, 1.6, 3.05);
  for (const x of [-10, 10]) line("#647682", 0.26, [x, 0, 86], [x, 6.6, 86], [0, 6.6, 86]);
  panel("#48677d", -1.6, 5.3, 86, 9.1, 2.57);
  for (const x of [0, 3, 6]) {
    line("#ccdbe1", 0.14, [x, 5.55, 86], [x, 6.57, 86]);
    line("#ccdbe1", 0.14, [x - 0.34, 6.18, 86], [x, 6.6, 86], [x + 0.34, 6.18, 86]);
    panel("#b3c3ce", x - 0.9, 7.12, 86, 1.8, 0.19);
  }
  line("#8a9aa4", 0.14, [18.45, 0, 36.3], [18.45, 6.6, 36.3], [18, 6.96, 36.3], [16.5, 7.4, 36.3]);
  line("#d0dce5", 0.2, [16.5, 7.4, 36.3], [15.88, 7.4, 36.3]);
  line("#5f707e", 0.3, [18.45, 0, 36.3], [18.45, 1.1, 36.3]);
  const h = signalHeight,
    z = signalZ;
  line("#455461", 0.24, [11.2, 0, z], [11.2, h, z], [-1, h, z]);
  line("#9cabb5", 0.07, [11.14, 0, z], [11.14, h + 0.08, z], [-1, h + 0.08, z]);
  line("#687884", 0.084, [11.2, h - 1.8, z], [8.9, h, z]);
  for (const x of signalX) {
    panel("#8e9aa2", x - 1.04, h - 0.82, z, 2.08, 0.86);
    panel("#070e13", x - 1, h - 0.78, z, 2, 0.78);
    slab("#414c53", x - 1.05, z - 0.24, 2.1, 0.36, h);
  }

  return points.subarray(0, cursor);
}

let streetPoints: Float32Array | undefined;

export function createStreet(
  width: number,
  height: number,
  ratio: number,
  focal: number,
  camera: StreetCamera,
  tile: ScanTile,
  dragging: boolean,
) {
  const points = (streetPoints ??= buildStreet());
  tile.begin(width, height, ratio);
  const pixel = { targetX: 0, targetY: 0, depth: 0 };
  const step = dragging ? 3 : 1;
  for (let i = 0; i < points.length; i += 4 * step) {
    projectStreet(camera, focal, points[i], points[i + 1], points[i + 2], pixel);
    if (pixel.depth > -4) continue;
    const power = Math.min(1.95, 29 / -pixel.depth) * ratio * Math.sqrt(step);
    tile.point(width / 2 + pixel.targetX, height / 2 + pixel.targetY, points[i + 3], power);
  }
  const ctx = tile.upload();
  const canvas = tile.canvas;
  const w = Math.ceil(width * ratio),
    h = Math.ceil(height * ratio);
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  for (const horizontal of [true, false]) {
    const fade = ctx.createLinearGradient(0, 0, horizontal ? w : 0, horizontal ? 0 : h);
    const margin = horizontal ? 0.14 : 0.21;
    fade.addColorStop(0, "transparent");
    fade.addColorStop(margin, "black");
    fade.addColorStop(1 - margin, "black");
    fade.addColorStop(1, "transparent");
    ctx.fillStyle = fade;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.restore();
  return canvas;
}
