import type { TaskStatus } from "@/types";

import type { FrameTimebase } from "../stage/frameTimebase";

export type FrameIndex = number & { readonly __brand: "FrameIndex" };

export function asFrame(value: number): FrameIndex {
  return value as FrameIndex;
}

export interface FrameRange {
  from: FrameIndex;
  to: FrameIndex;
}

export interface PlaybackAxis {
  frameCount: number;
  timebase?: FrameTimebase;
}

export type PlaybackPhase =
  | { kind: "paused" }
  | { kind: "seeking"; target: FrameIndex }
  | { kind: "buffering" }
  | { kind: "playing" }
  | { kind: "stalled"; since: number }
  | { kind: "jogging"; direction: 1 | -1; rate: number }
  | { kind: "committing"; target: FrameIndex };

export interface PlaybackRate {
  value: number;
  label: string;
}

export interface PlaybackError {
  message: string;
  stopsPlayback: boolean;
  retry(): void;
}

export type SceneFrameStatus =
  | { kind: "task"; status: TaskStatus }
  | { kind: "missing" }
  | { kind: "unavailable" };

export interface DensityBin {
  range: FrameRange;
  count: number;
  secondaryCount?: number;
}

export interface LabeledRange {
  range: FrameRange;
  label: string;
  color: string;
}

export type MarkerTone = "neutral" | "info" | "caution" | "danger";

export interface TimelineMarker {
  frame: FrameIndex;
  label: string;
  tone: MarkerTone;
}

export type TimelineLane =
  | { kind: "status"; frames: ReadonlyMap<FrameIndex, SceneFrameStatus> }
  | { kind: "density"; bins: readonly DensityBin[]; secondaryLabel?: string }
  | { kind: "class"; classId: string; label: string; color: string; bins: readonly DensityBin[] }
  | {
      kind: "object";
      trackId: string;
      label: string;
      color: string;
      selected: boolean;
      segments: readonly FrameRange[];
      keyframes: readonly FrameIndex[];
    }
  | {
      kind: "range";
      purpose: "chapter" | "segment" | "propagation" | "review";
      ranges: readonly LabeledRange[];
    }
  | {
      kind: "markers";
      purpose: "bookmark" | "issue" | "quality";
      markers: readonly TimelineMarker[];
    };

export interface PlaybackCommands {
  play(): void;
  pause(): void;
  seek(frame: FrameIndex): void;
  seekIssueFrame?(frame: FrameIndex): void;
  step(delta: number): void;
  seekKeyframe(direction: 1 | -1): void;
  setRate(rate: number): void;
  setLoop?(range: FrameRange | null): void;
  selectObject?(trackId: string): void;
}

export interface PlaybackDockModel {
  axis: PlaybackAxis;
  frame: FrameIndex;
  phase: PlaybackPhase;
  playBlockedReason: string | null;
  error: PlaybackError | null;
  rates: readonly PlaybackRate[];
  rate: number;
  largeFrameStep: number;
  bufferedRanges: readonly FrameRange[];
  loop: FrameRange | null;
  lanes: readonly TimelineLane[];
  commands: PlaybackCommands;
}

export type PlaybackDockSource =
  | { kind: "loading" }
  | { kind: "failed"; message: string; retry(): void }
  | { kind: "ready"; model: PlaybackDockModel };

export interface PlaybackDockLayout {
  expanded: boolean;
  height: number;
}

export interface SceneHeaderContext {
  sceneId: string;
  sceneName: string | null;
  currentFrame: number;
  frameCount: number;
}

export type TimelineDetailTab = "annotations" | "tracks";
export type TimelineTab = "overview" | TimelineDetailTab;

export interface TimelineTabs {
  open: readonly TimelineDetailTab[];
  active: TimelineTab;
}

export const OVERVIEW_ONLY: TimelineTabs = { open: [], active: "overview" };

export function openTimelineTab(tabs: TimelineTabs, tab: TimelineDetailTab): TimelineTabs {
  return { open: tabs.open.includes(tab) ? tabs.open : [...tabs.open, tab], active: tab };
}

export function closeTimelineTab(tabs: TimelineTabs, tab: TimelineDetailTab): TimelineTabs {
  const index = tabs.open.indexOf(tab);
  const open = tabs.open.filter((item) => item !== tab);
  if (tabs.active !== tab) return { open, active: tabs.active };
  return { open, active: index > 0 ? tabs.open[index - 1] : "overview" };
}

export function isRunning(phase: PlaybackPhase): boolean {
  return (
    phase.kind === "playing" ||
    phase.kind === "buffering" ||
    phase.kind === "stalled" ||
    phase.kind === "jogging"
  );
}

export function playbackStatusText(model: PlaybackDockModel): string {
  const { phase } = model;
  switch (phase.kind) {
    case "paused":
      return model.playBlockedReason ?? "";
    case "seeking":
      return `正在定位到第 ${phase.target} 帧`;
    case "buffering":
      return "缓冲中";
    case "playing":
      return "";
    case "stalled":
      return "等待帧数据";
    case "jogging":
      return `${phase.direction > 0 ? "快进" : "快退"} ×${phase.rate}`;
    case "committing":
      return `正在切换到第 ${phase.target} 帧`;
  }
}

export function formatTimecode(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const clock = `${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
  return h > 0 ? `${h}:${clock}` : clock;
}
