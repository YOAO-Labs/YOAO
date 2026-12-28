import { HotkeyCheatSheet } from "../shell/HotkeyCheatSheet";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  renderHook,
  waitFor,
  render,
  fireEvent,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  authApi,
  type MeResponse,
  type UserPreferences,
  type WorkbenchShortcutPreferences,
} from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { userPreferencesQueryKey } from "./useUserPreferences";
import { useWorkbenchShortcutPreferences } from "./useWorkbenchShortcutPreferences";

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const stored = (value: Partial<WorkbenchShortcutPreferences> = {}) =>
  ({ workbench: { shortcuts: { schemaVersion: 1, ...value } } }) as UserPreferences;
beforeEach(() => {
  localStorage.clear();
  useAuthStore.getState().setAuth("alice-token", { id: "alice" } as MeResponse);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(authApi, "getPreferences").mockResolvedValue(stored());
});
afterEach(() => {
  cleanup();
  client.clear();
  useAuthStore.getState().logout();
  vi.restoreAllMocks();
});

it("sends only matchMode, waits for confirmation and preserves a concurrent binding update", async () => {
  let finish!: (value: UserPreferences) => void;
  const save = vi
    .spyOn(authApi, "updatePreferences")
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(stored({ image: { "image.tool.select": [] } }));
  const { result } = renderHook(useWorkbenchShortcutPreferences, { wrapper });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.matchMode).toBe("character");
  act(() => result.current.saveMode("physical"));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0][0]).toEqual({ workbench: { shortcuts: { matchMode: "physical" } } });
  expect(result.current.matchMode).toBe("character");
  expect(result.current.modePending).toBe(true);
  act(() =>
    result.current.saveCommand({ domain: "image", commandId: "image.tool.select", bindings: [] }),
  );
  await waitFor(() =>
    expect(result.current.effective.get("image.tool.select")?.disabled).toBe(true),
  );
  await act(async () => finish(stored({ matchMode: "physical" })));
  await waitFor(() => expect(result.current.matchMode).toBe("physical"));
  expect(result.current.modePending).toBe(false);
  expect(result.current.effective.get("image.tool.select")?.disabled).toBe(true);
});

it("keeps the confirmed mode on failed or unconfirmed writes and allows retry", async () => {
  vi.spyOn(authApi, "updatePreferences")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(stored())
    .mockResolvedValueOnce(stored({ matchMode: "physical" }));
  const { result } = renderHook(useWorkbenchShortcutPreferences, { wrapper });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  for (let attempt = 0; attempt < 2; attempt++) {
    act(() => result.current.saveMode("physical"));
    await waitFor(() => expect(result.current.failedMode).toBe("physical"));
    expect(result.current.matchMode).toBe("character");
  }
  act(() => result.current.saveMode("physical"));
  await waitFor(() => expect(result.current.matchMode).toBe("physical"));
  expect(result.current.failedMode).toBeUndefined();
});

it("ignores a previous login's late success, including the same user", async () => {
  let finish!: (value: UserPreferences) => void;
  const save = vi.spyOn(authApi, "updatePreferences").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const { result } = renderHook(useWorkbenchShortcutPreferences, { wrapper });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => result.current.saveMode("physical"));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  act(() => {
    useAuthStore.getState().logout();
    useAuthStore.getState().setAuth("alice-token", { id: "alice" } as MeResponse);
    client.setQueryData(userPreferencesQueryKey("alice"), stored({ matchMode: "character" }));
  });
  await act(async () => finish(stored({ matchMode: "physical" })));
  expect(client.getQueryData(userPreferencesQueryKey("alice"))).toEqual(
    stored({ matchMode: "character" }),
  );
  expect(result.current.modePending).toBe(false);
});

it("does not write defaults over a future envelope or failed load", async () => {
  vi.mocked(authApi.getPreferences)
    .mockResolvedValueOnce(stored({ schemaVersion: 2 as 1, matchMode: "physical" }))
    .mockRejectedValue(new Error("load"));
  const save = vi.spyOn(authApi, "updatePreferences");
  const { result } = renderHook(useWorkbenchShortcutPreferences, { wrapper });
  await waitFor(() => expect(result.current.opaque).toBe(true));
  expect(result.current.matchMode).toBe("character");
  await act(async () => result.current.saveMode("physical"));
  act(() => client.removeQueries());
  await act(async () => {
    await result.current.retryLoad();
  });
  await waitFor(() => expect(result.current.loadError).toBeTruthy());
  await act(async () => result.current.saveMode("character"));
  expect(save).not.toHaveBeenCalled();
});

it("selects physical mode, records a position, and restores character mode in the shortcut sheet", async () => {
  const save = vi
    .spyOn(authApi, "updatePreferences")
    .mockImplementation(async (patch) => stored(patch.workbench?.shortcuts));
  function Sheet() {
    const shortcuts = useWorkbenchShortcutPreferences();
    return <HotkeyCheatSheet open onClose={() => {}} shortcuts={shortcuts} />;
  }
  render(<Sheet />, { wrapper });
  const character = await screen.findByRole("radio", { name: "字符模式" });
  const physical = screen.getByRole("radio", { name: "物理键位模式" });
  await waitFor(() => expect(physical).not.toHaveAttribute("aria-disabled", "true"));
  expect(character).toHaveAttribute("aria-checked", "true");
  fireEvent.click(physical);
  await waitFor(() => expect(physical).toHaveAttribute("aria-checked", "true"));
  fireEvent.click(screen.getByRole("tab", { name: "绘制与工具" }));
  const row = document.querySelector<HTMLElement>('[data-hotkey-command="image.tool.select"]')!;
  fireEvent.click(within(row).getByTitle(/点击修改主组合/));
  expect(physical).toHaveAttribute("aria-disabled", "true");
  fireEvent.keyDown(window, { key: "Ж", code: "KeyG", shiftKey: true });
  expect(within(row).getByText("G")).toBeVisible();
  fireEvent.click(within(row).getByRole("button", { name: "确认" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1][0].workbench?.shortcuts?.image?.["image.tool.select"]?.[0]).toEqual({
    key: "g",
    modifiers: ["shift"],
  });
  fireEvent.click(character);
  await waitFor(() => expect(character).toHaveAttribute("aria-checked", "true"));
  expect(save.mock.calls[2][0]).toEqual({ workbench: { shortcuts: { matchMode: "character" } } });
});

it("hides team review submit shortcut and wording in personal mode cheatsheet", async () => {
  function PersonalSheet() {
    const shortcuts = useWorkbenchShortcutPreferences();
    return <HotkeyCheatSheet open isPersonal onClose={() => {}} shortcuts={shortcuts} />;
  }
  render(<PersonalSheet />, { wrapper });
  expect(await screen.findByRole("tab", { name: "AI 辅助" })).toBeVisible();
  expect(screen.queryByRole("tab", { name: "AI 与审核" })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "任务与系统" }));
  expect(document.querySelector('[data-hotkey-command="task.submit"]')).toBeNull();
  expect(screen.queryByText("提交质检")).toBeNull();
});
