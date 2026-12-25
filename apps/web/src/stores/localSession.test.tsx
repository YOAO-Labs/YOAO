import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authApi,
  type MeResponse,
  type UserPreferences,
  type WorkbenchShortcutPreferences,
} from "@/api/auth";
import { registerLocalSessionBootstrapProvider } from "@/api/localSession";
import { useAuthStore } from "./authStore";
import { useWorkbenchShortcutPreferences } from "@/pages/Workbench/state/useWorkbenchShortcutPreferences";

const personalLocalUser: MeResponse = {
  id: "00000000-0000-0000-0000-000000000001",
  email: "local@yoao.personal",
  name: "本地用户",
  role: "super_admin",
  edition: "personal",
  group_name: null,
  status: "active",
  created_at: "2026-05-10T00:00:00Z",
};

const storedShortcuts = (value: Partial<WorkbenchShortcutPreferences> = {}): UserPreferences =>
  ({ workbench: { shortcuts: { schemaVersion: 1, ...value } } }) as UserPreferences;

describe("D2a local session refresh & K2a shortcut preference persistence", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    registerLocalSessionBootstrapProvider(null);
    useAuthStore.getState().logout({ reason: "expired" });
    useAuthStore.getState().clearLogoutReason();
    useAuthStore.getState().resetLocalBootstrap();
  });

  afterEach(() => {
    cleanup();
    registerLocalSessionBootstrapProvider(null);
    vi.restoreAllMocks();
  });

  it("deduplicates concurrent bootstrapLocalSession calls and preserves sessionId on refreshSession", async () => {
    const consumeBootstrapToken = vi.fn().mockResolvedValue("yoao_lbt.single-use-1");
    registerLocalSessionBootstrapProvider({ consumeBootstrapToken });

    const exchangeSpy = vi
      .spyOn(authApi, "exchangeLocalSession")
      .mockResolvedValue({ access_token: "jwt-initial", token_type: "bearer" });
    vi.spyOn(authApi, "me").mockResolvedValue(personalLocalUser);

    const [ok1, ok2] = await Promise.all([
      useAuthStore.getState().bootstrapLocalSession(),
      useAuthStore.getState().bootstrapLocalSession(),
    ]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(consumeBootstrapToken).toHaveBeenCalledTimes(1);
    expect(exchangeSpy).toHaveBeenCalledTimes(1);

    const initialSessionId = useAuthStore.getState().sessionId;
    expect(initialSessionId).toBeTruthy();

    vi.spyOn(authApi, "refresh").mockResolvedValue({
      access_token: "jwt-refreshed",
      token_type: "bearer",
    });
    const refreshed = await useAuthStore.getState().refreshSession();
    expect(refreshed).toBe(true);
    expect(useAuthStore.getState().token).toBe("jwt-refreshed");
    expect(useAuthStore.getState().sessionId).toBe(initialSessionId);
  });

  it("persists K2a matchMode (character -> physical -> reload readback -> character) on personal local account without separate desktop storage", async () => {
    let serverShortcuts: WorkbenchShortcutPreferences = {
      schemaVersion: 1,
      image: {
        "image.tool.box": [{ key: "g", modifiers: ["shift"] }],
        "image.tool.select": [],
      },
    };

    vi.spyOn(authApi, "getPreferences").mockImplementation(async () =>
      storedShortcuts(structuredClone(serverShortcuts)),
    );
    vi.spyOn(authApi, "updatePreferences").mockImplementation(async (patch) => {
      const nextMode = patch.workbench?.shortcuts?.matchMode;
      if (nextMode) {
        serverShortcuts = { ...serverShortcuts, matchMode: nextMode };
      }
      return storedShortcuts(structuredClone(serverShortcuts));
    });

    useAuthStore.getState().setAuth("personal-jwt-1", personalLocalUser);

    const makeWrapper = (client: QueryClient) => {
      return function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
      };
    };

    const client1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hook1 = renderHook(useWorkbenchShortcutPreferences, {
      wrapper: makeWrapper(client1),
    });

    await waitFor(() => expect(hook1.result.current.loaded).toBe(true));
    expect(hook1.result.current.matchMode).toBe("character");
    expect(hook1.result.current.effective.get("image.tool.select")?.disabled).toBe(true);
    expect(hook1.result.current.effective.get("image.tool.box")?.bindings).toEqual([
      { key: "g", modifiers: ["shift"] },
    ]);

    act(() => hook1.result.current.saveMode("physical"));
    await waitFor(() => expect(hook1.result.current.matchMode).toBe("physical"));
    hook1.unmount();
    client1.clear();

    const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hook2 = renderHook(useWorkbenchShortcutPreferences, {
      wrapper: makeWrapper(client2),
    });
    await waitFor(() => expect(hook2.result.current.loaded).toBe(true));
    expect(hook2.result.current.matchMode).toBe("physical");
    expect(hook2.result.current.effective.get("image.tool.select")?.disabled).toBe(true);
    expect(hook2.result.current.effective.get("image.tool.box")?.bindings).toEqual([
      { key: "g", modifiers: ["shift"] },
    ]);

    act(() => hook2.result.current.saveMode("character"));
    await waitFor(() => expect(hook2.result.current.matchMode).toBe("character"));
    expect(hook2.result.current.effective.get("image.tool.select")?.disabled).toBe(true);
    expect(hook2.result.current.effective.get("image.tool.box")?.bindings).toEqual([
      { key: "g", modifiers: ["shift"] },
    ]);

    expect(Object.keys(localStorage).filter((k) => k.includes("shortcut"))).toEqual([]);
    client2.clear();
  });
});
