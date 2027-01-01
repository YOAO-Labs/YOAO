import type {
  Heatmap2DData,
  HeatmapColormap,
  HeatmapCoordinateTransform,
} from "../../../api/pluginUi";

export const PLUGIN_HEATMAP_MAX_PIXELS = 262_144;

export interface HeatmapPlacement {
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
  dstX: number;
  dstY: number;
  dstW: number;
  dstH: number;
}

const COLORMAP_STOPS: Record<HeatmapColormap, readonly (readonly [number, number, number])[]> = {
  inferno: [
    [0, 0, 4],
    [40, 11, 84],
    [101, 21, 110],
    [159, 42, 99],
    [212, 72, 66],
    [245, 125, 21],
    [250, 193, 39],
    [252, 255, 164],
  ],
  viridis: [
    [68, 1, 84],
    [72, 40, 120],
    [62, 73, 137],
    [49, 104, 142],
    [38, 130, 142],
    [53, 183, 121],
    [144, 215, 67],
    [253, 231, 37],
  ],
  turbo: [
    [48, 18, 59],
    [70, 107, 227],
    [40, 188, 235],
    [50, 242, 152],
    [164, 252, 60],
    [238, 207, 58],
    [251, 126, 33],
    [122, 4, 3],
  ],
  magma: [
    [0, 0, 4],
    [28, 16, 68],
    [79, 18, 123],
    [129, 37, 129],
    [181, 54, 122],
    [229, 80, 100],
    [251, 135, 97],
    [252, 253, 191],
  ],
  jet: [
    [0, 0, 131],
    [0, 60, 170],
    [5, 255, 255],
    [255, 255, 0],
    [250, 0, 0],
    [128, 0, 0],
  ],
  grayscale: [
    [0, 0, 0],
    [255, 255, 255],
  ],
};

const LUT_CACHE = new Map<HeatmapColormap, Uint8Array>();

export function getColormapLut(colormap: HeatmapColormap): Uint8Array {
  const cached = LUT_CACHE.get(colormap);
  if (cached) return cached;
  const stops = COLORMAP_STOPS[colormap] ?? COLORMAP_STOPS.inferno;
  const lut = new Uint8Array(256 * 3);
  const segCount = stops.length - 1;
  for (let i = 0; i < 256; i += 1) {
    const pos = (i / 255) * segCount;
    const idx = Math.min(segCount - 1, Math.floor(pos));
    const frac = pos - idx;
    const a = stops[idx];
    const b = stops[idx + 1];
    lut[i * 3] = Math.round(a[0] + (b[0] - a[0]) * frac);
    lut[i * 3 + 1] = Math.round(a[1] + (b[1] - a[1]) * frac);
    lut[i * 3 + 2] = Math.round(a[2] + (b[2] - a[2]) * frac);
  }
  LUT_CACHE.set(colormap, lut);
  return lut;
}

function validateHeatmapSize(width: number, height: number) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 512 ||
    height > 512 ||
    width * height > PLUGIN_HEATMAP_MAX_PIXELS
  ) {
    throw new Error("热图尺寸超出限制或无效。");
  }
}

export function decodeHeatmapValues(heatmap: Heatmap2DData): ArrayLike<number> {
  const { width, height, encoding } = heatmap;
  validateHeatmapSize(width, height);
  const expected = width * height;
  if (encoding === "float_list") {
    if (!Array.isArray(heatmap.values) || heatmap.values.length !== expected) {
      throw new Error("热图数值长度与尺寸不匹配。");
    }
    for (let i = 0; i < expected; i += 1) {
      const v = heatmap.values[i];
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error("热图包含非有限数值。");
      }
    }
    return heatmap.values;
  }
  if (encoding === "float32_le_b64") {
    if (typeof heatmap.values_b64 !== "string" || !heatmap.values_b64) {
      throw new Error("缺少二进制热图数据。");
    }
    const binary = atob(heatmap.values_b64);
    if (binary.length !== expected * 4) {
      throw new Error("热图字节长度与尺寸不匹配。");
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = new Float32Array(bytes.buffer);
    for (let i = 0; i < expected; i += 1) {
      const v = view.getFloat32(i * 4, true);
      if (!Number.isFinite(v)) {
        throw new Error("热图包含非有限浮点值。");
      }
      out[i] = v;
    }
    return out;
  }
  throw new Error(`不支持的热图编码格式：${String(encoding)}`);
}

export function computeHeatmapPlacement(
  transform: HeatmapCoordinateTransform,
  heatmapWidth: number,
  heatmapHeight: number,
): HeatmapPlacement {
  validateHeatmapSize(heatmapWidth, heatmapHeight);
  const { source_width, source_height, input_width, input_height, scale_x, scale_y } = transform;
  if (
    !Number.isInteger(source_width) ||
    !Number.isInteger(source_height) ||
    !Number.isInteger(input_width) ||
    !Number.isInteger(input_height) ||
    !Number.isFinite(scale_x) ||
    !Number.isFinite(scale_y) ||
    source_width <= 0 ||
    source_height <= 0 ||
    source_width > 65_536 ||
    source_height > 65_536 ||
    input_width <= 0 ||
    input_height <= 0 ||
    input_width > 16_384 ||
    input_height > 16_384 ||
    scale_x <= 0 ||
    scale_y <= 0 ||
    scale_x > 1024 ||
    scale_y > 1024
  ) {
    throw new Error("热图坐标变换包含无效参数。");
  }
  const crop = transform.crop ?? {
    x: 0,
    y: 0,
    width: source_width,
    height: source_height,
  };
  const pad = transform.pad ?? { left: 0, top: 0, right: 0, bottom: 0 };
  const right = crop.x + crop.width;
  const bottom = crop.y + crop.height;
  if (
    !Number.isFinite(crop.x) ||
    !Number.isFinite(crop.y) ||
    !Number.isFinite(crop.width) ||
    !Number.isFinite(crop.height) ||
    crop.x < 0 ||
    crop.y < 0 ||
    right <= crop.x ||
    bottom <= crop.y ||
    right > source_width ||
    bottom > source_height
  ) {
    throw new Error("热图裁剪区域超出原图范围。");
  }
  if (
    !Number.isFinite(pad.left) ||
    !Number.isFinite(pad.top) ||
    !Number.isFinite(pad.right) ||
    !Number.isFinite(pad.bottom) ||
    pad.left < 0 ||
    pad.top < 0 ||
    pad.right < 0 ||
    pad.bottom < 0
  ) {
    throw new Error("热图留边参数无效。");
  }
  const contentW = input_width - pad.left - pad.right;
  const contentH = input_height - pad.top - pad.bottom;
  if (contentW <= 0 || contentH <= 0) {
    throw new Error("热图留边超出模型输入尺寸。");
  }
  const roundingTolerance = 0.5 + 1e-9;
  if (
    Math.abs(crop.width * scale_x - contentW) > roundingTolerance ||
    Math.abs(crop.height * scale_y - contentH) > roundingTolerance
  ) {
    throw new Error("热图缩放比例与裁剪/留边尺寸不一致。");
  }

  return {
    srcX: (pad.left / input_width) * heatmapWidth,
    srcY: (pad.top / input_height) * heatmapHeight,
    srcW: (contentW / input_width) * heatmapWidth,
    srcH: (contentH / input_height) * heatmapHeight,
    dstX: crop.x,
    dstY: crop.y,
    dstW: crop.width,
    dstH: crop.height,
  };
}

export function mapOriginalPointToHeatmapCell(
  x: number,
  y: number,
  transform: HeatmapCoordinateTransform,
  heatmapWidth: number,
  heatmapHeight: number,
): { hx: number; hy: number } | null {
  const placement = computeHeatmapPlacement(transform, heatmapWidth, heatmapHeight);
  if (
    x < placement.dstX ||
    x > placement.dstX + placement.dstW ||
    y < placement.dstY ||
    y > placement.dstY + placement.dstH
  ) {
    return null;
  }
  const fx = (x - placement.dstX) / placement.dstW;
  const fy = (y - placement.dstY) / placement.dstH;
  return {
    hx: placement.srcX + fx * placement.srcW,
    hy: placement.srcY + fy * placement.srcH,
  };
}

export function renderHeatmapToCanvas(
  heatmap: Heatmap2DData,
  colormap: HeatmapColormap,
): HTMLCanvasElement {
  const values = decodeHeatmapValues(heatmap);
  const { width, height, value_range } = heatmap;
  const lo = value_range?.[0] ?? 0;
  const hi = value_range?.[1] ?? 1;
  const span = hi - lo;
  const lut = getColormapLut(colormap);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;
  const imageData = ctx.createImageData(width, height);
  const rgba = imageData.data;

  for (let i = 0; i < values.length; i += 1) {
    const raw = values[i];
    const normalized = span > 0 ? Math.min(1, Math.max(0, (raw - lo) / span)) : 0;
    const lutIdx = Math.min(255, Math.max(0, Math.round(normalized * 255))) * 3;
    const offset = i * 4;
    rgba[offset] = lut[lutIdx];
    rgba[offset + 1] = lut[lutIdx + 1];
    rgba[offset + 2] = lut[lutIdx + 2];
    rgba[offset + 3] = 255;
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}
