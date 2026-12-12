import type { ImagePyramidManifestV1 } from "./imagePyramid";
import type { MediaRasterFrame } from "./shared/mediaImageEnhancer";

type ScalarWindow = Pick<
  Extract<MediaRasterFrame, { kind: "scalar16" }>,
  "kind" | "windowCenter" | "windowWidth"
>;
type BandDisplay = Pick<
  Extract<MediaRasterFrame, { kind: "multiband" }>,
  "kind" | "rgbIndices" | "min" | "max"
>;
export type ClientTiffDisplay = ScalarWindow | BandDisplay;
export type ClientTiffScientific =
  | { readonly display: ScalarWindow; readonly bandCount: 1 }
  | { readonly display: BandDisplay; readonly bandCount: number; readonly autoRange: boolean };
export type ScientificRasterFrame = Extract<MediaRasterFrame, { kind: "scalar16" | "multiband" }>;
export type ClientTiffSamples =
  | Pick<Extract<ScientificRasterFrame, { kind: "scalar16" }>, "kind" | "width" | "height" | "data">
  | Pick<
      Extract<ScientificRasterFrame, { kind: "multiband" }>,
      "kind" | "width" | "height" | "bands"
    >;

export interface ClientTiffProbe {
  readonly manifest: ImagePyramidManifestV1;
  readonly scientific: ClientTiffScientific | null;
}

export type ClientTiffOperation =
  | { op: "probe"; url: string; sourceFingerprint: string }
  | { op: "readOverview"; url: string }
  | {
      op: "decodeTile";
      url: string;
      level: number;
      x: number;
      y: number;
      display?: ClientTiffDisplay;
    };
export const CLIENT_TIFF_CACHE_VERSION = "client-tiff-v2";
export type ClientTiffWorkerRequest = (ClientTiffOperation | { op: "cancel" }) & { id: number };
export type ClientTiffWorkerResponse = { id: number } & (
  | { ok: true; op: "probe"; probe: ClientTiffProbe }
  | { ok: true; op: "readOverview"; samples: ClientTiffSamples | null }
  | { ok: true; op: "decodeTile"; bitmap: ImageBitmap; width: number; height: number }
  | { ok: false; error: string }
);
