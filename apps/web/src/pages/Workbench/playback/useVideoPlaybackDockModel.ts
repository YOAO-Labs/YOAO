import { useMemo } from "react";

import type { TrackerReviewProjection } from "@/hooks/videoTrackerReviewScope";
import type { AnnotationResponse } from "@/types";

import { classColor, getTrackColor } from "../stage/colors";
import type { FrameTimebase } from "../stage/frameTimebase";
import type { VideoBookmark, VideoLoopRegion } from "../stage/videoNavigationState";
import { deriveTrackNumber, shortTrackId } from "../stage/videoStageGeometry";
import {
  CHAPTER_PALETTE,
  type VideoLargeFrameStep,
  type VideoSegmentTimelineRange,
  type VideoTimelineChapter,
} from "../stage/videoTimelineTypes";
import type { VideoContextTrackGeometry } from "../stage/videoTrackContext";

function isVideoContextTrackGeometry(geom: unknown): geom is VideoContextTrackGeometry {
  return (
    typeof geom === "object" &&
    geom !== null &&
    "track_id" in geom &&
    typeof (geom as { track_id?: unknown }).track_id === "string" &&
    "keyframes" in geom &&
    Array.isArray((geom as { keyframes?: unknown }).keyframes)
  );
}
import {
  visibleKeyframesForTimeline,
  type VideoTimelineDensityBin,
  type VideoTrackTimeline,
} from "../stage/videoTrackTimeline";
import {
  asFrame,
  type DensityBin,
  type FrameRange,
  type LabeledRange,
  type PlaybackDockSource,
  type PlaybackPhase,
  type PlaybackRate,
  type TimelineLane,
} from "./playbackDockModel";

export type VideoDockPlaybackRate = 0.25 | 0.5 | 1 | 2 | 4;

const VIDEO_RATES: readonly PlaybackRate[] = ([0.25, 0.5, 1, 2, 4] as const).map((value) => ({
  value,
  label: `${value}×`,
}));

const CLASS_DENSITY_BINS = 60;

export interface VideoIssueFrameMarker {
  frameIndex: number;
  issueId?: string;
  label?: string;
  open?: boolean;
  severity?: "info" | "warning" | "error";
}

export interface UseVideoPlaybackDockModelOptions {
  frameIndex: number;
  maxFrame: number;
  samplingStep?: number;
  largeFrameStep: VideoLargeFrameStep;
  timebase?: FrameTimebase;
  isPlaying: boolean;
  jogPlayback: { direction: -1 | 0 | 1; rate: number };
  playbackError: string | null;
  onRetryPlayback(): void;
  rate: VideoDockPlaybackRate;
  onRateChange(rate: VideoDockPlaybackRate): void;
  cachedRanges?: readonly { from: number; to: number }[];
  loopRegion?: VideoLoopRegion | null;
  propagateRange?: { startFrame: number; endFrame: number } | null;
  trackerReview?: TrackerReviewProjection | null;
  segmentRange?: VideoSegmentTimelineRange | null;
  bookmarks?: readonly VideoBookmark[];
  chapters?: readonly VideoTimelineChapter[];
  issueFrames?: readonly number[];
  globalTimelineDensity?: readonly VideoTimelineDensityBin[];
  selectedTrackTimeline?: VideoTrackTimeline | null;
  selectedTrackId?: string | null;
  annotations?: readonly AnnotationResponse[];
  trackColorOverrides?: Record<string, string>;
  onSeek(frame: number): void;
  onSeekIssueFrame?(frame: number): void;
  onSeekByFrames(delta: number): void;
  onTogglePlay(): void;
  onSeekKeyframe(direction: 1 | -1): void;
  onLoopRegionChange?(region: VideoLoopRegion | null): void;
  onSelectAnnotation?(annotationId: string): void;
}

export function useVideoPlaybackDockModel({
  frameIndex,
  maxFrame,
  samplingStep = 1,
  largeFrameStep,
  timebase,
  isPlaying,
  jogPlayback,
  playbackError,
  onRetryPlayback,
  rate,
  onRateChange,
  cachedRanges,
  loopRegion,
  propagateRange,
  trackerReview,
  segmentRange,
  bookmarks,
  chapters,
  issueFrames,
  globalTimelineDensity,
  selectedTrackTimeline,
  selectedTrackId,
  annotations,
  trackColorOverrides,
  onSeek,
  onSeekIssueFrame,
  onSeekByFrames,
  onTogglePlay,
  onSeekKeyframe,
  onLoopRegionChange,
  onSelectAnnotation,
}: UseVideoPlaybackDockModelOptions): PlaybackDockSource {
  const frameCount = Math.max(1, maxFrame + 1);
  const clampedFrame = asFrame(Math.min(Math.max(frameIndex, 0), maxFrame));
  const resolvedLargeStep = largeFrameStep === "grid" ? Math.max(1, samplingStep) : largeFrameStep;

  const bufferedRanges = useMemo<FrameRange[]>(() => {
    if (!cachedRanges?.length) return [];
    return cachedRanges.map((item) => ({
      from: asFrame(Math.max(0, Math.min(maxFrame, item.from))),
      to: asFrame(Math.max(0, Math.min(maxFrame, item.to))),
    }));
  }, [cachedRanges, maxFrame]);

  const lanes = useMemo<TimelineLane[]>(() => {
    const result: TimelineLane[] = [];

    result.push({
      kind: "density",
      bins: (globalTimelineDensity ?? []).map((bin) => ({
        range: {
          from: asFrame(Math.max(0, bin.from)),
          to: asFrame(Math.min(maxFrame, bin.to)),
        },
        count: bin.density,
      })),
    });

    if (annotations && annotations.length > 0) {
      const binSize = Math.max(1, Math.ceil(frameCount / CLASS_DENSITY_BINS));
      const binCount = Math.ceil(frameCount / binSize);
      const classCounts = new Map<string, number[]>();

      const addClassHit = (className: string, frame: number) => {
        if (frame < 0 || frame > maxFrame) return;
        let arr = classCounts.get(className);
        if (!arr) {
          arr = new Array<number>(binCount).fill(0);
          classCounts.set(className, arr);
        }
        const idx = Math.min(binCount - 1, Math.floor(frame / binSize));
        arr[idx] += 1;
      };

      const trackAnns: Array<{ ann: AnnotationResponse; geom: VideoContextTrackGeometry }> = [];
      const seenTracks = new Set<string>();
      for (const ann of annotations) {
        const geom = ann.geometry;
        if (!geom || typeof geom !== "object") continue;

        if (isVideoContextTrackGeometry(geom)) {
          const trackId = geom.track_id;
          if (!seenTracks.has(trackId)) {
            seenTracks.add(trackId);
            trackAnns.push({ ann, geom });
          }
          for (const kf of geom.keyframes) {
            addClassHit(ann.class_name, kf.frame_index);
          }
        } else if ("frame_index" in geom && typeof geom.frame_index === "number") {
          addClassHit(ann.class_name, geom.frame_index);
        }
      }

      const trackNumberById = deriveTrackNumber(
        trackAnns.map(({ ann, geom }) => ({ id: ann.id, geometry: geom })),
      );
      trackAnns.sort((a, b) => {
        const numA = trackNumberById.get(a.ann.id) ?? Number.POSITIVE_INFINITY;
        const numB = trackNumberById.get(b.ann.id) ?? Number.POSITIVE_INFINITY;
        return numA !== numB ? numA - numB : a.geom.track_id.localeCompare(b.geom.track_id);
      });

      for (const { ann, geom: trackGeom } of trackAnns) {
        const trackId = trackGeom.track_id;
        const visibleKeyframes = visibleKeyframesForTimeline(trackGeom);
        const keyframes = visibleKeyframes.map((kf) => asFrame(kf.frame_index));
        const segments: FrameRange[] = [];
        if (visibleKeyframes.length > 0) {
          const first = visibleKeyframes[0].frame_index;
          const last = visibleKeyframes[visibleKeyframes.length - 1].frame_index;
          segments.push({ from: asFrame(first), to: asFrame(last) });
        }
        const color = getTrackColor(trackId, ann.class_name, trackColorOverrides);
        const trackNum = trackNumberById.get(ann.id);
        result.push({
          kind: "object",
          trackId,
          label:
            trackNum != null
              ? `#${trackNum} ${ann.class_name}`
              : `${ann.class_name} #${shortTrackId(trackId)}`,
          color,
          selected: trackId === (selectedTrackId ?? selectedTrackTimeline?.trackId),
          segments,
          keyframes,
        });
      }

      for (const [className, counts] of classCounts.entries()) {
        const bins: DensityBin[] = counts.map((count, index) => ({
          range: {
            from: asFrame(index * binSize),
            to: asFrame(Math.min(maxFrame, (index + 1) * binSize - 1)),
          },
          count,
        }));
        result.push({
          kind: "class",
          classId: className,
          label: className,
          color: classColor(className),
          bins,
        });
      }
    } else if (selectedTrackTimeline) {
      const keyframes = selectedTrackTimeline.keyframes.map((kf) => asFrame(kf.frame));
      const segments: FrameRange[] = selectedTrackTimeline.interpolated.map((seg) => ({
        from: asFrame(seg.from),
        to: asFrame(seg.to),
      }));
      if (segments.length === 0 && keyframes.length > 0) {
        segments.push({ from: keyframes[0], to: keyframes[keyframes.length - 1] });
      }
      result.push({
        kind: "object",
        trackId: selectedTrackTimeline.trackId,
        label: `#${shortTrackId(selectedTrackTimeline.trackId)}`,
        color: getTrackColor(selectedTrackTimeline.trackId, "", trackColorOverrides),
        selected: true,
        segments,
        keyframes,
      });
    }

    result.push({
      kind: "range",
      purpose: "chapter",
      ranges: (chapters ?? []).map((chapter, index) => ({
        range: {
          from: asFrame(Math.max(0, chapter.startFrame)),
          to: asFrame(Math.min(maxFrame, chapter.endFrame)),
        },
        label: chapter.title,
        color: chapter.color || CHAPTER_PALETTE[index % CHAPTER_PALETTE.length],
      })),
    });

    if (segmentRange) {
      const ranges: LabeledRange[] = [
        {
          range: {
            from: asFrame(Math.max(0, segmentRange.workStartFrame)),
            to: asFrame(Math.min(maxFrame, segmentRange.workEndFrame)),
          },
          label: "工作区",
          color: CHAPTER_PALETTE[0],
        },
        {
          range: {
            from: asFrame(Math.max(0, segmentRange.coreStartFrame)),
            to: asFrame(Math.min(maxFrame, segmentRange.coreEndFrame)),
          },
          label: "核心区",
          color: CHAPTER_PALETTE[1],
        },
      ];
      result.push({ kind: "range", purpose: "segment", ranges });
    }

    if (propagateRange) {
      result.push({
        kind: "range",
        purpose: "propagation",
        ranges: [
          {
            range: {
              from: asFrame(Math.max(0, propagateRange.startFrame)),
              to: asFrame(Math.min(maxFrame, propagateRange.endFrame)),
            },
            label: "传播范围",
            color: CHAPTER_PALETTE[4],
          },
        ],
      });
    }

    result.push({
      kind: "range",
      purpose: "review",
      ranges: (trackerReview?.remainingIntervals ?? []).map((run) => ({
        range: {
          from: asFrame(Math.max(0, run.fromFrame)),
          to: asFrame(Math.min(maxFrame, run.toFrame)),
        },
        label: "待复核",
        color: CHAPTER_PALETTE[3],
      })),
    });

    result.push({
      kind: "markers",
      purpose: "bookmark",
      markers: (bookmarks ?? []).map((bm) => ({
        frame: asFrame(Math.max(0, Math.min(maxFrame, bm.frameIndex))),
        label: bm.label || `书签 F${bm.frameIndex}`,
        tone: "neutral" as const,
      })),
    });

    result.push({
      kind: "markers",
      purpose: "issue",
      markers: (issueFrames ?? []).map((frame) => ({
        frame: asFrame(Math.max(0, Math.min(maxFrame, frame))),
        label: `问题 F${frame}`,
        tone: "danger" as const,
      })),
    });

    return result;
  }, [
    annotations,
    bookmarks,
    chapters,
    frameCount,
    globalTimelineDensity,
    issueFrames,
    maxFrame,
    propagateRange,
    segmentRange,
    selectedTrackId,
    selectedTrackTimeline,
    trackColorOverrides,
    trackerReview,
  ]);

  const trackIdToAnnotationId = useMemo(() => {
    const map = new Map<string, string>();
    if (!annotations) return map;
    for (const ann of annotations) {
      const geom = ann.geometry;
      if (geom && isVideoContextTrackGeometry(geom) && !map.has(geom.track_id)) {
        map.set(geom.track_id, ann.id);
      }
    }
    return map;
  }, [annotations]);

  return useMemo<PlaybackDockSource>(() => {
    let phase: PlaybackPhase;
    if (isPlaying && jogPlayback.direction !== 0) {
      phase = { kind: "jogging", direction: jogPlayback.direction, rate: jogPlayback.rate };
    } else if (isPlaying) {
      phase = { kind: "playing" };
    } else {
      phase = { kind: "paused" };
    }

    return {
      kind: "ready",
      model: {
        axis: { frameCount, timebase },
        frame: clampedFrame,
        phase,
        playBlockedReason: null,
        error: playbackError
          ? {
              message: playbackError,
              stopsPlayback: true,
              retry: onRetryPlayback,
            }
          : null,
        rates: VIDEO_RATES,
        rate,
        largeFrameStep: resolvedLargeStep,
        bufferedRanges,
        loop: loopRegion
          ? {
              from: asFrame(Math.max(0, loopRegion.startFrame)),
              to: asFrame(Math.min(maxFrame, loopRegion.endFrame)),
            }
          : null,
        lanes,
        commands: {
          play: () => {
            if (!isPlaying) onTogglePlay();
          },
          pause: () => {
            if (isPlaying) onTogglePlay();
          },
          seek: (target) => onSeek(target),
          seekIssueFrame: onSeekIssueFrame ? (target) => onSeekIssueFrame(target) : undefined,
          step: (delta) => onSeekByFrames(delta),
          seekKeyframe: onSeekKeyframe,
          setRate: (next) => onRateChange(next as VideoDockPlaybackRate),
          setLoop: onLoopRegionChange
            ? (range) =>
                onLoopRegionChange(range ? { startFrame: range.from, endFrame: range.to } : null)
            : undefined,
          selectObject: onSelectAnnotation
            ? (trackId) => {
                const annId = trackIdToAnnotationId.get(trackId);
                if (annId) onSelectAnnotation(annId);
              }
            : undefined,
        },
      },
    };
  }, [
    bufferedRanges,
    clampedFrame,
    frameCount,
    isPlaying,
    jogPlayback.direction,
    jogPlayback.rate,
    lanes,
    loopRegion,
    maxFrame,
    onLoopRegionChange,
    onRateChange,
    onRetryPlayback,
    onSeek,
    onSeekIssueFrame,
    onSeekByFrames,
    onSeekKeyframe,
    onSelectAnnotation,
    onTogglePlay,
    playbackError,
    rate,
    resolvedLargeStep,
    timebase,
    trackIdToAnnotationId,
  ]);
}
