import type { Keypoint, RotatedBboxGeometry } from "@/types";
import type { Pt } from "../polygonGeom";
import type { ResizeDirection } from "../ResizeHandles";

export type Geom = { x: number; y: number; w: number; h: number };

export type Drag =
  | { kind: "draw"; sx: number; sy: number; cx: number; cy: number; fromCenter?: boolean }
  | {
      kind: "samProbe";
      mode: "point" | "bbox" | "exemplar";
      sx: number;
      sy: number;
      cx: number;
      cy: number;
      alt: boolean;
    }
  | { kind: "samScribble"; points: [number, number][]; alt: boolean }
  | { kind: "move"; id: string; start: Geom; sx: number; sy: number; cur: Geom; alt: boolean }
  | {
      kind: "moveRotatedBox";
      id: string;
      start: RotatedBboxGeometry;
      sx: number;
      sy: number;
      cur: RotatedBboxGeometry;
    }
  | {
      kind: "resize";
      id: string;
      start: Geom;
      sx: number;
      sy: number;
      dir: ResizeDirection;
      cur: Geom;
    }
  | {
      kind: "resizeRotatedBox";
      id: string;
      start: RotatedBboxGeometry;
      sx: number;
      sy: number;
      dir: ResizeDirection;
      cur: RotatedBboxGeometry;
    }
  | { kind: "polyVertex"; id: string; vidx: number; start: Pt[]; cur: Pt[] }
  | { kind: "polyMove"; id: string; start: Pt[]; sx: number; sy: number; cur: Pt[] }
  | { kind: "kpNode"; id: string; nidx: number; start: Keypoint[]; cur: Keypoint[] }
  | { kind: "pan"; sx: number; sy: number }
  | { kind: "canvasStroke"; points: number[] }
  | { kind: "maskBrush"; lastX: number; lastY: number }
  | { kind: "maskSlice"; start: [number, number]; end: [number, number] }
  | { kind: "maskLasso"; points: [number, number][] }
  | { kind: "rotateBox"; id: string; cx: number; cy: number; startAngle: number; cur: number };

export type SamCandidateShape = {
  id: string;
  type: "polygonlabels" | "rectanglelabels";
  points?: [number, number][];
  bbox?: { x: number; y: number; width: number; height: number };
};
