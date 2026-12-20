import * as preferences from "@/pages/Workbench/state/useUserPreferences";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceNavigation } from "./WorkspaceNavigation";

vi.mock("./SidebarDrawer", () => ({ SidebarDrawer: () => null }));
vi.mock("@/components/ui/Tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("./NotificationsPopover", () => ({ NotificationsPopover: () => null }));
vi.mock("./AccountMenu", () => ({ AccountMenu: () => null }));
vi.mock("./Sidebar", () => ({ Sidebar: () => null }));
vi.mock("@/components/CommandPalette", () => ({
  CommandPalette: ({ opener, onClose }: { opener: HTMLElement; onClose: () => void }) => (
    <button
      onClick={() => {
        onClose();
        opener.focus();
      }}
    >
      关闭搜索
    </button>
  ),
}));

afterEach(() => {
  cleanup();
  localStorage.removeItem("anno.sidebar-layout");
});

function mount(compact = false, route = "/dashboard") {
  return render(
    <StrictMode>
      <MemoryRouter initialEntries={[route]}>
        <QueryClientProvider client={new QueryClient()}>
          <input aria-label="编辑" />
          <div role="menu" tabIndex={-1} />
          <WorkspaceNavigation compact={compact} />
        </QueryClientProvider>
      </MemoryRouter>
    </StrictMode>,
  );
}

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = window) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  fireEvent(target as Window, event);
  return event.defaultPrevented;
}

it("opens search once, preserves the opener and removes the listener on unmount", async () => {
  const view = mount();
  const opener = screen.getByRole("button", { name: "收起侧边栏" });
  expect(opener).toHaveAttribute("aria-keyshortcuts", "Control+B Meta+B");
  expect(screen.getByLabelText("全局搜索")).toHaveAttribute(
    "aria-keyshortcuts",
    "Control+K Meta+K",
  );
  opener.focus();
  for (const init of [
    { ctrlKey: true },
    { metaKey: true },
    { ctrlKey: true, shiftKey: true },
    { metaKey: true, altKey: true },
  ]) {
    expect(press("K", init)).toBe(true);
    fireEvent.click(await screen.findByText("关闭搜索"));
    expect(opener).toHaveFocus();
  }
  expect(press("b", { metaKey: true })).toBe(true);
  expect(opener).toHaveAttribute("aria-expanded", "false");
  expect(press("B", { ctrlKey: true })).toBe(true);
  expect(opener).toHaveAttribute("aria-expanded", "true");
  view.unmount();
  for (const key of ["k", "b"]) expect(press(key, { ctrlKey: true })).toBe(false);
});

it("leaves editing, composition, consumed events and unrelated combinations alone", () => {
  mount();
  for (const key of ["b", "k"]) {
    expect(press(key)).toBe(false);
    expect(press(key, { ctrlKey: true, repeat: true })).toBe(false);
    expect(press(key, { ctrlKey: true, isComposing: true })).toBe(false);
    expect(press(key, { ctrlKey: true, keyCode: 229 })).toBe(false);
    const event = new KeyboardEvent("keydown", { key, ctrlKey: true, cancelable: true });
    event.preventDefault();
    fireEvent(window, event);
    const input = screen.getByLabelText("编辑");
    input.focus();
    expect(press(key, { metaKey: true }, input)).toBe(false);
    input.blur();
  }
  expect(press("B", { metaKey: true, shiftKey: true })).toBe(false);
  expect(press("b", { ctrlKey: true, altKey: true })).toBe(false);
  expect(press("и", { ctrlKey: true, code: "KeyB" })).toBe(false);
  screen.getByRole("menu").focus();
  expect(press("b", { ctrlKey: true })).toBe(false);
  expect(press("k", { ctrlKey: true })).toBe(false);
  expect(screen.getByLabelText("全局搜索")).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByLabelText("收起侧边栏")).toHaveAttribute("aria-expanded", "true");
});

it("does not take Ctrl+B in compact layouts", () => {
  mount(true);
  expect(press("b", { ctrlKey: true })).toBe(false);
});

it("leaves Ctrl+B to the browser without a route panel", () => {
  mount(false, "/unmatched");
  expect(press("b", { ctrlKey: true })).toBe(false);
});

it("preserves native rich-text commands and ignores shortcuts inside dialogs", () => {
  mount();
  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "true");
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  for (const target of [editor, dialog]) {
    document.body.append(target);
    target.tabIndex = 0;
    try {
      target.focus();
      for (const key of ["b", "k"]) expect(press(key, { ctrlKey: true }, target)).toBe(false);
    } finally {
      target.remove();
    }
  }
});

it("uses only the selected physical K/B positions in both navigation commands", async () => {
  vi.spyOn(preferences, "useUserPreferences").mockReturnValue({
    prefs: { workbench: { shortcuts: { schemaVersion: 1, matchMode: "physical" } } },
  } as ReturnType<typeof preferences.useUserPreferences>);
  try {
    mount();
    expect(press("k", { ctrlKey: true })).toBe(false);
    expect(press("k", { ctrlKey: true, code: "KeyQ" })).toBe(false);
    expect(press("и", { ctrlKey: true, code: "KeyB" })).toBe(true);
    expect(screen.getByLabelText("展开侧边栏")).toHaveAttribute("aria-expanded", "false");
    expect(press("л", { metaKey: true, code: "KeyK" })).toBe(true);
    expect(await screen.findByText("关闭搜索")).toBeVisible();
  } finally {
    vi.restoreAllMocks();
  }
});
