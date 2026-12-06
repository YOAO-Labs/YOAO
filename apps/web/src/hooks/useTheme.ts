import { useCallback, useEffect, useState } from "react";
import { flushSync } from "react-dom";

import { authApi, type ThemePref } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";

export type { ThemePref };
export type Resolved = "light" | "dark";

export interface ThemeTransitionOptions {
  origin?: HTMLElement | { x: number; y: number } | null;
  transition?: "auto" | "instant";
}

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (
    arg: (() => void) | { update: () => void; types?: string[] },
  ) => ViewTransitionLike;
};

const STORAGE_KEY = "anno.theme";
const listeners = new Set<(pref: ThemePref) => void>();
let transitionGeneration = 0;

function readLocalPref(): ThemePref {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    /* SSR / private mode */
  }
  return "system";
}

function writeLocalPref(pref: ThemePref) {
  try {
    localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    /* ignore */
  }
}

function systemResolved(): Resolved {
  if (typeof window === "undefined" || !window.matchMedia) return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function resolvePref(pref: ThemePref, systemTheme: Resolved = systemResolved()): Resolved {
  return pref === "system" ? systemTheme : pref;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isWorkbenchDensity(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.documentElement.dataset.density === "workbench" ||
    document.querySelector('[data-density="workbench"]') !== null
  );
}

function applyTheme(resolved: Resolved) {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolved;
}

function broadcastPref(next: ThemePref) {
  for (const listener of listeners) {
    listener(next);
  }
}

function clearTransitionMarkers(gen: number) {
  if (typeof document === "undefined" || transitionGeneration !== gen) return;
  delete document.documentElement.dataset.themeTransition;
  delete document.documentElement.dataset.themeSwitching;
}

function applyWithInstantSuppression(resolved: Resolved, commit: () => void) {
  if (typeof document === "undefined") {
    commit();
    return;
  }
  const gen = ++transitionGeneration;
  const root = document.documentElement;
  delete root.dataset.themeTransition;
  root.dataset.themeSwitching = "";
  root.dataset.theme = resolved;
  commit();
  void getComputedStyle(root).color;
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      if (transitionGeneration === gen) delete root.dataset.themeSwitching;
    });
  } else {
    delete root.dataset.themeSwitching;
  }
}

function resolveOrigin(origin?: HTMLElement | { x: number; y: number } | null): {
  x: number;
  y: number;
} {
  const fallbackX = typeof window !== "undefined" ? window.innerWidth / 2 : 0;
  const fallbackY = typeof window !== "undefined" ? window.innerHeight / 2 : 0;
  if (!origin) return { x: fallbackX, y: fallbackY };
  if (typeof HTMLElement !== "undefined" && origin instanceof HTMLElement) {
    const rect = origin.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return { x: fallbackX, y: fallbackY };
  }
  if ("x" in origin && "y" in origin) {
    return { x: origin.x, y: origin.y };
  }
  return { x: fallbackX, y: fallbackY };
}

function startTypedViewTransition(update: () => void): ViewTransitionLike | null {
  if (typeof document === "undefined") return null;
  const doc = document as DocumentWithViewTransition;
  if (typeof doc.startViewTransition !== "function") return null;
  try {
    return doc.startViewTransition({ update, types: ["theme"] });
  } catch {
    try {
      return doc.startViewTransition(update);
    } catch {
      return null;
    }
  }
}

function applyThemeTransition(
  nextResolved: Resolved,
  commit: () => void,
  options?: ThemeTransitionOptions,
) {
  if (typeof document === "undefined") {
    commit();
    return;
  }
  const root = document.documentElement;
  const prevResolved = root.dataset.theme;
  if (prevResolved === nextResolved) {
    commit();
    return;
  }

  const canUseViewTransition =
    options?.transition !== "instant" &&
    !isWorkbenchDensity() &&
    !prefersReducedMotion() &&
    document.visibilityState !== "hidden" &&
    typeof (document as DocumentWithViewTransition).startViewTransition === "function";

  if (!canUseViewTransition) {
    applyWithInstantSuppression(nextResolved, commit);
    return;
  }

  const gen = ++transitionGeneration;
  const { x, y } = resolveOrigin(options?.origin);
  const maxR = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
  root.style.setProperty("--sc-theme-origin-x", `${Math.round(x)}px`);
  root.style.setProperty("--sc-theme-origin-y", `${Math.round(y)}px`);
  root.style.setProperty("--sc-theme-origin-r", `${Math.ceil(maxR)}px`);
  root.dataset.themeTransition = "radial";

  let committed = false;
  const runCommit = () => {
    if (committed) return;
    committed = true;
    commit();
  };

  const transition = startTypedViewTransition(() => {
    root.dataset.themeSwitching = "";
    root.dataset.theme = nextResolved;
    flushSync(runCommit);
    void getComputedStyle(root).color;
  });

  if (!transition) {
    clearTransitionMarkers(gen);
    applyWithInstantSuppression(nextResolved, runCommit);
    return;
  }

  void Promise.resolve(transition.ready)
    .catch(() => {})
    .finally(() => {
      if (transitionGeneration === gen) delete root.dataset.themeSwitching;
    });

  void Promise.resolve(transition.finished)
    .catch(() => {})
    .finally(() => {
      clearTransitionMarkers(gen);
    });
}

export function useTheme() {
  const serverTheme = useAuthStore((s) => s.user?.preferences?.ui?.theme);

  const [pref, setPrefState] = useState<ThemePref>(() => serverTheme ?? readLocalPref());
  const [systemTheme, setSystemTheme] = useState<Resolved>(() => systemResolved());
  const resolved: Resolved = resolvePref(pref, systemTheme);

  useEffect(() => {
    listeners.add(setPrefState);
    return () => {
      listeners.delete(setPrefState);
    };
  }, []);

  useEffect(() => {
    if (serverTheme && serverTheme !== pref) setPrefState(serverTheme);
  }, [serverTheme, pref]);

  useEffect(() => {
    writeLocalPref(pref);
    applyTheme(resolved);
  }, [pref, resolved]);

  useEffect(() => {
    if (pref !== "system") return;
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      const nextSystem: Resolved = mql.matches ? "dark" : "light";
      applyWithInstantSuppression(nextSystem, () => setSystemTheme(nextSystem));
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    return undefined;
  }, [pref]);

  const setTheme = useCallback((next: ThemePref, options?: ThemeTransitionOptions) => {
    writeLocalPref(next);
    const nextResolved = resolvePref(next);
    const commit = () => {
      setPrefState(next);
      broadcastPref(next);
      const { user, setUser } = useAuthStore.getState();
      if (user) {
        const prevPrefs = user.preferences ?? {};
        setUser({
          ...user,
          preferences: { ...prevPrefs, ui: { ...prevPrefs.ui, theme: next } },
        });
      }
    };

    applyThemeTransition(nextResolved, commit, options);

    if (useAuthStore.getState().user) {
      void authApi.updatePreferences({ ui: { theme: next } }).catch(() => {});
    }
  }, []);

  return { theme: pref, resolved, setTheme };
}

export function initThemeFromStorage(): Resolved {
  const pref = readLocalPref();
  const resolved: Resolved = resolvePref(pref);
  applyTheme(resolved);
  return resolved;
}
