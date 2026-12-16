import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Annotation } from "@/types";
import { BoxListItem } from "./BoxListItem";

const baseMaskAnnotation: Annotation = {
  id: "ann-mask-1",
  cls: "car",
  conf: 1,
  source: "manual",
  geometry: {
    type: "raster_mask",
    mask: {
      object_key: "masks/ann-mask-1.bin",
      encoding: "coco_rle_ref",
      size: [48, 64],
      runs: 12,
      bytes: 128,
      sha256: "a".repeat(64),
    },
  },
  x: 0.1,
  y: 0.1,
  w: 0.5,
  h: 0.5,
};

describe("BoxListItem raster mask semantic status attributes", () => {
  it("exposes ready area, components, and holes attributes on raster mask rows", () => {
    render(
      <BoxListItem
        b={baseMaskAnnotation}
        selected={false}
        imageWidth={64}
        imageHeight={48}
        onSelect={vi.fn()}
        rasterMaskStatus={{
          state: "ready",
          cacheKey: "k1",
          area: 1024,
          componentCount: 3,
          holeCount: 1,
          boundaryPixelCount: 120,
          bounds: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
          preview: false,
        }}
      />,
    );

    const row = screen.getByTestId("box-list-item-ann-mask-1");
    expect(row.getAttribute("data-mask-status")).toBe("ready");
    expect(row.getAttribute("data-mask-area")).toBe("1024");
    expect(row.getAttribute("data-mask-components")).toBe("3");
    expect(row.getAttribute("data-mask-holes")).toBe("1");
    expect(row.getAttribute("data-mask-error-reason")).toBeNull();
  });

  it("exposes backend error reason on failed raster mask rows and omits mask attrs on bboxes", () => {
    const { rerender } = render(
      <BoxListItem
        b={baseMaskAnnotation}
        selected={false}
        imageWidth={64}
        imageHeight={48}
        onSelect={vi.fn()}
        rasterMaskStatus={{
          state: "error",
          reason: "corrupt",
          backendReason: "raster_mask_corrupt_content",
          message: "digest mismatch",
          retryable: true,
        }}
      />,
    );

    const row = screen.getByTestId("box-list-item-ann-mask-1");
    expect(row.getAttribute("data-mask-status")).toBe("error");
    expect(row.getAttribute("data-mask-error-reason")).toBe("raster_mask_corrupt_content");
    expect(row.getAttribute("data-mask-area")).toBeNull();

    rerender(
      <BoxListItem
        b={{
          ...baseMaskAnnotation,
          id: "ann-box-1",
          geometry: { type: "bbox", x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
        }}
        selected={false}
        imageWidth={64}
        imageHeight={48}
        onSelect={vi.fn()}
      />,
    );

    const boxRow = screen.getByTestId("box-list-item-ann-box-1");
    expect(boxRow.getAttribute("data-mask-status")).toBeNull();
  });
});
