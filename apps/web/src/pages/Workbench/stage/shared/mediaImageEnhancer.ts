import { useSyncExternalStore } from "react";
import type Konva from "konva";
import { parseCssImageFilter } from "../../shell/workbenchDisplayControls.helpers";

export interface ClaheParams {
  readonly enabled: boolean;
  readonly clipLimit: number;
  readonly tilesX: number;
  readonly tilesY: number;
}

export interface MediaEnhanceAdvancedState {
  readonly gamma: number;
  readonly clahe: ClaheParams;
}

export interface MediaEnhanceFullParams {
  readonly brightness: number;
  readonly contrast: number;
  readonly gamma: number;
  readonly invert: boolean;
  readonly clahe: ClaheParams;
  readonly rawCssFilter: string;
}

export type MediaRasterFrame =
  | {
      readonly kind: "bitmap";
      readonly source: CanvasImageSource;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly kind: "scalar16";
      readonly data: Uint16Array;
      readonly width: number;
      readonly height: number;
      readonly windowCenter: number;
      readonly windowWidth: number;
    }
  | {
      readonly kind: "multiband";
      readonly bands: readonly Float32Array[];
      readonly width: number;
      readonly height: number;
      readonly rgbIndices: readonly [number, number, number];
      readonly min: number;
      readonly max: number;
    };

export const DEFAULT_CLAHE_PARAMS: ClaheParams = {
  enabled: false,
  clipLimit: 2.5,
  tilesX: 8,
  tilesY: 8,
};

export const DEFAULT_MEDIA_ENHANCE_ADVANCED: MediaEnhanceAdvancedState = {
  gamma: 1,
  clahe: DEFAULT_CLAHE_PARAMS,
};

const STORAGE_KEY = "aap.workbench.mediaEnhanceAdvanced.v1";
const listeners = new Set<() => void>();
let cachedAdvanced: MediaEnhanceAdvancedState | null = null;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function readStoredAdvanced(): MediaEnhanceAdvancedState {
  if (typeof window === "undefined") return DEFAULT_MEDIA_ENHANCE_ADVANCED;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_MEDIA_ENHANCE_ADVANCED;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_MEDIA_ENHANCE_ADVANCED;
    const rec = parsed as { gamma?: unknown; clahe?: Record<string, unknown> };
    const gamma =
      typeof rec.gamma === "number" && Number.isFinite(rec.gamma)
        ? Number(clamp(rec.gamma, 0.4, 2.5).toFixed(2))
        : 1;
    const c = rec.clahe;
    const clahe: ClaheParams = {
      enabled: Boolean(c?.enabled),
      clipLimit:
        typeof c?.clipLimit === "number" && Number.isFinite(c.clipLimit)
          ? Number(clamp(c.clipLimit, 1, 8).toFixed(1))
          : DEFAULT_CLAHE_PARAMS.clipLimit,
      tilesX:
        typeof c?.tilesX === "number" && Number.isFinite(c.tilesX)
          ? Math.round(clamp(c.tilesX, 2, 16))
          : DEFAULT_CLAHE_PARAMS.tilesX,
      tilesY:
        typeof c?.tilesY === "number" && Number.isFinite(c.tilesY)
          ? Math.round(clamp(c.tilesY, 2, 16))
          : DEFAULT_CLAHE_PARAMS.tilesY,
    };
    return { gamma, clahe };
  } catch {
    return DEFAULT_MEDIA_ENHANCE_ADVANCED;
  }
}

function persistAdvanced(next: MediaEnhanceAdvancedState): void {
  cachedAdvanced = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      void 0;
    }
  }
  listeners.forEach((fn) => fn());
}

export function getMediaEnhanceAdvanced(): MediaEnhanceAdvancedState {
  if (!cachedAdvanced) cachedAdvanced = readStoredAdvanced();
  return cachedAdvanced;
}

export function setMediaEnhanceGamma(gamma: number): void {
  const cur = getMediaEnhanceAdvanced();
  const nextGamma = Number(clamp(gamma, 0.4, 2.5).toFixed(2));
  if (cur.gamma === nextGamma) return;
  persistAdvanced({ ...cur, gamma: nextGamma });
}

export function updateMediaEnhanceClahe(patch: Partial<ClaheParams>): void {
  const cur = getMediaEnhanceAdvanced();
  const next: ClaheParams = {
    enabled: patch.enabled ?? cur.clahe.enabled,
    clipLimit: Number(clamp(patch.clipLimit ?? cur.clahe.clipLimit, 1, 8).toFixed(1)),
    tilesX: Math.round(clamp(patch.tilesX ?? cur.clahe.tilesX, 2, 16)),
    tilesY: Math.round(clamp(patch.tilesY ?? cur.clahe.tilesY, 2, 16)),
  };
  persistAdvanced({ ...cur, clahe: next });
}

export function resetMediaEnhanceAdvanced(): void {
  persistAdvanced(DEFAULT_MEDIA_ENHANCE_ADVANCED);
}

export function resetMediaEnhanceAdvancedCacheForTests(): void {
  cachedAdvanced = null;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useMediaEnhanceAdvanced(): MediaEnhanceAdvancedState {
  return useSyncExternalStore(
    subscribe,
    getMediaEnhanceAdvanced,
    () => DEFAULT_MEDIA_ENHANCE_ADVANCED,
  );
}

export function resolveMediaEnhanceFullParams(
  rawCssFilter: string,
  advanced: MediaEnhanceAdvancedState,
): MediaEnhanceFullParams {
  const parsed = parseCssImageFilter(rawCssFilter);
  return {
    brightness: parsed.brightness,
    contrast: parsed.contrast,
    gamma: advanced.gamma,
    invert: parsed.invert,
    clahe: advanced.clahe,
    rawCssFilter: rawCssFilter.trim(),
  };
}

export function needsPixelEnhancementPass(params: MediaEnhanceFullParams): boolean {
  return params.clahe.enabled || Math.abs(params.gamma - 1) >= 0.01;
}

export function isMediaEnhancementActive(params: MediaEnhanceFullParams): boolean {
  return params.rawCssFilter.length > 0 || needsPixelEnhancementPass(params);
}

export function buildToneLut(params: {
  brightness: number;
  contrast: number;
  gamma: number;
  invert: boolean;
}): Uint8Array {
  const lut = new Uint8Array(256);
  const invGamma = 1 / clamp(params.gamma, 0.25, 4);
  for (let i = 0; i < 256; i += 1) {
    let v = (i / 255) * params.brightness;
    v = (v - 0.5) * params.contrast + 0.5;
    v = clamp(v, 0, 1);
    if (invGamma !== 1) v = Math.pow(v, invGamma);
    if (params.invert) v = 1 - v;
    lut[i] = Math.round(clamp(v, 0, 1) * 255);
  }
  return lut;
}

function buildTileCdf(hist: Uint32Array, pixelCount: number, clipLimit: number): Uint8Array {
  const cdf = new Uint8Array(256);
  if (pixelCount <= 0) {
    for (let i = 0; i < 256; i += 1) cdf[i] = i;
    return cdf;
  }
  const limit = Math.max(1, Math.floor((clipLimit * pixelCount) / 256));
  let excess = 0;
  for (let i = 0; i < 256; i += 1) {
    if (hist[i] > limit) {
      excess += hist[i] - limit;
      hist[i] = limit;
    }
  }
  const baseInc = Math.floor(excess / 256);
  const rem = excess - baseInc * 256;
  let running = 0;
  for (let i = 0; i < 256; i += 1) {
    running += hist[i] + baseInc + (i < rem ? 1 : 0);
    cdf[i] = Math.min(255, Math.round((running * 255) / pixelCount));
  }
  return cdf;
}

export function applyToneAndClaheToRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  params: Pick<MediaEnhanceFullParams, "brightness" | "contrast" | "gamma" | "invert" | "clahe">,
): void {
  const pixelCount = width * height;
  if (pixelCount <= 0 || rgba.length < pixelCount * 4) return;
  const lut = buildToneLut(params);

  if (!params.clahe.enabled || width < 4 || height < 4) {
    for (let i = 0; i < pixelCount * 4; i += 4) {
      if (rgba[i + 3] === 0) continue;
      rgba[i] = lut[rgba[i]];
      rgba[i + 1] = lut[rgba[i + 1]];
      rgba[i + 2] = lut[rgba[i + 2]];
    }
    return;
  }

  const tilesX = Math.max(2, Math.min(16, Math.round(params.clahe.tilesX)));
  const tilesY = Math.max(2, Math.min(16, Math.round(params.clahe.tilesY)));
  const tileW = width / tilesX;
  const tileH = height / tilesY;
  const cdfs: Uint8Array[] = new Array(tilesX * tilesY);
  const hist = new Uint32Array(256);

  for (let ty = 0; ty < tilesY; ty += 1) {
    const y0 = Math.floor(ty * tileH);
    const y1 = Math.min(height, Math.ceil((ty + 1) * tileH));
    for (let tx = 0; tx < tilesX; tx += 1) {
      const x0 = Math.floor(tx * tileW);
      const x1 = Math.min(width, Math.ceil((tx + 1) * tileW));
      hist.fill(0);
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        let idx = (y * width + x0) * 4;
        for (let x = x0; x < x1; x += 1, idx += 4) {
          if (rgba[idx + 3] === 0) continue;
          const luma = (77 * rgba[idx] + 150 * rgba[idx + 1] + 29 * rgba[idx + 2]) >> 8;
          hist[luma] += 1;
          count += 1;
        }
      }
      cdfs[ty * tilesX + tx] = buildTileCdf(hist, count, params.clahe.clipLimit);
    }
  }

  for (let y = 0; y < height; y += 1) {
    const fy = (y + 0.5) / tileH - 0.5;
    const ty0 = Math.max(0, Math.min(tilesY - 1, Math.floor(fy)));
    const ty1 = Math.min(tilesY - 1, ty0 + 1);
    const wy = ty0 === ty1 ? 0 : clamp(fy - ty0, 0, 1);

    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      if (rgba[idx + 3] === 0) continue;

      const fx = (x + 0.5) / tileW - 0.5;
      const tx0 = Math.max(0, Math.min(tilesX - 1, Math.floor(fx)));
      const tx1 = Math.min(tilesX - 1, tx0 + 1);
      const wx = tx0 === tx1 ? 0 : clamp(fx - tx0, 0, 1);

      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = (77 * r + 150 * g + 29 * b) >> 8;

      const c00 = cdfs[ty0 * tilesX + tx0][luma];
      const c10 = cdfs[ty0 * tilesX + tx1][luma];
      const c01 = cdfs[ty1 * tilesX + tx0][luma];
      const c11 = cdfs[ty1 * tilesX + tx1][luma];
      const top = c00 + (c10 - c00) * wx;
      const bottom = c01 + (c11 - c01) * wx;
      const targetLuma = top + (bottom - top) * wy;

      let nr: number;
      let ng: number;
      let nb: number;
      if (luma <= 1) {
        const delta = targetLuma - luma;
        nr = clamp(r + delta, 0, 255);
        ng = clamp(g + delta, 0, 255);
        nb = clamp(b + delta, 0, 255);
      } else {
        const ratio = clamp(targetLuma / luma, 0.25, 3.5);
        nr = clamp(r * ratio, 0, 255);
        ng = clamp(g * ratio, 0, 255);
        nb = clamp(b * ratio, 0, 255);
      }
      rgba[idx] = lut[Math.round(nr)];
      rgba[idx + 1] = lut[Math.round(ng)];
      rgba[idx + 2] = lut[Math.round(nb)];
    }
  }
}

export function renderMediaRasterFrameToRgba(
  frame: Extract<MediaRasterFrame, { kind: "scalar16" | "multiband" }>,
  params: Pick<MediaEnhanceFullParams, "brightness" | "contrast" | "gamma" | "invert" | "clahe">,
): Uint8ClampedArray {
  const pixelCount = frame.width * frame.height;
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  if (frame.kind === "scalar16") {
    const low = frame.windowCenter - frame.windowWidth / 2;
    const span = Math.max(1e-6, frame.windowWidth);
    for (let i = 0; i < pixelCount; i += 1) {
      const norm = clamp((frame.data[i] - low) / span, 0, 1);
      const byte = Math.round(norm * 255);
      const o = i * 4;
      rgba[o] = byte;
      rgba[o + 1] = byte;
      rgba[o + 2] = byte;
      rgba[o + 3] = 255;
    }
  } else {
    const [rIdx, gIdx, bIdx] = frame.rgbIndices;
    const rBand = frame.bands[rIdx];
    const gBand = frame.bands[gIdx];
    const bBand = frame.bands[bIdx];
    const span = Math.max(1e-6, frame.max - frame.min);
    for (let i = 0; i < pixelCount; i += 1) {
      const o = i * 4;
      rgba[o] = Math.round(clamp(((rBand?.[i] ?? 0) - frame.min) / span, 0, 1) * 255);
      rgba[o + 1] = Math.round(clamp(((gBand?.[i] ?? 0) - frame.min) / span, 0, 1) * 255);
      rgba[o + 2] = Math.round(clamp(((bBand?.[i] ?? 0) - frame.min) / span, 0, 1) * 255);
      rgba[o + 3] = 255;
    }
  }
  applyToneAndClaheToRgba(rgba, frame.width, frame.height, params);
  return rgba;
}

export function enhanceCanvas2dInPlace(
  canvas: HTMLCanvasElement,
  params: MediaEnhanceFullParams,
): boolean {
  const w = canvas.width;
  const h = canvas.height;
  if (w <= 0 || h <= 0) return false;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return false;
  try {
    const imageData = ctx.getImageData(0, 0, w, h);
    applyToneAndClaheToRgba(imageData.data, w, h, params);
    ctx.putImageData(imageData, 0, 0);
    return true;
  } catch {
    return false;
  }
}

export function attachIsolatedKonvaLayerEnhancer(
  layer: Konva.Layer | null,
  params: MediaEnhanceFullParams,
): () => void {
  if (!layer) return () => undefined;
  const canvasEl = layer.getCanvas?.()._canvas as HTMLCanvasElement | undefined;
  if (!canvasEl) return () => undefined;

  const eventName = "draw.mediaEnhanceIsolated";
  layer.off(eventName);

  if (!needsPixelEnhancementPass(params)) {
    canvasEl.style.filter = params.rawCssFilter || "";
    layer.batchDraw?.();
    return () => {
      layer.off(eventName);
    };
  }

  canvasEl.style.filter = "";
  const onDraw = () => {
    const ok = enhanceCanvas2dInPlace(canvasEl, params);
    if (!ok) {
      canvasEl.style.filter = params.rawCssFilter || "";
    }
  };
  layer.on(eventName, onDraw);
  layer.batchDraw?.();

  return () => {
    layer.off(eventName, onDraw);
  };
}
