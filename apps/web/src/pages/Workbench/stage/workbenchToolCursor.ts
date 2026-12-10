export type WorkbenchCursorToolId =
  | "box"
  | "rotated-box"
  | "polygon"
  | "polyline"
  | "keypoint"
  | "mask"
  | "canvas"
  | "smart-point"
  | "smart-box"
  | "smart-scribble"
  | "exemplar"
  | "magic-box"
  | "text-prompt"
  | "track"
  | "polygon-track"
  | "polyline-track"
  | "mask-track"
  | "3d-box"
  | "3d-point-mask"
  | "3d-measure";

export interface WorkbenchToolCursorOptions {
  polarity?: "positive" | "negative";
  maskSubtool?: string | null;
}

const ACCENT_DRAW = "#38bdf8";
const ACCENT_AI = "#60a5fa";
const ACCENT_AI_POSITIVE = "#34d399";
const ACCENT_AI_NEGATIVE = "#fb7185";
const ACCENT_TRACK = "#a78bfa";
const ACCENT_THREED = "#f59e0b";

const CURSOR_CACHE = new Map<string, string>();

function accentFor(tool: WorkbenchCursorToolId, polarity?: "positive" | "negative"): string {
  switch (tool) {
    case "smart-point":
      return polarity === "negative" ? ACCENT_AI_NEGATIVE : ACCENT_AI_POSITIVE;
    case "smart-box":
    case "smart-scribble":
    case "exemplar":
    case "magic-box":
    case "text-prompt":
      return ACCENT_AI;
    case "track":
    case "polygon-track":
    case "polyline-track":
    case "mask-track":
      return ACCENT_TRACK;
    case "3d-box":
    case "3d-point-mask":
    case "3d-measure":
      return ACCENT_THREED;
    default:
      return ACCENT_DRAW;
  }
}

function glyphMarkupFor(
  tool: WorkbenchCursorToolId,
  accent: string,
  options?: WorkbenchToolCursorOptions,
): string {
  switch (tool) {
    case "box":
    case "track":
      return [
        `<rect x="18.2" y="18.7" width="8.6" height="7.6" rx="1" fill="none" stroke="#f8fafc" stroke-width="1.25"/>`,
        `<circle cx="18.2" cy="18.7" r="1.15" fill="${accent}"/>`,
        `<circle cx="26.8" cy="26.3" r="1.15" fill="${accent}"/>`,
      ].join("");

    case "rotated-box":
      return [
        `<g transform="rotate(-18 22.5 22.5)">`,
        `<rect x="18.5" y="19.3" width="8" height="6.4" rx="0.8" fill="none" stroke="#f8fafc" stroke-width="1.2"/>`,
        `<line x1="22.5" y1="19.3" x2="22.5" y2="17" stroke="${accent}" stroke-width="1.1"/>`,
        `<circle cx="22.5" cy="16.8" r="1.1" fill="${accent}"/>`,
        `</g>`,
      ].join("");

    case "polygon":
    case "polygon-track":
      return [
        `<polygon points="22.5,17.8 26.8,20.2 26.2,25.5 19.2,26.4 18,21.4" fill="none" stroke="#f8fafc" stroke-width="1.2" stroke-linejoin="round"/>`,
        `<circle cx="22.5" cy="17.8" r="1.1" fill="${accent}"/>`,
        `<circle cx="26.8" cy="20.2" r="1.1" fill="${accent}"/>`,
        `<circle cx="19.2" cy="26.4" r="1.1" fill="${accent}"/>`,
      ].join("");

    case "polyline":
    case "polyline-track":
      return [
        `<polyline points="18,25.6 20.8,20 24.1,24.4 27,18.8" fill="none" stroke="#f8fafc" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>`,
        `<circle cx="18" cy="25.6" r="1.15" fill="${accent}"/>`,
        `<circle cx="20.8" cy="20" r="1.1" fill="${accent}"/>`,
        `<circle cx="27" cy="18.8" r="1.15" fill="${accent}"/>`,
      ].join("");

    case "keypoint":
      return [
        `<line x1="18.6" y1="25.4" x2="22.5" y2="19.4" stroke="#f8fafc" stroke-width="1.15" stroke-linecap="round"/>`,
        `<line x1="22.5" y1="19.4" x2="26.4" y2="24.2" stroke="#f8fafc" stroke-width="1.15" stroke-linecap="round"/>`,
        `<circle cx="22.5" cy="19.4" r="1.35" fill="${accent}"/>`,
        `<circle cx="18.6" cy="25.4" r="1.2" fill="#f8fafc"/>`,
        `<circle cx="26.4" cy="24.2" r="1.2" fill="#f8fafc"/>`,
      ].join("");

    case "canvas":
      return [
        `<path d="M18 25.5 C20 21, 23 24.5, 26.8 18.8" fill="none" stroke="#f8fafc" stroke-width="1.35" stroke-linecap="round"/>`,
        `<circle cx="26.8" cy="18.8" r="1.25" fill="${accent}"/>`,
      ].join("");

    case "mask":
    case "mask-track": {
      const subtool = options?.maskSubtool ?? "";
      if (subtool.includes("lasso")) {
        return [
          `<ellipse cx="22.5" cy="21.8" rx="4.2" ry="3.2" fill="none" stroke="#f8fafc" stroke-width="1.2" stroke-dasharray="2 1.2"/>`,
          `<circle cx="22.5" cy="25.6" r="1.2" fill="${accent}"/>`,
        ].join("");
      }
      if (subtool.includes("wand")) {
        return [
          `<line x1="18.4" y1="26.6" x2="24.4" y2="20.6" stroke="#f8fafc" stroke-width="1.35" stroke-linecap="round"/>`,
          `<path d="M25.6 17.6 L26.2 19.2 L27.8 19.8 L26.2 20.4 L25.6 22 L25 20.4 L23.4 19.8 L25 19.2 Z" fill="${accent}"/>`,
        ].join("");
      }
      if (subtool.includes("fill") || subtool.includes("bucket")) {
        return [
          `<path d="M22.5 17.8 C22.5 17.8 26.2 21.8 26.2 24.1 C26.2 26.1 24.5 27.4 22.5 27.4 C20.5 27.4 18.8 26.1 18.8 24.1 C18.8 21.8 22.5 17.8 22.5 17.8 Z" fill="${accent}" fill-opacity="0.35" stroke="#f8fafc" stroke-width="1.2"/>`,
        ].join("");
      }
      if (subtool.includes("slice")) {
        return [
          `<line x1="18.2" y1="26.6" x2="26.8" y2="18.4" stroke="${accent}" stroke-width="1.35" stroke-dasharray="2.2 1.4" stroke-linecap="round"/>`,
          `<circle cx="18.6" cy="26.2" r="1.1" fill="#f8fafc"/>`,
          `<circle cx="26.4" cy="18.8" r="1.1" fill="#f8fafc"/>`,
        ].join("");
      }
      return [
        `<rect x="18.3" y="18.3" width="8.4" height="8.4" rx="1.6" fill="${accent}" fill-opacity="0.28" stroke="#f8fafc" stroke-width="1.2"/>`,
        `<circle cx="22.5" cy="22.5" r="2" fill="${accent}"/>`,
      ].join("");
    }

    case "smart-point":
      return options?.polarity === "negative"
        ? [
            `<line x1="19" y1="22.5" x2="26" y2="22.5" stroke="${accent}" stroke-width="1.8" stroke-linecap="round"/>`,
          ].join("")
        : [
            `<line x1="22.5" y1="19" x2="22.5" y2="26" stroke="${accent}" stroke-width="1.7" stroke-linecap="round"/>`,
            `<line x1="19" y1="22.5" x2="26" y2="22.5" stroke="${accent}" stroke-width="1.7" stroke-linecap="round"/>`,
          ].join("");

    case "smart-box":
      return [
        `<rect x="18.3" y="19" width="7.4" height="6.8" rx="0.9" fill="none" stroke="#f8fafc" stroke-width="1.15" stroke-dasharray="2 1.2"/>`,
        `<path d="M26 17.3 L26.5 18.6 L27.8 19.1 L26.5 19.6 L26 20.9 L25.5 19.6 L24.2 19.1 L25.5 18.6 Z" fill="${accent}"/>`,
      ].join("");

    case "smart-scribble":
      return [
        `<path d="M18 25 C19.6 20.8, 21.4 25.4, 23.2 21.2 C24.6 18.4, 26.2 21.5, 27 19.2" fill="none" stroke="#f8fafc" stroke-width="1.25" stroke-linecap="round"/>`,
        `<circle cx="26.5" cy="18.6" r="1.2" fill="${accent}"/>`,
      ].join("");

    case "exemplar":
      return [
        `<rect x="18" y="20.4" width="5.4" height="5.4" rx="0.8" fill="none" stroke="#f8fafc" stroke-width="1.15"/>`,
        `<rect x="21.4" y="18.2" width="5.4" height="5.4" rx="0.8" fill="${accent}" fill-opacity="0.25" stroke="${accent}" stroke-width="1.15"/>`,
      ].join("");

    case "magic-box":
      return [
        `<path d="M18.3 21.2 V18.8 H20.7 M24.3 18.8 H26.7 V21.2 M26.7 23.8 V26.2 H24.3 M20.7 26.2 H18.3 V23.8" fill="none" stroke="#f8fafc" stroke-width="1.2" stroke-linecap="round"/>`,
        `<path d="M22.5 20.2 L23.1 21.9 L24.8 22.5 L23.1 23.1 L22.5 24.8 L21.9 23.1 L20.2 22.5 L21.9 21.9 Z" fill="${accent}"/>`,
      ].join("");

    case "text-prompt":
      return [
        `<path d="M19 19.3 H25.2 M22.1 19.3 V26" fill="none" stroke="#f8fafc" stroke-width="1.4" stroke-linecap="round"/>`,
        `<circle cx="26.2" cy="18.6" r="1.15" fill="${accent}"/>`,
      ].join("");

    case "3d-box":
      return [
        `<polygon points="22.5,17.8 26.7,20 26.7,24.8 22.5,27 18.3,24.8 18.3,20" fill="none" stroke="#f8fafc" stroke-width="1.15" stroke-linejoin="round"/>`,
        `<polyline points="18.3,20 22.5,22.2 26.7,20" fill="none" stroke="${accent}" stroke-width="1.1"/>`,
        `<line x1="22.5" y1="22.2" x2="22.5" y2="27" stroke="${accent}" stroke-width="1.1"/>`,
      ].join("");

    case "3d-point-mask":
      return [
        `<circle cx="22.5" cy="22.5" r="4.2" fill="none" stroke="#f8fafc" stroke-width="1.1" stroke-dasharray="2 1.3"/>`,
        `<circle cx="21" cy="21.4" r="1" fill="${accent}"/>`,
        `<circle cx="24" cy="21.6" r="1" fill="${accent}"/>`,
        `<circle cx="22.4" cy="24" r="1" fill="${accent}"/>`,
      ].join("");

    case "3d-measure":
      return [
        `<line x1="18.5" y1="26.2" x2="26.5" y2="18.8" stroke="#f8fafc" stroke-width="1.35" stroke-linecap="round"/>`,
        `<line x1="20.4" y1="24.4" x2="21.6" y2="25.6" stroke="${accent}" stroke-width="1.1" stroke-linecap="round"/>`,
        `<line x1="22.5" y1="22.5" x2="23.7" y2="23.7" stroke="${accent}" stroke-width="1.1" stroke-linecap="round"/>`,
        `<line x1="24.6" y1="20.6" x2="25.8" y2="21.8" stroke="${accent}" stroke-width="1.1" stroke-linecap="round"/>`,
      ].join("");
  }
}

export function buildWorkbenchToolCursorSvg(
  tool: WorkbenchCursorToolId,
  options?: WorkbenchToolCursorOptions,
): string {
  const accent = accentFor(tool, options?.polarity);
  const glyph = glyphMarkupFor(tool, accent, options);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">`,
    `<g stroke="#0b0d12" stroke-width="2.6" stroke-linecap="round">`,
    `<line x1="9" y1="2" x2="9" y2="6.4"/>`,
    `<line x1="9" y1="11.6" x2="9" y2="16"/>`,
    `<line x1="2" y1="9" x2="6.4" y2="9"/>`,
    `<line x1="11.6" y1="9" x2="16" y2="9"/>`,
    `</g>`,
    `<g stroke="#ffffff" stroke-width="1.2" stroke-linecap="round">`,
    `<line x1="9" y1="2" x2="9" y2="6.4"/>`,
    `<line x1="9" y1="11.6" x2="9" y2="16"/>`,
    `<line x1="2" y1="9" x2="6.4" y2="9"/>`,
    `<line x1="11.6" y1="9" x2="16" y2="9"/>`,
    `</g>`,
    `<rect x="15" y="15" width="15" height="15" rx="4" fill="#111318" fill-opacity="0.92" stroke="${accent}" stroke-opacity="0.88" stroke-width="1"/>`,
    glyph,
    `</svg>`,
  ].join("");
}

export function resolveWorkbenchToolCursor(
  tool: WorkbenchCursorToolId,
  options?: WorkbenchToolCursorOptions,
): string {
  const key = `${tool}:${options?.polarity ?? ""}:${options?.maskSubtool ?? ""}`;
  const cached = CURSOR_CACHE.get(key);
  if (cached) return cached;
  const svg = buildWorkbenchToolCursorSvg(tool, options);
  const value = `url("data:image/svg+xml,${encodeURIComponent(svg)}") 9 9, crosshair`;
  CURSOR_CACHE.set(key, value);
  return value;
}

const CURSOR_TOOL_IDS = new Set<string>([
  "box",
  "rotated-box",
  "polygon",
  "polyline",
  "keypoint",
  "mask",
  "canvas",
  "smart-point",
  "smart-box",
  "smart-scribble",
  "exemplar",
  "magic-box",
  "text-prompt",
  "track",
  "polygon-track",
  "polyline-track",
  "mask-track",
  "3d-box",
  "3d-point-mask",
  "3d-measure",
]);

export function isWorkbenchCursorToolId(tool: string): tool is WorkbenchCursorToolId {
  return CURSOR_TOOL_IDS.has(tool);
}
