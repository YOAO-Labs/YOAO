import type { Annotation } from "@/types";
import { describe, expect, it } from "vitest";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import type { VideoEntryView, VideoTrackPreviewView } from "../stage/videoFrameViews";
import type { AiBox } from "../state/transforms";
import { IncrementalBitMaskPacker } from "./maskBitTileShader";
import {
  IncrementalVectorScenePacker,
  selectDeclutteredLabels,
  type VectorScenePackInput,
} from "./vectorPacker";

const scene: VectorScenePackInput = {
  imgW: 2560,
  imgH: 1440,
  visual: DEFAULT_ANNOTATION_VISUAL,
  fadedOpacity: 0.35,
  objectColorState: { mode: "class", seed: 1 },
  colorConfig: { car: { color: "#cc1133" }, person: { color: "#2277dd" } },
  aiBoxes: [],
  visibleSortedUserBoxes: [],
  excludedIds: new Set(),
};

function box(id: string, x = 0.25): Annotation {
  return { id, cls: "car", source: "manual", conf: 1, x, y: 0.25, w: 0.4, h: 0.4 };
}

function strokeRgba(data: ArrayBuffer, i = 0): number {
  return new Uint32Array(data)[i * 12 + 7];
}

function fillRgba(data: ArrayBuffer, i = 0): number {
  return new Uint32Array(data)[i * 12 + 6];
}

describe("incremental vector scenes", () => {
  it("picks a rotated rectangle using the image's pixel aspect ratio", () => {
    const packer = new IncrementalVectorScenePacker();
    const geometry = {
      type: "rotated_bbox",
      cx: 0.5,
      cy: 0.5,
      w: 0.4,
      h: 0.03,
      angle: 90,
    } as const;
    packer.packImageScene({ ...scene, visibleSortedUserBoxes: [{ ...box("tall"), geometry }] });
    expect(packer.pickExactAtNormalizedPoint(0.5, 0.82, 2560, 1440, 1)?.annotationId).toBe("tall");
    expect(packer.pickExactAtNormalizedPoint(0.5, 0.89, 2560, 1440, 1)).toBeNull();
  });

  it("refreshes a middle reorder, class edit, and AI fade without recompiling geometry", () => {
    const packer = new IncrementalVectorScenePacker();
    const low = box("low", 0);
    const a = box("middle-a");
    const b = box("middle-b");
    const high = box("high", 0.7);
    const ai: AiBox = {
      ...box("ai", 0),
      y: 0,
      w: 0.1,
      h: 0.1,
      conf: 0.9,
      predictionId: "ai-prediction",
      shapeIndex: 0,
      predictionSource: "ml_backend",
    };
    const input = { ...scene, aiBoxes: [ai], visibleSortedUserBoxes: [low, a, b, high] };
    packer.packImageScene(input);
    const first = packer.packImageScene(input);
    expect(packer.pickExactAtNormalizedPoint(0.5, 0.5, 2560, 1440, 1)?.annotationId).toBe(
      "middle-b",
    );

    const next = packer.packImageScene({
      ...input,
      visibleSortedUserBoxes: [low, b, { ...a, cls: "person" }, high],
      fadedAiIds: new Set(["ai"]),
    });
    expect(next.revision).toBeGreaterThan(first.revision);
    expect(next.recompiledShapeCount).toBe(0);
    expect(packer.pickExactAtNormalizedPoint(0.5, 0.5, 2560, 1440, 1)?.annotationId).toBe(
      "middle-a",
    );
    expect(next.pickIdToAnnotationId).toEqual(["", "ai", "low", "middle-b", "middle-a", "high"]);
    expect(strokeRgba(next.obbData, 3)).toBe(0xffdd7722);
    expect(strokeRgba(next.obbData) >>> 24).toBe(89);
    expect(strokeRgba(first.obbData) >>> 24).toBe(255);
    expect(next.candidateLabels.find((x) => x.id === "middle-a")?.text).toBe("person");
    expect(next.candidateLabels.some((x) => x.id === "ai")).toBe(false);
  });

  it("restyles only the selected box and includes its bounded label", () => {
    const packer = new IncrementalVectorScenePacker();
    const input = {
      ...scene,
      visual: {
        ...scene.visual,
        labelVisibility: "selected" as const,
        fillOpacity: 0.1,
        fillOpacitySelected: 0.7,
      },
      visibleSortedUserBoxes: [box("a"), box("b")],
    };
    const first = packer.packImageScene(input);
    const next = packer.packImageScene({ ...input, selectedIds: new Set(["a"]) });
    expect(fillRgba(first.obbData) >>> 24).toBe(26);
    expect(fillRgba(next.obbData) >>> 24).toBe(179);
    expect(fillRgba(next.obbData, 1) >>> 24).toBe(26);
    expect(new Float32Array(next.obbData)[5]).toBeGreaterThan(new Float32Array(first.obbData)[5]);
    expect(next.candidateLabels.map(({ id }) => id)).toEqual(["a"]);
    expect(
      selectDeclutteredLabels({
        candidates: next.candidateLabels,
        imgW: 2560,
        imgH: 1440,
        panX: 0,
        panY: 0,
        scale: 1,
        canvasWidth: 2560,
        canvasHeight: 1440,
        hoveredId: "a",
        maxLabels: 0,
      }),
    ).toEqual([]);
  });

  it("gives selected labels priority even when a later unselected label has the same anchor", () => {
    const packer = new IncrementalVectorScenePacker();
    const packed = packer.packImageScene({
      ...scene,
      selectedIds: new Set(["a"]),
      visibleSortedUserBoxes: [box("a"), box("b")],
    });
    const labels = selectDeclutteredLabels({
      candidates: packed.candidateLabels,
      imgW: 2560,
      imgH: 1440,
      panX: 0,
      panY: 0,
      scale: 1,
      canvasWidth: 2560,
      canvasHeight: 1440,
      maxLabels: 1,
    });
    expect(labels.map(({ id }) => id)).toEqual(["a"]);
  });

  it("reuses video preview and ghost buffers when only an annotation's paint changes", () => {
    const packer = new IncrementalVectorScenePacker();
    const geom = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
    const entry: VideoEntryView = {
      key: "entry",
      id: "entry",
      geom,
      color: "#ff0000",
      selected: false,
      dashed: false,
      occluded: false,
      predicted: false,
      labelText: "",
      className: "car",
    };
    const preview: VideoTrackPreviewView = {
      key: "preview",
      id: "track",
      color: "#aaaaaa",
      selected: true,
      points: [
        { frame: 0, x: 0.3, y: 0.3, occluded: false },
        { frame: 1, x: 0.8, y: 0.8, occluded: true },
      ],
    };
    const input = {
      imgW: scene.imgW,
      imgH: scene.imgH,
      visual: scene.visual,
      excludedIds: scene.excludedIds,
      entries: [entry],
      previews: [preview],
      occludedDotFillHex: "#ffffff",
      ghost: {
        id: "ghost",
        color: "#ff0000",
        labelText: "",
        geom,
        points: [
          [0.4, 0.1],
          [0.4, 0.25],
        ] as [number, number][],
      },
    };
    const first = packer.packVideoScene(input);
    const next = packer.packVideoScene({ ...input, entries: [{ ...entry, color: "#00ff00" }] });
    expect(next.recompiledShapeCount).toBe(0);
    expect(next.segData).toBe(first.segData);
    expect(next.circleData).toBe(first.circleData);
    expect(strokeRgba(next.obbData)).toBe(0xff00ff00);
    expect(strokeRgba(first.obbData)).toBe(0xff0000ff);
  });

  it("detects a changed interior hole point without retriangulating neighboring polygons", () => {
    const packer = new IncrementalVectorScenePacker();
    const a: Annotation = {
      ...box("polygon"),
      polygon: [
        [0.1, 0.1],
        [0.9, 0.1],
        [0.9, 0.9],
        [0.1, 0.9],
      ],
      holes: [
        [
          [0.2, 0.2],
          [0.7, 0.2],
          [0.7, 0.7],
          [0.2, 0.7],
        ],
      ],
    };
    const b: Annotation = {
      ...box("other"),
      polygon: [
        [0, 0],
        [0.08, 0],
        [0.08, 0.08],
        [0, 0.08],
      ],
    };
    const first = packer.packImageScene({ ...scene, visibleSortedUserBoxes: [a, b] });
    expect(packer.pickExactAtNormalizedPoint(0.61, 0.6, 2560, 1440, 1)).toBeNull();
    const edited: Annotation = {
      ...a,
      holes: [
        [
          [0.2, 0.2],
          [0.7, 0.2],
          [0.4, 0.7],
          [0.2, 0.7],
        ],
      ],
    };
    const next = packer.packImageScene({ ...scene, visibleSortedUserBoxes: [edited, b] });
    expect(packer.pickExactAtNormalizedPoint(0.61, 0.6, 2560, 1440, 1)?.annotationId).toBe(
      "polygon",
    );
    expect(next.recompiledShapeCount).toBe(1);
    expect(next.obbData).toBe(first.obbData);
  });

  it("offsets video vector pick IDs and draw ranks above packed video masks", () => {
    const maskPacker = new IncrementalBitMaskPacker();
    const packedMasks = maskPacker.packMaskScene({
      imgW: 4,
      imgH: 4,
      visual: DEFAULT_ANNOTATION_VISUAL,
      fadedOpacity: 0.35,
      objectColorState: { mode: "class", seed: 1 },
      videoMaskRecords: [
        {
          id: "mask-1",
          source: "annotation",
          image: {} as CanvasImageSource,
          alpha: Uint8Array.from([255, 255, 0, 0, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
          width: 4,
          height: 4,
          geom: { x: 0, y: 0, w: 0.5, h: 0.5 },
          color: "#22c55e",
          zOrder: 0,
          selected: false,
          isTrack: true,
          cacheKey: "mask-1",
        },
      ],
      excludedIds: new Set(),
      startingDrawRank: 0,
      startingPickId: 1,
    });
    expect(packedMasks.pickIdToAnnotationId).toEqual(["", "mask-1"]);
    expect(packedMasks.nextPickId).toBe(2);

    const vectorPacker = new IncrementalVectorScenePacker();
    const entry: VideoEntryView = {
      key: "track-1",
      id: "track-1",
      geom: { x: 0, y: 0, w: 0.5, h: 0.5 },
      color: "#ef4444",
      selected: false,
      dashed: false,
      occluded: false,
      predicted: false,
      labelText: "",
      className: "car",
    };
    const packedVectors = vectorPacker.packVideoScene({
      imgW: 4,
      imgH: 4,
      visual: DEFAULT_ANNOTATION_VISUAL,
      entries: [entry],
      previews: [],
      ghost: null,
      occludedDotFillHex: "#ffffff",
      excludedIds: new Set(),
      startingDrawRank: packedMasks.nextDrawRank,
      startingPickId: packedMasks.nextPickId,
    });
    expect(packedVectors.pickIdToAnnotationId).toEqual(["", "", "track-1"]);
    const vecHit = vectorPacker.pickExactAtNormalizedPoint(0.2, 0.2, 4, 4, 1);
    const maskHit = maskPacker.pickExactAtNormalizedPoint(0.2, 0.2, 4, 4);
    expect(vecHit?.annotationId).toBe("track-1");
    expect(vecHit?.pickId).toBe(2);
    expect(maskHit?.annotationId).toBe("mask-1");
    expect(maskHit?.pickId).toBe(1);
    expect(vecHit!.drawRank).toBeGreaterThan(maskHit!.drawRank);
  });

  it("assigns deterministic pick IDs to carry-over ghosts, entries, and active ghost in priority order", () => {
    const packer = new IncrementalVectorScenePacker();
    const overlapGeom = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
    const entry: VideoEntryView = {
      key: "entry-1",
      id: "entry-1",
      geom: overlapGeom,
      color: "#22c55e",
      selected: false,
      dashed: false,
      occluded: false,
      predicted: false,
      labelText: "",
      className: "car",
    };
    const carryBox = {
      id: "carry-box",
      color: "#94a3b8",
      labelText: "",
      geom: { x: 0.05, y: 0.05, w: 0.1, h: 0.1 },
    };
    const carryPoly = {
      id: "carry-poly",
      color: "#64748b",
      labelText: "",
      geom: overlapGeom,
      points: [
        [0.2, 0.2],
        [0.6, 0.2],
        [0.6, 0.6],
        [0.2, 0.6],
      ] as [number, number][],
      open: false,
    };
    const activeGhost = {
      id: "active-ghost",
      color: "#3b82f6",
      labelText: "",
      geom: { x: 0.3, y: 0.3, w: 0.2, h: 0.2 },
    };
    const packed = packer.packVideoScene({
      imgW: 1000,
      imgH: 1000,
      visual: DEFAULT_ANNOTATION_VISUAL,
      entries: [entry],
      previews: [],
      ghost: activeGhost,
      carryOverGhosts: [carryBox, carryPoly],
      occludedDotFillHex: "#ffffff",
      excludedIds: new Set(),
      startingDrawRank: 0,
      startingPickId: 3,
    });

    expect(packed.pickIdToAnnotationId).toEqual([
      "",
      "",
      "",
      "carry-box",
      "carry-poly",
      "entry-1",
      "active-ghost",
    ]);
    expect(packer.pickExactAtNormalizedPoint(0.1, 0.1, 1000, 1000, 1)).toMatchObject({
      annotationId: "carry-box",
      pickId: 3,
    });
    expect(packer.pickExactAtNormalizedPoint(0.25, 0.25, 1000, 1000, 1)).toMatchObject({
      annotationId: "entry-1",
      pickId: 5,
    });
    expect(packer.pickExactAtNormalizedPoint(0.4, 0.4, 1000, 1000, 1)).toMatchObject({
      annotationId: "active-ghost",
      pickId: 6,
    });
  });
});
