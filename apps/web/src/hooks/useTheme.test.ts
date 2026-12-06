import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

const { updatePreferences } = vi.hoisted(() => ({
  updatePreferences: vi.fn(),
}));
vi.mock("@/api/auth", async (importActual) => {
  const actual = await importActual<typeof import("@/api/auth")>();
  return { ...actual, authApi: { ...actual.authApi, updatePreferences } };
});

import type { MeResponse, ThemePref } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { useTheme } from "./useTheme";

function fakeUser(theme?: ThemePref): MeResponse {
  return {
    id: "u1",
    email: "a@b.c",
    name: "A",
    role: "employee",
    group_name: null,
    status: "active",
    created_at: "2026-01-01T00:00:00Z",
    preferences: theme ? { ui: { theme } } : {},
  };
}

type MockVTArg = (() => void) | { update: () => void; types?: string[] };

const originalMatchMedia = window.matchMedia;
const originalRAF = window.requestAnimationFrame;

function setStartViewTransition(fn: ((arg: MockVTArg) => unknown) | undefined) {
  if (fn === undefined) {
    Reflect.deleteProperty(document, "startViewTransition");
    return;
  }
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    writable: true,
    value: fn,
  });
}

function mockReducedMotion(matches: boolean) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  updatePreferences.mockReset().mockResolvedValue({});
  localStorage.clear();
  useAuthStore.setState({ token: null, user: null });
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-theme-switching");
  document.documentElement.removeAttribute("data-theme-transition");
  document.documentElement.removeAttribute("data-density");
  setStartViewTransition(undefined);
  mockReducedMotion(false);
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  window.requestAnimationFrame = originalRAF;
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-theme-switching");
  document.documentElement.removeAttribute("data-theme-transition");
  document.documentElement.removeAttribute("data-density");
  setStartViewTransition(undefined);
});

describe("useTheme", () => {
  it("登出态:setTheme 写 localStorage + data-theme,不调服务端", () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme("dark"));
    expect(localStorage.getItem("anno.theme")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(result.current.resolved).toBe("dark");
    expect(updatePreferences).not.toHaveBeenCalled();
  });

  it("登录态:setTheme PATCH 服务端 {ui:{theme}} 并乐观写入 authStore", () => {
    useAuthStore.setState({ token: "t", user: fakeUser() });
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme("light"));
    expect(updatePreferences).toHaveBeenCalledWith({ ui: { theme: "light" } });
    expect(useAuthStore.getState().user?.preferences?.ui?.theme).toBe("light");
  });

  it("登录用户带服务端主题 → 初始即采纳(覆盖本地缓存)", () => {
    localStorage.setItem("anno.theme", "light");
    useAuthStore.setState({ token: "t", user: fakeUser("dark") });
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("dark");
    expect(result.current.resolved).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("登录后服务端主题到达 → 采纳(post-mount hydration)", () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("system");
    act(() => useAuthStore.setState({ token: "t", user: fakeUser("dark") }));
    expect(result.current.theme).toBe("dark");
  });

  it("支持 Origin Bloom View Transition，并同步更新同页多个 useTheme 消费者且清理标记", async () => {
    let resolveReady!: () => void;
    let resolveFinished!: () => void;
    let switchingDuringUpdate = false;
    let receivedTypes: string[] | undefined;

    const startViewTransition = vi.fn((arg: MockVTArg) => {
      const update = typeof arg === "function" ? arg : arg.update;
      receivedTypes = typeof arg === "function" ? undefined : arg.types;
      update();
      switchingDuringUpdate = document.documentElement.hasAttribute("data-theme-switching");
      return {
        ready: new Promise<void>((resolve) => {
          resolveReady = resolve;
        }),
        finished: new Promise<void>((resolve) => {
          resolveFinished = resolve;
        }),
      };
    });
    setStartViewTransition(startViewTransition);

    const first = renderHook(() => useTheme());
    const second = renderHook(() => useTheme());
    expect(first.result.current.resolved).toBe("light");

    act(() => {
      first.result.current.setTheme("dark", { origin: { x: 1200, y: 24 } });
    });

    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(receivedTypes).toEqual(["theme"]);
    expect(switchingDuringUpdate).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themeTransition).toBe("radial");
    expect(document.documentElement.style.getPropertyValue("--sc-theme-origin-x")).toBe("1200px");
    expect(document.documentElement.style.getPropertyValue("--sc-theme-origin-y")).toBe("24px");
    expect(first.result.current.resolved).toBe("dark");
    expect(second.result.current.resolved).toBe("dark");

    await act(async () => {
      resolveReady();
      await Promise.resolve();
    });
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(false);
    expect(document.documentElement.dataset.themeTransition).toBe("radial");

    await act(async () => {
      resolveFinished();
      await Promise.resolve();
    });
    expect(document.documentElement.hasAttribute("data-theme-transition")).toBe(false);
  });

  it("减动效下跳过 View Transition 并通过单帧抑制切换主题", () => {
    mockReducedMotion(true);
    const startViewTransition = vi.fn();
    setStartViewTransition(startViewTransition);
    const rafQueue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme("dark"));

    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(true);
    expect(document.documentElement.hasAttribute("data-theme-transition")).toBe(false);

    act(() => {
      for (const cb of rafQueue) cb(16);
    });
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(false);
  });

  it("工作台密度下强制跳过 View Transition", () => {
    const startViewTransition = vi.fn();
    setStartViewTransition(startViewTransition);
    const wb = document.createElement("div");
    wb.dataset.density = "workbench";
    document.body.appendChild(wb);

    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme("dark", { origin: { x: 800, y: 20 } }));

    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.hasAttribute("data-theme-transition")).toBe(false);
  });

  it("startViewTransition 对象参数不支持时回退函数形式，彻底抛错时回退单帧抑制", async () => {
    const startViewTransition = vi.fn((arg: MockVTArg) => {
      if (typeof arg !== "function") {
        throw new TypeError("object options unsupported");
      }
      arg();
      return { ready: Promise.resolve(), finished: Promise.resolve() };
    });
    setStartViewTransition(startViewTransition);

    const { result } = renderHook(() => useTheme());
    await act(async () => {
      result.current.setTheme("dark");
      await Promise.resolve();
    });
    expect(startViewTransition).toHaveBeenCalledTimes(2);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.hasAttribute("data-theme-transition")).toBe(false);

    const throwingVT = vi.fn(() => {
      throw new Error("transition failed");
    });
    setStartViewTransition(throwingVT);
    const rafQueue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    act(() => result.current.setTheme("light"));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.hasAttribute("data-theme-transition")).toBe(false);
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(true);

    act(() => {
      for (const cb of rafQueue) cb(16);
    });
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(false);
  });

  it("连续快速切换 5 次后不残留过渡标记", async () => {
    const finishResolvers: Array<() => void> = [];
    const startViewTransition = vi.fn((arg: MockVTArg) => {
      const update = typeof arg === "function" ? arg : arg.update;
      update();
      return {
        ready: Promise.resolve(),
        finished: new Promise<void>((resolve) => {
          finishResolvers.push(resolve);
        }),
      };
    });
    setStartViewTransition(startViewTransition);

    const { result } = renderHook(() => useTheme());
    const sequence: Array<"dark" | "light"> = ["dark", "light", "dark", "light", "dark"];
    for (const next of sequence) {
      act(() => result.current.setTheme(next));
    }

    await act(async () => {
      finishResolvers[0]?.();
      await Promise.resolve();
    });
    expect(document.documentElement.dataset.themeTransition).toBe("radial");

    await act(async () => {
      for (const resolve of finishResolvers.slice(1)) resolve();
      await Promise.resolve();
    });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.hasAttribute("data-theme-transition")).toBe(false);
    expect(document.documentElement.hasAttribute("data-theme-switching")).toBe(false);
  });
});
