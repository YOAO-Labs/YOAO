import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VideoTrackerPropagateDialog } from "./VideoTrackerPropagateDialog";
import type { TrackerOption } from "@yoao/api-types";

const tracker: TrackerOption = {
  model_key: "sam2_video",
  model_id: "segmenter",
  label: "点选追踪",
  description: "用点标记目标",
  max_window_frames: 8,
  seed_modes: ["point"],
  outputs: ["mask"],
  discovery_only: false,
  text_required: false,
  correction: null,
  correction_label: null,
  correction_priority: 0,
  variants: [
    { value: "micro", label: "轻量" },
    { value: "expanded", label: "精细" },
  ],
  variant_title: "计算档位",
  default_variant: "expanded",
};

function baseProps(overrides: Partial<Parameters<typeof VideoTrackerPropagateDialog>[0]> = {}) {
  return {
    open: true,
    visible: true,
    frameIndex: 10,
    maxFrame: 50,
    nextKeyframeAfter: null,
    trackerOptions: [tracker],
    submitting: false,
    onCancel: vi.fn(),
    onSubmit: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("VideoTrackerPropagateDialog range preview visibility", () => {
  it("uses a new plugin variant, seed types, outputs and the effective window without a model list", () => {
    const props = baseProps();
    render(<VideoTrackerPropagateDialog {...props} />);
    expect(screen.getByText("服务默认（精细）")).toBeInTheDocument();
    expect(screen.getByTestId("tracker-window-estimate")).toHaveTextContent("≈4 窗");
    expect(screen.queryByTestId("tracker-seed-mode-box")).toBeNull();
    expect(screen.queryByRole("option", { name: "矩形框" })).toBeNull();
    fireEvent.change(screen.getByLabelText("计算档位"), { target: { value: "micro" } });
    fireEvent.click(screen.getByRole("button", { name: "开始延展" }));
    expect(props.onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        model_key: "sam2_video",
        sam_variant: "micro",
        from_frame: 10,
        to_frame: 40,
      }),
    );
  });

  it("blocks incompatible collected seeds and drops a variant removed by refresh", () => {
    const props = baseProps();
    const { rerender } = render(<VideoTrackerPropagateDialog {...props} />);
    fireEvent.change(screen.getByLabelText("计算档位"), { target: { value: "micro" } });
    const narrowed = { ...tracker, variants: tracker.variants.slice(1) };
    rerender(
      <VideoTrackerPropagateDialog {...props} seedBoxCount={1} trackerOptions={[narrowed]} />,
    );
    expect(screen.getByRole("button", { name: "开始延展" })).toBeDisabled();
    expect(screen.getByLabelText("计算档位")).toHaveValue("");
    rerender(<VideoTrackerPropagateDialog {...props} trackerOptions={[narrowed]} />);
    fireEvent.click(screen.getByRole("button", { name: "开始延展" }));
    expect(props.onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ sam_variant: undefined }),
    );
    rerender(<VideoTrackerPropagateDialog {...props} trackerOptions={[]} />);
    expect(screen.getByRole("button", { name: "开始延展" })).toBeDisabled();
  });

  it("requires a seed on canvas; discovery is text-only and not available for extending a track", () => {
    const discovery = {
      ...tracker,
      model_key: "combined",
      label: "发现",
      discovery_only: true,
      text_required: true,
      seed_modes: [],
      variants: [],
    };
    const props = baseProps({ trackerOptions: [tracker, discovery], availableClasses: ["car"] });
    const { rerender } = render(<VideoTrackerPropagateDialog {...props} />);
    expect(screen.queryByRole("option", { name: "发现" })).toBeNull();
    rerender(<VideoTrackerPropagateDialog {...props} sourceless />);
    const submit = screen.getByRole("button", { name: "开始发现" });
    fireEvent.click(submit);
    expect(screen.getByText("请先在画布上添加目标种子。")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("追踪模型"), { target: { value: "combined" } });
    fireEvent.click(submit);
    expect(props.onSubmit).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("目标描述"), { target: { value: " red car " } });
    fireEvent.click(submit);
    expect(props.onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ model_key: "combined", text: "red car", target_class_name: "car" }),
    );
  });

  it("clears propagation preview while kept mounted in background and restores selected direction when shown again", () => {
    const onRangeChange = vi.fn();
    const { rerender } = render(
      <VideoTrackerPropagateDialog {...baseProps({ onRangeChange, frameIndex: 10 })} />,
    );

    expect(onRangeChange).toHaveBeenLastCalledWith({ startFrame: 10, endFrame: 40 });

    fireEvent.click(screen.getByTestId("tracker-direction-backward"));
    expect(screen.getByTestId("tracker-direction-backward")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(onRangeChange).toHaveBeenLastCalledWith({ startFrame: 0, endFrame: 10 });

    onRangeChange.mockClear();
    rerender(
      <VideoTrackerPropagateDialog
        {...baseProps({ onRangeChange, frameIndex: 10, visible: false })}
      />,
    );
    expect(onRangeChange).toHaveBeenLastCalledWith(null);

    onRangeChange.mockClear();
    rerender(
      <VideoTrackerPropagateDialog
        {...baseProps({ onRangeChange, frameIndex: 15, visible: false })}
      />,
    );
    expect(onRangeChange.mock.calls.every(([value]) => value === null)).toBe(true);

    rerender(
      <VideoTrackerPropagateDialog
        {...baseProps({ onRangeChange, frameIndex: 15, visible: true })}
      />,
    );
    expect(screen.getByTestId("tracker-direction-backward")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(onRangeChange).toHaveBeenLastCalledWith({ startFrame: 0, endFrame: 15 });
  });

  it("renders as a docked section without dialog semantics, ignores Escape, and provides recovery guidance", () => {
    const onCancel = vi.fn();
    render(<VideoTrackerPropagateDialog {...baseProps({ onCancel, isPolylineTrack: true })} />);

    const panel = screen.getByTestId("video-tracker-propagate-dialog");
    expect(panel.tagName).toBe("SECTION");
    expect(panel).not.toHaveAttribute("role", "dialog");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();

    expect(screen.getByTestId("tracker-polyline-unsupported")).toHaveTextContent(
      "请改用矩形框、多边形或手动标注关键帧",
    );

    const modelSelect = screen.getByLabelText("追踪模型");
    expect(modelSelect.getAttribute("aria-describedby")).toBeTruthy();
  });
});
