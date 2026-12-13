import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TrackContextBar } from "./TrackContextBar";
import { ViewportDisplayHeader, ViewportZoomControl } from "./ViewportDisplayHeader";
import { ReviewDiffModeControl } from "./workbenchDisplayControls";
import { Topbar } from "./Topbar";

describe("ViewportDisplayHeader", () => {
  it("renders default pinned controls and lets users toggle pins persistently", () => {
    window.localStorage.clear();
    const { rerender } = render(
      <ViewportDisplayHeader
        surface="image"
        userId="tester"
        renderControl={(id) => {
          if (id === "fillOpacity") return <span data-testid="ctrl-opacity">Opacity</span>;
          if (id === "gridOverlay") return <span data-testid="ctrl-grid">Grid</span>;
          if (id === "labelOverlay") return <span data-testid="ctrl-label">Labels</span>;
          return null;
        }}
      />,
    );

    expect(screen.getByTestId("ctrl-opacity")).toBeInTheDocument();
    expect(screen.getByTestId("ctrl-label")).toBeInTheDocument();
    expect(screen.queryByTestId("ctrl-grid")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("viewport-display-pin-trigger"));
    expect(screen.getByRole("tab", { name: "标注" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "画面" }));
    fireEvent.click(screen.getByRole("button", { name: "置顶像素网格吸附" }));

    expect(screen.getAllByTestId("ctrl-grid").length).toBeGreaterThanOrEqual(1);

    rerender(
      <ViewportDisplayHeader
        surface="image"
        userId="tester"
        renderControl={(id) => {
          if (id === "fillOpacity") return <span data-testid="ctrl-opacity">Opacity</span>;
          if (id === "gridOverlay") return <span data-testid="ctrl-grid">Grid</span>;
          if (id === "labelOverlay") return <span data-testid="ctrl-label">Labels</span>;
          return null;
        }}
      />,
    );
    expect(screen.getAllByTestId("ctrl-grid").length).toBeGreaterThanOrEqual(1);
  });

  it("invokes zoom actions from ViewportZoomControl", () => {
    const onZoomIn = vi.fn();
    const onZoomOut = vi.fn();
    const onFit = vi.fn();
    render(
      <ViewportZoomControl scale={1.25} onZoomIn={onZoomIn} onZoomOut={onZoomOut} onFit={onFit} />,
    );
    expect(screen.getByText("125%")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    fireEvent.click(screen.getByRole("button", { name: "适应视口" }));
    expect(onZoomIn).toHaveBeenCalledTimes(1);
    expect(onZoomOut).toHaveBeenCalledTimes(1);
    expect(onFit).toHaveBeenCalledTimes(1);
  });

  it("folds lower-priority pinned controls when trailingSlot reserves horizontal space", () => {
    window.localStorage.clear();
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("data-testid") === "viewport-display-header-3d") {
          return {
            width: 560,
            height: 28,
            top: 0,
            left: 0,
            right: 560,
            bottom: 28,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        if (this.querySelector('[data-testid="trailing-status"]')) {
          return {
            width: 280,
            height: 24,
            top: 0,
            left: 280,
            right: 560,
            bottom: 24,
            x: 280,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });
    try {
      render(
        <ViewportDisplayHeader
          surface="3d"
          userId="narrow-user"
          renderControl={(id) => <span data-testid={`ctrl-${id}`}>{id}</span>}
          trailingSlot={<span data-testid="trailing-status">Legacy WebGL2 34,688 点</span>}
        />,
      );

      expect(screen.getByTestId("trailing-status")).toBeInTheDocument();
      expect(screen.getByTestId("viewport-display-pin-trigger")).toHaveTextContent(/\+\d+/);
      expect(screen.getByTestId("ctrl-pointSize")).toBeInTheDocument();
      expect(screen.queryByTestId("ctrl-aoiBox")).not.toBeInTheDocument();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("embeds inline TrackContextBar inside the display header and opens track actions in a dropdown", async () => {
    window.localStorage.clear();
    const onJump = vi.fn();
    const onPropagate = vi.fn();
    render(
      <ViewportDisplayHeader
        surface="3d"
        userId="context-user"
        renderControl={(id) => <span data-testid={`ctrl-${id}`}>{id}</span>}
        contextSlot={
          <TrackContextBar
            inline
            testId="three-d-track-context-bar"
            frameLabel="场景帧 F1/39"
            frameTestId="three-d-track-context-frame"
            track={{
              numberLabel: "#1",
              className: "car",
              color: "#22c55e",
              stateLabel: "关键帧",
              stateTone: "emerald",
            }}
            previousTarget={{ label: "上一关键帧", frame: 0, onJump }}
            actions={[
              {
                id: "propagate-next",
                label: "延续到下帧",
                shortcut: "Shift+→",
                onClick: onPropagate,
              },
            ]}
          />
        }
      />,
    );

    const header = screen.getByTestId("viewport-display-header-3d");
    const contextBar = screen.getByTestId("three-d-track-context-bar");
    expect(header).toContainElement(contextBar);
    expect(screen.getByTestId("three-d-track-context-frame")).toHaveTextContent("场景帧 F1/39");
    expect(screen.queryByRole("button", { name: "延续到下帧" })).toBeNull();

    fireEvent.click(screen.getByTestId("three-d-track-context-bar-actions-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /上一关键帧 F0/ }));
    expect(onJump).toHaveBeenCalledWith(0);

    fireEvent.click(screen.getByTestId("three-d-track-context-bar-actions-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /延续到下帧/ }));
    expect(onPropagate).toHaveBeenCalledTimes(1);
  });

  it("keeps inline track actions trigger permanently mounted and disabled when no track is selected", () => {
    window.localStorage.clear();
    render(
      <ViewportDisplayHeader
        surface="3d"
        userId="context-empty-user"
        renderControl={() => null}
        contextSlot={
          <TrackContextBar
            inline
            testId="three-d-track-context-bar"
            frameLabel="场景帧 F0/1"
            frameTestId="three-d-track-context-frame"
            track={null}
            emptySummary="选择 3D 框查看跨帧状态（共 20 条轨迹）"
          />
        }
      />,
    );

    const trigger = screen.getByTestId("three-d-track-context-bar-actions-trigger");
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveTextContent("轨迹操作");
    expect(screen.queryByText(/选择 3D 框/)).toBeNull();
  });
});

describe("Topbar Tier 1 & ReviewDiffModeControl", () => {
  it("renders unified Undo/Redo in annotate mode, hides them in review mode, and switches review diffMode in ViewportDisplayHeader", () => {
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    const onSetDiffMode = vi.fn();
    const { rerender } = render(
      <Topbar
        projectName="Demo"
        projectDisplayId="P-1"
        task={undefined}
        taskIdx={0}
        taskTotal={10}
        aiRunning={false}
        isSubmitting={false}
        onShowHotkeys={vi.fn()}
        onPrev={vi.fn()}
        onNext={vi.fn()}
        onSubmit={vi.fn()}
        mode="annotate"
        canUndo={true}
        canRedo={false}
        onUndo={onUndo}
        onRedo={onRedo}
      />,
    );

    const undoBtn = screen.getByRole("button", { name: "撤销 (Ctrl+Z)" });
    const redoBtn = screen.getByRole("button", { name: "重做 (Ctrl+Shift+Z)" });
    expect(undoBtn).not.toBeDisabled();
    expect(redoBtn).toBeDisabled();
    fireEvent.click(undoBtn);
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("topbar-fullscreen")).toBeInTheDocument();

    rerender(
      <>
        <Topbar
          projectName="Demo"
          projectDisplayId="P-1"
          task={undefined}
          taskIdx={0}
          taskTotal={10}
          aiRunning={false}
          isSubmitting={false}
          onShowHotkeys={vi.fn()}
          onPrev={vi.fn()}
          onNext={vi.fn()}
          onSubmit={vi.fn()}
          mode="review"
          onApprove={vi.fn()}
          onReject={vi.fn()}
          canUndo={true}
          canRedo={false}
          onUndo={onUndo}
          onRedo={onRedo}
        />
        <ViewportDisplayHeader
          surface="image"
          renderControl={() => null}
          leadingSlot={<ReviewDiffModeControl diffMode="diff" onSetDiffMode={onSetDiffMode} />}
        />
      </>,
    );

    expect(screen.queryByTestId("topbar-undo")).not.toBeInTheDocument();
    expect(screen.getByTestId("viewport-review-diff-mode")).toBeInTheDocument();
    fireEvent.click(screen.getByText("仅最终"));
    expect(onSetDiffMode).toHaveBeenCalledWith("final");
  });
});
