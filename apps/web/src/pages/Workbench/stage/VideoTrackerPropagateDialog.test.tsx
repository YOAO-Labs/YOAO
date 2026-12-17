import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VideoTrackerPropagateDialog } from "./VideoTrackerPropagateDialog";

function baseProps(overrides: Partial<Parameters<typeof VideoTrackerPropagateDialog>[0]> = {}) {
  return {
    open: true,
    visible: true,
    frameIndex: 10,
    maxFrame: 50,
    nextKeyframeAfter: null,
    supportedTrackers: ["sam2_video"],
    submitting: false,
    onCancel: vi.fn(),
    onSubmit: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("VideoTrackerPropagateDialog range preview visibility", () => {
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
});
