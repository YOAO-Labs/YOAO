import type { VideoLoopRegion } from "./videoNavigationState";

export type VideoLargeFrameStep = 5 | 10 | 30 | "grid";

export const CHAPTER_PALETTE = [
  "oklch(0.62 0.18 252)",
  "oklch(0.65 0.18 152)",
  "oklch(0.68 0.16 75)",
  "oklch(0.62 0.20 25)",
  "oklch(0.60 0.20 295)",
] as const;

export interface VideoTimelineChapter {
  id: string;
  startFrame: number;
  endFrame: number;
  title: string;
  color?: string | null;
}

export interface VideoSegmentTimelineRange {
  coreStartFrame: number;
  coreEndFrame: number;
  workStartFrame: number;
  workEndFrame: number;
}

export type TimelineRangePurpose = "loop" | "chapter-draft" | "propagate-range";

export interface VideoTimelineChapterControls {
  rangeSelectPurpose: TimelineRangePurpose;
  onRangeSelect: (purpose: TimelineRangePurpose, region: VideoLoopRegion) => void;
  hoveredChapterId?: string | null;
  onHoverChapter?: (chapterId: string | null) => void;
  onResizeChapter?: (chapterId: string, region: VideoLoopRegion) => void;
}
