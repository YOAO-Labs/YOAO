import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isWorkbenchInteractionBlocked } from "../state/workbenchInteractionGuards";
import {
  makeInteractivePresetKey,
  type ActiveInteractivePreset,
  type ProjectInteractivePreset,
} from "../state/interactivePresets";
import { ToolDock } from "./ToolDock";

function createPendingAnimation(duration = 150) {
  let resolve!: () => void;
  const finished = new Promise<void>((res) => {
    resolve = res;
  });
  const animation = {
    finished,
    timeline: null,
    effect: { getComputedTiming: () => ({ endTime: duration, localTime: 0 }) },
    cancel: vi.fn(),
    finish: vi.fn(),
  } as unknown as Animation;
  return { animation, resolve };
}

function rectWithHeight(height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    width: 46,
    height,
    top: 0,
    right: 46,
    bottom: height,
    left: 0,
    toJSON: () => ({}),
  };
}

describe("ToolDock overflow menu lifecycle", () => {
  let dockHeight = 220;
  let originalGetBoundingClientRect: typeof HTMLElement.prototype.getBoundingClientRect;

  beforeEach(() => {
    dockHeight = 220;
    originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement): DOMRect {
      if (this.dataset.testid === "tool-dock") return rectWithHeight(dockHeight);
      if (this.dataset.dockMeasure === "button") return rectWithHeight(38);
      if (this.dataset.dockMeasure === "divider") return rectWithHeight(1);
      if (this.dataset.dockMeasure === "section" || this.dataset.dockMeasure === "subsection") {
        return rectWithHeight(20);
      }
      return originalGetBoundingClientRect.call(this);
    };
  });

  afterEach(() => {
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  });

  it("clears aria-expanded and unblocks tool hotkeys immediately during exit animation and retargets cleanly if reopened mid-exit", async () => {
    const user = userEvent.setup();
    render(<ToolDock tool="mask" onSetTool={vi.fn()} />);

    const more = screen.getByTestId("tool-dock-more");
    await user.click(more);
    const menu = await screen.findByTestId("tool-dock-menu");
    expect(more).toHaveAttribute("aria-expanded", "true");

    const firstExit = createPendingAnimation();
    const originalGetAnimations = menu.getAnimations;
    menu.getAnimations = () => [firstExit.animation];

    try {
      await user.keyboard("{Escape}");
      expect(more).toHaveFocus();
      expect(more).toHaveAttribute("aria-expanded", "false");
      expect(menu).toBeInTheDocument();
      expect(menu).toHaveAttribute("data-ending-style", "");

      let hotkeyBlocked: boolean | null = null;
      const probe = (event: KeyboardEvent) => {
        hotkeyBlocked = isWorkbenchInteractionBlocked(event);
      };
      window.addEventListener("keydown", probe);
      try {
        more.dispatchEvent(new KeyboardEvent("keydown", { key: "v", bubbles: true }));
      } finally {
        window.removeEventListener("keydown", probe);
      }
      expect(hotkeyBlocked).toBe(false);

      await user.click(more);
      expect(more).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("tool-dock-menu")).toBe(menu);

      await act(async () => {
        firstExit.resolve();
        await firstExit.animation.finished;
      });
      expect(screen.getByTestId("tool-dock-menu")).toBe(menu);

      const secondExit = createPendingAnimation();
      menu.getAnimations = () => [secondExit.animation];
      await user.keyboard("{Escape}");
      expect(more).toHaveAttribute("aria-expanded", "false");
      expect(more).toHaveFocus();

      await act(async () => {
        secondExit.resolve();
        await secondExit.animation.finished;
      });
      expect(screen.queryByTestId("tool-dock-menu")).toBeNull();
    } finally {
      menu.getAnimations = originalGetAnimations;
    }
  });

  it("consumes outside canvas pointerdown and paired mousedown when dismissing overflow menu while leaving dock buttons clickable", async () => {
    const user = userEvent.setup();
    const onCanvasPointerDown = vi.fn();
    const onCanvasMouseDown = vi.fn();
    const onSelectTool = vi.fn();

    render(
      <div data-workbench-canvas="">
        <ToolDock tool="polygon" onSetTool={onSelectTool} />
        <canvas
          data-testid="mock-stage-canvas"
          onPointerDown={onCanvasPointerDown}
          onMouseDown={onCanvasMouseDown}
        />
      </div>,
    );

    const more = screen.getByTestId("tool-dock-more");
    await user.click(more);
    await screen.findByTestId("tool-dock-menu");
    expect(more).toHaveAttribute("aria-expanded", "true");

    const canvas = screen.getByTestId("mock-stage-canvas");
    const canvasPointerDown = new MouseEvent("pointerdown", { bubbles: true, cancelable: true });
    const canvasMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => {
      canvas.dispatchEvent(canvasPointerDown);
    });
    act(() => {
      canvas.dispatchEvent(canvasMouseDown);
    });
    expect(canvasPointerDown.defaultPrevented).toBe(true);
    expect(canvasMouseDown.defaultPrevented).toBe(true);
    expect(onCanvasPointerDown).not.toHaveBeenCalled();
    expect(onCanvasMouseDown).not.toHaveBeenCalled();
    expect(more).toHaveAttribute("aria-expanded", "false");

    const nextMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => {
      canvas.dispatchEvent(nextMouseDown);
    });
    expect(nextMouseDown.defaultPrevented).toBe(false);
    expect(onCanvasMouseDown).toHaveBeenCalledTimes(1);

    await user.click(more);
    await screen.findByTestId("tool-dock-menu");
    expect(more).toHaveAttribute("aria-expanded", "true");

    await user.click(screen.getByTestId("tool-btn-select"));
    expect(onSelectTool).toHaveBeenCalledWith("select");
    expect(more).toHaveAttribute("aria-expanded", "false");
  });
});

describe("ToolDock interactive presets submenu", () => {
  const presetBox: ProjectInteractivePreset = {
    key: makeInteractivePresetKey("backend-a", "sam3-box-polygon"),
    backendId: "backend-a",
    backendName: "SAM3 Service",
    toolId: "smart-box",
    mode: {
      id: "sam3-box-polygon",
      label: "框选分割",
      description: "拖框生成多边形候选",
      prompt_family: "interactive_box",
      model_id: "sam3-interactive-seg",
      default_params: { simplify_tolerance: 1.5 },
      default_output_geometry: "polygon",
      icon: { kind: "host", id: "smart-box" },
      suggested_hotkey: "Alt+P",
    },
  };
  const activePresetBox: ActiveInteractivePreset = {
    projectId: "proj-1",
    ...presetBox,
    tempParams: {},
  };

  it("opens preset submenu, selects and re-selects presets, exits preset, keeps underlying tool button idle, and restores focus on Escape", async () => {
    const user = userEvent.setup();
    const onSetTool = vi.fn();
    const onSelectInteractivePreset = vi.fn();
    const onExitInteractivePreset = vi.fn();

    const { rerender } = render(
      <ToolDock
        tool="smart-box"
        onSetTool={onSetTool}
        interactivePresets={[presetBox]}
        activeInteractivePreset={null}
        presetHotkeys={{ [presetBox.key]: "Alt+P" }}
        onSelectInteractivePreset={onSelectInteractivePreset}
        onExitInteractivePreset={onExitInteractivePreset}
      />,
    );

    const presetBtn = screen.getByTestId("tool-dock-presets");
    expect(presetBtn).toHaveAttribute("aria-haspopup", "menu");
    expect(presetBtn).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("tool-btn-smart-box")).toHaveAttribute("aria-pressed", "true");

    await user.click(presetBtn);
    const menu = await screen.findByTestId("tool-dock-preset-menu");
    expect(presetBtn).toHaveAttribute("aria-expanded", "true");
    expect(menu).toHaveTextContent("Alt+P");

    await user.click(screen.getByTestId(`tool-dock-preset-item-${presetBox.key}`));
    expect(onSelectInteractivePreset).toHaveBeenCalledWith("backend-a", "sam3-box-polygon");

    rerender(
      <ToolDock
        tool="smart-box"
        onSetTool={onSetTool}
        interactivePresets={[presetBox]}
        activeInteractivePreset={activePresetBox}
        presetHotkeys={{ [presetBox.key]: "Alt+P" }}
        onSelectInteractivePreset={onSelectInteractivePreset}
        onExitInteractivePreset={onExitInteractivePreset}
      />,
    );

    expect(screen.getByTestId("tool-btn-smart-box")).toHaveAttribute("aria-pressed", "false");
    expect(presetBtn.querySelector('[data-tool-icon="smart-box"]')).not.toBeNull();

    await user.click(presetBtn);
    await screen.findByTestId("tool-dock-preset-menu");
    await user.click(screen.getByTestId(`tool-dock-preset-item-${presetBox.key}`));
    expect(onSelectInteractivePreset).toHaveBeenCalledTimes(2);

    await user.click(presetBtn);
    await screen.findByTestId("tool-dock-preset-menu");
    await user.click(screen.getByTestId("tool-dock-preset-exit"));
    expect(onExitInteractivePreset).toHaveBeenCalledTimes(1);

    await user.click(presetBtn);
    await screen.findByTestId("tool-dock-preset-menu");
    await user.keyboard("{Escape}");
    expect(presetBtn).toHaveFocus();
    expect(presetBtn).toHaveAttribute("aria-expanded", "false");

    await user.click(screen.getByTestId("tool-btn-smart-box"));
    expect(onSetTool).toHaveBeenCalledWith("smart-box");
  });

  it("swallows outside canvas pointerdown when dismissing preset submenu and respects video scope filtering", async () => {
    const user = userEvent.setup();
    const onCanvasPointerDown = vi.fn();
    const onSelectInteractivePreset = vi.fn();

    const { rerender } = render(
      <div data-workbench-canvas="">
        <ToolDock
          tool="select"
          onSetTool={vi.fn()}
          videoMode
          videoTool="select"
          videoToolScope="frame"
          onSetVideoTool={vi.fn()}
          onSetVideoToolScope={vi.fn()}
          interactivePresets={[presetBox]}
          activeInteractivePreset={null}
          onSelectInteractivePreset={onSelectInteractivePreset}
        />
        <canvas data-testid="video-canvas" onPointerDown={onCanvasPointerDown} />
      </div>,
    );

    const presetBtn = screen.getByTestId("tool-dock-presets");
    await user.click(presetBtn);
    await screen.findByTestId("tool-dock-preset-menu");

    const canvas = screen.getByTestId("video-canvas");
    const pointerDown = new MouseEvent("pointerdown", { bubbles: true, cancelable: true });
    act(() => {
      canvas.dispatchEvent(pointerDown);
    });
    expect(pointerDown.defaultPrevented).toBe(true);
    expect(onCanvasPointerDown).not.toHaveBeenCalled();
    expect(presetBtn).toHaveAttribute("aria-expanded", "false");

    rerender(
      <div data-workbench-canvas="">
        <ToolDock
          tool="select"
          onSetTool={vi.fn()}
          videoMode
          videoTool="track"
          videoToolScope="track"
          onSetVideoTool={vi.fn()}
          onSetVideoToolScope={vi.fn()}
          interactivePresets={[presetBox]}
          activeInteractivePreset={null}
          onSelectInteractivePreset={onSelectInteractivePreset}
        />
        <canvas data-testid="video-canvas" onPointerDown={onCanvasPointerDown} />
      </div>,
    );
    expect(screen.queryByTestId("tool-dock-presets")).toBeNull();
  });
});
