import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CLAHE_PARAMS,
  applyToneAndClaheToRgba,
  buildToneLut,
  getMediaEnhanceAdvanced,
  needsPixelEnhancementPass,
  renderMediaRasterFrameToRgba,
  resetMediaEnhanceAdvanced,
  resetMediaEnhanceAdvancedCacheForTests,
  resolveMediaEnhanceFullParams,
  setMediaEnhanceGamma,
  updateMediaEnhanceClahe,
} from "./mediaImageEnhancer";

describe("mediaImageEnhancer", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetMediaEnhanceAdvancedCacheForTests();
  });

  it("builds accurate brightness, contrast, gamma, and invert LUTs", () => {
    const identity = buildToneLut({ brightness: 1, contrast: 1, gamma: 1, invert: false });
    expect(identity[0]).toBe(0);
    expect(identity[128]).toBe(128);
    expect(identity[255]).toBe(255);

    const inverted = buildToneLut({ brightness: 1, contrast: 1, gamma: 1, invert: true });
    expect(inverted[0]).toBe(255);
    expect(inverted[255]).toBe(0);

    const brightenedGamma = buildToneLut({ brightness: 1, contrast: 1, gamma: 2, invert: false });
    expect(brightenedGamma[128]).toBeGreaterThan(170);
  });

  it("applies CLAHE local contrast expansion while preserving transparent margins", () => {
    const w = 16;
    const h = 16;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * 4;
        if (x === 0 && y === 0) {
          rgba[i] = 100;
          rgba[i + 1] = 100;
          rgba[i + 2] = 100;
          rgba[i + 3] = 0;
          continue;
        }
        const v = 60 + Math.floor(((x + y) / (w + h)) * 30);
        rgba[i] = v;
        rgba[i + 1] = v;
        rgba[i + 2] = v;
        rgba[i + 3] = 255;
      }
    }

    applyToneAndClaheToRgba(rgba, w, h, {
      brightness: 1,
      contrast: 1,
      gamma: 1,
      invert: false,
      clahe: { enabled: true, clipLimit: 3, tilesX: 4, tilesY: 4 },
    });

    expect(rgba[0]).toBe(100);
    expect(rgba[3]).toBe(0);

    let minOut = 255;
    let maxOut = 0;
    for (let i = 4; i < rgba.length; i += 4) {
      minOut = Math.min(minOut, rgba[i]);
      maxOut = Math.max(maxOut, rgba[i]);
    }
    expect(maxOut - minOut).toBeGreaterThan(60);
  });

  it("renders scalar16 windowed and multiband MediaRasterFrame contracts", () => {
    const scalarRgba = renderMediaRasterFrameToRgba(
      {
        kind: "scalar16",
        data: new Uint16Array([1000, 1500, 2000, 2500]),
        width: 2,
        height: 2,
        windowCenter: 1500,
        windowWidth: 1000,
      },
      { brightness: 1, contrast: 1, gamma: 1, invert: false, clahe: DEFAULT_CLAHE_PARAMS },
    );
    expect(scalarRgba[0]).toBe(0);
    expect(scalarRgba[4]).toBe(128);
    expect(scalarRgba[8]).toBe(255);
    expect(scalarRgba[12]).toBe(255);

    const bandRgba = renderMediaRasterFrameToRgba(
      {
        kind: "multiband",
        bands: [new Float32Array([0, 1]), new Float32Array([0.5, 0.5]), new Float32Array([1, 0])],
        width: 2,
        height: 1,
        rgbIndices: [0, 1, 2],
        min: 0,
        max: 1,
      },
      { brightness: 1, contrast: 1, gamma: 1, invert: false, clahe: DEFAULT_CLAHE_PARAMS },
    );
    expect([bandRgba[0], bandRgba[1], bandRgba[2]]).toEqual([0, 128, 255]);
    expect([bandRgba[4], bandRgba[5], bandRgba[6]]).toEqual([255, 128, 0]);
  });

  it("persists gamma and CLAHE parameters cleanly", () => {
    setMediaEnhanceGamma(1.5);
    updateMediaEnhanceClahe({ enabled: true, clipLimit: 4, tilesX: 12, tilesY: 12 });
    const full = resolveMediaEnhanceFullParams("contrast(1.2)", getMediaEnhanceAdvanced());
    expect(full.gamma).toBe(1.5);
    expect(full.contrast).toBe(1.2);
    expect(full.clahe).toEqual({ enabled: true, clipLimit: 4, tilesX: 12, tilesY: 12 });
    expect(needsPixelEnhancementPass(full)).toBe(true);

    resetMediaEnhanceAdvanced();
    expect(getMediaEnhanceAdvanced().gamma).toBe(1);
    expect(getMediaEnhanceAdvanced().clahe.enabled).toBe(false);
  });
});
