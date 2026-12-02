import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TRACK_COLOR_PALETTE } from "./colors";
import { VideoTrackColorPicker } from "./VideoTrackColorPicker";

describe("VideoTrackColorPicker", () => {
  it("renders every palette swatch and emits the picked color", async () => {
    const onPick = vi.fn();
    const { findByLabelText } = render(
      <VideoTrackColorPicker
        currentColor={TRACK_COLOR_PALETTE[0].value}
        hasOverride={false}
        onPick={onPick}
        onReset={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.click(await findByLabelText(TRACK_COLOR_PALETTE[1].label));
    expect(onPick).toHaveBeenCalledWith(TRACK_COLOR_PALETTE[1].value);
  });

  it("shows reset only when an override exists and emits onReset", async () => {
    const onReset = vi.fn();
    const { findByRole, queryByText, rerender, findByText } = render(
      <VideoTrackColorPicker
        currentColor={TRACK_COLOR_PALETTE[0].value}
        hasOverride={false}
        onPick={() => {}}
        onReset={onReset}
        onClose={() => {}}
      />,
    );
    await findByRole("dialog", { name: "选择轨迹颜色" });
    expect(queryByText("恢复默认")).toBeNull();

    rerender(
      <VideoTrackColorPicker
        currentColor={TRACK_COLOR_PALETTE[0].value}
        hasOverride
        onPick={() => {}}
        onReset={onReset}
        onClose={() => {}}
      />,
    );
    fireEvent.click(await findByText("恢复默认"));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    const { findByRole } = render(
      <VideoTrackColorPicker
        currentColor={TRACK_COLOR_PALETTE[0].value}
        hasOverride={false}
        onPick={() => {}}
        onReset={() => {}}
        onClose={onClose}
      />,
    );
    await findByRole("dialog", { name: "选择轨迹颜色" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
