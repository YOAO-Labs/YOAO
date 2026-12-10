import { useSyncExternalStore } from "react";
import type { ClassesConfig } from "@/api/projects";
import { classColor, colorToHex } from "../stage/colors";

export type ObjectColorMode = "class" | "random";

export interface ObjectColorModeState {
  readonly mode: ObjectColorMode;
  readonly seed: number;
}

export type FocusSelectionBehavior = "center" | "zoom";
export type EffectiveFocusSelectionMode = "off" | FocusSelectionBehavior;

const OBJECT_COLOR_STORAGE_KEY = "aap.workbench.objectColorMode.v1";
const FOCUS_BEHAVIOR_STORAGE_KEY = "aap.workbench.focusSelectionBehavior.v1";

const DEFAULT_OBJECT_COLOR_STATE: ObjectColorModeState = {
  mode: "class",
  seed: 1,
};

const DEFAULT_FOCUS_BEHAVIOR: FocusSelectionBehavior = "zoom";

const RANDOM_LIGHTNESS_BANDS = [0.58, 0.64, 0.7, 0.75] as const;
const RANDOM_CHROMA_BANDS = [0.22, 0.19, 0.16, 0.24] as const;

const colorListeners = new Set<() => void>();
const focusListeners = new Set<() => void>();

let cachedColorState: ObjectColorModeState | null = null;
let cachedFocusBehavior: FocusSelectionBehavior | null = null;

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = (h * 16777619) >>> 0;
  }
  return h;
}

function mixHash(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

function readStoredObjectColorState(): ObjectColorModeState {
  if (typeof window === "undefined") return DEFAULT_OBJECT_COLOR_STATE;
  try {
    const raw = window.localStorage.getItem(OBJECT_COLOR_STORAGE_KEY);
    if (!raw) return DEFAULT_OBJECT_COLOR_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_OBJECT_COLOR_STATE;
    const rec = parsed as { mode?: unknown; seed?: unknown };
    const mode: ObjectColorMode = rec.mode === "random" ? "random" : "class";
    const seed =
      typeof rec.seed === "number" && Number.isFinite(rec.seed) && rec.seed >= 1
        ? Math.floor(rec.seed)
        : 1;
    return { mode, seed };
  } catch {
    return DEFAULT_OBJECT_COLOR_STATE;
  }
}

function persistObjectColorState(next: ObjectColorModeState): void {
  cachedColorState = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(OBJECT_COLOR_STORAGE_KEY, JSON.stringify(next));
    } catch {
      return;
    }
  }
  colorListeners.forEach((fn) => fn());
}

export function getObjectColorModeState(): ObjectColorModeState {
  if (!cachedColorState) cachedColorState = readStoredObjectColorState();
  return cachedColorState;
}

export function setObjectColorMode(mode: ObjectColorMode): void {
  const cur = getObjectColorModeState();
  if (cur.mode === mode) return;
  persistObjectColorState({ ...cur, mode });
}

export function reshuffleObjectColorSeed(): void {
  const cur = getObjectColorModeState();
  persistObjectColorState({ mode: "random", seed: cur.seed + 1 });
}

export function toggleOrReshuffleObjectColorMode(): void {
  const cur = getObjectColorModeState();
  if (cur.mode === "class") {
    persistObjectColorState({ mode: "random", seed: cur.seed });
  } else {
    persistObjectColorState({ mode: "random", seed: cur.seed + 1 });
  }
}

export function cycleObjectColorMode(): void {
  const cur = getObjectColorModeState();
  persistObjectColorState({
    mode: cur.mode === "class" ? "random" : "class",
    seed: cur.seed,
  });
}

export function resetObjectColorModeCacheForTests(): void {
  cachedColorState = null;
  cachedFocusBehavior = null;
}

function subscribeObjectColorMode(fn: () => void): () => void {
  colorListeners.add(fn);
  return () => {
    colorListeners.delete(fn);
  };
}

export function useObjectColorMode(): ObjectColorModeState {
  return useSyncExternalStore(
    subscribeObjectColorMode,
    getObjectColorModeState,
    () => DEFAULT_OBJECT_COLOR_STATE,
  );
}

export function seededObjectColor(objectId: string, seed: number): string {
  const hash = mixHash(hashString(`obj:${seed}:${objectId}`));
  const hue = ((hash & 0xffff) / 0x10000) * 360;
  const lightness = RANDOM_LIGHTNESS_BANDS[(hash >>> 16) % RANDOM_LIGHTNESS_BANDS.length];
  const chroma = RANDOM_CHROMA_BANDS[(hash >>> 19) % RANDOM_CHROMA_BANDS.length];
  return `oklch(${lightness.toFixed(2)} ${chroma.toFixed(2)} ${hue.toFixed(2)})`;
}

export function resolveObjectColor(
  objectId: string | null | undefined,
  className: string,
  state: ObjectColorModeState = getObjectColorModeState(),
  config?: ClassesConfig,
): string {
  if (state.mode === "random" && objectId) {
    return seededObjectColor(objectId, state.seed);
  }
  return classColor(className, config);
}

export function resolveObjectColorForCanvas(
  objectId: string | null | undefined,
  className: string,
  state: ObjectColorModeState = getObjectColorModeState(),
  config?: ClassesConfig,
): string {
  return colorToHex(resolveObjectColor(objectId, className, state, config));
}

function readStoredFocusBehavior(): FocusSelectionBehavior {
  if (typeof window === "undefined") return DEFAULT_FOCUS_BEHAVIOR;
  try {
    const raw = window.localStorage.getItem(FOCUS_BEHAVIOR_STORAGE_KEY);
    return raw === "center" ? "center" : "zoom";
  } catch {
    return DEFAULT_FOCUS_BEHAVIOR;
  }
}

export function getFocusSelectionBehavior(): FocusSelectionBehavior {
  if (!cachedFocusBehavior) cachedFocusBehavior = readStoredFocusBehavior();
  return cachedFocusBehavior;
}

export function setFocusSelectionBehavior(next: FocusSelectionBehavior): void {
  if (cachedFocusBehavior === next) return;
  cachedFocusBehavior = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(FOCUS_BEHAVIOR_STORAGE_KEY, next);
    } catch {
      return;
    }
  }
  focusListeners.forEach((fn) => fn());
}

function subscribeFocusBehavior(fn: () => void): () => void {
  focusListeners.add(fn);
  return () => {
    focusListeners.delete(fn);
  };
}

export function useFocusSelectionBehavior(): FocusSelectionBehavior {
  return useSyncExternalStore(
    subscribeFocusBehavior,
    getFocusSelectionBehavior,
    () => DEFAULT_FOCUS_BEHAVIOR,
  );
}

export function resolveEffectiveFocusSelectionMode(
  enabled: boolean,
  behavior: FocusSelectionBehavior,
): EffectiveFocusSelectionMode {
  return enabled ? behavior : "off";
}
