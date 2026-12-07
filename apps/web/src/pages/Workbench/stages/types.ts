import type { ReactNode } from "react";

export type StageKind = "image" | "video" | "3d";

export interface StageCapabilities {
  classPicker: boolean;
  aiPreannotate: boolean;
  diffMode: boolean;
  timeline: boolean;
  viewport: boolean;
  comments: boolean;
}
