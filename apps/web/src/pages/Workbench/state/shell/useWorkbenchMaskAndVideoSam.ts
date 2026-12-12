import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useToastStore } from "@/components/ui/Toast";
import type { AnnotationConversionExecuteResponse } from "@/api/annotationConversions";
import { rasterMasksApi } from "@/api/rasterMasks";
import type { useAcceptNativeMaskCandidate } from "@/hooks/useAcceptNativeMaskCandidate";
import type { useMaskCapabilities } from "@/hooks/useTasks";
import type { useVideoTrackerJobs } from "@/hooks/useVideoTrackerJobs";
import { useAuthStore } from "@/stores/authStore";
import type { AnnotationResponse } from "@/types";
import type { MaskConversionDialogRequest } from "../../stage/MaskConversionDialog";
import { UNKNOWN_CLASS } from "../../stage/colors";
import { tightenBboxFromPolygon } from "../../stage/shared/geometry/bbox";
import { isSamCandidateNavTool } from "../../stage/videoKonvaInteraction";
import type { VideoStageControls } from "../../stage/videoStageControls";
import {
  isVideoMask,
  isVideoMaskTrack,
  resolveVideoMaskTrackAtFrame,
} from "../../stage/videoStageGeometry";
import type { useImageAnnotationActions } from "../../stages/image/useImageAnnotationActions";
import type { useVideoAnnotationActions } from "../../stages/video/useVideoAnnotationActions";
import { maskEditBlockReason } from "../canEditMask";
import { isSamCandidateHotkeyBlocked } from "../hotkeys";
import type { PendingCandidate, useInteractiveAI } from "../useInteractiveAI";
import type { UseMaskEditorReturn } from "../useMaskEditor";
import type { useMaskEditorSession } from "../useMaskEditorSession";
import { useMaskPrimaryActionOwner } from "../useMaskPrimaryActionOwner";
import {
  useVideoMaskCorrection,
  type UseVideoMaskCorrectionParams,
} from "../useVideoMaskCorrection";
import { resolveSamCandidateClass } from "../useWorkbenchShellModel.helpers";
import type { useWorkbenchState } from "../useWorkbenchState";

type WorkbenchStoreState = ReturnType<typeof useWorkbenchState>;

export interface UseWorkbenchMaskAndVideoSamParams {
  mode: "annotate" | "review";
  taskId: string | undefined;
  currentPath: string;
  isVideoTask: boolean;
  isLockedForActions: boolean;
  lockConflict: unknown;
  lockError: unknown;
  maskCompareInteractionBlocked: boolean;
  s: WorkbenchStoreState;
  classes: string[];
  visibleAnnotationsData: AnnotationResponse[];
  annotationsRef: MutableRefObject<AnnotationResponse[]>;
  annotationQueryKey: readonly unknown[];
  maskCapabilities: ReturnType<typeof useMaskCapabilities>;
  imageMaskPersistenceMode: "native" | "legacy" | "blocked";
  maskEditor: ReturnType<typeof useMaskEditorSession>;
  maskSessionContextRef: UseVideoMaskCorrectionParams["maskSessionContextRef"];
  maskInstanceTransitionInFlightRef: MutableRefObject<boolean>;
  maskInstanceTransitionBusy: boolean;
  maskInstanceCommitting: boolean;
  maskInstanceRefreshing: boolean;
  maskInstanceCommitError: string | null;
  maskInstanceRecovery: { retry: boolean; refresh: boolean };
  maskInstanceCommitBlocked: boolean;
  runMaskInstanceOperation: UseMaskEditorReturn["runInstanceOperation"];
  requestCommitMaskInstanceOperation: () => Promise<boolean>;
  refreshMaskInstanceOperation: () => Promise<void>;
  maskPrimaryBusyRef: MutableRefObject<boolean>;
  commitCurrentMaskRef: MutableRefObject<() => Promise<boolean>>;
  maskNavigationGuardRef: MutableRefObject<() => Promise<boolean>>;
  commitMaskAsPolygon: () => Promise<{ ok: boolean }>;
  cancelMaskEdit: () => void;
  handleCancelMaskPendingClass: () => boolean;
  handlePickMaskPendingClass: (cls: string) => boolean;
  handleCancelVideoMaskPendingClass: () => boolean;
  handlePickVideoPendingClass: (cls: string) => boolean;
  handlePickPendingClass: (cls: string) => void;
  handleVideoMaskCommit: ReturnType<typeof useVideoAnnotationActions>["handleVideoMaskCommit"];
  handleVideoCreateWithClass: ReturnType<
    typeof useVideoAnnotationActions
  >["handleVideoCreateWithClass"];
  handleVideoPointsCreateWithClass: ReturnType<
    typeof useVideoAnnotationActions
  >["handleVideoPointsCreateWithClass"];
  imageActions: ReturnType<typeof useImageAnnotationActions>;
  currentVideoSegment: UseVideoMaskCorrectionParams["currentVideoSegment"];
  videoFrameCount: number;
  videoSegments: UseVideoMaskCorrectionParams["videoSegments"];
  trackerJobs: ReturnType<typeof useVideoTrackerJobs>;
  videoControlsRef: RefObject<VideoStageControls | null>;
  sam: ReturnType<typeof useInteractiveAI>;
  samCandidateDisplayGeom: (
    candidate: PendingCandidate | undefined,
  ) => { x: number; y: number; w: number; h: number } | null;
  acceptNativeMaskCandidate: ReturnType<typeof useAcceptNativeMaskCandidate>;
}

export function useWorkbenchMaskAndVideoSam({
  mode,
  taskId,
  currentPath,
  isVideoTask,
  isLockedForActions,
  lockConflict,
  lockError,
  maskCompareInteractionBlocked,
  s,
  classes,
  visibleAnnotationsData,
  annotationsRef,
  annotationQueryKey,
  maskCapabilities,
  imageMaskPersistenceMode,
  maskEditor,
  maskSessionContextRef,
  maskInstanceTransitionInFlightRef,
  maskInstanceTransitionBusy,
  maskInstanceCommitting,
  maskInstanceRefreshing,
  maskInstanceCommitError,
  maskInstanceRecovery,
  maskInstanceCommitBlocked,
  runMaskInstanceOperation,
  requestCommitMaskInstanceOperation,
  refreshMaskInstanceOperation,
  maskPrimaryBusyRef,
  commitCurrentMaskRef,
  maskNavigationGuardRef,
  commitMaskAsPolygon,
  cancelMaskEdit,
  handleCancelMaskPendingClass,
  handlePickMaskPendingClass,
  handleCancelVideoMaskPendingClass,
  handlePickVideoPendingClass,
  handlePickPendingClass,
  handleVideoMaskCommit,
  handleVideoCreateWithClass,
  handleVideoPointsCreateWithClass,
  imageActions,
  currentVideoSegment,
  videoFrameCount,
  videoSegments,
  trackerJobs,
  videoControlsRef,
  sam,
  samCandidateDisplayGeom,
  acceptNativeMaskCandidate,
}: UseWorkbenchMaskAndVideoSamParams) {
  const pushToast = useToastStore((state) => state.push);
  const queryClient = useQueryClient();

  const selectedVideoMask = useMemo(() => {
    const annotation = visibleAnnotationsData.find((item) => item.id === s.selectedId);
    return annotation && isVideoMaskTrack(annotation) ? annotation : null;
  }, [s.selectedId, visibleAnnotationsData]);
  const selectedVideoSingleMask = useMemo(() => {
    const annotation = visibleAnnotationsData.find((item) => item.id === s.selectedId);
    return annotation &&
      isVideoMask(annotation) &&
      annotation.geometry.frame_index === s.videoFrameIndex
      ? annotation
      : null;
  }, [s.selectedId, s.videoFrameIndex, visibleAnnotationsData]);
  const selectedVideoMaskForTool =
    s.videoTool === "mask-track"
      ? selectedVideoMask
      : s.videoTool === "mask"
        ? selectedVideoSingleMask
        : null;
  const heldMaskFrame = useMemo(
    () =>
      selectedVideoMaskForTool?.geometry.type === "video_track_mask"
        ? resolveVideoMaskTrackAtFrame(selectedVideoMaskForTool.geometry, s.videoFrameIndex)
        : null,
    [selectedVideoMaskForTool, s.videoFrameIndex],
  );
  const selectedImageRasterMask = useMemo(() => {
    if (isVideoTask) return null;
    const annotation = visibleAnnotationsData.find((item) => item.id === s.selectedId);
    return annotation?.geometry.type === "raster_mask" ? annotation : null;
  }, [isVideoTask, s.selectedId, visibleAnnotationsData]);
  const selectedImageRasterMaskFingerprint = selectedImageRasterMask
    ? `${selectedImageRasterMask.id}:${selectedImageRasterMask.version ?? 0}:${
        selectedImageRasterMask.geometry.type === "raster_mask"
          ? selectedImageRasterMask.geometry.mask.sha256
          : ""
      }`
    : "";
  const selectedVideoMaskFingerprint = selectedVideoMaskForTool
    ? `${selectedVideoMaskForTool.id}:${selectedVideoMaskForTool.version ?? 0}:${selectedVideoMaskForTool.updated_at ?? ""}:${s.videoFrameIndex}`
    : "";
  const maskLoadRle = maskEditor.loadRle;
  const maskLoadBlank = maskEditor.loadBlank;
  const maskFailLoad = maskEditor.failLoad;
  const maskMarkReady = maskEditor.markReady;
  const maskGeneration = maskEditor.generation;
  const maskAcceptedSessionId = maskEditor.acceptedSessionId;
  const maskRequestedSessionId = maskEditor.sessionId;
  const videoMaskAuthSessionId = useAuthStore((state) => (isVideoTask ? state.sessionId : null));
  useEffect(() => {
    if (maskInstanceTransitionInFlightRef.current || maskInstanceTransitionBusy) return;
    if (maskAcceptedSessionId !== maskRequestedSessionId) return;
    if (!isVideoTask) {
      if (s.tool !== "mask" || maskEditor.phase !== "loading") return;
      if (maskCapabilities.isPending) return;
      if (imageMaskPersistenceMode === "blocked") {
        const error = new Error(
          maskCapabilities.isError ? "Mask 写入能力加载失败" : "当前任务未开启 Mask 写入",
        );
        maskFailLoad(maskGeneration, error);
        return;
      }
      if (selectedImageRasterMask) {
        if (imageMaskPersistenceMode !== "native") {
          const error = new Error("当前任务未开启原生 Mask 编辑");
          maskFailLoad(maskGeneration, error);
          pushToast({ msg: "Mask 为只读", sub: error.message, kind: "warning" });
          return;
        }
        const gen = maskGeneration;
        void rasterMasksApi
          .annotationRasterMaskContent(selectedImageRasterMask.id)
          .then((rle) => maskLoadRle(gen, rle))
          .catch((error: unknown) => {
            maskFailLoad(gen, error);
            pushToast({ msg: "Mask 内容加载失败", sub: String(error), kind: "error" });
          });
        return;
      }
      if (maskEditor.active) maskMarkReady(maskGeneration);
      else maskLoadBlank(maskGeneration);
      return;
    }
    if (s.videoTool !== "mask" && s.videoTool !== "mask-track") return;
    if (maskEditor.phase !== "loading") return;
    if (
      !selectedVideoMaskForTool ||
      (selectedVideoMaskForTool.geometry.type === "video_track_mask" && !heldMaskFrame)
    ) {
      maskLoadBlank(maskGeneration);
      return;
    }
    const gen = maskGeneration;
    let current = true;
    const ownsLoad = () => current && useAuthStore.getState().sessionId === videoMaskAuthSessionId;
    const loadMask = heldMaskFrame
      ? rasterMasksApi.annotationVideoMaskContent(
          selectedVideoMaskForTool,
          s.videoFrameIndex,
          heldMaskFrame.mask,
        )
      : rasterMasksApi.annotationRasterMaskContent(selectedVideoMaskForTool.id);
    void loadMask
      .then((rle) => {
        if (ownsLoad()) maskLoadRle(gen, rle);
      })
      .catch((error: unknown) => {
        if (!ownsLoad()) return;
        maskFailLoad(gen, error);
        pushToast({ msg: "Mask 内容加载失败", sub: String(error), kind: "error" });
      });
    return () => {
      current = false;
    };
  }, [
    heldMaskFrame,
    isVideoTask,
    maskAcceptedSessionId,
    maskRequestedSessionId,
    maskInstanceTransitionInFlightRef,
    maskLoadRle,
    maskLoadBlank,
    maskFailLoad,
    maskMarkReady,
    maskGeneration,
    maskEditor.active,
    maskEditor.phase,
    imageMaskPersistenceMode,
    maskCapabilities.isError,
    maskCapabilities.isPending,
    maskInstanceTransitionBusy,
    pushToast,
    s.tool,
    s.videoFrameIndex,
    s.videoTool,
    selectedImageRasterMask,
    selectedImageRasterMaskFingerprint,
    selectedVideoMaskForTool,
    selectedVideoMaskFingerprint,
    videoMaskAuthSessionId,
  ]);

  const editingImageRasterMaskId =
    !isVideoTask &&
    s.tool === "mask" &&
    selectedImageRasterMask &&
    maskEditor.active &&
    maskEditor.phase !== "loading"
      ? selectedImageRasterMask.id
      : null;
  const imageMaskInteractionBlocked =
    !isVideoTask &&
    (imageMaskPersistenceMode === "blocked" ||
      (!!selectedImageRasterMask && imageMaskPersistenceMode !== "native"));
  const retryImageMaskSession = useCallback(() => {
    if (imageMaskPersistenceMode === "blocked") {
      const gen = maskGeneration;
      void maskCapabilities
        .refetch()
        .then(({ data }) => {
          if (data?.write_enabled !== true && data?.legacy_polygon_commit_enabled !== true) {
            maskFailLoad(gen, new Error("当前任务未开启 Mask 写入"));
            return;
          }
          if (selectedImageRasterMask) {
            if (data.write_enabled !== true) {
              maskFailLoad(gen, new Error("当前任务未开启原生 Mask 编辑"));
              return;
            }
            void rasterMasksApi
              .annotationRasterMaskContent(selectedImageRasterMask.id)
              .then((rle) => maskLoadRle(gen, rle))
              .catch((error: unknown) => maskFailLoad(gen, error));
            return;
          }
          maskLoadBlank(gen);
        })
        .catch((error: unknown) => maskFailLoad(gen, error));
      return;
    }
    if (selectedImageRasterMask && !maskEditor.active) {
      const gen = maskGeneration;
      void rasterMasksApi
        .annotationRasterMaskContent(selectedImageRasterMask.id)
        .then((rle) => maskLoadRle(gen, rle))
        .catch((error: unknown) => {
          maskFailLoad(gen, error);
          pushToast({ msg: "Mask 内容加载失败", sub: String(error), kind: "error" });
        });
      return;
    }
    maskEditor.recoverFromError();
  }, [
    imageMaskPersistenceMode,
    maskCapabilities,
    maskEditor,
    maskFailLoad,
    maskGeneration,
    maskLoadBlank,
    maskLoadRle,
    pushToast,
    selectedImageRasterMask,
  ]);

  const [maskConversionRequest, setMaskConversionRequest] =
    useState<MaskConversionDialogRequest | null>(null);
  const openAnnotationConversion = useCallback(
    (annotationIds: string | string[]) => {
      const ids = Array.isArray(annotationIds) ? annotationIds : [annotationIds];
      const needed = new Set(ids);
      const byId = new Map<string, AnnotationResponse>();
      for (const annotation of annotationsRef.current) {
        if (!needed.delete(annotation.id)) continue;
        byId.set(annotation.id, annotation);
        if (needed.size === 0) break;
      }
      if (!taskId || needed.size > 0) {
        pushToast({ msg: "转换条件未就绪", sub: "请刷新标注后重试", kind: "warning" });
        return;
      }
      const annotations = ids.flatMap((id) => {
        const annotation = byId.get(id);
        return annotation ? [annotation] : [];
      });
      const sourceTypes = new Set(annotations.map((item) => item.geometry.type));
      if (sourceTypes.size !== 1) {
        pushToast({ msg: "批量转换要求来源类型一致", kind: "warning" });
        return;
      }
      if (isLockedForActions || annotations.some((item) => item.is_locked)) {
        pushToast({ msg: "锁定或只读对象不能转换", kind: "warning" });
        return;
      }
      const sourceType = annotations[0].geometry.type;
      const supported = new Set([
        "polygon",
        "multi_polygon",
        "raster_mask",
        "video_polygon",
        "video_track_polygon",
        "video_track_mask",
      ]);
      if (!supported.has(sourceType)) {
        pushToast({ msg: "当前几何类型暂不支持转换", sub: sourceType, kind: "warning" });
        return;
      }
      const singleFrameIndexes = annotations
        .filter((item) => item.geometry.type === "video_polygon")
        .map((item) =>
          item.geometry.type === "video_polygon" ? item.geometry.frame_index : s.videoFrameIndex,
        );
      if (new Set(singleFrameIndexes).size > 1) {
        pushToast({ msg: "视频单帧批量转换要求对象位于同一帧", kind: "warning" });
        return;
      }
      setMaskConversionRequest({
        taskId,
        annotationIds: ids,
        sourceType,
        ...(sourceType.startsWith("video_")
          ? { frameIndex: singleFrameIndexes[0] ?? s.videoFrameIndex }
          : {}),
      });
    },
    [annotationsRef, isLockedForActions, pushToast, s.videoFrameIndex, taskId],
  );
  const completeAnnotationConversion = useCallback(
    async (result: AnnotationConversionExecuteResponse) => {
      await queryClient.invalidateQueries({ queryKey: annotationQueryKey });
      void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      const selected = result.created_annotations[0] ?? result.updated_annotations[0];
      if (selected) s.setSelectedId(selected.id);
      pushToast({
        msg: "转换已完成",
        sub: `${result.report.source_count} 个来源 · ${result.report.result_count} 个结果`,
        kind: "success",
      });
    },
    [annotationQueryKey, pushToast, queryClient, s],
  );

  const cancelVideoMaskEdit = useCallback(async () => {
    if (handleCancelVideoMaskPendingClass()) return;
    if (!(await maskNavigationGuardRef.current())) return;
    maskEditor.cancel();
    s.setVideoTool("select");
  }, [handleCancelVideoMaskPendingClass, maskEditor, maskNavigationGuardRef, s]);
  const cancelImageMaskEdit = useCallback(async () => {
    if (handleCancelMaskPendingClass()) return;
    if (!(await maskNavigationGuardRef.current())) return;
    cancelMaskEdit();
  }, [cancelMaskEdit, handleCancelMaskPendingClass, maskNavigationGuardRef]);

  const videoMaskCorrection = useVideoMaskCorrection({
    taskId,
    mode,
    currentPath,
    isLockedForActions,
    lockConflict,
    lockError,
    maskCompareInteractionBlocked,
    maskEditor,
    maskSessionContextRef,
    s,
    selectedVideoMask,
    selectedVideoMaskForTool,
    currentVideoSegment,
    videoFrameCount,
    videoSegments,
    handleVideoMaskCommit,
    trackerJobs,
    pushToast,
  });

  const maskToolbarSelection = s.selectedId
    ? (visibleAnnotationsData.find((annotation) => annotation.id === s.selectedId) ?? null)
    : null;
  const maskToolbarTrackLocked = !!(
    isVideoTask &&
    maskToolbarSelection &&
    isVideoMaskTrack(maskToolbarSelection) &&
    s.lockedVideoTrackIds.has(maskToolbarSelection.geometry.track_id)
  );
  const maskToolbarEditContext = {
    taskReadOnly:
      isLockedForActions || imageMaskInteractionBlocked || maskCompareInteractionBlocked,
    annotationLocked: !!maskToolbarSelection?.is_locked,
    trackLocked: maskToolbarTrackLocked,
    segmentLocked: !!lockConflict || !!lockError,
    editorPhase: maskInstanceTransitionBusy ? "saving" : maskEditor.phase,
  };
  const maskToolbarBaseBlockReason = maskEditBlockReason(maskToolbarEditContext);
  const maskToolbarBlockReason = maskEditor.tiledReadOnly
    ? ("large_canvas_budget_exceeded" as const)
    : maskToolbarBaseBlockReason;
  const maskActionOwner = useMemo(
    () => ({ sessionId: maskEditor.sessionId, generation: maskEditor.generation }),
    [maskEditor.sessionId, maskEditor.generation],
  );
  const maskPrimary = useMaskPrimaryActionOwner({
    owner: maskActionOwner,
    busyRef: maskPrimaryBusyRef,
    state: {
      active: maskEditor.active,
      phase: maskEditor.phase,
      dirty: maskEditor.dirty,
      revision: maskEditor.revision,
      canEdit: maskToolbarBlockReason === null,
      canCommit: maskToolbarBaseBlockReason === null,
      editBlockReason: maskToolbarBlockReason,
      interactionFrozen: maskCompareInteractionBlocked,
      operationStatus: maskEditor.operationStatus,
      operationPreview: maskEditor.operationPreview,
      instanceOperationPreview: maskEditor.instanceOperationPreview,
      operationError: maskEditor.operationError,
      instanceCommitting: maskInstanceCommitting,
      instanceRefreshing: maskInstanceRefreshing,
      instanceCommitError: maskInstanceCommitError,
      instanceCanRetry: maskInstanceRecovery.retry,
      instanceCanRefresh: maskInstanceRecovery.refresh,
      instanceCommitBlocked: maskInstanceCommitBlocked,
      saveLabel: isVideoTask
        ? s.videoTool === "mask-track"
          ? "保存当前帧关键帧"
          : "保存当前帧 Mask"
        : "保存 Mask",
      saveHint:
        isVideoTask && s.videoTool === "mask-track"
          ? heldMaskFrame && heldMaskFrame.keyframeFrame !== s.videoFrameIndex
            ? `当前帧保持 F${heldMaskFrame.keyframeFrame} 的 Mask；保存修改将仅在 F${s.videoFrameIndex} 新建人工关键帧。`
            : `仅保存 F${s.videoFrameIndex} 的人工关键帧，其它帧保持不变。`
          : isVideoTask
            ? `仅保存当前 F${s.videoFrameIndex} 的 Mask。`
            : "保存当前像素草稿。",
    },
    onSave: async () =>
      (isVideoTask ? await videoMaskCorrection.commitVideoMask() : await commitMaskAsPolygon()).ok,
    onCommitInstances: requestCommitMaskInstanceOperation,
    onApplyRegion: maskEditor.confirmOperation,
    onCancelPreview: maskEditor.cancelOperation,
    onRecoverSession: isVideoTask ? maskEditor.recoverFromError : retryImageMaskSession,
    onRefreshInstances: refreshMaskInstanceOperation,
    onExit: isVideoTask ? cancelVideoMaskEdit : cancelImageMaskEdit,
    onError: (error) => pushToast({ msg: "Mask 操作失败", sub: String(error), kind: "error" }),
  });
  commitCurrentMaskRef.current = maskPrimary.saveBeforeLeave;
  const maskPrimaryPending = maskPrimary.pending;
  const stageMaskEditor = useMemo<UseMaskEditorReturn>(
    () => ({
      ...maskEditor,
      phase: maskInstanceTransitionBusy || maskPrimaryPending ? "saving" : maskEditor.phase,
      runInstanceOperation: runMaskInstanceOperation,
      cancelOperation: () => {
        if (
          !maskInstanceTransitionInFlightRef.current &&
          !maskPrimaryBusyRef.current &&
          maskEditor.phase !== "saving"
        )
          maskEditor.cancelOperation();
      },
      cancel: () => {
        if (
          !maskInstanceTransitionInFlightRef.current &&
          !maskPrimaryBusyRef.current &&
          maskEditor.phase !== "saving"
        )
          maskEditor.cancel();
      },
    }),
    [
      maskEditor,
      maskInstanceTransitionBusy,
      maskInstanceTransitionInFlightRef,
      maskPrimaryBusyRef,
      maskPrimaryPending,
      runMaskInstanceOperation,
    ],
  );

  const [videoSamPendingAccept, setVideoSamPendingAccept] = useState<{
    idx: number;
    anchor: { left: number; top: number };
  } | null>(null);

  const requestVideoSamAccept = useCallback(() => {
    if (isLockedForActions || videoSamPendingAccept || !sam.canAcceptCandidates || sam.isRunning)
      return;
    const idx = sam.activeIdx;
    const candidate = sam.candidates[idx];
    if (!candidate) return;
    const geom = samCandidateDisplayGeom(candidate);
    if (!geom) return;
    const pt = videoControlsRef.current?.normToClient({ x: geom.x, y: geom.y + geom.h });
    setVideoSamPendingAccept({ idx, anchor: { left: pt?.left ?? 0, top: (pt?.top ?? 0) + 6 } });
  }, [isLockedForActions, videoSamPendingAccept, sam, samCandidateDisplayGeom, videoControlsRef]);

  useEffect(() => {
    if (!isVideoTask || !isSamCandidateNavTool(s.videoTool)) return;
    if (sam.candidates.length === 0 || videoSamPendingAccept) return;
    const handler = (e: KeyboardEvent) => {
      if (isSamCandidateHotkeyBlocked(e)) return;
      if (e.key !== "Enter" && e.key !== "Escape" && e.key !== "Tab") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Enter") requestVideoSamAccept();
      else if (e.key === "Escape") sam.cancel();
      else sam.cycle(e.shiftKey ? -1 : 1);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [isVideoTask, s.videoTool, sam, requestVideoSamAccept, videoSamPendingAccept]);

  useEffect(() => {
    if (!isVideoTask || s.videoTool !== "magic-box") return;
    if (
      sam.isRunning ||
      !sam.canAcceptCandidates ||
      sam.candidates.length === 0 ||
      videoSamPendingAccept
    )
      return;
    const geom = samCandidateDisplayGeom(sam.candidates[0]);
    if (!geom) return;
    const pt = videoControlsRef.current?.normToClient({ x: geom.x, y: geom.y + geom.h });
    setVideoSamPendingAccept({ idx: 0, anchor: { left: pt?.left ?? 0, top: (pt?.top ?? 0) + 6 } });
  }, [
    isVideoTask,
    s.videoTool,
    sam.isRunning,
    sam.canAcceptCandidates,
    sam.candidates,
    samCandidateDisplayGeom,
    videoControlsRef,
    videoSamPendingAccept,
  ]);

  useEffect(() => {
    if (
      videoSamPendingAccept &&
      (!sam.canAcceptCandidates || !sam.candidates[videoSamPendingAccept.idx])
    ) {
      setVideoSamPendingAccept(null);
    }
  }, [sam.canAcceptCandidates, sam.candidates, videoSamPendingAccept]);

  const acceptVideoNativeMaskCandidate = useCallback(
    async (idx: number, cls: string) => {
      const candidate = sam.candidates[idx];
      if (!taskId || candidate?.type !== "mask" || !sam.canAcceptCandidates) return;
      if (isLockedForActions) {
        pushToast({ msg: "任务已锁定", sub: "当前不能采纳 Mask 候选", kind: "warning" });
        return;
      }
      try {
        const accepted = await acceptNativeMaskCandidate({
          candidate,
          className: cls,
          target: candidate.refineSource
            ? {
                mode: "refine",
                source_annotation_id: candidate.refineSource.annotationId,
                source_version: candidate.refineSource.sourceVersion,
                frame_index: candidate.frameIndex ?? s.videoFrameIndex,
              }
            : { mode: "create", frame_index: candidate.frameIndex ?? s.videoFrameIndex },
        });
        if (!accepted) return;
        s.setActiveClass(cls);
        s.setSelectedId(accepted.annotation.id);
        sam.consume(idx);
        pushToast({
          msg: "已采纳当前帧原生 Mask",
          sub: accepted.replayed
            ? "幂等重试已恢复原结果"
            : `F${s.videoFrameIndex} 已写入轨迹关键帧`,
          kind: "success",
        });
      } catch (error) {
        pushToast({
          msg: "原生 Mask 采纳失败",
          sub: error instanceof Error ? error.message : String(error),
          kind: "error",
        });
      }
    },
    [acceptNativeMaskCandidate, isLockedForActions, pushToast, s, sam, taskId],
  );

  const handleVideoSamCommitClass = useCallback(
    (cls: string) => {
      const pending = videoSamPendingAccept;
      if (!pending) return;
      setVideoSamPendingAccept(null);
      if (!sam.canAcceptCandidates) return;
      const c = sam.candidates[pending.idx];
      if (!c) return;
      if (c.type === "mask") {
        void acceptVideoNativeMaskCandidate(pending.idx, cls);
        return;
      }
      if (s.videoTool === "magic-box") {
        const tight =
          c.type === "rectanglelabels" && c.bbox
            ? { x: c.bbox.x, y: c.bbox.y, w: c.bbox.width, h: c.bbox.height }
            : c.type === "polygonlabels" && c.points.length >= 3
              ? tightenBboxFromPolygon(c.points)
              : null;
        sam.cancel();
        if (tight) handleVideoCreateWithClass("video_bbox", s.videoFrameIndex, tight, cls);
        return;
      }
      if (c.type === "rectanglelabels" && c.bbox) {
        handleVideoCreateWithClass(
          "video_bbox",
          s.videoFrameIndex,
          {
            x: c.bbox.x,
            y: c.bbox.y,
            w: c.bbox.width,
            h: c.bbox.height,
          },
          cls,
        );
      } else if (c.type === "polygonlabels" && c.points.length >= 3) {
        handleVideoPointsCreateWithClass("video_polygon", s.videoFrameIndex, c.points, cls);
      }
      sam.consume(pending.idx);
    },
    [
      acceptVideoNativeMaskCandidate,
      videoSamPendingAccept,
      sam,
      s.videoTool,
      s.videoFrameIndex,
      handleVideoCreateWithClass,
      handleVideoPointsCreateWithClass,
    ],
  );

  const handleVideoSamCancelClass = useCallback(() => {
    setVideoSamPendingAccept(null);
    if (s.videoTool === "magic-box") sam.cancel();
  }, [s.videoTool, sam]);

  const videoSamPendingGeom = useMemo(() => {
    if (!videoSamPendingAccept) return null;
    return samCandidateDisplayGeom(sam.candidates[videoSamPendingAccept.idx]);
  }, [videoSamPendingAccept, sam.candidates, samCandidateDisplayGeom]);

  const videoSamDefaultClass = useMemo(() => {
    const label = videoSamPendingAccept
      ? sam.candidates[videoSamPendingAccept.idx]?.label
      : undefined;
    return resolveSamCandidateClass(label, classes, s.activeClass);
  }, [videoSamPendingAccept, sam.candidates, classes, s.activeClass]);

  const handlePickPendingClassAny = useCallback(
    (cls: string) => {
      if (handlePickMaskPendingClass(cls)) return;
      if (handlePickVideoPendingClass(cls)) return;
      handlePickPendingClass(cls);
    },
    [handlePickMaskPendingClass, handlePickPendingClass, handlePickVideoPendingClass],
  );

  const handleCancelPending = useCallback(
    (reason: "escape" | "outside") => {
      if (s.pendingDrawing?.creation) {
        if (reason === "escape") imageActions.cancelManualDrawing();
        return;
      }
      if (reason === "escape") {
        if (handleCancelMaskPendingClass()) return;
        if (handleCancelVideoMaskPendingClass()) return;
        s.setPendingDrawing(null);
        return;
      }
      if (s.pendingDrawing) handlePickPendingClassAny(UNKNOWN_CLASS);
      else s.setPendingDrawing(null);
    },
    [
      s,
      imageActions,
      handleCancelMaskPendingClass,
      handleCancelVideoMaskPendingClass,
      handlePickPendingClassAny,
    ],
  );

  return {
    selectedVideoMask,
    selectedImageRasterMask,
    editingImageRasterMaskId,
    imageMaskInteractionBlocked,
    maskConversionRequest,
    setMaskConversionRequest,
    openAnnotationConversion,
    completeAnnotationConversion,
    videoMaskCorrection,
    maskToolbarSelection,
    maskToolbarBaseBlockReason,
    maskToolbarBlockReason,
    maskPrimary,
    stageMaskEditor,
    videoSamPendingAccept,
    requestVideoSamAccept,
    handleVideoSamCommitClass,
    handleVideoSamCancelClass,
    videoSamPendingGeom,
    videoSamDefaultClass,
    handlePickPendingClassAny,
    handleCancelPending,
  };
}
