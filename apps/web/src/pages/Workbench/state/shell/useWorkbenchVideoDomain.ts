import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useToastStore } from "@/components/ui/Toast";
import { tasksApi } from "@/api/tasks";
import {
  videoTrackerApi,
  type VideoTrackQualityIssue,
  type VideoTrackQualityRun,
} from "@/api/videoTracker";
import { useVideoFrameTimetable, useVideoManifest } from "@/hooks/useTasks";
import { useUpdateVideoChapter, useVideoChapters } from "@/hooks/useVideoChapters";
import { useVideoTrackerJobs } from "@/hooks/useVideoTrackerJobs";
import type { AnnotationResponse } from "@/types";
import type { ProjectResponse } from "@/api/projects";
import type { WorkbenchWorkspaceCommands } from "../../layout/workbenchPanelRegistry";
import { pickChapterTargetFrame } from "../../stage/VideoChapterSidebar";
import type { TimelineRangePurpose } from "../../stage/VideoPlaybackOverlay";
import type { VideoLoopRegion } from "../../stage/videoNavigationState";
import { deriveSamplingStep } from "../../stage/videoSamplingGrid";
import type { VideoTrackAnnotation } from "../../stage/videoStageTypes";
import { useTrackerSeedCollection } from "../useTrackerSeedCollection";
import type { useVideoToolCommands } from "../useVideoToolCommands";
import type { VideoTool, VideoToolSelection } from "../useWorkbenchState";
import { isWorkbenchInteractionBlocked } from "../workbenchInteractionGuards";

export interface UseWorkbenchVideoDomainParams {
  mode: "annotate" | "review";
  taskId: string | undefined;
  currentTaskIdRef: MutableRefObject<string | undefined>;
  isVideoTask: boolean;
  currentProject: ProjectResponse | undefined;
  videoTool: VideoTool;
  videoFrameIndex: number;
  setVideoFrameIndex: (frameIndex: number) => void;
  setSelectedId: (id: string | null) => void;
  replaceSelected: (ids: string[]) => void;
  setVideoTool: (tool: VideoTool) => void;
  setVideoToolSelection: (selection: VideoToolSelection) => void;
  isVideoToolEnabled: (tool: VideoTool) => boolean;
  workspaceCommands: RefObject<WorkbenchWorkspaceCommands | null>;
  trackerUnavailableReason: string | undefined;
  notifyAiUnavailable: (reason: string) => void;
}

export function useWorkbenchVideoDomain({
  mode,
  taskId,
  currentTaskIdRef,
  isVideoTask,
  currentProject,
  videoTool,
  videoFrameIndex,
  setVideoFrameIndex,
  setSelectedId,
  replaceSelected,
  setVideoTool,
  setVideoToolSelection,
  isVideoToolEnabled,
  workspaceCommands,
  trackerUnavailableReason,
  notifyAiUnavailable,
}: UseWorkbenchVideoDomainParams) {
  const pushToast = useToastStore((state) => state.push);
  const queryClient = useQueryClient();

  const videoManifest = useVideoManifest(taskId, isVideoTask);
  const videoSegmentsQuery = useQuery({
    queryKey: ["video-segments", taskId],
    queryFn: ({ signal }) => videoTrackerApi.segments(taskId as string, { signal }),
    enabled: isVideoTask && !!taskId,
    staleTime: 30_000,
  });
  const videoCollaborationEnabled = videoSegmentsQuery.data?.collaboration_enabled === true;
  const videoCollaborationResolved = !isVideoTask || videoSegmentsQuery.isSuccess;
  const [activeVideoSegmentId, setActiveVideoSegmentId] = useState<string | null>(null);
  useEffect(() => {
    setActiveVideoSegmentId(null);
  }, [taskId]);
  const activeVideoSegment = useMemo(
    () =>
      videoSegmentsQuery.data?.segments.find((segment) => segment.id === activeVideoSegmentId) ??
      null,
    [activeVideoSegmentId, videoSegmentsQuery.data?.segments],
  );
  const videoFrameTimetable = useVideoFrameTimetable(
    taskId,
    isVideoTask && !!videoManifest.data,
    videoManifest.data?.metadata_generation_id,
  );
  const videoDatasetItemId = videoManifest.data?.dataset_item_id ?? null;
  const videoChaptersQuery = useVideoChapters(isVideoTask ? videoDatasetItemId : null);
  const videoChaptersData = useMemo(() => videoChaptersQuery.data ?? [], [videoChaptersQuery.data]);
  const videoTimelineChapters = useMemo(
    () =>
      videoChaptersData.map((c) => ({
        id: c.id,
        startFrame: c.start_frame,
        endFrame: c.end_frame,
        title: c.title,
        color: c.color,
      })),
    [videoChaptersData],
  );
  const [chapterDraftArmed, setChapterDraftArmed] = useState(false);
  const [chapterDraft, setChapterDraft] = useState<{ startFrame: number; endFrame: number } | null>(
    null,
  );
  const [hoveredChapterId, setHoveredChapterId] = useState<string | null>(null);
  const [videoBatchTracks, setVideoBatchTracks] = useState<VideoTrackAnnotation[]>([]);
  const [propagateHighlight, setPropagateHighlight] = useState<{
    startFrame: number;
    endFrame: number;
  } | null>(null);
  const [propagateBrush, setPropagateBrush] = useState<{
    startFrame: number;
    endFrame: number;
  } | null>(null);
  const handleTimelineRangeSelect = useCallback(
    (purpose: TimelineRangePurpose, region: VideoLoopRegion) => {
      if (purpose === "chapter-draft") {
        setChapterDraft({ startFrame: region.startFrame, endFrame: region.endFrame });
        setChapterDraftArmed(false);
      } else if (purpose === "propagate-range") {
        setPropagateBrush({ startFrame: region.startFrame, endFrame: region.endFrame });
      }
    },
    [],
  );
  const updateChapterMutation = useUpdateVideoChapter(isVideoTask ? videoDatasetItemId : null);
  const chapterResizeDebounceRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const handleResizeChapter = useCallback(
    (chapterId: string, region: VideoLoopRegion) => {
      const timers = chapterResizeDebounceRef.current;
      const existing = timers.get(chapterId);
      if (existing) clearTimeout(existing);
      timers.set(
        chapterId,
        setTimeout(() => {
          timers.delete(chapterId);
          updateChapterMutation.mutate({
            chapterId,
            payload: { start_frame: region.startFrame, end_frame: region.endFrame },
          });
        }, 200),
      );
    },
    [updateChapterMutation],
  );
  useEffect(() => {
    const timers = chapterResizeDebounceRef.current;
    return () => {
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    };
  }, []);

  const trackerJobs = useVideoTrackerJobs(taskId, isVideoTask);
  const requestVideoSeedToolRef = useRef<
    ReturnType<typeof useVideoToolCommands>["requestTemporaryTool"]
  >(() => {});
  const disarmChapterDraft = useCallback(() => setChapterDraftArmed(false), []);
  const clearPropagateBrush = useCallback(() => setPropagateBrush(null), []);
  const seedCollection = useTrackerSeedCollection({
    taskId,
    isVideoTask,
    videoTool,
    isVideoToolEnabled,
    setVideoTool,
    setVideoToolSelection,
    requestTemporaryToolRef: requestVideoSeedToolRef,
    panelCommandsRef: workspaceCommands,
    disarmChapterDraft,
    clearPropagateBrush,
    trackerJobs,
    unavailableReason: trackerUnavailableReason,
    onUnavailable: notifyAiUnavailable,
  });

  useEffect(() => {
    if (!isVideoTask) return;
    if (videoChaptersData.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (e.key !== "PageUp" && e.key !== "PageDown") return;
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        const tag = active.tagName.toLowerCase();
        if (tag === "input" || tag === "textarea" || active.isContentEditable) return;
      }
      const target = pickChapterTargetFrame(
        videoChaptersData,
        videoFrameIndex,
        e.key === "PageDown" ? "next" : "prev",
      );
      if (target === null) return;
      e.preventDefault();
      setVideoFrameIndex(target);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isVideoTask, videoChaptersData, videoFrameIndex, setVideoFrameIndex]);

  const videoFrameCount = videoManifest.data?.metadata.frame_count ?? 0;
  const videoFps = videoManifest.data?.metadata.fps ?? null;
  const videoSampling = currentProject?.video_sampling ?? null;
  const samplingStep = useMemo(
    () => (isVideoTask ? deriveSamplingStep(videoSampling, videoFps ?? 0) : 1),
    [isVideoTask, videoSampling, videoFps],
  );
  const samplingActive = samplingStep > 1;
  const videoChapterTimebase = useMemo(
    () =>
      videoFps && videoFrameCount > 0
        ? {
            fps: videoFps,
            frameCount: videoFrameCount,
            source: "estimated" as const,
            ptsMs: null,
          }
        : undefined,
    [videoFps, videoFrameCount],
  );

  const [qualityPreviewAnnotations, setQualityPreviewAnnotations] = useState<
    AnnotationResponse[] | null
  >(null);
  const qualityPreviewRequestRef = useRef<AbortController | null>(null);
  useEffect(() => {
    qualityPreviewRequestRef.current?.abort();
    qualityPreviewRequestRef.current = null;
    setQualityPreviewAnnotations(null);
    return () => {
      qualityPreviewRequestRef.current?.abort();
      qualityPreviewRequestRef.current = null;
    };
  }, [mode, taskId]);
  const handlePreviewVideoQualityIssue = useCallback(
    (run: VideoTrackQualityRun, issue: VideoTrackQualityIssue) => {
      if (!taskId) return;
      qualityPreviewRequestRef.current?.abort();
      const controller = new AbortController();
      qualityPreviewRequestRef.current = controller;
      const requestedTaskId = taskId;
      void Promise.all([
        tasksApi.getAnnotations(requestedTaskId, run.left_segment_id, {
          signal: controller.signal,
        }),
        tasksApi.getAnnotations(requestedTaskId, run.right_segment_id, {
          signal: controller.signal,
        }),
      ])
        .then(([left, right]) => {
          if (controller.signal.aborted || currentTaskIdRef.current !== requestedTaskId) return;
          setQualityPreviewAnnotations([...left, ...right]);
          replaceSelected(
            [issue.left_annotation_id, issue.right_annotation_id].filter(
              (id): id is string => !!id,
            ),
          );
          setVideoFrameIndex(issue.frame_start);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          pushToast({
            msg: "质量问题预览加载失败",
            sub: error instanceof Error ? error.message : undefined,
            kind: "error",
          });
        })
        .finally(() => {
          if (qualityPreviewRequestRef.current === controller) {
            qualityPreviewRequestRef.current = null;
          }
        });
    },
    [currentTaskIdRef, pushToast, replaceSelected, setVideoFrameIndex, taskId],
  );

  const [segmentLeaseError, setSegmentLeaseError] = useState<string | null>(null);
  const segmentLeaseRef = useRef<{ taskId: string; segmentId: string } | null>(null);
  const switchVideoSegment = useCallback(
    async (segmentId: string | null) => {
      if (!taskId || segmentId === activeVideoSegmentId) return;
      if (segmentLeaseRef.current) {
        await videoTrackerApi
          .releaseSegment(segmentLeaseRef.current.taskId, segmentLeaseRef.current.segmentId)
          .catch(() => undefined);
        segmentLeaseRef.current = null;
      }
      if (!segmentId) {
        setActiveVideoSegmentId(null);
        return;
      }
      try {
        const claimed = await videoTrackerApi.claimSegment(taskId, segmentId);
        segmentLeaseRef.current = { taskId, segmentId: claimed.id };
        setActiveVideoSegmentId(claimed.id);
        setSegmentLeaseError(null);
        setSelectedId(null);
        setVideoFrameIndex(claimed.start_frame);
        await videoSegmentsQuery.refetch();
      } catch (error) {
        setSegmentLeaseError(error instanceof Error ? error.message : "无法认领分段");
      }
    },
    [activeVideoSegmentId, setSelectedId, setVideoFrameIndex, taskId, videoSegmentsQuery],
  );
  useEffect(() => {
    if (!taskId || !videoCollaborationEnabled || !activeVideoSegmentId) return;
    const heartbeat = window.setInterval(() => {
      void videoTrackerApi
        .heartbeatSegment(taskId, activeVideoSegmentId)
        .then(() => setSegmentLeaseError(null))
        .catch(() => setSegmentLeaseError("分段租约已失效，请重新认领"));
    }, 60_000);
    return () => window.clearInterval(heartbeat);
  }, [activeVideoSegmentId, taskId, videoCollaborationEnabled]);
  useEffect(
    () => () => {
      const lease = segmentLeaseRef.current;
      if (lease) {
        void videoTrackerApi.releaseSegment(lease.taskId, lease.segmentId).catch(() => undefined);
        segmentLeaseRef.current = null;
      }
    },
    [taskId],
  );
  const submitActiveVideoSegment = useCallback(async () => {
    if (!taskId || !activeVideoSegmentId) return;
    try {
      await videoTrackerApi.submitSegment(taskId, activeVideoSegmentId);
      segmentLeaseRef.current = null;
      setActiveVideoSegmentId(null);
      setSegmentLeaseError(null);
      await videoSegmentsQuery.refetch();
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      pushToast({ msg: "分段已提交", kind: "success" });
    } catch (error) {
      pushToast({
        msg: "分段提交失败",
        sub: error instanceof Error ? error.message : undefined,
        kind: "error",
      });
    }
  }, [activeVideoSegmentId, pushToast, queryClient, taskId, videoSegmentsQuery]);

  return {
    videoManifest,
    videoSegmentsQuery,
    videoCollaborationEnabled,
    videoCollaborationResolved,
    activeVideoSegmentId,
    activeVideoSegment,
    videoFrameTimetable,
    videoDatasetItemId,
    videoChaptersData,
    videoTimelineChapters,
    chapterDraftArmed,
    setChapterDraftArmed,
    chapterDraft,
    setChapterDraft,
    hoveredChapterId,
    setHoveredChapterId,
    videoBatchTracks,
    setVideoBatchTracks,
    propagateHighlight,
    setPropagateHighlight,
    propagateBrush,
    handleTimelineRangeSelect,
    handleResizeChapter,
    trackerJobs,
    requestVideoSeedToolRef,
    seedCollection,
    videoFrameCount,
    videoFps,
    videoSampling,
    samplingStep,
    samplingActive,
    videoChapterTimebase,
    qualityPreviewAnnotations,
    handlePreviewVideoQualityIssue,
    segmentLeaseError,
    switchVideoSegment,
    submitActiveVideoSegment,
  };
}
