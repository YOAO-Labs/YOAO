import { describe, expect, it } from "vitest";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import type { MaskCompareRenderableTile } from "../stage/shared/maskCompareTileStore";
import type { RasterMaskRenderRecord } from "../stage/shared/rasterMaskRender";
import type { SparseMaskRenderableTile } from "../stage/shared/sparseMaskTileStore";
import type { VideoMaskRenderRecord } from "../stage/videoMaskFrames";
import {
  IncrementalBitMaskPacker,
  MASK_TILE_INSTANCE_STRIDE_FLOATS,
  type BitMaskScenePackInput,
  type PackedBitMaskSceneBuffers,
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

function rasterRecord<T extends string>(
  id: string,
  source: T,
  alpha = new Uint8Array([255, 0, 255, 0]),
): RasterMaskRenderRecord<T> {
  return {
    id,
    source,
    image: document.createElement("canvas"),
    sourceWidth: 8,
    sourceHeight: 2,
    crop: { x: 0, y: 0, width: 4, height: 1, alpha },
    bounds: { x: 0, y: 0, w: 0.5, h: 0.5 },
    area: 2,
    componentCount: 2,
    holeCount: 0,
    boundaryPixelCount: 2,
    zOrder: 0,
    selected: false,
    cacheKey: "same-cache-key",
    preview: false,
  };
}

function expectPartialUpload(
  previous: PackedBitMaskSceneBuffers,
  current: PackedBitMaskSceneBuffers,
  field: "tileInstancesData" | "maskWordsData",
) {
  const hint = current.dirtyRanges?.[field];
  expect(hint?.previous).toBe(previous[field]);
  const uploaded = new Uint8Array(previous[field].slice(0));
  let written = 0;
  for (const { offset, size } of hint?.ranges ?? []) {
    expect(offset % 4).toBe(0);
    expect(size % 4).toBe(0);
    uploaded.set(new Uint8Array(current[field], offset, size), offset);
    written += size;
  }
  expect(written).toBeGreaterThan(0);
  expect(written).toBeLessThan(uploaded.length);
  expect(uploaded).toEqual(new Uint8Array(current[field]));
}

describe("raster and editor mask pixels", () => {
  it.each(["packed", "alpha"])("refreshes %s pixels of a replacement tile", (encoding) => {
    const packer = new IncrementalBitMaskPacker();
    const alpha = new Uint8Array(36);
    alpha[1] = 255;
    const left: SparseMaskRenderableTile = {
      key: "0:0",
      tileX: 0,
      tileY: 0,
      x: 0,
      y: 0,
      width: 6,
      height: 6,
      alpha,
      ...(encoding === "packed" ? { packedBits: new Uint8Array([2, 0, 0, 0, 0]) } : {}),
      revision: 0,
      dirty: false,
    };
    const rightAlpha = new Uint8Array(36);
    rightAlpha[33] = 255;
    const right: SparseMaskRenderableTile = {
      ...left,
      alpha: rightAlpha,
      ...(encoding === "packed" ? { packedBits: new Uint8Array([0, 0, 0, 0, 2]) } : {}),
    };
    const draw = (tile: SparseMaskRenderableTile) =>
      packer.packMaskScene({ ...baseScene, tiledEditorTiles: [tile] });
    const pixels = (scene: PackedBitMaskSceneBuffers) => {
      const words = new Uint32Array(scene.maskWordsData);
      return Array.from({ length: 36 }, (_, pixel) => pixel).filter(
        (pixel) => (words[pixel >>> 5] & (1 << (pixel % 32))) !== 0,
      );
    };

    const first = draw(left);
    expect(pixels(first)).toEqual([1]);
    const second = draw(right);
    expect(pixels(second)).toEqual([33]);
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(draw({ ...right }).revision).toBe(second.revision);

    right.alpha[33] = 0;
    right.alpha[34] = 255;
    if (right.packedBits) right.packedBits[4] = 4;
    const edited = draw({ ...right, revision: 1 });
    expect(pixels(edited)).toEqual([34]);
    expectPartialUpload(second, edited, "maskWordsData");
    expect(edited.tileInstancesData).toBe(second.tileInstancesData);
    expect(pixels(draw(left))).toEqual([1]);
    expect(pixels(second)).toEqual([33]);
  });

  it("replaces pixels when prediction and annotation IDs or cache keys collide", () => {
    const packer = new IncrementalBitMaskPacker();
    const prediction = rasterRecord("mask", "prediction");
    const annotation = rasterRecord("mask", "annotation", new Uint8Array([0, 255, 0, 255]));
    const pick = (x: number) => packer.pickExactAtNormalizedPoint(x / 8, 0.25, 8, 2)?.annotationId;

    packer.packMaskScene({ ...baseScene, predictionMaskRecords: [prediction] });
    expect(pick(0.5)).toBe("mask");
    expect(pick(1.5)).toBeUndefined();
    packer.packMaskScene({ ...baseScene, annotationMaskRecords: [annotation] });
    expect(pick(0.5)).toBeUndefined();
    expect(pick(1.5)).toBe("mask");

    annotation.crop.alpha.set([0, 0, 255, 0]);
    packer.packMaskScene({
      ...baseScene,
      annotationMaskRecords: [{ ...annotation, cacheKey: "updated-mask" }],
    });
    expect(pick(1.5)).toBeUndefined();
    expect(pick(2.5)).toBe("mask");
  });

  it("changes the visible winner when cached overlapping masks are reordered or replaced", () => {
    const packer = new IncrementalBitMaskPacker();
    const first = rasterRecord("first", "annotation");
    const second = { ...first, id: "second" };
    const pick = () => packer.pickExactAtNormalizedPoint(0.5 / 8, 0.25, 8, 2)?.annotationId;
    const draw = (annotationMaskRecords: RasterMaskRenderRecord[]) =>
      packer.packMaskScene({ ...baseScene, annotationMaskRecords });

    draw([first, second]);
    expect(pick()).toBe("second");
    const original = draw([{ ...first }, { ...second }]);
    const reordered = draw([second, first]);
    expect(pick()).toBe("first");
    expect(reordered.revision).toBeGreaterThan(original.revision);
    expect(draw([{ ...second }, { ...first }]).revision).toBe(reordered.revision);
    draw([second, { ...first, id: "replacement" }]);
    expect(pick()).toBe("replacement");
  });

  it("recomputes the GPU tint and hit position without changing mask bytes", () => {
    const packer = new IncrementalBitMaskPacker();
    const initial = rasterRecord("mask", "annotation");
    const visual = { ...baseScene.visual, fillOpacity: 0.5, fillOpacitySelected: 1 };
    const draw = (record: RasterMaskRenderRecord, color: string) =>
      packer.packMaskScene({
        ...baseScene,
        visual,
        annotationMaskRecords: [record],
        maskColorById: new Map([["mask", color]]),
      });
    const fill = (scene: PackedBitMaskSceneBuffers) =>
      Array.from(new Uint8Array(scene.tileInstancesData, 8 * 4, 4));

    expect(fill(draw(initial, "#ff0000"))).toEqual([128, 0, 0, 128]);
    const red = draw(initial, "#ff0000");
    const green = draw(initial, "#00ff00");
    expect(green.revision).toBeGreaterThan(red.revision);
    expect(fill(green)).toEqual([0, 128, 0, 128]);
    expectPartialUpload(red, green, "tileInstancesData");
    expect(green.maskWordsData).toBe(red.maskWordsData);
    expect(fill(draw({ ...initial, selected: true }, "#00ff00"))).toEqual([0, 255, 0, 255]);
    const moved = draw({ ...initial, crop: { ...initial.crop, x: 4 } }, "#00ff00");
    expect(new Float32Array(moved.tileInstancesData)[0]).toBe(4);
    expect(packer.pickExactAtNormalizedPoint(0.5 / 8, 0.25, 8, 2)).toBeNull();
    expect(packer.pickExactAtNormalizedPoint(4.5 / 8, 0.25, 8, 2)?.annotationId).toBe("mask");
  });
});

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
