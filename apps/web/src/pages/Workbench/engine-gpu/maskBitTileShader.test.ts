import { describe, expect, it } from "vitest";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import type { MaskCompareRenderableTile } from "../stage/shared/maskCompareTileStore";
import type { VideoMaskRenderRecord } from "../stage/videoMaskFrames";
import {
  IncrementalBitMaskPacker,
  MASK_TILE_INSTANCE_STRIDE_FLOATS,
  type BitMaskScenePackInput,
} from "./maskBitTileShader";

const baseScene: BitMaskScenePackInput = {
  imgW: 8,
  imgH: 2,
  visual: DEFAULT_ANNOTATION_VISUAL,
  fadedOpacity: 0.35,
  objectColorState: { mode: "class", seed: 1 },
  excludedIds: new Set(),
};

function compareTile(x: number, codes: number[]): MaskCompareRenderableTile {
  return {
    key: `diff:1:0:${x}`,
    x,
    y: 0,
    width: 4,
    height: 1,
    sampleStep: 1,
    rasterWidth: 4,
    rasterHeight: 1,
    codes: new Uint8Array(codes),
  };
}

describe("IncrementalBitMaskPacker", () => {
  it("updates comparison pixels at the same location and emits cached tiles in draw order", () => {
    const packer = new IncrementalBitMaskPacker();
    const left = compareTile(0, [0, 1, 0, 0]);
    const right = compareTile(4, [0, 0, 0, 2]);
    const first = packer.packMaskScene({ ...baseScene, compareTiles: [left, right] });
    expect([...new Uint32Array(first.maskWordsData)]).toEqual([4, 128]);

    const changedLeft = compareTile(0, [0, 0, 0, 3]);
    const changed = packer.packMaskScene({ ...baseScene, compareTiles: [changedLeft, right] });
    expect(changed.revision).toBeGreaterThan(first.revision);
    expect([...new Uint32Array(changed.maskWordsData)]).toEqual([192, 128]);
    const unchanged = packer.packMaskScene({ ...baseScene, compareTiles: [changedLeft, right] });
    expect(unchanged.revision).toBe(changed.revision);

    const swapped = packer.packMaskScene({ ...baseScene, compareTiles: [right, changedLeft] });
    expect(swapped.revision).toBeGreaterThan(changed.revision);
    expect([...new Uint32Array(swapped.maskWordsData)]).toEqual([128, 192]);
    const instances = new Float32Array(swapped.tileInstancesData);
    expect([instances[0], instances[MASK_TILE_INSTANCE_STRIDE_FLOATS]]).toEqual([4, 0]);
  });

  it("keeps frame outputs independent when returning to a previously decoded video mask", () => {
    const packer = new IncrementalBitMaskPacker();
    const frameA: VideoMaskRenderRecord = {
      id: "frame-a-mask",
      source: "annotation",
      image: document.createElement("canvas"),
      alpha: new Uint8Array([0, 255, 0, 255, 0, 0, 255, 0]),
      width: 4,
      height: 2,
      geom: { x: 0.25, y: 0, w: 0.75, h: 1 },
      color: "#22c55e",
      zOrder: 0,
      selected: false,
      isTrack: false,
      cacheKey: "frame-a-mask:frame:1",
    };
    const frameB: VideoMaskRenderRecord = {
      ...frameA,
      id: "frame-b-mask",
      image: document.createElement("canvas"),
      alpha: new Uint8Array([0, 0, 255, 0, 0, 255, 0, 255]),
      cacheKey: "frame-b-mask:frame:2",
    };
    const first = packer.packMaskScene({ ...baseScene, videoMaskRecords: [frameA] });
    const second = packer.packMaskScene({ ...baseScene, videoMaskRecords: [frameB] });
    expect(packer.pickExactAtNormalizedPoint(0.625, 0.25, 8, 2)?.annotationId).toBe(frameB.id);

    const returned = packer.packMaskScene({ ...baseScene, videoMaskRecords: [{ ...frameA }] });
    expect(returned.revision).toBeGreaterThan(second.revision);
    expect(packer.pickExactAtNormalizedPoint(0.375, 0.25, 8, 2)?.annotationId).toBe(frameA.id);
    expect(packer.pickExactAtNormalizedPoint(0.625, 0.25, 8, 2)).toBeNull();
    expect([...new Uint32Array(first.maskWordsData)]).toEqual([21]);
    expect([...new Uint32Array(second.maskWordsData)]).toEqual([42]);
    expect([...new Uint32Array(returned.maskWordsData)]).toEqual([21]);
    const unchanged = packer.packMaskScene({ ...baseScene, videoMaskRecords: [{ ...frameA }] });
    expect(unchanged.revision).toBe(returned.revision);
  });
});
