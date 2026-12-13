import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { SceneTimelineFrameSummary, SceneTimelineTrackSummary } from "@/api/generated";
import { tasksApi } from "@/api/tasks";
import {
  syncStableSceneTrackNumbers,
  type SceneTrackOrderEntry,
} from "../stages/three-d/geometry/sceneTrackNumbers";
import { SCENE_TIMELINE_QUERY_KEY, useSceneTimeline } from "@/hooks/useSceneTimeline";
import type { TaskStatus } from "@/types";
import {
  beginPointCloudNavigationTrace,
  pointCloudNavigationGenerationForTask,
  publishPointCloudNavigationTrace,
} from "@/utils/pointCloudNavigationDiagnostics";

import { classColor, getTrackColor } from "../stage/colors";
import type { TimelineWindow } from "../stage/timelineCoords";
import { shortTrackId } from "../stage/videoStageGeometry";
import {
  SCENE_PLAYBACK_RATES,
  useScenePlayback,
  type ScenePlaybackFrameState,
  type ScenePlaybackRate,
  type ScenePlaybackTarget,
} from "../stages/three-d/useScenePlayback";
import { useWorkbenchPrimaryReady } from "../state/workbenchReadySignal";
import {
  asFrame,
  type DensityBin,
  type FrameIndex,
  type FrameRange,
  type PlaybackDockSource,
  type PlaybackError,
  type PlaybackPhase,
  type PlaybackRate,
  type SceneFrameStatus,
  type TimelineLane,
  type TimelineMarker,
} from "./playbackDockModel";
import type { SceneMediaAdapter } from "./sceneMediaAdapter";

const SCENE_TIMELINE_MAX_WINDOW = 200;
const FRAME_NAVIGATION_SETTLE_MS = 160;
const EMPTY_SCENE_FRAMES: readonly SceneTimelineFrameSummary[] = [];
const EMPTY_SCENE_TRACKS: readonly SceneTimelineTrackSummary[] = [];
const SCENE_RATES: readonly PlaybackRate[] = SCENE_PLAYBACK_RATES.map((value) => ({
  value,
  label: `${value} 帧/秒`,
}));
const DEFAULT_SCENE_PLAYBACK_RATE: ScenePlaybackRate = 6;
const SELECTED_TRACK_COLOR = "oklch(0.68 0.16 250)";

const TASK_STATUS_SET: ReadonlySet<string> = new Set([
  "pending",
  "uploading",
  "in_progress",
  "completed",
  "review",
  "rejected",
]);

function toTaskStatus(raw: string | null | undefined): TaskStatus {
  return raw && TASK_STATUS_SET.has(raw) ? (raw as TaskStatus) : "pending";
}

export interface UseScenePlaybackDockModelOptions {
  taskId: string | null;
  trackId: string | null;
  selectedTrackLabel?: string | null;
  frameState?: ScenePlaybackFrameState;
  playbackActive?: boolean;
  committingTarget?: { taskId: string; annotationId: string | null } | null;
  onPlaybackActiveChange?: (active: boolean) => void;
  onDisplayPlaybackFrame?: (target: ScenePlaybackTarget) => Promise<boolean>;
  playbackBlockedReason?: string | null;
  onPlaybackTrackChange?: (trackId: string | null) => void;
  visible?: boolean;
  onNavigateFrame: (
    taskId: string,
    annotationId: string | null,
    trackId?: string | null,
  ) => Promise<boolean>;
  onSelectTrack?: (trackId: string) => boolean;
  onRetryFrame?: () => void;
  qualityMarkers?: Record<number, "blocker" | "warning" | "info">;
  mediaAdapter: SceneMediaAdapter;
  visibleWindow?: TimelineWindow | null;
  emitNavigationTrace?: boolean;
  playObjectLoop?: boolean;
  onPlayObjectLoopChange?: (loop: boolean) => void;
  activeCameraRole?: string | null;
  activeCameraName?: string | null;
}

export interface ScenePlaybackDockResult {
  source: PlaybackDockSource | null;
  sceneId: string | null;
  sceneName: string | null;
  sceneTracks: readonly SceneTrackOrderEntry[] | null;
  trackNumbers: ReadonlyMap<string, number>;
  timelineFrames: readonly SceneTimelineFrameSummary[];
  timelineTracks: readonly SceneTimelineTrackSummary[];
  currentFrame: number | null;
  sceneStart: number;
  sceneEnd: number;
  frameCount: number;
  selectedTrack: string | null;
  selectedTrackRange: { start: number; end: number } | null;
  seekToFrame: (frameIndex: number, preferredTrackId?: string | null) => void;
  selectTrack: (trackId: string) => void;
}

export function useScenePlaybackDockModel({
  taskId,
  trackId,
  selectedTrackLabel,
  frameState,
  playbackActive = false,
  committingTarget = null,
  onPlaybackActiveChange,
  onDisplayPlaybackFrame,
  playbackBlockedReason,
  onPlaybackTrackChange,
  visible = true,
  onNavigateFrame,
  onSelectTrack,
  onRetryFrame,
  qualityMarkers,
  mediaAdapter,
  visibleWindow = null,
  emitNavigationTrace = false,
  playObjectLoop = false,
  onPlayObjectLoopChange,
  activeCameraRole = null,
  activeCameraName = null,
}: UseScenePlaybackDockModelOptions): ScenePlaybackDockResult {
  const queryClient = useQueryClient();
  const [range, setRange] = useState<{ startFrame: number; endFrame: number }>({
    startFrame: 0,
    endFrame: SCENE_TIMELINE_MAX_WINDOW - 1,
  });
  const [navigatingTaskId, setNavigatingTaskId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rate, setRate] = useState<ScenePlaybackRate>(DEFAULT_SCENE_PLAYBACK_RATE);
  const [followedTrackId, setFollowedTrackId] = useState<string | null>(null);
  const [customLoop, setCustomLoop] = useState<FrameRange | null>(null);

  const pendingNavigationRef = useRef<(ScenePlaybackTarget & { trackId?: string | null }) | null>(
    null,
  );
  const navigationTimerRef = useRef<number | null>(null);
  const navigationInFlightRef = useRef(false);
  const expectedTaskRef = useRef<string | null>(null);
  const navigationEpochRef = useRef(0);
  const manualRequestRef = useRef<AbortController | null>(null);
  const confirmedSceneRef = useRef<string | null | undefined>(undefined);

  const selectedTrack = playbackActive && !playObjectLoop ? followedTrackId : trackId;

  const timelineAnchorRef = useRef<{
    taskId: string;
    sceneId: string;
    frameIndices: ReadonlyMap<string, number>;
  } | null>(null);
  if (taskId && !timelineAnchorRef.current?.frameIndices.has(taskId)) {
    timelineAnchorRef.current = null;
  }
  const timelineQueryTaskId = timelineAnchorRef.current?.taskId ?? taskId;
  const query = useSceneTimeline(
    timelineQueryTaskId,
    range.startFrame,
    range.endFrame,
    selectedTrack,
    true,
  );
  const data = query.data;
  const timelineWindow = useMemo(() => {
    if (!timelineQueryTaskId || !data?.scene_id || query.isPlaceholderData) return null;
    const frameIndices = new Map<string, number>();
    for (const frame of data.frames ?? []) {
      if (frame.task_id) frameIndices.set(frame.task_id, frame.frame_index);
    }
    return { taskId: timelineQueryTaskId, sceneId: data.scene_id, frameIndices };
  }, [data?.frames, data?.scene_id, query.isPlaceholderData, timelineQueryTaskId]);
  if (taskId && timelineWindow?.frameIndices.has(taskId)) {
    timelineAnchorRef.current = timelineWindow;
  }

  const sceneStart = data?.scene_start_frame ?? 0;
  const sceneEnd = data?.scene_end_frame ?? -1;
  const frameCount = sceneEnd >= sceneStart ? sceneEnd - sceneStart + 1 : 0;
  const currentFrame =
    (taskId ? timelineAnchorRef.current?.frameIndices.get(taskId) : null) ??
    data?.current_frame_index ??
    null;

  const frameByIndex = useMemo(
    () => new Map((data?.frames ?? []).map((frame) => [frame.frame_index, frame])),
    [data?.frames],
  );

  useEffect(() => {
    if (query.isPlaceholderData || !data?.scene_id || frameCount <= 1) return;
    if (confirmedSceneRef.current !== data.scene_id) {
      confirmedSceneRef.current = data.scene_id;
      setCustomLoop(null);
      const cur = currentFrame ?? sceneStart;
      const startFrame = Math.max(sceneStart, cur - 30);
      const endFrame = Math.min(sceneEnd, startFrame + SCENE_TIMELINE_MAX_WINDOW - 1);
      setRange((prev) =>
        prev.startFrame === startFrame && prev.endFrame === endFrame
          ? prev
          : { startFrame, endFrame },
      );
    }
  }, [currentFrame, data?.scene_id, frameCount, query.isPlaceholderData, sceneEnd, sceneStart]);

  useEffect(() => {
    if (frameCount <= 1 || !visibleWindow) return;
    const desiredStart = Math.max(sceneStart, Math.floor(sceneStart + visibleWindow.from));
    const desiredEnd = Math.min(sceneEnd, Math.ceil(sceneStart + visibleWindow.to));
    const span = desiredEnd - desiredStart + 1;
    const clampedStart =
      span <= SCENE_TIMELINE_MAX_WINDOW
        ? desiredStart
        : Math.max(
            sceneStart,
            Math.min(
              sceneEnd - SCENE_TIMELINE_MAX_WINDOW + 1,
              Math.floor((desiredStart + desiredEnd - SCENE_TIMELINE_MAX_WINDOW) / 2),
            ),
          );
    const clampedEnd = Math.min(sceneEnd, clampedStart + SCENE_TIMELINE_MAX_WINDOW - 1);
    setRange((prev) => {
      if (clampedStart >= prev.startFrame && clampedEnd <= prev.endFrame) return prev;
      return { startFrame: clampedStart, endFrame: clampedEnd };
    });
  }, [frameCount, sceneEnd, sceneStart, visibleWindow]);

  const cancelManual = useCallback(() => {
    if (navigationTimerRef.current !== null) window.clearTimeout(navigationTimerRef.current);
    navigationTimerRef.current = null;
    pendingNavigationRef.current = null;
    manualRequestRef.current?.abort();
    manualRequestRef.current = null;
  }, []);

  const onNavigateFrameRef = useRef(onNavigateFrame);
  onNavigateFrameRef.current = onNavigateFrame;
  const onSelectTrackRef = useRef(onSelectTrack);
  onSelectTrackRef.current = onSelectTrack;

  const executeNavigation = useCallback(
    async (target: ScenePlaybackTarget & { trackId?: string | null }) => {
      if (navigationInFlightRef.current) return false;
      navigationInFlightRef.current = true;
      expectedTaskRef.current = target.taskId;
      setNavigatingTaskId(target.taskId);
      const generation = emitNavigationTrace
        ? (pointCloudNavigationGenerationForTask(target.taskId) ??
          beginPointCloudNavigationTrace({
            source: "timeline",
            targetTaskId: target.taskId,
            frameIndex: target.frameIndex,
          }))
        : 0;
      if (emitNavigationTrace) {
        publishPointCloudNavigationTrace({
          source: "timeline",
          type: "navigation-start",
          generation,
          taskId: target.taskId,
          targetTaskId: target.taskId,
          frameIndex: target.frameIndex,
        });
      }
      const epoch = navigationEpochRef.current;
      try {
        const allowed = await onNavigateFrameRef.current(
          target.taskId,
          target.annotationId,
          target.trackId ?? null,
        );
        if (emitNavigationTrace) {
          publishPointCloudNavigationTrace({
            source: "timeline",
            type: "navigation-resolved",
            generation,
            taskId: target.taskId,
            targetTaskId: target.taskId,
            frameIndex: target.frameIndex,
            allowed,
          });
        }
        if (epoch !== navigationEpochRef.current) return false;
        if (allowed && !pendingNavigationRef.current) {
          for (let index = target.frameIndex + 1; frameByIndex.has(index); index += 1) {
            const next = frameByIndex.get(index)!;
            if (next.state === "available" && taskId) {
              void mediaAdapter.prefetchFrame(next, taskId);
              break;
            }
          }
        }
        return allowed;
      } finally {
        navigationInFlightRef.current = false;
        setNavigatingTaskId(null);
      }
    },
    [emitNavigationTrace, frameByIndex, mediaAdapter, taskId],
  );

  const runPendingNavigation: () => void = useCallback(() => {
    navigationTimerRef.current = null;
    if (navigationInFlightRef.current) {
      navigationTimerRef.current = window.setTimeout(
        runPendingNavigation,
        FRAME_NAVIGATION_SETTLE_MS,
      );
      return;
    }
    const target = pendingNavigationRef.current;
    pendingNavigationRef.current = null;
    if (!target) return;
    void executeNavigation(target).catch((error: unknown) =>
      setNotice(error instanceof Error ? error.message : "切帧失败，请重试"),
    );
  }, [executeNavigation]);

  const scheduleNavigation = useCallback(
    (summary: SceneTimelineFrameSummary, preferredTrackId?: string | null) => {
      if (!summary.task_id || summary.task_id === taskId || summary.state !== "available") return;
      onPlaybackActiveChange?.(false);
      cancelManual();
      const generation = emitNavigationTrace
        ? beginPointCloudNavigationTrace({
            source: "timeline",
            targetTaskId: summary.task_id,
            frameIndex: summary.frame_index,
          })
        : 0;
      pendingNavigationRef.current = {
        taskId: summary.task_id,
        annotationId: preferredTrackId ? null : (summary.selected_track?.annotation_id ?? null),
        trackId: preferredTrackId ?? null,
        frameIndex: summary.frame_index,
      };
      if (navigationInFlightRef.current) {
        if (emitNavigationTrace) {
          publishPointCloudNavigationTrace({
            source: "timeline",
            type: "navigation-intent-queued",
            generation,
            taskId: summary.task_id,
            targetTaskId: summary.task_id,
            frameIndex: summary.frame_index,
            pending: true,
          });
        }
        navigationTimerRef.current = window.setTimeout(
          runPendingNavigation,
          FRAME_NAVIGATION_SETTLE_MS,
        );
        return;
      }
      runPendingNavigation();
    },
    [cancelManual, emitNavigationTrace, onPlaybackActiveChange, runPendingNavigation, taskId],
  );

  useEffect(() => {
    if (taskId == null && expectedTaskRef.current != null) return;
    if (expectedTaskRef.current !== taskId) {
      cancelManual();
      navigationEpochRef.current += 1;
    }
    expectedTaskRef.current = null;
  }, [cancelManual, taskId]);

  useEffect(
    () => () => {
      cancelManual();
      navigationEpochRef.current += 1;
    },
    [cancelManual],
  );

  const fetchFrames = useCallback(
    async (startFrame: number, endFrame: number, signal: AbortSignal) => {
      if (!taskId) throw new Error("当前任务不可用");
      const result = await queryClient.fetchQuery({
        queryKey: [
          SCENE_TIMELINE_QUERY_KEY,
          1,
          taskId,
          startFrame,
          endFrame,
          selectedTrack ?? null,
        ],
        queryFn: ({ signal: querySignal }) =>
          tasksApi.getSceneTimeline(taskId, startFrame, endFrame, selectedTrack, {
            signal: querySignal,
          }),
        staleTime: 30_000,
      });
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (result.scene_id !== data?.scene_id) throw new Error("Scene 已改变，请重新定位");
      return result.frames ?? [];
    },
    [data?.scene_id, queryClient, selectedTrack, taskId],
  );

  const resolveAccessible = useCallback(
    async (start: number, direction: 1 | -1, signal: AbortSignal, lastFrame = sceneEnd) => {
      let index = start;
      let skipped = 0;
      let frames = frameByIndex;
      while (index >= sceneStart && index <= lastFrame) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        let frame = frames.get(index);
        if (!frame) {
          const end = Math.min(lastFrame, index + SCENE_TIMELINE_MAX_WINDOW - 1);
          const begin = Math.max(sceneStart, index - SCENE_TIMELINE_MAX_WINDOW + 1);
          frames = new Map(
            (
              await fetchFrames(
                direction === 1 ? index : begin,
                direction === 1 ? end : index,
                signal,
              )
            ).map((item) => [item.frame_index, item]),
          );
          frame = frames.get(index);
        }
        if (!frame) throw new Error(`帧 ${index} 的摘要不可用，请重试`);
        if (frame.state === "available" && frame.task_id) {
          if (skipped) setNotice(`已跳过 ${skipped} 个缺失或不可访问帧`);
          return frame;
        }
        skipped += 1;
        index += direction;
      }
      return null;
    },
    [fetchFrames, frameByIndex, sceneEnd, sceneStart],
  );

  const selectedTrackRange = useMemo<{ start: number; end: number } | null>(() => {
    if (!selectedTrack) return null;
    const matched = data?.tracks?.find((t) => t.track_id === selectedTrack);
    if (matched && matched.spans && matched.spans.length > 0) {
      let start = Infinity;
      let end = -Infinity;
      for (const span of matched.spans) {
        if (span.start_frame < start) start = span.start_frame;
        if (span.end_frame > end) end = span.end_frame;
      }
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        return { start: Math.max(sceneStart, start), end: Math.min(sceneEnd, end) };
      }
    }
    const presentFrames = (data?.frames ?? [])
      .filter((frame) => frame.selected_track_present)
      .map((frame) => frame.frame_index);
    if (presentFrames.length > 0) {
      return {
        start: Math.max(sceneStart, Math.min(...presentFrames)),
        end: Math.min(sceneEnd, Math.max(...presentFrames)),
      };
    }
    return null;
  }, [data?.frames, data?.tracks, sceneEnd, sceneStart, selectedTrack]);

  const effectiveLoop = useMemo<FrameRange | null>(() => {
    if (frameCount <= 0) return null;
    if (playObjectLoop && selectedTrackRange) {
      return {
        from: asFrame(Math.max(0, selectedTrackRange.start - sceneStart)),
        to: asFrame(Math.min(frameCount - 1, selectedTrackRange.end - sceneStart)),
      };
    }
    if (!customLoop) return null;
    const from = Math.max(0, Math.min(customLoop.from, frameCount - 1));
    const to = Math.max(from, Math.min(customLoop.to, frameCount - 1));
    return { from: asFrame(from), to: asFrame(to) };
  }, [customLoop, frameCount, playObjectLoop, sceneStart, selectedTrackRange]);

  const resolveNext = useCallback(
    async ({ restart, signal }: { taskId: string; restart: boolean; signal: AbortSignal }) => {
      if (effectiveLoop) {
        const loopStart = sceneStart + effectiveLoop.from;
        const loopEnd = sceneStart + effectiveLoop.to;
        const cur = currentFrame ?? loopStart;
        const targetStart = restart || cur < loopStart || cur >= loopEnd ? loopStart : cur + 1;
        const frame =
          (await resolveAccessible(targetStart, 1, signal, loopEnd)) ??
          (targetStart !== loopStart
            ? await resolveAccessible(loopStart, 1, signal, loopEnd)
            : null);
        return frame?.task_id
          ? {
              taskId: frame.task_id,
              annotationId: frame.selected_track?.annotation_id ?? null,
              frameIndex: frame.frame_index,
            }
          : null;
      }
      const frame = await resolveAccessible(
        restart ? sceneStart : (currentFrame ?? sceneStart) + 1,
        1,
        signal,
      );
      return frame?.task_id
        ? {
            taskId: frame.task_id,
            annotationId: frame.selected_track?.annotation_id ?? null,
            frameIndex: frame.frame_index,
          }
        : null;
    },
    [currentFrame, effectiveLoop, resolveAccessible, sceneStart],
  );

  const playbackEnd = effectiveLoop ? sceneStart + effectiveLoop.to : sceneEnd;
  const isNextBuffered = useCallback(
    (currentTaskId: string) => {
      const curIdx =
        data?.frames?.find((frame) => frame.task_id === currentTaskId)?.frame_index ?? currentFrame;
      if (curIdx == null) return false;
      for (let index = curIdx + 1; index <= playbackEnd; index += 1) {
        const next = frameByIndex.get(index);
        if (!next) return false;
        if (next.state === "available" && next.task_id) {
          return mediaAdapter.isBuffered(next);
        }
      }
      return false;
    },
    [currentFrame, data?.frames, frameByIndex, mediaAdapter, playbackEnd],
  );

  const handleActiveChange = useCallback(
    (active: boolean) => {
      if (!active) cancelManual();
      onPlaybackActiveChange?.(active);
    },
    [cancelManual, onPlaybackActiveChange],
  );

  const playback = useScenePlayback({
    active: playbackActive,
    onActiveChange: handleActiveChange,
    taskId,
    sceneId: !taskId
      ? undefined
      : query.isPlaceholderData
        ? timelineAnchorRef.current?.sceneId
        : data?.scene_id,
    frameState:
      !frameState || (query.isPlaceholderData && frameState.status === "ready")
        ? { taskId, status: "loading" }
        : frameState,
    rate,
    visible,
    blocker: playbackBlockedReason ?? (query.isError ? "Scene 摘要加载失败，请重试" : null),
    atEnd: effectiveLoop ? false : currentFrame === sceneEnd,
    isNextBuffered,
    resolveNext,
    navigate: onDisplayPlaybackFrame ?? executeNavigation,
  });

  const [bufferRevision, setBufferRevision] = useState(0);
  useEffect(
    () => mediaAdapter.subscribeBufferUpdates(() => setBufferRevision((value) => value + 1)),
    [mediaAdapter],
  );

  useEffect(() => {
    if (!playbackActive) {
      setFollowedTrackId(null);
      onPlaybackTrackChange?.(null);
      if (playObjectLoop) onPlayObjectLoopChange?.(false);
    }
  }, [onPlayObjectLoopChange, onPlaybackTrackChange, playObjectLoop, playbackActive]);

  const activeFrameReady = useWorkbenchPrimaryReady(taskId);

  useEffect(() => {
    if (
      !taskId ||
      query.isPlaceholderData ||
      currentFrame == null ||
      (!playbackActive && !activeFrameReady)
    ) {
      return;
    }
    const windowAhead = playbackActive ? Math.min(24, Math.max(4, Math.ceil(rate * 2))) : 1;
    const windowSummaries: SceneTimelineFrameSummary[] = [];
    const currentSummary = frameByIndex.get(currentFrame);
    if (currentSummary?.state === "available" && currentSummary.task_id) {
      windowSummaries.push(currentSummary);
    }
    for (
      let index = currentFrame + 1;
      index <= playbackEnd && windowSummaries.length <= windowAhead;
      index += 1
    ) {
      const candidate = frameByIndex.get(index);
      if (!candidate) break;
      if (candidate.state === "available" && candidate.task_id) {
        windowSummaries.push(candidate);
      }
    }
    if (windowSummaries.length > 0) {
      mediaAdapter.syncWindow(windowSummaries, taskId, { playbackActive });
    }
  }, [
    activeFrameReady,
    currentFrame,
    frameByIndex,
    mediaAdapter,
    playbackActive,
    playbackEnd,
    query.isPlaceholderData,
    rate,
    taskId,
  ]);

  const mediaAdapterRef = useRef(mediaAdapter);
  mediaAdapterRef.current = mediaAdapter;
  useEffect(() => () => mediaAdapterRef.current.clearWindow(), []);

  useEffect(() => {
    if (!emitNavigationTrace || !taskId) return;
    publishPointCloudNavigationTrace({
      source: "timeline",
      type: "timeline-state",
      generation: pointCloudNavigationGenerationForTask(taskId),
      taskId,
      frameIndex: currentFrame,
      status: query.isPlaceholderData
        ? "placeholder"
        : query.isFetching
          ? "fetching"
          : query.isError
            ? "error"
            : "ready",
      pending: navigationInFlightRef.current || pendingNavigationRef.current !== null,
    });
  }, [
    currentFrame,
    emitNavigationTrace,
    query.isError,
    query.isFetching,
    query.isPlaceholderData,
    taskId,
  ]);

  const manualNavigate = useCallback(
    async (index: number, direction?: 1 | -1, preferredTrackId?: string | null) => {
      onPlaybackActiveChange?.(false);
      cancelManual();
      setNotice(null);
      const controller = new AbortController();
      manualRequestRef.current = controller;
      try {
        const frame = direction
          ? await resolveAccessible(index, direction, controller.signal)
          : (frameByIndex.get(index) ?? (await fetchFrames(index, index, controller.signal))[0]);
        if (controller.signal.aborted) return;
        if (
          !frame ||
          frame.frame_index !== (direction ? frame.frame_index : index) ||
          frame.state !== "available" ||
          !frame.task_id
        ) {
          setNotice(direction ? "已到可访问帧边界" : `帧 ${index} 缺失或不可访问`);
          return;
        }
        scheduleNavigation(frame, preferredTrackId);
      } catch (error) {
        if (!controller.signal.aborted) {
          setNotice(error instanceof Error ? error.message : "帧摘要加载失败，请重试");
        }
      }
    },
    [
      cancelManual,
      fetchFrames,
      frameByIndex,
      onPlaybackActiveChange,
      resolveAccessible,
      scheduleNavigation,
    ],
  );

  const selectTrack = useCallback(
    (targetTrackId: string) => {
      if (onSelectTrackRef.current?.(targetTrackId)) return;
      const track = data?.tracks?.find((item) => item.track_id === targetTrackId);
      if (!track || !track.spans || track.spans.length === 0) return;
      const cur = currentFrame ?? sceneStart;
      let nearest = track.spans[0].start_frame;
      let bestDist = Infinity;
      for (const span of track.spans) {
        const clamped = Math.min(Math.max(cur, span.start_frame), span.end_frame);
        const dist = Math.abs(clamped - cur);
        if (dist < bestDist) {
          bestDist = dist;
          nearest = clamped;
        }
      }
      void manualNavigate(nearest, undefined, targetTrackId);
    },
    [currentFrame, data?.tracks, manualNavigate, sceneStart],
  );

  const seekToFrame = useCallback(
    (frameIndex: number, preferredTrackId?: string | null) => {
      void manualNavigate(frameIndex, undefined, preferredTrackId);
    },
    [manualNavigate],
  );

  const bufferedRanges = useMemo<FrameRange[]>(() => {
    void bufferRevision;
    if (!data?.frames?.length || sceneEnd < sceneStart) return [];
    const ranges: FrameRange[] = [];
    for (const frame of data.frames) {
      if (!mediaAdapter.isBuffered(frame)) continue;
      const local = frame.frame_index - sceneStart;
      const prev = ranges[ranges.length - 1];
      if (prev && prev.to + 1 === local) {
        prev.to = asFrame(local);
      } else {
        ranges.push({ from: asFrame(local), to: asFrame(local) });
      }
    }
    return ranges;
  }, [bufferRevision, data?.frames, mediaAdapter, sceneEnd, sceneStart]);

  const trackNumberRegistryRef = useRef<{ sceneId: string | null; map: Map<string, number> }>({
    sceneId: null,
    map: new Map(),
  });
  const trackNumbers = useMemo(() => {
    const nextSceneId = data?.scene_id ?? null;
    if (trackNumberRegistryRef.current.sceneId !== nextSceneId) {
      trackNumberRegistryRef.current = { sceneId: nextSceneId, map: new Map() };
    }
    return syncStableSceneTrackNumbers(
      trackNumberRegistryRef.current.map,
      data?.tracks,
      selectedTrack ? [selectedTrack] : [],
    );
  }, [data?.scene_id, data?.tracks, selectedTrack]);

  const lanes = useMemo<TimelineLane[]>(() => {
    if (!data?.frames?.length || frameCount <= 1) return [];
    const result: TimelineLane[] = [];

    const statusFrames = new Map<FrameIndex, SceneFrameStatus>();
    const densityBins: DensityBin[] = [];
    const classBinsByName = new Map<string, DensityBin[]>();
    const classTotals = new Map<string, number>();
    const trackSegments: FrameRange[] = [];
    const trackKeyframes: FrameIndex[] = [];

    const sortedFrames = [...data.frames].sort((a, b) => a.frame_index - b.frame_index);
    for (const frame of sortedFrames) {
      const local = frame.frame_index - sceneStart;
      if (local < 0 || local >= frameCount) continue;
      const idx = asFrame(local);
      if (frame.state === "missing") {
        statusFrames.set(idx, { kind: "missing" });
      } else if (frame.state === "unavailable") {
        statusFrames.set(idx, { kind: "unavailable" });
      } else {
        statusFrames.set(idx, { kind: "task", status: toTaskStatus(frame.task_status) });
      }
      const cameraCount = activeCameraRole
        ? (frame.camera_annotation_counts?.[activeCameraRole] ?? 0)
        : undefined;
      densityBins.push({
        range: { from: idx, to: idx },
        count: frame.annotation_count ?? 0,
        ...(activeCameraRole ? { secondaryCount: cameraCount } : {}),
      });
      for (const [className, count] of Object.entries(frame.class_counts ?? {})) {
        if (!count || count <= 0) continue;
        const bins = classBinsByName.get(className) ?? [];
        bins.push({ range: { from: idx, to: idx }, count });
        classBinsByName.set(className, bins);
        classTotals.set(className, (classTotals.get(className) ?? 0) + count);
      }
      if (selectedTrack && frame.selected_track_present) {
        const prev = trackSegments[trackSegments.length - 1];
        if (prev && prev.to + 1 === local) {
          prev.to = idx;
        } else {
          trackSegments.push({ from: idx, to: idx });
        }
        if (frame.selected_track?.temporal_role === "keyframe") {
          trackKeyframes.push(idx);
        }
      }
    }

    result.push({ kind: "status", frames: statusFrames });
    result.push({
      kind: "density",
      bins: densityBins,
      ...(activeCameraRole ? { secondaryLabel: activeCameraName || activeCameraRole } : {}),
    });

    for (const [className, bins] of [...classBinsByName.entries()].sort(
      ([nameA], [nameB]) =>
        (classTotals.get(nameB) ?? 0) - (classTotals.get(nameA) ?? 0) || nameA.localeCompare(nameB),
    )) {
      result.push({
        kind: "class",
        classId: className,
        label: className,
        color: classColor(className),
        bins,
      });
    }

    if (data.tracks && data.tracks.length > 0) {
      const orderedTracks = [...data.tracks].sort((a, b) => {
        const numA = trackNumbers.get(a.track_id) ?? Number.POSITIVE_INFINITY;
        const numB = trackNumbers.get(b.track_id) ?? Number.POSITIVE_INFINITY;
        return numA !== numB ? numA - numB : a.track_id.localeCompare(b.track_id);
      });
      for (const track of orderedTracks) {
        const segments: FrameRange[] = [];
        for (const span of track.spans ?? []) {
          const from = Math.max(0, Math.min(frameCount - 1, span.start_frame - sceneStart));
          const to = Math.max(from, Math.min(frameCount - 1, span.end_frame - sceneStart));
          segments.push({ from: asFrame(from), to: asFrame(to) });
        }
        const keyframes = (track.keyframes ?? [])
          .map((fi) => fi - sceneStart)
          .filter((local) => local >= 0 && local < frameCount)
          .map(asFrame);
        const trackNum = trackNumbers.get(track.track_id);
        result.push({
          kind: "object",
          trackId: track.track_id,
          label:
            trackNum != null
              ? `#${trackNum} ${track.class_name}`
              : `${track.class_name} #${shortTrackId(track.track_id)}`,
          color: getTrackColor(track.track_id, track.class_name),
          selected: track.track_id === selectedTrack,
          segments,
          keyframes,
        });
      }
    } else if (selectedTrack) {
      const trackNum = trackNumbers.get(selectedTrack);
      result.push({
        kind: "object",
        trackId: selectedTrack,
        label:
          trackNum != null
            ? `#${trackNum} ${selectedTrackLabel || "对象"}`
            : selectedTrackLabel || "当前对象",
        color: SELECTED_TRACK_COLOR,
        selected: true,
        segments: trackSegments,
        keyframes: trackKeyframes,
      });
    }

    if (qualityMarkers !== undefined) {
      const markers: TimelineMarker[] = Object.entries(qualityMarkers)
        .map(([rawFrame, severity]): TimelineMarker | null => {
          const local = Number(rawFrame) - sceneStart;
          if (!Number.isFinite(local) || local < 0 || local >= frameCount) return null;
          return {
            frame: asFrame(local),
            label:
              severity === "blocker"
                ? "阻断质检问题"
                : severity === "warning"
                  ? "质检警告"
                  : "质检提示",
            tone: severity === "blocker" ? "danger" : severity === "warning" ? "caution" : "info",
          };
        })
        .filter((item): item is TimelineMarker => item !== null)
        .sort((a, b) => a.frame - b.frame);
      result.push({ kind: "markers", purpose: "quality", markers });
    }

    return result;
  }, [
    activeCameraName,
    activeCameraRole,
    data?.frames,
    data?.tracks,
    frameCount,
    qualityMarkers,
    sceneStart,
    selectedTrack,
    selectedTrackLabel,
    trackNumbers,
  ]);

  const source = useMemo<PlaybackDockSource | null>(() => {
    if (query.isError && !data?.scene_id) {
      return {
        kind: "failed",
        message: "Scene 时间轴加载失败，请重试",
        retry: () => {
          void query.refetch();
        },
      };
    }
    if (!taskId || !data?.scene_id || currentFrame == null || frameCount <= 1) {
      return null;
    }

    const localFrame = asFrame(Math.min(Math.max(currentFrame - sceneStart, 0), frameCount - 1));

    const playReason =
      playbackBlockedReason ??
      (query.isError ? "Scene 摘要加载失败，请重试" : null) ??
      (navigatingTaskId || committingTarget
        ? "正在切帧"
        : query.isPlaceholderData || frameState?.status !== "ready"
          ? "等待当前帧就绪"
          : null);

    let phase: PlaybackPhase;
    if (committingTarget) {
      phase = { kind: "committing", target: localFrame };
    } else if (playbackActive) {
      phase = playback.waiting ? { kind: "buffering" } : { kind: "playing" };
    } else {
      phase = { kind: "paused" };
    }

    const errorMessage =
      playback.error ??
      (frameState?.status === "error" ? frameState.error || "当前帧加载失败，请重试" : null) ??
      notice ??
      (query.isError ? "Scene 摘要加载失败，请重试" : null);

    const error: PlaybackError | null = errorMessage
      ? {
          message: errorMessage,
          stopsPlayback: Boolean(playback.error || frameState?.status === "error"),
          retry: () => {
            setNotice(null);
            playback.pause();
            onRetryFrame?.();
            void query.refetch();
          },
        }
      : null;

    const selectedObjectLane = lanes.find(
      (lane): lane is Extract<TimelineLane, { kind: "object" }> =>
        lane.kind === "object" && lane.selected,
    );

    return {
      kind: "ready",
      model: {
        axis: { frameCount },
        frame: localFrame,
        phase,
        playBlockedReason: playbackActive ? null : playReason,
        error,
        rates: SCENE_RATES,
        rate,
        largeFrameStep: 10,
        bufferedRanges,
        loop: effectiveLoop,
        lanes,
        commands: {
          play: () => {
            if (playReason || !onPlaybackActiveChange) return;
            cancelManual();
            setNotice(null);
            setFollowedTrackId(trackId);
            onPlaybackTrackChange?.(trackId);
            onPlaybackActiveChange(true);
          },
          pause: () => {
            playback.pause();
          },
          seek: (target) => {
            void manualNavigate(sceneStart + target);
          },
          step: (delta) => {
            if (delta === 0) return;
            const direction: 1 | -1 = delta > 0 ? 1 : -1;
            void manualNavigate(currentFrame + delta, direction);
          },
          seekKeyframe: (direction) => {
            if (!selectedObjectLane) return;
            if (selectedObjectLane.keyframes.length > 0) {
              const candidates =
                direction > 0
                  ? selectedObjectLane.keyframes.filter((kf) => kf > localFrame)
                  : selectedObjectLane.keyframes.filter((kf) => kf < localFrame).reverse();
              if (candidates.length > 0) {
                void manualNavigate(sceneStart + candidates[0]);
              }
              return;
            }
            if (selectedObjectLane.segments.length === 0) return;
            let targetLocal: number | null = null;
            if (direction > 0) {
              for (const seg of selectedObjectLane.segments) {
                if (seg.to <= localFrame) continue;
                targetLocal = localFrame >= seg.from ? localFrame + 1 : seg.from;
                break;
              }
            } else {
              for (let i = selectedObjectLane.segments.length - 1; i >= 0; i -= 1) {
                const seg = selectedObjectLane.segments[i];
                if (seg.from >= localFrame) continue;
                targetLocal = localFrame <= seg.to ? localFrame - 1 : seg.to;
                break;
              }
            }
            if (targetLocal !== null) {
              void manualNavigate(sceneStart + targetLocal);
            }
          },
          setRate: (nextRate) => {
            if ((SCENE_PLAYBACK_RATES as readonly number[]).includes(nextRate)) {
              setRate(nextRate as ScenePlaybackRate);
            }
          },
          setLoop: (range) => {
            if (range === null) {
              setCustomLoop(null);
              if (playObjectLoop) onPlayObjectLoopChange?.(false);
              return;
            }
            const from = asFrame(Math.max(0, Math.min(range.from, range.to, frameCount - 1)));
            const to = asFrame(
              Math.max(from, Math.min(Math.max(range.from, range.to), frameCount - 1)),
            );
            if (playObjectLoop) onPlayObjectLoopChange?.(false);
            setCustomLoop({ from, to });
          },
          selectObject: (targetTrackId) => {
            selectTrack(targetTrackId);
          },
        },
      },
    };
  }, [
    bufferedRanges,
    cancelManual,
    committingTarget,
    currentFrame,
    data?.scene_id,
    effectiveLoop,
    frameCount,
    frameState?.error,
    frameState?.status,
    lanes,
    manualNavigate,
    navigatingTaskId,
    notice,
    onPlaybackActiveChange,
    onPlaybackTrackChange,
    onPlayObjectLoopChange,
    onRetryFrame,
    playback,
    playbackActive,
    playbackBlockedReason,
    playObjectLoop,
    query,
    rate,
    sceneStart,
    selectTrack,
    taskId,
    trackId,
  ]);

  return {
    source,
    sceneId: data?.scene_id ?? null,
    sceneName: data?.scene_name ?? null,
    sceneTracks: data?.tracks ?? null,
    timelineFrames: data?.frames ?? EMPTY_SCENE_FRAMES,
    timelineTracks: data?.tracks ?? EMPTY_SCENE_TRACKS,
    trackNumbers,
    currentFrame,
    sceneStart,
    sceneEnd,
    frameCount,
    selectedTrack,
    selectedTrackRange,
    seekToFrame,
    selectTrack,
  };
}
