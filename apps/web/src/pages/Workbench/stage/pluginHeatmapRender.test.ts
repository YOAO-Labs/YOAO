import { describe, expect, it } from "vitest";
import {
  computeHeatmapPlacement,
  decodeHeatmapValues,
  getColormapLut,
  mapOriginalPointToHeatmapCell,
} from "./pluginHeatmapRender";

describe("pluginHeatmapRender coordinate alignment and decoding (A7)", () => {
  it("aligns non-square 400x200 image under stretch resize, letterbox pad, center crop, and combined crop+pad", () => {
    const stretch = {
      source_width: 400,
      source_height: 200,
      input_width: 224,
      input_height: 224,
      scale_x: 224 / 400,
      scale_y: 224 / 200,
    };
    expect(computeHeatmapPlacement(stretch, 14, 14)).toEqual({
      srcX: 0,
      srcY: 0,
      srcW: 14,
      srcH: 14,
      dstX: 0,
      dstY: 0,
      dstW: 400,
      dstH: 200,
    });
    expect(mapOriginalPointToHeatmapCell(200, 100, stretch, 14, 14)).toEqual({ hx: 7, hy: 7 });

    const letterbox = {
      source_width: 400,
      source_height: 200,
      input_width: 224,
      input_height: 224,
      scale_x: 0.56,
      scale_y: 0.56,
      pad: { left: 0, top: 56, right: 0, bottom: 56 },
    };
    const lbPlace = computeHeatmapPlacement(letterbox, 16, 16);
    expect(lbPlace.srcX).toBeCloseTo(0, 6);
    expect(lbPlace.srcY).toBeCloseTo(4, 6);
    expect(lbPlace.srcW).toBeCloseTo(16, 6);
    expect(lbPlace.srcH).toBeCloseTo(8, 6);
    expect(lbPlace.dstX).toBe(0);
    expect(lbPlace.dstY).toBe(0);
    expect(lbPlace.dstW).toBe(400);
    expect(lbPlace.dstH).toBe(200);
    expect(mapOriginalPointToHeatmapCell(0, 0, letterbox, 16, 16)).toEqual({ hx: 0, hy: 4 });
    expect(mapOriginalPointToHeatmapCell(400, 200, letterbox, 16, 16)).toEqual({ hx: 16, hy: 12 });

    const centerCrop = {
      source_width: 400,
      source_height: 200,
      input_width: 224,
      input_height: 224,
      scale_x: 1.28,
      scale_y: 1.28,
      crop: { x: 112.5, y: 12.5, width: 175, height: 175 },
    };
    const ccPlace = computeHeatmapPlacement(centerCrop, 7, 7);
    expect(ccPlace).toEqual({
      srcX: 0,
      srcY: 0,
      srcW: 7,
      srcH: 7,
      dstX: 112.5,
      dstY: 12.5,
      dstW: 175,
      dstH: 175,
    });
    expect(mapOriginalPointToHeatmapCell(50, 100, centerCrop, 7, 7)).toBeNull();
    expect(mapOriginalPointToHeatmapCell(112.5, 12.5, centerCrop, 7, 7)).toEqual({ hx: 0, hy: 0 });
    expect(mapOriginalPointToHeatmapCell(200, 100, centerCrop, 7, 7)).toEqual({ hx: 3.5, hy: 3.5 });
    expect(mapOriginalPointToHeatmapCell(287.5, 187.5, centerCrop, 7, 7)).toEqual({ hx: 7, hy: 7 });

    const combined = {
      source_width: 400,
      source_height: 200,
      input_width: 224,
      input_height: 224,
      scale_x: 1.12,
      scale_y: 1.12,
      crop: { x: 50, y: 20, width: 200, height: 100 },
      pad: { left: 0, top: 56, right: 0, bottom: 56 },
    };
    expect(mapOriginalPointToHeatmapCell(49, 50, combined, 8, 8)).toBeNull();
    expect(mapOriginalPointToHeatmapCell(50, 20, combined, 8, 8)).toEqual({ hx: 0, hy: 2 });
    expect(mapOriginalPointToHeatmapCell(250, 120, combined, 8, 8)).toEqual({ hx: 8, hy: 6 });
  });

  it("allows rounded letterbox sizes but rejects inconsistent horizontal and vertical scales", () => {
    const letterbox = {
      source_width: 400,
      source_height: 200,
      input_width: 224,
      input_height: 224,
      scale_x: 0.55,
      scale_y: 0.55,
      pad: { left: 0, top: 57, right: 0, bottom: 57 },
    };
    expect(() => computeHeatmapPlacement(letterbox, 224, 224)).toThrow(/缩放比例/);
    const resized = { ...letterbox, scale_x: 0.56, scale_y: 0.56 };
    expect(() => computeHeatmapPlacement(resized, 224, 224)).toThrow(/缩放比例/);
    const rounded = { ...resized, source_height: 197 };
    expect(mapOriginalPointToHeatmapCell(400, 197, rounded, 224, 224)).toEqual({
      hx: 224,
      hy: 167,
    });
  });

  it.each([400, 400.00001, 399.99999])("rejects a subpixel crop outside the image at x=%s", (x) => {
    const transform = {
      source_width: 400,
      source_height: 200,
      input_width: 1,
      input_height: 200,
      scale_x: 1024,
      scale_y: 1,
      crop: { x, y: 0, width: 1 / 1024, height: 200 },
    };
    expect(() => computeHeatmapPlacement(transform, 1, 200)).toThrow(/裁剪区域/);
  });

  it("rejects invalid transforms, non-finite values, and decodes float32_le_b64 cleanly", () => {
    expect(() =>
      computeHeatmapPlacement(
        {
          source_width: 400,
          source_height: 200,
          input_width: 224,
          input_height: 224,
          scale_x: 9.0,
          scale_y: 1.0,
        },
        7,
        7,
      ),
    ).toThrow(/缩放比例/);

    expect(() =>
      computeHeatmapPlacement(
        {
          source_width: 400,
          source_height: 200,
          input_width: 224,
          input_height: 224,
          scale_x: 1,
          scale_y: 1,
          crop: { x: 350, y: 0, width: 100, height: 100 },
        },
        7,
        7,
      ),
    ).toThrow(/裁剪区域/);

    const buf = new ArrayBuffer(16);
    const dv = new DataView(buf);
    dv.setFloat32(0, 0.0, true);
    dv.setFloat32(4, 0.25, true);
    dv.setFloat32(8, 0.75, true);
    dv.setFloat32(12, 1.0, true);
    const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
    const decoded = decodeHeatmapValues({
      width: 2,
      height: 2,
      encoding: "float32_le_b64",
      values_b64: b64,
      value_range: [0, 1],
      transform: {
        source_width: 200,
        source_height: 100,
        input_width: 200,
        input_height: 100,
        scale_x: 1,
        scale_y: 1,
      },
    });
    expect(Array.from(decoded)).toEqual([0, 0.25, 0.75, 1]);

    expect(() =>
      decodeHeatmapValues({
        width: 2,
        height: 1,
        encoding: "float_list",
        values: [0.1, Number.NaN],
        value_range: [0, 1],
        transform: {
          source_width: 200,
          source_height: 100,
          input_width: 200,
          input_height: 100,
          scale_x: 1,
          scale_y: 1,
        },
      }),
    ).toThrow(/非有限/);

    for (const map of ["inferno", "viridis", "turbo", "magma", "jet", "grayscale"] as const) {
      const lut = getColormapLut(map);
      expect(lut.length).toBe(256 * 3);
    }
  });
});
