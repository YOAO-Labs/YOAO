import type { ComponentProps, RefObject } from "react";
import type { AnnotationResponse } from "@/types";
import type { ProjectResponse } from "@/api/projects";
import type { VideoSegment } from "@/api/videoTracker";
import { referenceReviewInstanceIds } from "@/hooks/videoTrackerReviewScope";
import type { WorkbenchWorkspaceCommands } from "../../layout/workbenchPanelRegistry";
import type { IssueCreateModal } from "../../shell/IssueCreateModal";
import type { StageKind } from "../../stages/types";
import type { MaskConversionDialog } from "../../stage/MaskConversionDialog";
import type { VideoMaskCorrectionDialog } from "../../stage/VideoMaskCorrectionDialog";
import type { VideoTrackerPropagateDialog } from "../../stage/VideoTrackerPropagateDialog";
import type { VideoTrackerReviewBar } from "../../stage/VideoTrackerReviewBar";
import { aiBoxOnFrame } from "../../stage/aiBoxFrames";
import { isAIToolId } from "../../stage/tools";
import { isVideoPolylineTrack, resolveVideoMaskTrackAtFrame } from "../../stage/videoStageGeometry";
import type { useIssuePins } from "../useIssuePins";
import { resolveContextToolbar } from "../workbenchContextToolbar";
import type { useWorkbenchAiRouting } from "./useWorkbenchAiRouting";
import type { useWorkbenchInteractiveAi } from "./useWorkbenchInteractiveAi";
import type { useWorkbenchMaskAndVideoSam } from "./useWorkbenchMaskAndVideoSam";
import type { useWorkbenchVideoDomain } from "./useWorkbenchVideoDomain";
import type { useWorkbenchWorkspaceUi } from "./useWorkbenchWorkspaceUi";

export interface WorkbenchShellIssueSection {
  openIssueCount: number | null;
  openIssueCountLoading: boolean;
  openIssueCountError: boolean;
  issuePinsComplete: boolean;
  issuePinsLoading: boolean;
  issuePinsError: boolean;
  issuePinsLoadedCount: number;
  onRetryIssuePins: () => Promise<void>;
  stageKind: StageKind;
  issuePinDropArmed: boolean;
  onOpenList: () => void;
  onToggleIssuePinDrop: () => void;
  issueNavigation: ReturnType<typeof useIssuePins>["issueNavigation"];
  onRetryIssueNavigation: () => Promise<void>;
  createModal: ComponentProps<typeof IssueCreateModal>;
}

function instanceObjNumber(instanceId: string | null | undefined): number {
  const s = instanceId ?? "1";
  if (/^\d+$/.test(s)) return Number(s);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return (Math.abs(h) % 999) + 1;
}

export interface BuildWorkbenchDialogPropsParams {
  projectId: string | undefined;
  taskId: string | undefined;
  meUserId: string | undefined;
  stageKind: StageKind;
  isVideoTask: boolean;
  currentProject: ProjectResponse | undefined;
  videoFrameIndex: number;
  selectedId: string | null;
  selectedIds: string[];
  visibleAnnotationsData: AnnotationResponse[];
  nativeMaskTrackLocallyLocked: (annotation: AnnotationResponse) => boolean;
  currentVideoSegment: Pick<VideoSegment, "work_start_frame" | "work_end_frame"> | null;
  workspaceCommands: RefObject<WorkbenchWorkspaceCommands | null>;
  videoDomain: ReturnType<typeof useWorkbenchVideoDomain>;
  aiRouting: ReturnType<typeof useWorkbenchAiRouting>;
  interactiveAi: ReturnType<typeof useWorkbenchInteractiveAi>;
  maskDomain: ReturnType<typeof useWorkbenchMaskAndVideoSam>;
  workspaceUi: ReturnType<typeof useWorkbenchWorkspaceUi>;
  requestVideoReviewFrame: (frameIndex: number, isCurrent: () => boolean) => void;
  hasPendingMaskDraft: boolean;
  samClassPickerActive: boolean;
  secondaryEligible: boolean;
  secondaryCapabilitiesLength: number;
  diffMode: string | undefined;
  aiBoxes: Parameters<typeof aiBoxOnFrame>[0][];
  aiRequestStatus: string;
  batchEligibleCount: number;
  issuePins: ReturnType<typeof useIssuePins>;
  issueNavigation: ReturnType<typeof useIssuePins>["issueNavigation"];
  retryIssueNavigation: () => Promise<void>;
}

export function buildWorkbenchDialogProps(params: BuildWorkbenchDialogPropsParams) {
  const {
    projectId,
    taskId,
    meUserId,
    stageKind,
    isVideoTask,
    currentProject,
    videoFrameIndex,
    selectedId,
    selectedIds,
    visibleAnnotationsData,
    nativeMaskTrackLocallyLocked,
    currentVideoSegment,
    workspaceCommands,
    videoDomain,
    aiRouting,
    interactiveAi,
    maskDomain,
    workspaceUi,
    requestVideoReviewFrame,
    hasPendingMaskDraft,
    samClassPickerActive,
    secondaryEligible,
    secondaryCapabilitiesLength,
    diffMode,
    aiBoxes,
    aiRequestStatus,
    batchEligibleCount,
    issuePins,
    issueNavigation,
    retryIssueNavigation,
  } = params;

  const {
    videoFrameCount,
    samplingStep,
    setPropagateHighlight,
    propagateBrush,
    trackerJobs,
    seedCollection,
  } = videoDomain;
  const {
    seeds: trackerSeeds,
    boxes: trackerSeedBoxes,
    seedMode,
    seedObj,
    seedAnchorFrame,
    seedCollecting,
    dialog: propagateDialog,
    toggleCollecting: toggleSeedCollecting,
    newTarget: newSeedTarget,
    changeMode: changeSeedMode,
    closeDialog: closePropagateDialog,
    submit: handlePropagateSubmit,
    trackingJobId,
    clearSeeds,
  } = seedCollection;
  const {
    allSupportedTrackers,
    allTextDrivenTrackers,
    trackerModelProviders,
    correctionModels,
    aiUnavailableReason,
    trackerUnavailableReason,
  } = aiRouting;
  const { maskToolActive, activeAiTool, sam, capabilityError } = interactiveAi;
  const {
    maskToolbarSelection,
    videoSamPendingAccept,
    videoMaskCorrection,
    maskConversionRequest,
    setMaskConversionRequest,
    completeAnnotationConversion,
  } = maskDomain;
  const { workspaceState } = workspaceUi;

  const propagateDialogTrack = propagateDialog?.annotation ?? null;
  const propagateSources = propagateDialog?.sources ?? null;
  const propagateMultiSource = (propagateSources?.length ?? 0) >= 2;
  const seedMultiObj =
    new Set([...trackerSeeds.map((sd) => sd.obj), ...trackerSeedBoxes.map((sb) => sb.obj)]).size >
    1;
  const trackerSeedTargets = [
    ...new Set([
      ...trackerSeeds.map((seed) => seed.obj),
      ...trackerSeedBoxes.map((seed) => seed.obj),
    ]),
  ]
    .sort((a, b) => a - b)
    .map((targetId) => ({
      targetId,
      pointCount: trackerSeeds.filter((seed) => seed.obj === targetId).length,
      boxCount: trackerSeedBoxes.filter((seed) => seed.obj === targetId).length,
      frames: [
        ...new Set([
          ...trackerSeeds.filter((seed) => seed.obj === targetId).map((seed) => seed.frame),
          ...trackerSeedBoxes.filter((seed) => seed.obj === targetId).map((seed) => seed.frame),
        ]),
      ].sort((a, b) => a - b),
    }));

  const trackerReviewCandidate =
    trackerJobs.activeReview && trackerJobs.jobs[trackerJobs.activeReview.jobId]?.taskId === taskId
      ? trackerJobs.activeReview
      : null;
  const contextToolbar: ReturnType<typeof resolveContextToolbar> = resolveContextToolbar({
    maskActive: maskToolActive,
    interactiveActive: isAIToolId(activeAiTool),
    seedCollecting,
    editingPending:
      hasPendingMaskDraft ||
      sam.isRunning ||
      sam.candidates.length > 0 ||
      !!videoSamPendingAccept ||
      samClassPickerActive,
    trackerReviewAvailable: !!trackerReviewCandidate,
    secondaryAvailable: secondaryEligible && secondaryCapabilitiesLength > 0,
    capabilityRecovery: stageKind !== "3d" && !!capabilityError,
  });
  const reviewReferenceIds = trackerReviewCandidate
    ? referenceReviewInstanceIds(trackerReviewCandidate.preview, selectedId)
    : [];
  const reviewReference = trackerReviewCandidate
    ? {
        instanceIds: reviewReferenceIds,
        onAdd: () =>
          trackerJobs.setReviewInstances([
            ...new Set([...trackerReviewCandidate.scope.instanceIds, ...reviewReferenceIds]),
          ]),
        onReplace: () => trackerJobs.setReviewInstances(reviewReferenceIds),
      }
    : undefined;
  const seekTrackerReviewFrame = (frameIndex: number) => {
    if (!trackerReviewCandidate) return;
    const { intentKey } = trackerReviewCandidate;
    const target = currentVideoSegment
      ? Math.max(
          currentVideoSegment.work_start_frame,
          Math.min(currentVideoSegment.work_end_frame, frameIndex),
        )
      : frameIndex;
    requestVideoReviewFrame(target, () => trackerJobs.isReviewIntentCurrent(intentKey));
  };
  const trackerReviewMultiObj = trackerReviewCandidate
    ? new Set(trackerReviewCandidate.preview.results.map((r) => r.instance_id ?? "1")).size > 1
    : false;
  const candidateBoxesThisFrame: { bbox: [number, number, number, number]; obj?: number }[] =
    trackerReviewCandidate
      ? trackerReviewCandidate.selectedResults
          .filter(
            (r) =>
              r.frame_index === videoFrameIndex &&
              !r.outside &&
              (r.geometry as { type?: string } | null)?.type === "bbox",
          )
          .map((r) => {
            const g = r.geometry as { x: number; y: number; w: number; h: number };
            return {
              bbox: [g.x, g.y, g.x + g.w, g.y + g.h] as [number, number, number, number],
              obj: trackerReviewMultiObj ? instanceObjNumber(r.instance_id) : undefined,
            };
          })
      : [];
  const candidateMasksThisFrame = trackerReviewCandidate
    ? trackerReviewCandidate.selectedResults
        .filter(
          (result) =>
            result.frame_index === videoFrameIndex &&
            !result.outside &&
            result.geometry.type === "mask",
        )
        .map((result) => ({ jobId: trackerReviewCandidate.jobId, result }))
    : [];
  const propagateDialogNextKeyframe = propagateDialogTrack
    ? ([...propagateDialogTrack.geometry.keyframes]
        .map((kf) => kf.frame_index)
        .filter((idx) => idx > videoFrameIndex)
        .sort((a, b) => a - b)[0] ?? null)
    : null;
  const propagateDialogPrevKeyframe = propagateDialogTrack
    ? ([...propagateDialogTrack.geometry.keyframes]
        .map((kf) => kf.frame_index)
        .filter((idx) => idx < videoFrameIndex)
        .sort((a, b) => b - a)[0] ?? null)
    : null;

  const aiPopoverBoxCount =
    diffMode === "final"
      ? 0
      : isVideoTask
        ? aiBoxes.filter((b) => aiBoxOnFrame(b, videoFrameIndex)).length
        : aiBoxes.length;
  const aiEntryDisabled = Boolean(
    aiUnavailableReason &&
    !workspaceState.aiTaskVisible &&
    aiRequestStatus === "idle" &&
    aiPopoverBoxCount === 0,
  );
  const trackerEntryDisabled = Boolean(trackerUnavailableReason && !propagateDialog);
  const toggleAiPopover = () => {
    if (aiEntryDisabled) return;
    workspaceCommands.current?.show("ai-task");
  };
  const aiPopoverBatchEligibleCount = diffMode === "final" ? 0 : batchEligibleCount;

  let canPrepareMaskJoin = false;
  if (maskToolbarSelection && selectedIds.length > 0 && (!isVideoTask || currentVideoSegment)) {
    const selected = new Set(selectedIds);
    if (selectedId) selected.add(selectedId);
    if (selected.size >= 2) {
      let eligibleCount = 0;
      for (const annotation of visibleAnnotationsData) {
        if (
          !selected.has(annotation.id) ||
          annotation.class_name !== maskToolbarSelection.class_name ||
          annotation.is_locked ||
          nativeMaskTrackLocallyLocked(annotation)
        ) {
          continue;
        }
        const geometry = annotation.geometry;
        const eligible = isVideoTask
          ? geometry.type === "video_track_mask" &&
            resolveVideoMaskTrackAtFrame(geometry, videoFrameIndex) !== null
          : geometry.type === "raster_mask";
        if (eligible && ++eligibleCount === 2) {
          canPrepareMaskJoin = true;
          break;
        }
      }
    }
  }

  const propagateDialogProps: ComponentProps<typeof VideoTrackerPropagateDialog> = {
    open: Boolean(propagateDialog),
    visible: workspaceState.videoTrackerContentVisible,
    frameIndex: seedAnchorFrame ?? videoFrameIndex,
    minFrame: currentVideoSegment?.work_start_frame ?? 0,
    maxFrame: currentVideoSegment?.work_end_frame ?? Math.max(0, videoFrameCount - 1),
    nextKeyframeAfter: propagateDialogNextKeyframe,
    prevKeyframeBefore: propagateDialogPrevKeyframe,
    userId: meUserId ?? null,
    samplingStep,
    projectDefaultModel: currentProject?.rendering_config?.trackerDefaultModel ?? null,
    preferNonMockModel: allSupportedTrackers.length > 0,
    supportedTrackers: allSupportedTrackers,
    textDrivenTrackers: allTextDrivenTrackers,
    trackerModelProviders,
    isPolylineTrack: propagateDialogTrack ? isVideoPolylineTrack(propagateDialogTrack) : false,
    sourceTrackClassName: propagateDialogTrack?.class_name ?? null,
    sourceless: !propagateDialogTrack && !propagateMultiSource,
    availableClasses: currentProject?.classes ?? [],
    sourceCount: propagateMultiSource ? propagateSources!.length : undefined,
    sourceClassNames: propagateMultiSource
      ? [...new Set(propagateSources!.map((sd) => sd.class_name))]
      : undefined,
    submitting: Boolean(propagateDialog?.submitting),
    tracking: Boolean(trackingJobId),
    trackingWindow: trackingJobId
      ? (trackerJobs.jobs[trackingJobId]?.windowProgress ?? null)
      : null,
    onCancel: closePropagateDialog,
    onSubmit: handlePropagateSubmit,
    onRangeChange: setPropagateHighlight,
    brushedRange: propagateBrush,
    seedCollecting,
    seedPointCount: trackerSeeds.length,
    seedBoxCount: trackerSeedBoxes.length,
    seedMode,
    onChangeSeedMode: changeSeedMode,
    seedTargets: trackerSeedTargets,
    activeSeedTargetId: seedObj,
    onToggleSeedCollecting: toggleSeedCollecting,
    onNewSeedTarget: newSeedTarget,
    onClearSeeds: clearSeeds,
  };

  const trackerReviewProps: ComponentProps<typeof VideoTrackerReviewBar> = {
    taskId,
    presentationHidden: contextToolbar !== "tracker",
    review: trackerReviewCandidate,
    jobs: Object.keys(trackerJobs.candidates)
      .filter((jobId) => trackerJobs.jobs[jobId]?.taskId === taskId)
      .map((jobId) => ({
        jobId,
        label: `${trackerJobs.jobs[jobId].modelKey} · ${jobId.slice(0, 8)}`,
      })),
    onChooseJob: trackerJobs.chooseReviewJob,
    onSetInstances: trackerJobs.setReviewInstances,
    onSetWindow: trackerJobs.setReviewWindow,
    onSeekFrame: seekTrackerReviewFrame,
    isIntentCurrent: trackerJobs.isReviewIntentCurrent,
    submitting: trackerReviewCandidate
      ? Boolean(trackerJobs.submitting[trackerReviewCandidate.jobId])
      : false,
    onDecide: async (selection) => {
      if (!trackerReviewCandidate) return { ok: false, reason: "candidate_missing" };
      return trackerJobs.decide(trackerReviewCandidate.jobId, selection);
    },
    onRefresh: () => {
      if (trackerReviewCandidate) void trackerJobs.refreshReview(trackerReviewCandidate.jobId);
    },
  };

  const maskCorrectionDialogProps: ComponentProps<typeof VideoMaskCorrectionDialog> = {
    open: videoMaskCorrection.open,
    frameIndex: videoMaskCorrection.context?.frameIndex ?? videoFrameIndex,
    minFrame: videoMaskCorrection.context?.segmentStart ?? 0,
    maxFrame: videoMaskCorrection.context?.segmentEnd ?? Math.max(0, videoFrameCount - 1),
    segmentId: videoMaskCorrection.context?.segmentId,
    models: correctionModels,
    keyframeSaved: videoMaskCorrection.keyframeSaved,
    createError: videoMaskCorrection.createError,
    createRetryable: videoMaskCorrection.createRetryable,
    submitting: videoMaskCorrection.submitting,
    onOpenChange: videoMaskCorrection.changeOpen,
    onSubmit: videoMaskCorrection.submit,
  };

  const conversionDialogProps: ComponentProps<typeof MaskConversionDialog> = {
    open: maskConversionRequest !== null,
    request: maskConversionRequest,
    onOpenChange: (open) => {
      if (!open) setMaskConversionRequest(null);
    },
    onCompleted: completeAnnotationConversion,
  };

  const issueSection =
    projectId && taskId
      ? ({
          openIssueCount: issuePins.openIssueCount,
          openIssueCountLoading: issuePins.openIssueCountLoading,
          openIssueCountError: issuePins.openIssueCountError,
          issuePinsComplete: issuePins.issuePinsComplete,
          issuePinsLoading: issuePins.issuePinsLoading,
          issuePinsError: issuePins.issuePinsError,
          issuePinsLoadedCount: issuePins.issuePixelFeedbacks.length,
          onRetryIssuePins: issuePins.retryIssuePins,
          stageKind,
          issuePinDropArmed: issuePins.issuePinDropArmed,
          onOpenList: () => {
            workspaceCommands.current?.show("discussion");
            issuePins.requestIssuesTab();
          },
          onToggleIssuePinDrop: issuePins.onToggleIssuePinDrop,
          issueNavigation,
          onRetryIssueNavigation: retryIssueNavigation,
          createModal: {
            open: issuePins.issueCreateOpen,
            projectId,
            taskId,
            listParams: issuePins.issueListParams,
            prefilledAnchor: issuePins.issuePinPrefill,
            anchorMode: issuePins.issueAnchorMode,
            onClose: issuePins.closeIssueCreate,
          },
        } satisfies WorkbenchShellIssueSection)
      : undefined;

  return {
    seedMultiObj,
    trackerReviewCandidate,
    contextToolbar,
    reviewReference,
    seekTrackerReviewFrame,
    candidateBoxesThisFrame,
    candidateMasksThisFrame,
    aiPopoverBoxCount,
    aiEntryDisabled,
    trackerEntryDisabled,
    toggleAiPopover,
    aiPopoverBatchEligibleCount,
    canPrepareMaskJoin,
    propagateDialogProps,
    trackerReviewProps,
    maskCorrectionDialogProps,
    conversionDialogProps,
    issueSection,
  };
}
