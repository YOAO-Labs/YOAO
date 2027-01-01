import type { PropsWithChildren } from "react";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type * as KonvaMock from "@/test/konvaMock";
import { renderWithProviders } from "@/test/renderWithProviders";
import { UNIFIED_WEBGPU_STORAGE_KEY } from "../engine-gpu/unifiedGpuExperiment";
import { heatmap } from "@/test/fixtures/pluginHeatmap";
import { ImageStage } from "./ImageStage";
import { analyzeRasterMaskAlpha } from "./shared/rasterMaskRender";
import {
  resetMediaEnhanceAdvanced,
  setMediaEnhanceGamma,
  updateMediaEnhanceClahe,
} from "./shared/mediaImageEnhancer";
import { useImageComparison } from "../stages/image/useImageComparison";

vi.mock("react-konva", async () => {
  const konva = await vi.importActual<typeof KonvaMock>("@/test/konvaMock");
  return {
    ...konva,
    Stage: ({ children }: PropsWithChildren) => <konva.Stage>{children}</konva.Stage>,
  };
});
vi.mock("../engine-gpu/LazyMediaGpuUnderlay", () => ({ LazyMediaGpuUnderlay: () => null }));

afterEach(() => vi.restoreAllMocks());

it("bypasses advanced filters only for the original and never bypasses a project lock", () => {
  setMediaEnhanceGamma(1.6);
  updateMediaEnhanceClahe({ enabled: true });
  try {
    const { result, rerender } = renderHook(
      (locked) => useImageComparison("a", "invert(1)", locked, [heatmap]),
      { initialProps: false },
    );
    const selector = render(result.current.control);
    fireEvent.click(screen.getByRole("radio", { name: "原图" }));
    expect(result.current.mediaEnhance).toMatchObject({
      rawCssFilter: "",
      gamma: 1,
      clahe: { enabled: false },
    });
    expect(result.current.showHeatmaps).toBe(false);
    selector.rerender(result.current.control);
    fireEvent.click(screen.getByRole("radio", { name: "增强" }));
    expect(result.current.mediaEnhance).toMatchObject({
      invert: true,
      gamma: 1.6,
      clahe: { enabled: true },
    });
    expect(result.current.showHeatmaps).toBe(false);
    selector.rerender(result.current.control);
    fireEvent.click(screen.getByRole("radio", { name: "原图" }));
    rerender(true);
    selector.rerender(result.current.control);
    expect(screen.queryByRole("radio", { name: "原图" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "底图" }));
    expect(result.current.mediaEnhance).toMatchObject({
      invert: true,
      gamma: 1.6,
      clahe: { enabled: true },
    });
    expect(result.current.showHeatmaps).toBe(false);
  } finally {
    act(resetMediaEnhanceAdvanced);
  }
});

it.each([false, true])(
  "keeps opaque heatmaps below masks, annotations, strokes and edit feedback (unified GPU: %s)",
  (gpu) => {
    localStorage.setItem(UNIFIED_WEBGPU_STORAGE_KEY, String(gpu));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 400, 200),
    );
    const putImageData = vi.fn();
    const canvas: { getContext(type: "2d"): CanvasRenderingContext2D | null } =
      HTMLCanvasElement.prototype;
    vi.spyOn(canvas, "getContext").mockReturnValue({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData,
    } as unknown as CanvasRenderingContext2D);
    const image = new Image(400, 200);
    const geom = { x: 0.2, y: 0.2, w: 0.3, h: 0.3 };
    function ComparedImage() {
      const comparison = useImageComparison("task", "", false, [heatmap]);
      return (
        <>
          {comparison.control}
          <ImageStage
            mediaEnhance={comparison.mediaEnhance}
            showHeatmaps={comparison.showHeatmaps}
            fileUrl={null}
            imageSource={{
              kind: "single",
              identity: "task",
              url: "image",
              width: 400,
              height: 200,
              image,
            }}
            tool="select"
            activeClass="car"
            selectedId={null}
            userBoxes={[{ id: "box", cls: "car", conf: 1, source: "manual", ...geom }]}
            rasterMaskRecords={[
              {
                ...analyzeRasterMaskAlpha(new Uint8Array([255, 0]), 2, 1),
                id: "box",
                source: "annotation",
                image,
                zOrder: 0,
                selected: false,
                cacheKey: "mask",
                preview: false,
              },
            ]}
            aiBoxes={[]}
            spacePan={false}
            vp={{ scale: 1, tx: 0, ty: 0 }}
            setVp={vi.fn()}
            fitTick={0}
            onSelectBox={vi.fn()}
            onCursorMove={vi.fn()}
            pendingDrawing={{ kind: "bbox", geom }}
            canvasShapes={[{ type: "line", points: [0, 0, 1, 1] }]}
            pluginHeatmaps={comparison.heatmaps}
          />
        </>
      );
    }
    renderWithProviders(<ComparedImage />);

    const rendered = screen.getByTestId("plugin-heatmap-result");
    expect(rendered).toHaveAttribute("data-listening", "false");
    expect(screen.getByTestId("bg")).toAppearBefore(rendered);
    for (const name of ["raster-mask-fill", "user", "canvas-drawing", "overlay"]) {
      expect(rendered).toAppearBefore(screen.getByTestId(name));
    }
    expect(putImageData).toHaveBeenCalledWith(
      { data: new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]) },
      0,
      0,
    );
    const draws = putImageData.mock.calls.length;
    fireEvent.click(screen.getByRole("radio", { name: "原图" }));
    expect(screen.getByTestId("plugin-heatmaps")).toHaveAttribute("data-visible", "false");
    expect(screen.getByTestId("user")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "热图" }));
    expect(screen.getByTestId("plugin-heatmaps")).toHaveAttribute("data-visible", "true");
    expect(screen.getByTestId("plugin-heatmap-result")).toBe(rendered);
    expect(putImageData).toHaveBeenCalledTimes(draws);
  },
);
