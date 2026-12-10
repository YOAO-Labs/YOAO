import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ContextToolbar } from "./ContextToolbar";
import { ContextToolbarRail } from "./workbenchToolbarChrome";

function renderToolbar(onAction = vi.fn()) {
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
          {() => <div>高级设置</div>}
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
});
