import type { Viewport } from "../state/useViewportTransform";

export interface MediaEnhanceParams {
  brightness: number;
  contrast: number;
  invert: boolean;
  custom: boolean;
}

export interface MediaEnhancePreset {
  readonly id: string;
  readonly label: string;
  readonly filter: string;
}

export const MEDIA_ENHANCE_PRESETS: readonly MediaEnhancePreset[] = [
  { id: "default", label: "默认", filter: "" },
  { id: "bright", label: "提亮暗部", filter: "brightness(1.3) contrast(1.15)" },
  { id: "contrast", label: "高对比", filter: "contrast(1.4)" },
  { id: "invert", label: "反色", filter: "invert(1)" },
];

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

function parseNumericToken(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const pct = Number(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? pct / 100 : null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

export function parseCssImageFilter(raw: string): MediaEnhanceParams {
  const source = raw.trim();
  if (!source) {
    return { brightness: 1, contrast: 1, invert: false, custom: false };
  }

  let brightness = 1;
  let contrast = 1;
  let invert = false;
  let custom = false;

  const fnRegex = /([a-z-]+)\(([^)]*)\)/gi;
  let consumed = "";
  let match: RegExpExecArray | null;
  while ((match = fnRegex.exec(source)) !== null) {
    consumed += match[0];
    const fn = match[1].toLowerCase();
    const arg = match[2];
    if (fn === "brightness") {
      const val = parseNumericToken(arg);
      if (val !== null) brightness = clamp(Number(val.toFixed(2)), 0.5, 2);
      else custom = true;
    } else if (fn === "contrast") {
      const val = parseNumericToken(arg);
      if (val !== null) contrast = clamp(Number(val.toFixed(2)), 0.5, 2);
      else custom = true;
    } else if (fn === "invert") {
      const val = parseNumericToken(arg);
      if (val !== null) invert = val >= 0.5;
      else custom = true;
    } else {
      custom = true;
    }
  }

  if (consumed.replace(/\s+/g, "") !== source.replace(/\s+/g, "")) {
    custom = true;
  }

  return { brightness, contrast, invert, custom };
}

export function serializeCssImageFilter(params: {
  brightness: number;
  contrast: number;
  invert: boolean;
}): string {
  const parts: string[] = [];
  const brightness = Number(clamp(params.brightness, 0.5, 2).toFixed(2));
  const contrast = Number(clamp(params.contrast, 0.5, 2).toFixed(2));
  if (Math.abs(brightness - 1) >= 0.01) parts.push(`brightness(${brightness})`);
  if (Math.abs(contrast - 1) >= 0.01) parts.push(`contrast(${contrast})`);
  if (params.invert) parts.push("invert(1)");
  return parts.join(" ");
}

export function zoomViewportAroundCenter(
  cur: Viewport,
  nextScale: number,
  vpSize: { w: number; h: number },
): Viewport {
  if (cur.scale <= 0 || vpSize.w <= 0 || vpSize.h <= 0) {
    return { ...cur, scale: nextScale };
  }
  const cx = vpSize.w / 2;
  const cy = vpSize.h / 2;
  const imgX = (cx - cur.tx) / cur.scale;
  const imgY = (cy - cur.ty) / cur.scale;
  return {
    scale: nextScale,
    tx: cx - imgX * nextScale,
    ty: cy - imgY * nextScale,
  };
}

export function fitZoomPresetViewport(
  scale: number,
  vpSize: { w: number; h: number },
  mediaSize: { w: number; h: number },
): Viewport {
  if (vpSize.w <= 0 || vpSize.h <= 0 || mediaSize.w <= 0 || mediaSize.h <= 0) {
    return { scale, tx: 0, ty: 0 };
  }
  return {
    scale,
    tx: (vpSize.w - mediaSize.w * scale) / 2,
    ty: (vpSize.h - mediaSize.h * scale) / 2,
  };
}

export function stepFillOpacity(current: number, deltaY: number): number {
  const step = deltaY < 0 ? 0.05 : -0.05;
  return Number(clamp(current + step, 0, 0.8).toFixed(2));
}
