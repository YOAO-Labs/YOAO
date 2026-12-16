import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ContextToolbar } from "./ContextToolbar";
import { ContextToolbarRail } from "./workbenchToolbarChrome";

function renderToolbar(onAction = vi.fn(), onPanelAction = vi.fn()) {
  return render(
    <div>
      <div data-testid="stage-canvas" />
      <ContextToolbarRail>
        <ContextToolbar
          id="geometry"
          label="矩形"
          summary={<span>矩形</span>}
          summaryLabel="矩形工具设置"
          quickActions={[
            {
              id: "continuous",
              label: "连续创建",
              icon: <span aria-hidden>C</span>,
              onSelect: onAction,
            },
          ]}
        >
          {() => (
            <div>
              <button type="button" onClick={onPanelAction}>
                面板设置项
              </button>
            </div>
          )}
        </ContextToolbar>
      </ContextToolbarRail>
    </div>,
  );
}

describe("ContextToolbar canvas priority", () => {
  it("closes quick disclosure and blurs capsule focus when pointerdown hits the canvas", () => {
    renderToolbar();
    const trigger = screen.getByTestId("geometry-settings-trigger");
    const capsule = screen.getByTestId("geometry-tool-capsule");
    const canvas = screen.getByTestId("stage-canvas");

    act(() => {
      trigger.focus();
    });
    expect(capsule.getAttribute("data-expanded")).toBe("true");
    expect(document.activeElement).toBe(trigger);

    fireEvent.pointerDown(canvas);
    expect(capsule.getAttribute("data-expanded")).toBe("false");
    expect(capsule.contains(document.activeElement)).toBe(false);
    expect(capsule.className).toContain("pointer-events-none");

    fireEvent.pointerUp(window);
    expect(capsule.className).toContain("pointer-events-auto");
  });

  it("blurs quick action buttons after a pointer click so canvas hotkeys are not trapped", () => {
    const onAction = vi.fn();
    renderToolbar(onAction);
    const trigger = screen.getByTestId("geometry-settings-trigger");
    fireEvent.click(trigger);

    const actionButton = screen.getByRole("button", { name: "连续创建" });
    act(() => {
      actionButton.focus();
    });
    fireEvent.click(actionButton, { detail: 1 });

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(actionButton);
  });

  it("allows clicking controls inside the expanded L3 panel without closing or losing priority", async () => {
    const onPanelAction = vi.fn();
    renderToolbar(vi.fn(), onPanelAction);

    fireEvent.click(screen.getByTestId("geometry-settings-trigger"));
    fireEvent.click(screen.getByRole("button", { name: "更多 矩形 工具" }));

    const panel = await screen.findByTestId("geometry-toolbar");
    const panelButton = await screen.findByRole("button", { name: "面板设置项" });

    fireEvent.pointerDown(panelButton);
    fireEvent.mouseDown(panelButton);
    fireEvent.click(panelButton);

    expect(onPanelAction).toHaveBeenCalledTimes(1);
    expect(panel.getAttribute("aria-hidden")).toBeNull();
    expect(panel.className).toContain("pointer-events-auto");
  });

  it("keeps quick disclosure open when a pointer click follows hover or focus auto-open, then collapses on second click", () => {
    renderToolbar();
    const trigger = screen.getByTestId("geometry-settings-trigger");
    const capsule = screen.getByTestId("geometry-tool-capsule");

    const enter = new MouseEvent("pointerover", { bubbles: true, buttons: 0 });
    Object.defineProperty(enter, "pointerType", { value: "mouse" });
    fireEvent(capsule, enter);
    expect(capsule.getAttribute("data-expanded")).toBe("true");

    fireEvent.click(trigger, { detail: 1 });
    expect(capsule.getAttribute("data-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(trigger, { detail: 1 });
    expect(capsule.getAttribute("data-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    act(() => {
      trigger.focus();
    });
    expect(capsule.getAttribute("data-expanded")).toBe("true");

    fireEvent.click(trigger, { detail: 1 });
    expect(capsule.getAttribute("data-expanded")).toBe("true");

    fireEvent.click(trigger, { detail: 1 });
    expect(capsule.getAttribute("data-expanded")).toBe("false");
  });
});
