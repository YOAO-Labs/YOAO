import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeResponse, UserPreferencesPatch } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { useAiToolParamPrefs } from "./useAiToolParamPrefs";

let serverPrefs: { ai: { params_by_backend: Record<string, Record<string, unknown>> } };
let patches: UserPreferencesPatch[];
let client: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  localStorage.clear();
  useAuthStore.getState().setAuth("alice-token", { id: "alice" } as MeResponse);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  patches = [];
  serverPrefs = {
    ai: {
      params_by_backend: {
        "backend-untouched": { iou: 0.45 },
        "backend-a": { simplify_tolerance: 1.5 },
      },
    },
  };
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    expect(path).toBe("/api/v1/auth/me/preferences");
    if (init?.method !== "PATCH") {
      return Response.json(serverPrefs);
    }
    const payload = JSON.parse(String(init.body)) as UserPreferencesPatch;
    patches.push(payload);
    return Response.json(serverPrefs);
  });
});

afterEach(() => {
  cleanup();
  client.clear();
  useAuthStore.getState().logout();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useAiToolParamPrefs", () => {
  it("merges dirty per-backend writes and patches only modified backends", async () => {
    const { result, rerender, unmount } = renderHook(
      ({ backendId }: { backendId: string | null }) => useAiToolParamPrefs(backendId),
      { initialProps: { backendId: "backend-a" }, wrapper },
    );

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.savedParams).toEqual({ simplify_tolerance: 1.5 });

    vi.useFakeTimers();
    act(() => {
      result.current.save({ simplify_tolerance: 2.5 });
    });
    rerender({ backendId: "backend-b" });
    act(() => {
      result.current.save({ refine_holes: true });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });

    expect(patches).toEqual([
      {
        ai: {
          params_by_backend: {
            "backend-a": { simplify_tolerance: 2.5 },
            "backend-b": { refine_holes: true },
          },
        },
      },
    ]);

    await act(async () => {
      unmount();
    });
    expect(patches).toHaveLength(1);
  });

  it("flushes pending dirty writes on unmount before the debounce window expires", async () => {
    const { result, unmount } = renderHook(() => useAiToolParamPrefs("backend-a"), { wrapper });

    await waitFor(() => expect(result.current.loaded).toBe(true));
    vi.useFakeTimers();

    act(() => {
      result.current.save({ simplify_tolerance: 3.25 });
    });
    expect(patches).toEqual([]);

    await act(async () => {
      unmount();
    });

    expect(patches).toEqual([
      {
        ai: {
          params_by_backend: {
            "backend-a": { simplify_tolerance: 3.25 },
          },
        },
      },
    ]);
  });

  it("resets local state and cancels pending writes on logout without flushing on unmount", async () => {
    const { result, unmount } = renderHook(() => useAiToolParamPrefs("backend-a"), { wrapper });

    await waitFor(() => expect(result.current.loaded).toBe(true));
    vi.useFakeTimers();

    act(() => {
      result.current.save({ simplify_tolerance: 4.0 });
    });
    expect(result.current.savedParams).toEqual({ simplify_tolerance: 4.0 });

    act(() => {
      useAuthStore.getState().logout();
    });
    expect(result.current.savedParams).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      unmount();
    });

    expect(patches).toEqual([]);
  });
});
