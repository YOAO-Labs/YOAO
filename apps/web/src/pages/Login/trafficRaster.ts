import type { Pixel, XY } from "./particleMotion";

type Projected = Pick<Pixel, "targetX" | "targetY" | "depth">;

export class ScanTile {
  readonly canvas = document.createElement("canvas");
  private readonly ctx = this.canvas.getContext("2d", { willReadFrequently: true })!;
  private image!: ImageData;
  private left = 0;
  private top = 0;
  private width = 0;
  private height = 0;
  private ratio = 1;
  private ranges = new Float32Array(0);
  private returns = new Uint32Array(0);

  begin(width: number, height: number, ratio: number, left = 0, top = 0) {
    this.left = Math.floor(left * ratio);
    this.top = Math.floor(top * ratio);
    this.width = Math.ceil(width * ratio);
    this.height = Math.ceil(height * ratio);
    this.ratio = ratio;
    if (!this.image || this.width > this.image.width || this.height > this.image.height) {
      this.canvas.width = Math.ceil(Math.max(this.image?.width ?? 0, this.width) / 64) * 64;
      this.canvas.height = Math.ceil(Math.max(this.image?.height ?? 0, this.height) / 64) * 64;
      this.image = this.ctx.createImageData(this.canvas.width, this.canvas.height);
    } else {
      this.image.data.fill(0, 0, this.image.width * this.height * 4);
    }
  }

  beginActor(corners: XY[], scale: number, cx: number, cy: number, ratio: number) {
    let left = Infinity,
      right = -Infinity,
      top = Infinity,
      bottom = -Infinity;
    for (const [x, y] of corners) {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    this.begin(
      (right - left) * scale + 8,
      (bottom - top) * scale + 8,
      ratio,
      cx + left * scale - 4,
      cy + top * scale - 4,
    );
  }

  beginSurface() {
    const size = this.width * this.height;
    if (this.ranges.length < size) {
      const capacity = this.image.width * this.image.height;
      this.ranges = new Float32Array(capacity);
      this.returns = new Uint32Array(capacity);
    } else {
      this.ranges.fill(0, 0, size);
    }
  }

  surface(a: Projected, b: Projected, c: Projected, area: number, ink: number) {
    const ratio = this.ratio;
    const ax = a.targetX * ratio - this.left,
      ay = a.targetY * ratio - this.top;
    const bx = b.targetX * ratio - this.left,
      by = b.targetY * ratio - this.top;
    const cx = c.targetX * ratio - this.left,
      cy = c.targetY * ratio - this.top;
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx))),
      x1 = Math.min(this.width - 1, Math.floor(Math.max(ax, bx, cx)));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy))),
      y1 = Math.min(this.height - 1, Math.floor(Math.max(ay, by, cy)));
    if (x0 > x1 || y0 > y1) return;
    const det = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (!det) return;
    const du = (cy - ay) / det,
      dv = (ay - by) / det;
    const depth = -(a.depth + b.depth + c.depth) / 3;
    const incidence = Math.min(1, (Math.abs(det) * depth * depth) / (area * ratio * ratio));
    const gain = (0.43 + 0.57 * Math.sqrt(incidence)) * Math.min(1, 38 / depth);
    const value = ink | (Math.round(gain * 255) << 24);
    const near = -1 / a.depth,
      ub = -1 / b.depth - near,
      vc = -1 / c.depth - near;
    for (let y = y0; y <= y1; y++) {
      let u = (x0 - ax) * du - ((y - ay) * (cx - ax)) / det;
      let v = (x0 - ax) * dv + ((y - ay) * (bx - ax)) / det;
      let i = y * this.width + x0;
      for (let x = x0; x <= x1; x++, i++, u += du, v += dv) {
        if (u < 0 || v < 0 || u + v > 1) continue;
        const inverse = near + u * ub + v * vc;
        if (inverse <= this.ranges[i]) continue;
        this.ranges[i] = inverse;
        this.returns[i] = value;
      }
    }
  }

  scan(distance: number) {
    const phase = distance * 5;
    const sweep = Math.floor(phase),
      mix = phase - sweep;
    const pitch = 2.25 * Math.sqrt(this.ratio);
    const data = this.image.data;
    const gain = (1.64 * Math.sqrt(this.ratio)) / 255;
    for (let y = 0, i = 0; y < this.height; y++) {
      const row = this.top + y;
      const band = (row / pitch) % 1;
      const seed = Math.imul(row, 0x85ebca6b);
      for (let x = 0; x < this.width; x++, i++) {
        if (!this.ranges[i]) continue;
        data[(y * this.image.width + x) * 4 + 3] = 255;
        const col = this.left + x;
        const hash = Math.imul(seed ^ Math.imul(col, 0x9e3779b1), 0x27d4eb2d);
        const noise = Math.imul(hash ^ (hash >>> 15), 0x7feb352d) >>> 0;
        const n0 = Math.imul(noise, sweep + 173) >>> 0;
        const n1 = (n0 + noise) >>> 0;
        const amplitude = (n0 + (n1 - n0) * mix) / 4294967296;
        const stripe = band + ((noise & 255) / 255 - 0.5) * 0.19;
        const strength =
          Math.min(1, Math.max(0, (amplitude - 0.16) * 1.45)) * (stripe > 0.61 ? 0.38 : 1);
        if (!strength) continue;
        const value = this.returns[i];
        const ink = value & 0xffffff;
        this.splat(
          x + ((noise >>> 8) & 255) / 370 - 0.34,
          y + ((noise >>> 16) & 255) / 580 - 0.22,
          ink,
          (value >>> 24) * strength * gain,
        );
      }
    }
  }

  detail(x: number, y: number, depth: number, light: number) {
    const u = x * this.ratio - this.left,
      v = y * this.ratio - this.top;
    const nearest = this.ranges[Math.round(v) * this.width + Math.round(u)];
    if (nearest && nearest * (-depth - 0.085) > 1) return;
    this.splat(u, v, 0xd3e5ed, light * this.ratio);
  }

  point(x: number, y: number, rgb: number, strength: number) {
    this.splat(x * this.ratio - this.left, y * this.ratio - this.top, rgb, strength);
  }

  private splat(u: number, v: number, rgb: number, strength: number) {
    if (u < 0 || v < 0 || u >= this.width - 1 || v >= this.height - 1) return;
    const col = u | 0,
      row = v | 0;
    const a = u - col,
      b = v - row;
    const stride = this.image.width * 4;
    const index = row * stride + col * 4;
    const data = this.image.data;
    const red = (rgb >> 16) * strength,
      green = ((rgb >> 8) & 255) * strength,
      blue = (rgb & 255) * strength;
    add(data, index, red, green, blue, (1 - a) * (1 - b));
    add(data, index + 4, red, green, blue, a * (1 - b));
    add(data, index + stride, red, green, blue, (1 - a) * b);
    add(data, index + stride + 4, red, green, blue, a * b);
  }

  upload() {
    this.ctx.putImageData(this.image, 0, 0, 0, 0, this.width, this.height);
    return this.ctx;
  }

  composite(ctx: CanvasRenderingContext2D) {
    this.upload();
    const { width, height, ratio } = this;
    ctx.drawImage(
      this.canvas,
      0,
      0,
      width,
      height,
      this.left / ratio,
      this.top / ratio,
      width / ratio,
      height / ratio,
    );
  }
}

function add(data: Uint8ClampedArray, i: number, r: number, g: number, b: number, weight: number) {
  data[i] += r * weight;
  data[i + 1] += g * weight;
  data[i + 2] += b * weight;
  data[i + 3] = 255;
}
