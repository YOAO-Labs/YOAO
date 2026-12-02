import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VideoTrackComposeDialog } from "./VideoTrackComposeDialog";

describe("VideoTrackComposeDialog", () => {
  it("renders nothing when closed", () => {
    const { queryByTestId } = render(
      <VideoTrackComposeDialog open={false} onCancel={() => {}} onSubmit={() => {}} />,
    );
    expect(queryByTestId("video-track-compose-dialog")).toBeNull();
  });

  it("submits the default gap mode (interpolate)", async () => {
    const onSubmit = vi.fn();
    const { findByText } = render(
      <VideoTrackComposeDialog open onCancel={() => {}} onSubmit={onSubmit} />,
    );
    fireEvent.click(await findByText("跳连"));
    expect(onSubmit).toHaveBeenCalledWith("interpolate");
  });

  it("submits the selected gap mode (outside)", async () => {
    const onSubmit = vi.fn();
    const { findByRole, getByText } = render(
      <VideoTrackComposeDialog open onCancel={() => {}} onSubmit={onSubmit} />,
    );
    fireEvent.click(await findByRole("radio", { name: /标记消失/ }));
    fireEvent.click(getByText("跳连"));
    expect(onSubmit).toHaveBeenCalledWith("outside");
  });

  it("cancels via the close button", async () => {
    const onCancel = vi.fn();
    const { findByText } = render(
      <VideoTrackComposeDialog open onCancel={onCancel} onSubmit={() => {}} />,
    );
    fireEvent.click(await findByText("取消"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
