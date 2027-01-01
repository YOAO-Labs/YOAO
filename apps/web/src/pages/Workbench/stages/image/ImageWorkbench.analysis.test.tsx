import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import { heatmap } from "@/test/fixtures/pluginHeatmap";
import type { ImageStage } from "../../stage/ImageStage";
import { createImageViewportStore } from "../../state/useViewportTransform";
import type { ImagePlaybackDockProps } from "./ImagePlaybackDock";
import { ImageWorkbench, type ImageWorkbenchProps } from "./ImageWorkbench";

vi.mock("../../stage/ImageStage", () => ({
  ImageStage: ({
    imageSource,
    pluginHeatmaps,
    showHeatmaps,
    onImageLoadedIdentityChange,
  }: ComponentProps<typeof ImageStage>) => (
    <button onClick={() => onImageLoadedIdentityChange?.(imageSource?.identity ?? null)}>
      {imageSource?.identity}:{" "}
      {(showHeatmaps && pluginHeatmaps?.map((item) => item.resultRef).join()) || "no overlay"}
    </button>
  ),
}));
vi.mock("./ImagePlaybackDock", () => ({
  ImagePlaybackDock: ({ onDisplayPlaybackFrame }: ImagePlaybackDockProps) => (
    <button
      onClick={() => onDisplayPlaybackFrame?.({ taskId: "b", annotationId: null, frameIndex: 1 })}
    >
      Preview B
    </button>
  ),
}));
vi.mock("./useImageSceneMediaAdapter", () => ({
  useImageSceneMediaAdapter: () => ({
    getBufferedImage: () => new Image(),
    getBufferedTiff: () => null,
    subscribeBufferUpdates: vi.fn(),
  }),
}));
vi.mock("../../state/useWorkbenchConfig", () => ({
  useWorkbenchConfig: () => ({
    config: { common: {}, image: { cssImageFilter: "" } },
    lockedFields: [],
  }),
}));
vi.mock("../../shell/ViewportDisplayHeader", () => ({
  ViewportDisplayHeader: () => null,
  ViewportZoomControl: () => null,
}));

it("keeps the original view across palette edits, restores the cached result by keyboard and reveals a new analysis", async () => {
  const user = userEvent.setup();
  const client = new QueryClient();
  const props = {
    taskId: "a",
    imageSource: { kind: "single", identity: "image-a", url: "blob:a" },
    stageGeom: { imgW: 400, imgH: 200, vpSize: { w: 400, h: 200 } },
    imageViewport: createImageViewportStore(),
    rasterMaskRecords: [],
    userBoxes: [],
    aiBoxes: [],
  } as unknown as ImageWorkbenchProps;
  const view = (
    resultRef: string,
    opacity: number,
    colormap: typeof heatmap.display.colormap = "inferno",
  ) => (
    <QueryClientProvider client={client}>
      <ImageWorkbench
        {...props}
        pluginHeatmaps={[{ ...heatmap, resultRef, display: { visible: true, opacity, colormap } }]}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view("first", 0.6));
  fireEvent.click(screen.getByText("image-a: no overlay"));
  await user.click(screen.getByRole("radio", { name: "原图" }));
  rerender(view("first", 0.8, "grayscale"));
  expect(screen.getByText("image-a: no overlay")).toBeInTheDocument();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByText("image-a: first")).toBeInTheDocument();
  const agent = createAgent();
  let change: ReturnType<typeof agent.act>;
  await act(async () => {
    change = agent.act({
      steps: [{ ref: "画面对照", action: "setValue", args: ["original"] }],
    });
  });
  const result = await change!;
  expect(result.ok, result.error?.message).toBe(true);
  expect(screen.getByText("image-a: no overlay")).toBeInTheDocument();
  rerender(view("second", 0.6));
  expect(screen.getByText("image-a: second")).toBeInTheDocument();
  rerender(view("second", 0));
  expect(screen.queryByRole("radiogroup", { name: "画面对照" })).not.toBeInTheDocument();
});

it("retires the displayed image and suppresses its overlay during a buffered preview before navigation commits", () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(["task", "b"], { id: "b", dataset_item_id: "image-b" });
  client.setQueryData(["annotations", "b"], []);
  const onDisplayedImageChange = vi.fn();
  const props = {
    taskId: "a",
    imageSource: { kind: "single", identity: "image-a", url: "blob:a" },
    pluginHeatmaps: [{ ...heatmap, resultRef: "heatmap-a" }],
    stageGeom: { imgW: 400, imgH: 200, vpSize: { w: 400, h: 200 } },
    imageViewport: createImageViewportStore(),
    rasterMaskRecords: [],
    userBoxes: [],
    aiBoxes: [],
    onDisplayedImageChange,
  } as unknown as ImageWorkbenchProps;
  render(
    <QueryClientProvider client={client}>
      <ImageWorkbench {...props} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("image-a: no overlay"));
  expect(screen.getByText("image-a: heatmap-a")).toBeInTheDocument();
  expect(onDisplayedImageChange).toHaveBeenLastCalledWith("image-a");
  expect(screen.getByRole("radio", { name: "热图", checked: true })).toBeInTheDocument();
  fireEvent.click(screen.getByText("Preview B"));
  expect(screen.getByText("image-b: no overlay")).toBeInTheDocument();
  expect(screen.queryByRole("radiogroup", { name: "画面对照" })).not.toBeInTheDocument();
  expect(onDisplayedImageChange).toHaveBeenLastCalledWith(null);
});
