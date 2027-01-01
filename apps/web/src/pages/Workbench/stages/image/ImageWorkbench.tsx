import type { ProposalCandidateItemV1 } from "@/api/pluginUi";
import type { ActivePluginHeatmap } from "../../state/useWorkbenchPluginBridge";
import type { CommitPolygonSlice } from "../../stage/usePolygonSlice";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { useStore } from "zustand";
import type { PlaybackDockPreference } from "@/api/auth";
import { tasksApi } from "@/api/tasks";
import { useNeighborAnnotations } from "@/hooks/useNeighborAnnotations";
import { taskOptions } from "@/hooks/workbenchOpeningQueries";
import { useAuthStore } from "@/stores/authStore";
import { ImagePlaybackDock } from "./ImagePlaybackDock";
import { useImageComparison } from "./useImageComparison";
import { useImageSceneMediaAdapter } from "./useImageSceneMediaAdapter";
import type { SceneHeaderContext } from "../../playback/playbackDockModel";
import {
  resolveSceneTrackJumpTargets,
  type SceneTimelineSnapshot,
} from "../../playback/sceneTrackContext";
import { TrackContextBar, type TrackContextAction } from "../../shell/TrackContextBar";
import type { TrackWorkbenchOpenRequest } from "../../shell/TrackWorkbenchPanel";
import type { ThreeDTrackActionsBridge } from "../three-d/ThreeDWorkbench";
import { classColor, getTrackColor } from "../../stage/colors";
import { shortTrackId } from "../../stage/videoStageGeometry";
import { syncStableSceneTrackNumbers } from "../three-d/geometry/sceneTrackNumbers";
import type { ScenePlaybackFrameState, ScenePlaybackTarget } from "../three-d/useScenePlayback";
import { annotationToBox } from "../../state/transforms";
import type { Annotation, Geometry, RotatedBboxGeometry, Keypoint, KeypointSchema } from "@/types";
import type { CommentCanvasDrawing } from "@/api/comments";
import { useWorkbenchConfig } from "../../state/useWorkbenchConfig";
import { useFocusSelectionBehavior } from "../../state/objectColorModeStore";
import { clampScale, fitAwareScaleRange } from "../../stage/shared/viewport/zoom";
import { CanvasToolbar } from "../../stage/CanvasToolbar";
import { ViewportDisplayHeader, ViewportZoomControl } from "../../shell/ViewportDisplayHeader";
import type { ViewportDisplayControlId } from "../../shell/viewportDisplayRegistry";
import {
  FillOpacityDisplayControl,
  FocusSelectionDisplayControl,
  LabelOverlayDisplayControl,
  MediaEnhanceDisplayControl,
  MinimapDisplayControl,
  NeighborOverlayDisplayControl,
  ObjectColorModeDisplayControl,
  PixelSamplingDisplayControl,
  ReviewDiffModeControl,
  SnapGridDisplayControl,
  StrokeWidthDisplayControl,
} from "../../shell/workbenchDisplayControls";
import type { DiffMode } from "../../modes/types";
import {
  fitZoomPresetViewport,
  zoomViewportAroundCenter,
} from "../../shell/workbenchDisplayControls.helpers";
import { ImageStage } from "../../stage/ImageStage";
import { Minimap } from "../../stage/Minimap";
import type { AiBox } from "../../state/transforms";
import type {
  PendingDrawing,
  SamPolarity,
  SamSubTool,
  StickySceneTrack,
  Tool,
} from "../../state/useWorkbenchState";
import type { ImageViewportStore } from "../../state/useViewportTransform";
import type { KeypointDraftHandle, PolygonDraftHandle } from "../../stage/tools";
import type { UseMaskEditorReturn } from "../../state/useMaskEditor";
import type { ImageContextMenuClipboardActions } from "../../stage/imageStageContextMenu";
import type { RasterMaskRenderRecord } from "../../stage/shared/rasterMaskRender";
import type { RasterMaskRecordStatus } from "../../stage/shared/useRasterMaskRecords";
import type { MaskCompareTileStore } from "../../stage/shared/maskCompareTileStore";
import type { WorkbenchImageSource } from "../../stage/imagePyramid";
import {
  useWorkbenchImageSource,
  workbenchImagePreviewUrl,
} from "../../stage/useWorkbenchImageSource";
import type { RasterResourceCoordinator } from "../../stage/shared/rasterResourceCoordinator";
import type { BboxCreationMode } from "../../stage/ImageStage.helpers";

type Geom = { x: number; y: number; w: number; h: number };
type StageGeometry = { imgW: number; imgH: number; vpSize: { w: number; h: number } };

export interface ImageWorkbenchProps {
  bboxCreationMode?: BboxCreationMode;
  continuousCreation?: boolean;
  resourceCoordinator?: RasterResourceCoordinator;
  maskCompareStore?: MaskCompareTileStore | null;
  rasterMaskRecords: readonly RasterMaskRenderRecord<"annotation">[];
  predictionRasterMaskRecords?: readonly RasterMaskRenderRecord<"prediction">[];
  rasterMaskStatusById: ReadonlyMap<string, RasterMaskRecordStatus>;
  onRetryRasterMask: (id: string) => void;
  editingRasterMaskId?: string | null;
  maskReadOnly?: boolean;
  readOnly: boolean;
  fileUrl: string | null;
  imageSource?: WorkbenchImageSource | null;
  onDisplayedImageChange?: (identity: string | null) => void;
  onRetryImagePyramid?: () => Promise<void>;
  mediaKey?: string | null;
  blurhash?: string | null;
  imageWidth?: number | null;
  imageHeight?: number | null;
  thumbnailUrl: string | null;
  tool: Tool;
  activeClass: string;
  selectedId: string | null;
  selectedIds: string[];
  fadedAiIds: Set<string>;
  nudgeMap: Map<string, Geom>;
  pendingGeomMap: Map<string, Geometry>;
  userBoxes: Annotation[];
  aiBoxes: AiBox[];
  spacePan: boolean;
  onSpacePanDragStart?: () => void;
  imageViewport: ImageViewportStore;
  fitTick: number;
  setFitTick: React.Dispatch<React.SetStateAction<number>>;
  pendingDrawing: PendingDrawing;
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  onAcceptPrediction: (b: AiBox) => void;
  onRejectPrediction: (b: AiBox) => void;
  onDeleteUserBox: (id: string) => void;
  onPatchShapeFlag?: (
    id: string,
    flag: "z_order" | "is_locked" | "is_hidden",
    value: number | boolean,
  ) => void;
  secondaryBarHidden?: boolean;
  onToggleSecondaryBar?: () => void;
  clipboardActions?: ImageContextMenuClipboardActions | null;
  onCommitDrawing: (geo: Geom) => void;
  onCommitRotatedBbox: (geo: Geom) => void;
  onCommitRotateBbox: (id: string, before: RotatedBboxGeometry, after: RotatedBboxGeometry) => void;
  onSamPrompt: (
    prompt:
      | { kind: "point"; pt: [number, number]; alt: boolean }
      | { kind: "bbox"; bbox: [number, number, number, number] }
      | { kind: "scribble"; points: [number, number][]; alt: boolean; width: number }
      | { kind: "exemplar"; bbox: [number, number, number, number]; alt: boolean },
  ) => void;
  pluginCandidates?: readonly ProposalCandidateItemV1[];
  pluginHeatmaps?: readonly ActivePluginHeatmap[];
  samCandidates: {
    id: string;
    type: "polygonlabels" | "rectanglelabels";
    points?: [number, number][];
    bbox?: { x: number; y: number; width: number; height: number };
  }[];
  samMaskRecords: readonly RasterMaskRenderRecord<"interactive">[];
  onSelectSamMaskCandidate: (candidateId: string) => void;
  samActiveIdx: number;
  samSessionPoints: { pt: [number, number]; polarity: 1 | 0 }[];
  samSessionScribbles: {
    points: [number, number][];
    polarity: 1 | 0;
    width: number;
  }[];
  samSessionExemplars: { bbox: [number, number, number, number]; polarity: 1 | 0 }[];
  samSubTool: SamSubTool | null;
  samPolarity: SamPolarity;
  onCommitMove: (
    id: string,
    before: Geom,
    after: Geom,
    childMoves?: { id: string; before: Geometry; after: Geometry }[],
  ) => void;
  onCommitResize: (id: string, before: Geom, after: Geom) => void;
  onCommitPolygonGeometry: (
    id: string,
    before: [number, number][],
    after: [number, number][],
  ) => void;
  onCommitKeypointGeometry?: (id: string, before: Keypoint[], after: Keypoint[]) => void;
  onCursorMove: (pt: { x: number; y: number } | null) => void;
  onChangeUserBoxClass: (id: string) => void;
  onJoinSelected: () => void;
  onCropSelected: (baseId: string) => void;
  onCommitPolygonSlice?: CommitPolygonSlice;
  onStageGeometry: (g: StageGeometry) => void;
  polygonDraft?: PolygonDraftHandle;
  keypointDraft?: KeypointDraftHandle;
  keypointSchema?: KeypointSchema | null;
  canvasShapes: NonNullable<CommentCanvasDrawing["shapes"]>;
  canvasEditable: boolean;
  canvasStroke: string;
  onCanvasStrokeCommit: (points: number[], stroke: string) => void;
  historicalShapes?: NonNullable<CommentCanvasDrawing["shapes"]>;
  onSetCanvasStroke: (stroke: string) => void;
  canvasShapeCount: number;
  onUndoCanvasShape: () => void;
  onClearCanvasShapes: () => void;
  onCancelCanvasDraft: () => void;
  onDoneCanvasDraft: () => void;
  stageGeom: StageGeometry;
  overlays?: ReactNode;
  maskEditor?: UseMaskEditorReturn;
  onRefineSamCandidate?: (idx: number) => void;
  projectRenderingConfig?: import("@/api/projects").ProjectRenderingConfig | null;
  issuePixelFeedbacks?: import("@/api/feedbacks").AnnotationFeedback[];
  highlightIssueId?: string | null;
  onIssuePinClick?: (id: string) => void;
  issuePinDropArmed?: boolean;
  onIssuePinDrop?: (x: number, y: number) => void;
  annotationCommentCounts?: Record<string, number>;
  onOpenAnnotationComments?: (annotationId: string) => void;
  taskId?: string | null;
  playbackActive?: boolean;
  onPlaybackActiveChange?: (active: boolean) => void;
  playbackBlockedReason?: string | null;
  onNavigateSceneFrame?: (targetTaskId: string) => Promise<boolean>;
  onCrossFramePropagate?: (direction: "next" | "prev") => void;
  playbackDock?: PlaybackDockPreference;
  onPlaybackDockChange?: (next: PlaybackDockPreference) => void;
  onSceneContextChange?: (ctx: SceneHeaderContext | null) => void;
  onSceneTimelineSnapshotChange?: (snapshot: SceneTimelineSnapshot | null) => void;
  onPlaybackToggleChange?: (toggle: (() => void) | null) => void;
  onOpenTrackWorkbench?: (request?: TrackWorkbenchOpenRequest) => void;
  onTrackActionsBridgeChange?: (bridge: ThreeDTrackActionsBridge | null) => void;
  activeStickyTrack?: StickySceneTrack | null;
  onDetachStickyTrack?: () => void;
  reviewDiffMode?: DiffMode;
  onSetReviewDiffMode?: (mode: DiffMode) => void;
}

export function ImageWorkbench({
  continuousCreation,
  bboxCreationMode,
  resourceCoordinator,
  maskCompareStore,
  rasterMaskRecords,
  predictionRasterMaskRecords,
  rasterMaskStatusById,
  onRetryRasterMask,
  editingRasterMaskId,
  maskReadOnly,
  readOnly,
  fileUrl,
  imageSource,
  onDisplayedImageChange,
  onRetryImagePyramid,
  mediaKey,
  blurhash,
  imageWidth,
  imageHeight,
  thumbnailUrl,
  tool,
  activeClass,
  selectedId,
  selectedIds,
  fadedAiIds,
  nudgeMap,
  pendingGeomMap,
  userBoxes,
  aiBoxes,
  spacePan,
  onSpacePanDragStart,
  imageViewport,
  fitTick,
  setFitTick,
  pendingDrawing,
  onSelectBox,
  onAcceptPrediction,
  onRejectPrediction,
  onDeleteUserBox,
  onPatchShapeFlag,
  secondaryBarHidden,
  onToggleSecondaryBar,
  clipboardActions,
  onCommitDrawing,
  onCommitRotatedBbox,
  onCommitRotateBbox,
  onSamPrompt,
  pluginCandidates,
  pluginHeatmaps,
  samCandidates,
  samMaskRecords,
  onSelectSamMaskCandidate,
  samActiveIdx,
  samSessionPoints,
  samSessionScribbles,
  samSessionExemplars,
  samSubTool,
  samPolarity,
  onCommitMove,
  onCommitResize,
  onCommitPolygonGeometry,
  onCommitKeypointGeometry,
  onCursorMove,
  onChangeUserBoxClass,
  onJoinSelected,
  onCropSelected,
  onCommitPolygonSlice,
  onStageGeometry,
  polygonDraft,
  keypointDraft,
  keypointSchema,
  canvasShapes,
  canvasEditable,
  canvasStroke,
  onCanvasStrokeCommit,
  historicalShapes,
  onSetCanvasStroke,
  canvasShapeCount,
  onUndoCanvasShape,
  onClearCanvasShapes,
  onCancelCanvasDraft,
  onDoneCanvasDraft,
  stageGeom,
  overlays,
  maskEditor,
  onRefineSamCandidate,
  projectRenderingConfig,
  issuePixelFeedbacks,
  highlightIssueId,
  onIssuePinClick,
  issuePinDropArmed,
  onIssuePinDrop,
  annotationCommentCounts,
  onOpenAnnotationComments,
  taskId = null,
  playbackActive = false,
  onPlaybackActiveChange,
  playbackBlockedReason,
  onNavigateSceneFrame,
  onCrossFramePropagate,
  playbackDock,
  onPlaybackDockChange,
  onSceneContextChange,
  onSceneTimelineSnapshotChange,
  onPlaybackToggleChange,
  onOpenTrackWorkbench,
  onTrackActionsBridgeChange,
  activeStickyTrack = null,
  onDetachStickyTrack,
  reviewDiffMode,
  onSetReviewDiffMode,
}: ImageWorkbenchProps) {
  const vp = useStore(imageViewport);
  const setVp = imageViewport.setState;
  const stageRootRef = useRef<HTMLDivElement>(null);
  const mediaAdapter = useImageSceneMediaAdapter();
  const [mediaBufferVersion, setMediaBufferVersion] = useState(0);
  useEffect(
    () => mediaAdapter.subscribeBufferUpdates(() => setMediaBufferVersion((v) => v + 1)),
    [mediaAdapter],
  );
  const [loadedImageIdentity, setLoadedImageIdentity] = useState<string | null>(null);
  const [sceneTimelineSnapshot, setSceneTimelineSnapshot] = useState<SceneTimelineSnapshot | null>(
    null,
  );
  const trackNumberRegistryRef = useRef<{ sceneId: string | null; map: Map<string, number> }>({
    sceneId: null,
    map: new Map(),
  });
  const handleSceneTimelineSnapshotChange = useCallback(
    (snapshot: SceneTimelineSnapshot | null) => {
      setSceneTimelineSnapshot(snapshot);
      onSceneTimelineSnapshotChange?.(snapshot);
    },
    [onSceneTimelineSnapshotChange],
  );
  const [playbackDisplayTarget, setPlaybackDisplayTarget] = useState<{
    taskId: string;
    annotationId: string | null;
  } | null>(null);
  const playbackDisplayTargetRef = useRef<{
    taskId: string;
    annotationId: string | null;
  } | null>(null);
  const [committingTarget, setCommittingTarget] = useState<{
    taskId: string;
    annotationId: string | null;
  } | null>(null);
  const pendingTimelineSelectionRef = useRef<{
    taskId: string;
    annotationId: string | null;
    trackId?: string | null;
  } | null>(null);
  const pauseCommitIdRef = useRef(0);
  const committingPauseRef = useRef(false);
  const onPlaybackActiveChangeRef = useRef(onPlaybackActiveChange);
  onPlaybackActiveChangeRef.current = onPlaybackActiveChange;
  useEffect(
    () => () => {
      if (committingPauseRef.current) {
        committingPauseRef.current = false;
        onPlaybackActiveChangeRef.current?.(false);
      }
    },
    [],
  );

  const handlePlaybackActiveChange = useCallback(
    (nextActive: boolean) => {
      if (nextActive) {
        pauseCommitIdRef.current += 1;
        committingPauseRef.current = false;
        setCommittingTarget(null);
        onPlaybackActiveChange?.(true);
        return;
      }
      const target = playbackDisplayTargetRef.current;
      playbackDisplayTargetRef.current = null;
      setPlaybackDisplayTarget(null);
      if (target && target.taskId !== taskId && onNavigateSceneFrame) {
        const commitId = ++pauseCommitIdRef.current;
        committingPauseRef.current = true;
        setCommittingTarget(target);
        pendingTimelineSelectionRef.current = target;
        void onNavigateSceneFrame(target.taskId).then(
          (allowed) => {
            if (!allowed && pendingTimelineSelectionRef.current === target) {
              pendingTimelineSelectionRef.current = null;
            }
            if (pauseCommitIdRef.current === commitId) {
              committingPauseRef.current = false;
              if (!allowed) {
                setCommittingTarget((current) => (current === target ? null : current));
              }
              onPlaybackActiveChange?.(false);
            }
          },
          () => {
            if (pendingTimelineSelectionRef.current === target) {
              pendingTimelineSelectionRef.current = null;
            }
            if (pauseCommitIdRef.current === commitId) {
              committingPauseRef.current = false;
              setCommittingTarget((current) => (current === target ? null : current));
              onPlaybackActiveChange?.(false);
            }
          },
        );
        return;
      }
      if (!committingPauseRef.current) {
        onPlaybackActiveChange?.(false);
      }
    },
    [onNavigateSceneFrame, onPlaybackActiveChange, taskId],
  );

  const handleDisplayPlaybackFrame = useCallback(async (target: ScenePlaybackTarget) => {
    const nextTarget = { taskId: target.taskId, annotationId: target.annotationId };
    playbackDisplayTargetRef.current = nextTarget;
    setPlaybackDisplayTarget(nextTarget);
    return true;
  }, []);

  const handleTimelineNavigate = useCallback(
    async (targetTaskId: string, annotationId: string | null, preferredTrackId?: string | null) => {
      if (!onNavigateSceneFrame) return false;
      const commitId = ++pauseCommitIdRef.current;
      playbackDisplayTargetRef.current = null;
      setPlaybackDisplayTarget(null);
      const nextTarget = {
        taskId: targetTaskId,
        annotationId,
        trackId: preferredTrackId ?? null,
      };
      if (playbackActive) {
        committingPauseRef.current = true;
        setCommittingTarget(targetTaskId !== taskId ? nextTarget : null);
      } else {
        setCommittingTarget(null);
      }
      pendingTimelineSelectionRef.current = nextTarget;
      try {
        const allowed = await onNavigateSceneFrame(targetTaskId);
        if (!allowed && pendingTimelineSelectionRef.current === nextTarget) {
          pendingTimelineSelectionRef.current = null;
        }
        return allowed;
      } finally {
        if (pauseCommitIdRef.current === commitId) {
          committingPauseRef.current = false;
          setCommittingTarget((current) => (current === nextTarget ? null : current));
          if (playbackActive) onPlaybackActiveChange?.(false);
        }
      }
    },
    [onNavigateSceneFrame, onPlaybackActiveChange, playbackActive, taskId],
  );

  const prevPlaybackActiveRef = useRef(playbackActive);
  useEffect(() => {
    const wasPlaying = prevPlaybackActiveRef.current;
    prevPlaybackActiveRef.current = playbackActive;
    if (wasPlaying && !playbackActive) {
      const target = playbackDisplayTargetRef.current ?? playbackDisplayTarget;
      playbackDisplayTargetRef.current = null;
      if (playbackDisplayTarget) setPlaybackDisplayTarget(null);
      if (target && target.taskId !== taskId && onNavigateSceneFrame) {
        const commitId = ++pauseCommitIdRef.current;
        setCommittingTarget(target);
        pendingTimelineSelectionRef.current = target;
        void onNavigateSceneFrame(target.taskId).then(
          (allowed) => {
            if (!allowed && pendingTimelineSelectionRef.current === target) {
              pendingTimelineSelectionRef.current = null;
            }
            if (!allowed && pauseCommitIdRef.current === commitId) {
              setCommittingTarget((current) => (current === target ? null : current));
            }
          },
          () => {
            if (pendingTimelineSelectionRef.current === target) {
              pendingTimelineSelectionRef.current = null;
            }
            if (pauseCommitIdRef.current === commitId) {
              setCommittingTarget((current) => (current === target ? null : current));
            }
          },
        );
      }
    }
  }, [onNavigateSceneFrame, playbackActive, playbackDisplayTarget, taskId]);

  useEffect(() => {
    if (committingTarget && taskId === committingTarget.taskId) {
      setCommittingTarget(null);
    }
  }, [committingTarget, taskId]);

  useEffect(() => {
    const pending = pendingTimelineSelectionRef.current;
    if (!pending || pending.taskId !== taskId) return;
    if (pending.annotationId && userBoxes.some((b) => b.id === pending.annotationId)) {
      pendingTimelineSelectionRef.current = null;
      onSelectBox(pending.annotationId);
    } else if (pending.trackId) {
      const matched = userBoxes.find((b) => b.track_id === pending.trackId);
      if (matched) {
        pendingTimelineSelectionRef.current = null;
        onSelectBox(matched.id);
      }
    }
  }, [onSelectBox, taskId, userBoxes]);

  const effectiveTaskId = playbackDisplayTarget?.taskId ?? committingTarget?.taskId ?? taskId;
  const isPreviewFrame = Boolean(effectiveTaskId && effectiveTaskId !== taskId);
  const displayedImageIdentity =
    !playbackActive && !isPreviewFrame && loadedImageIdentity === imageSource?.identity
      ? loadedImageIdentity
      : null;
  useLayoutEffect(() => {
    if (!displayedImageIdentity || !onDisplayedImageChange) return;
    onDisplayedImageChange(displayedImageIdentity);
    return () => onDisplayedImageChange(null);
  }, [displayedImageIdentity, onDisplayedImageChange]);
  const previewTaskQuery = useQuery({
    ...taskOptions(effectiveTaskId ?? ""),
    enabled: isPreviewFrame,
  });
  const previewAnnotationsQuery = useQuery({
    queryKey: ["annotations", effectiveTaskId],
    queryFn: ({ signal }) => tasksApi.getAnnotations(effectiveTaskId!, undefined, { signal }),
    enabled: isPreviewFrame,
    staleTime: 60_000,
  });

  const cachedPreviewImg = useMemo(() => {
    void mediaBufferVersion;
    return isPreviewFrame && effectiveTaskId
      ? mediaAdapter.getBufferedImage(effectiveTaskId)
      : null;
  }, [effectiveTaskId, isPreviewFrame, mediaAdapter, mediaBufferVersion]);
  const bufferedPreviewTiff = useMemo(() => {
    void mediaBufferVersion;
    return isPreviewFrame && effectiveTaskId ? mediaAdapter.getBufferedTiff(effectiveTaskId) : null;
  }, [effectiveTaskId, isPreviewFrame, mediaAdapter, mediaBufferVersion]);
  const previewResolvedImage = useWorkbenchImageSource(
    isPreviewFrame && !bufferedPreviewTiff && !cachedPreviewImg ? previewTaskQuery.data : undefined,
    previewTaskQuery.data?.dataset_item_id ?? effectiveTaskId ?? null,
    effectiveTaskId,
  );
  const resolvedPreviewSource = useMemo<WorkbenchImageSource | null>(() => {
    if (!isPreviewFrame || !effectiveTaskId) return null;
    const identityBase = previewTaskQuery.data?.dataset_item_id ?? effectiveTaskId;
    if (bufferedPreviewTiff) {
      return {
        kind: "pyramid",
        taskId: effectiveTaskId,
        identity: `${identityBase}/client-tiff`,
        generation: 0,
        manifest: bufferedPreviewTiff.probe.manifest,
        thumbnailUrl: previewTaskQuery.data?.thumbnail_url ?? undefined,
        blurhash: previewTaskQuery.data?.blurhash ?? undefined,
        clientFallbackUrl: bufferedPreviewTiff.url,
        clientTiffScientific: bufferedPreviewTiff.probe.scientific ?? undefined,
        clientTiffSamples: bufferedPreviewTiff.samples ?? undefined,
      };
    }
    if (cachedPreviewImg) {
      return {
        kind: "single",
        identity: identityBase,
        url: cachedPreviewImg.src,
        image: cachedPreviewImg,
        width:
          previewTaskQuery.data?.image_width ??
          cachedPreviewImg.naturalWidth ??
          imageWidth ??
          undefined,
        height:
          previewTaskQuery.data?.image_height ??
          cachedPreviewImg.naturalHeight ??
          imageHeight ??
          undefined,
        blurhash: previewTaskQuery.data?.blurhash ?? undefined,
      };
    }
    return previewResolvedImage.source;
  }, [
    bufferedPreviewTiff,
    cachedPreviewImg,
    effectiveTaskId,
    imageHeight,
    imageWidth,
    isPreviewFrame,
    previewResolvedImage.source,
    previewTaskQuery.data,
  ]);
  const previewImageSource = isPreviewFrame ? (resolvedPreviewSource ?? imageSource) : imageSource;
  const previewUserBoxes = useMemo<Annotation[]>(() => {
    if (!isPreviewFrame) return userBoxes;
    return (previewAnnotationsQuery.data ?? []).map((ann) => annotationToBox(ann));
  }, [isPreviewFrame, previewAnnotationsQuery.data, userBoxes]);
  const effectiveReadOnly = readOnly || playbackActive || committingTarget !== null;
  const effectiveUserBoxes = isPreviewFrame ? previewUserBoxes : userBoxes;
  const effectiveAiBoxes = isPreviewFrame ? [] : aiBoxes;
  const effectiveFileUrl = isPreviewFrame
    ? (previewTaskQuery.data?.file_url ?? cachedPreviewImg?.src ?? fileUrl)
    : fileUrl;
  const effectiveMediaKey = isPreviewFrame
    ? (previewTaskQuery.data?.dataset_item_id ?? effectiveTaskId ?? mediaKey)
    : mediaKey;
  const effectiveImageWidth = isPreviewFrame
    ? (previewTaskQuery.data?.image_width ??
      bufferedPreviewTiff?.probe.manifest.width ??
      cachedPreviewImg?.naturalWidth ??
      imageWidth)
    : imageWidth;
  const effectiveImageHeight = isPreviewFrame
    ? (previewTaskQuery.data?.image_height ??
      bufferedPreviewTiff?.probe.manifest.height ??
      cachedPreviewImg?.naturalHeight ??
      imageHeight)
    : imageHeight;

  const selectedBoxForDock = useMemo(
    () => userBoxes.find((b) => b.id === selectedId) ?? null,
    [selectedId, userBoxes],
  );
  const selectedTrackId = selectedBoxForDock?.track_id ?? null;
  const selectedTrackLabel = selectedBoxForDock?.cls ?? null;
  const [playObjectLoop, setPlayObjectLoop] = useState(false);
  const [playbackTrackId, setPlaybackTrackId] = useState<string | null>(null);
  const activeLoopTrackId =
    playObjectLoop && playbackActive ? (playbackTrackId ?? selectedTrackId) : null;
  const userBoxesRef = useRef(userBoxes);
  userBoxesRef.current = userBoxes;
  const trackActionsStateRef = useRef({
    onSelectBox,
    handlePlaybackActiveChange,
    playbackActive,
  });
  trackActionsStateRef.current = { onSelectBox, handlePlaybackActiveChange, playbackActive };
  const togglePlayObjectLoop = useCallback(
    (targetTrackId: string) => {
      const actions = trackActionsStateRef.current;
      if (activeLoopTrackId === targetTrackId) {
        actions.handlePlaybackActiveChange(false);
        setPlayObjectLoop(false);
        return;
      }
      setPlaybackTrackId(targetTrackId);
      setPlayObjectLoop(true);
      if (!actions.playbackActive) actions.handlePlaybackActiveChange(true);
    },
    [activeLoopTrackId],
  );
  useEffect(() => {
    if (!onTrackActionsBridgeChange) return;
    if (!sceneTimelineSnapshot) {
      onTrackActionsBridgeChange(null);
      return;
    }
    onTrackActionsBridgeChange({
      openTrackOps: (targetTrackId: string) => {
        const match = userBoxesRef.current.find((b) => b.track_id === targetTrackId);
        if (match) trackActionsStateRef.current.onSelectBox(match.id);
        onOpenTrackWorkbench?.({
          view: "track",
          trackOperation: "mark_absent",
        });
      },
      togglePlayObjectLoop,
      activeLoopTrackId,
    });
  }, [
    activeLoopTrackId,
    onOpenTrackWorkbench,
    onTrackActionsBridgeChange,
    sceneTimelineSnapshot,
    togglePlayObjectLoop,
  ]);
  useEffect(() => () => onTrackActionsBridgeChange?.(null), [onTrackActionsBridgeChange]);
  const sceneTrackNumbers = useMemo(() => {
    const nextSceneId = sceneTimelineSnapshot?.sceneId ?? null;
    if (trackNumberRegistryRef.current.sceneId !== nextSceneId) {
      trackNumberRegistryRef.current = { sceneId: nextSceneId, map: new Map() };
    }
    return syncStableSceneTrackNumbers(
      trackNumberRegistryRef.current.map,
      sceneTimelineSnapshot?.tracks,
      userBoxes.map((box) => box.track_id ?? "").filter(Boolean),
    );
  }, [sceneTimelineSnapshot?.sceneId, sceneTimelineSnapshot?.tracks, userBoxes]);
  const selectedTimelineTrack = useMemo(
    () =>
      selectedTrackId && sceneTimelineSnapshot
        ? (sceneTimelineSnapshot.tracks.find((item) => item.track_id === selectedTrackId) ?? null)
        : null,
    [sceneTimelineSnapshot, selectedTrackId],
  );
  const selectedTrackJumps = useMemo(
    () =>
      resolveSceneTrackJumpTargets(
        selectedTimelineTrack,
        sceneTimelineSnapshot?.currentFrame ?? null,
      ),
    [sceneTimelineSnapshot?.currentFrame, selectedTimelineTrack],
  );
  const selectedTrackSpansMultipleFrames = useMemo(() => {
    const spans = selectedTimelineTrack?.spans ?? [];
    if (spans.length === 0) return false;
    let minF = Infinity;
    let maxF = -Infinity;
    for (const span of spans) {
      if (span.start_frame < minF) minF = span.start_frame;
      if (span.end_frame > maxF) maxF = span.end_frame;
    }
    return Number.isFinite(minF) && maxF > minF;
  }, [selectedTimelineTrack]);
  const imageTrackContextActions = useMemo<TrackContextAction[]>(() => {
    if (!selectedBoxForDock) return [];
    const actions: TrackContextAction[] = [];
    const geomType = selectedBoxForDock.geometry?.type ?? "bbox";
    const supportsTrack =
      geomType === "bbox" ||
      geomType === "rotated_bbox" ||
      geomType === "polygon" ||
      geomType === "multi_polygon" ||
      geomType === "keypoint";
    const supportsInterpolate =
      geomType === "bbox" || geomType === "rotated_bbox" || geomType === "keypoint";
    if (!effectiveReadOnly && !selectedBoxForDock.is_locked) {
      if (onCrossFramePropagate && supportsTrack) {
        actions.push(
          {
            id: "propagate-prev",
            label: "延续到上帧",
            shortcut: "Shift+←",
            onClick: () => onCrossFramePropagate("prev"),
          },
          {
            id: "propagate-next",
            label: "延续到下帧",
            shortcut: "Shift+→",
            onClick: () => onCrossFramePropagate("next"),
          },
        );
      }
      if (selectedTrackId && supportsInterpolate && onOpenTrackWorkbench) {
        actions.push({
          id: "interpolate",
          label: "插值填充…",
          onClick: () => onOpenTrackWorkbench({ view: "propagate" }),
        });
      }
      if (selectedTrackId && supportsTrack && onOpenTrackWorkbench) {
        actions.push({
          id: "track-ops",
          label: "轨迹操作…",
          shortcut: "O",
          onClick: () =>
            onOpenTrackWorkbench({
              view: "track",
              trackOperation: "mark_absent",
            }),
        });
      }
    }
    if (selectedTrackId && selectedTrackSpansMultipleFrames) {
      actions.push({
        id: "play-object-loop",
        label: activeLoopTrackId === selectedTrackId ? "停止播目标" : "播目标",
        active: activeLoopTrackId === selectedTrackId,
        onClick: () => togglePlayObjectLoop(selectedTrackId),
      });
    }
    return actions;
  }, [
    activeLoopTrackId,
    effectiveReadOnly,
    onCrossFramePropagate,
    onOpenTrackWorkbench,
    selectedBoxForDock,
    selectedTrackId,
    selectedTrackSpansMultipleFrames,
    togglePlayObjectLoop,
  ]);
  const handleSelectTimelineTrack = useCallback(
    (targetTrackId: string) => {
      const matched = userBoxes.find((b) => b.track_id === targetTrackId);
      if (!matched) return false;
      onSelectBox(matched.id);
      return true;
    },
    [onSelectBox, userBoxes],
  );
  const previewFrameError = isPreviewFrame
    ? previewTaskQuery.isError
      ? "目标帧任务读取失败，请重试"
      : !previewResolvedImage.contentPending && previewResolvedImage.contentBlockedReason
        ? previewResolvedImage.contentBlockedReason
        : resolvedPreviewSource?.kind === "pyramid-failed"
          ? "目标帧影像暂不可用，请重试"
          : null
    : null;
  const previewFrameReady = Boolean(
    resolvedPreviewSource &&
    resolvedPreviewSource.kind !== "pyramid-pending" &&
    resolvedPreviewSource.kind !== "pyramid-failed" &&
    (Boolean(cachedPreviewImg) ||
      Boolean(
        bufferedPreviewTiff &&
        (!bufferedPreviewTiff.probe.scientific || bufferedPreviewTiff.samples),
      ) ||
      loadedImageIdentity === resolvedPreviewSource.identity),
  );
  const playbackFrameState = useMemo<ScenePlaybackFrameState>(
    () => ({
      taskId: effectiveTaskId,
      status: previewFrameError
        ? "error"
        : isPreviewFrame
          ? previewFrameReady
            ? "ready"
            : "loading"
          : stageGeom.imgW > 0 && (!imageSource || loadedImageIdentity === imageSource.identity)
            ? "ready"
            : "loading",
      error: previewFrameError,
    }),
    [
      effectiveTaskId,
      imageSource,
      isPreviewFrame,
      loadedImageIdentity,
      previewFrameError,
      previewFrameReady,
      stageGeom.imgW,
    ],
  );
  const imageScaleRange = useMemo(
    () =>
      fitAwareScaleRange(stageGeom.vpSize.w, stageGeom.vpSize.h, stageGeom.imgW, stageGeom.imgH),
    [stageGeom.imgH, stageGeom.imgW, stageGeom.vpSize.h, stageGeom.vpSize.w],
  );
  const displayedRasterMaskRecords = useMemo(() => {
    const hiddenIds = new Set(
      userBoxes.filter((annotation) => annotation.is_hidden).map((annotation) => annotation.id),
    );
    return rasterMaskRecords
      .filter((record) => !hiddenIds.has(record.id) && record.id !== editingRasterMaskId)
      .sort((left, right) => left.zOrder - right.zOrder);
  }, [editingRasterMaskId, rasterMaskRecords, userBoxes]);
  const editingRasterMaskRecord = useMemo(
    () =>
      editingRasterMaskId
        ? (rasterMaskRecords.find((record) => record.id === editingRasterMaskId) ?? null)
        : null,
    [editingRasterMaskId, rasterMaskRecords],
  );
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const {
    config: workbenchConfig,
    setFields: onWorkbenchConfigChange,
    lockedFields,
  } = useWorkbenchConfig(projectRenderingConfig);
  const comparison = useImageComparison(
    displayedImageIdentity,
    workbenchConfig.image.cssImageFilter,
    lockedFields.includes("cssImageFilter"),
    pluginHeatmaps,
  );
  const { byTask: neighborAnnotationsByTask } = useNeighborAnnotations(
    effectiveTaskId,
    workbenchConfig.common.crossFrameOverlayK,
    selectedTrackId,
    Boolean(sceneTimelineSnapshot) &&
      workbenchConfig.common.crossFrameOverlayEnabled &&
      !isPreviewFrame,
  );
  const neighborGhostBoxes = useMemo<Annotation[]>(() => {
    if (
      !sceneTimelineSnapshot ||
      !workbenchConfig.common.crossFrameOverlayEnabled ||
      isPreviewFrame
    ) {
      return [];
    }
    const ghosts: Annotation[] = [];
    for (const [neighborTaskId, anns] of Object.entries(neighborAnnotationsByTask)) {
      if (neighborTaskId === effectiveTaskId) continue;
      for (const ann of anns) {
        if (ann.is_hidden) continue;
        ghosts.push(annotationToBox(ann));
      }
    }
    return ghosts;
  }, [
    effectiveTaskId,
    isPreviewFrame,
    neighborAnnotationsByTask,
    sceneTimelineSnapshot,
    workbenchConfig.common.crossFrameOverlayEnabled,
  ]);
  const [showMinimap, setShowMinimap] = useState(true);
  const focusSelectionEnabled = workbenchConfig.common.focusSelectionEnabled;
  const focusSelectionBehavior = useFocusSelectionBehavior();
  const handleZoomIn = useCallback(() => {
    setVp((cur) =>
      zoomViewportAroundCenter(cur, clampScale(cur.scale * 1.2, imageScaleRange), stageGeom.vpSize),
    );
  }, [imageScaleRange, setVp, stageGeom.vpSize]);
  const handleZoomOut = useCallback(() => {
    setVp((cur) =>
      zoomViewportAroundCenter(cur, clampScale(cur.scale / 1.2, imageScaleRange), stageGeom.vpSize),
    );
  }, [imageScaleRange, setVp, stageGeom.vpSize]);
  const handleZoomPreset = useCallback(
    (targetScale: number) => {
      const clamped = clampScale(targetScale, imageScaleRange);
      setVp(
        fitZoomPresetViewport(clamped, stageGeom.vpSize, {
          w: stageGeom.imgW,
          h: stageGeom.imgH,
        }),
      );
    },
    [imageScaleRange, setVp, stageGeom.imgH, stageGeom.imgW, stageGeom.vpSize],
  );
  const renderDisplayControl = useCallback(
    (
      controlId: ViewportDisplayControlId,
      { inPopover, controlId: domId }: { inPopover: boolean; controlId?: string },
    ) => {
      switch (controlId) {
        case "fillOpacity":
          return (
            <FillOpacityDisplayControl
              value={workbenchConfig.common.fillOpacity}
              onChange={(fillOpacity) => onWorkbenchConfigChange({ common: { fillOpacity } })}
              inPopover={inPopover}
              controlId={domId}
            />
          );
        case "strokeWidth":
          return (
            <StrokeWidthDisplayControl
              value={workbenchConfig.common.strokeWidth}
              onChange={(strokeWidth) => onWorkbenchConfigChange({ common: { strokeWidth } })}
              inPopover={inPopover}
              controlId={domId}
            />
          );
        case "objectColorMode":
          return <ObjectColorModeDisplayControl inPopover={inPopover} />;
        case "labelOverlay":
          return (
            <LabelOverlayDisplayControl
              common={workbenchConfig.common}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "mediaEnhance":
          return (
            <MediaEnhanceDisplayControl
              image={workbenchConfig.image}
              lockedFields={lockedFields}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "pixelSampling":
          return (
            <PixelSamplingDisplayControl
              smoothImage={workbenchConfig.image.smoothImage}
              lockedFields={lockedFields}
              inPopover={inPopover}
              controlId={domId}
              onToggle={() =>
                onWorkbenchConfigChange({
                  image: { smoothImage: !workbenchConfig.image.smoothImage },
                })
              }
            />
          );
        case "neighborOverlay":
          if (!sceneTimelineSnapshot) return null;
          return (
            <NeighborOverlayDisplayControl
              common={workbenchConfig.common}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
              controlId={domId}
            />
          );
        case "gridOverlay":
          return (
            <SnapGridDisplayControl
              enabled={workbenchConfig.image.snapToGrid}
              lockedFields={lockedFields}
              inPopover={inPopover}
              controlId={domId}
              onToggle={() =>
                onWorkbenchConfigChange({
                  image: { snapToGrid: !workbenchConfig.image.snapToGrid },
                })
              }
            />
          );
        case "focusSelection":
          return (
            <FocusSelectionDisplayControl
              enabled={workbenchConfig.common.focusSelectionEnabled}
              onSetEnabled={(enabled) =>
                onWorkbenchConfigChange({
                  common: { focusSelectionEnabled: enabled },
                })
              }
              inPopover={inPopover}
            />
          );
        case "minimap":
          return (
            <MinimapDisplayControl
              visible={showMinimap}
              inPopover={inPopover}
              controlId={domId}
              onToggle={() => setShowMinimap((prev) => !prev)}
            />
          );
        default:
          return null;
      }
    },
    [
      lockedFields,
      onWorkbenchConfigChange,
      sceneTimelineSnapshot,
      showMinimap,
      workbenchConfig.common,
      workbenchConfig.image,
    ],
  );
  const focusStateRef = useRef({
    aiBoxes,
    userBoxes,
    stageGeom,
    setVp,
    rasterMaskStatusById,
  });
  focusStateRef.current = {
    aiBoxes,
    userBoxes,
    stageGeom,
    setVp,
    rasterMaskStatusById,
  };
  const selectedRasterMaskStatus = selectedId ? rasterMaskStatusById.get(selectedId) : undefined;
  const selectedRasterMaskFocusRevision =
    selectedRasterMaskStatus?.state === "ready"
      ? selectedRasterMaskStatus.cacheKey
      : (selectedRasterMaskStatus?.state ?? null);
  useEffect(() => {
    if (!focusSelectionEnabled || !selectedId) return;
    const {
      aiBoxes: ai,
      userBoxes: users,
      stageGeom: geom,
      setVp: setViewport,
      rasterMaskStatusById,
    } = focusStateRef.current;
    const { imgW, imgH, vpSize } = geom;
    if (!imgW || !imgH || !vpSize.w || !vpSize.h) return;
    const box = ai.find((b) => b.id === selectedId) ?? users.find((b) => b.id === selectedId);
    if (!box) return;
    const maskStatus = rasterMaskStatusById.get(box.id);
    if (box.geometry?.type === "raster_mask" && maskStatus?.state !== "ready") return;
    const bounds = maskStatus?.state === "ready" ? maskStatus.bounds : box;
    const cx = (bounds.x + bounds.w / 2) * imgW;
    const cy = (bounds.y + bounds.h / 2) * imgH;
    const objMaxDimPx = Math.max(bounds.w * imgW, bounds.h * imgH, 1);
    setViewport((cur) => {
      let scale = cur.scale;
      if (focusSelectionBehavior === "zoom" && objMaxDimPx * scale < 48) {
        scale = clampScale(140 / objMaxDimPx);
      }
      const margin = 48;
      const screenCx = cx * scale + cur.tx;
      const screenCy = cy * scale + cur.ty;
      const outOfView =
        screenCx < margin ||
        screenCx > vpSize.w - margin ||
        screenCy < margin ||
        screenCy > vpSize.h - margin;
      if (focusSelectionBehavior !== "center" && !outOfView && scale === cur.scale) return cur;
      return { scale, tx: vpSize.w / 2 - cx * scale, ty: vpSize.h / 2 - cy * scale };
    });
  }, [focusSelectionBehavior, focusSelectionEnabled, selectedId, selectedRasterMaskFocusRevision]);

  return (
    <div ref={stageRootRef} className="flex size-full min-h-0 flex-col">
      <ViewportDisplayHeader
        surface="image"
        userId={userId}
        renderControl={renderDisplayControl}
        leadingSlot={
          reviewDiffMode !== undefined && onSetReviewDiffMode ? (
            <ReviewDiffModeControl diffMode={reviewDiffMode} onSetDiffMode={onSetReviewDiffMode} />
          ) : undefined
        }
        contextSlot={
          sceneTimelineSnapshot ? (
            <TrackContextBar
              inline
              testId="image-scene-track-context-bar"
              ariaLabel="当前图片场景轨迹"
              frameLabel={`场景帧 F${sceneTimelineSnapshot.currentFrame}/${sceneTimelineSnapshot.frameCount}`}
              frameTestId="image-scene-track-context-frame"
              frameBadge={playbackActive ? { label: "回放只读", tone: "amber" } : null}
              track={
                selectedBoxForDock
                  ? {
                      numberLabel:
                        selectedTrackId && sceneTrackNumbers.has(selectedTrackId)
                          ? `#${sceneTrackNumbers.get(selectedTrackId)}`
                          : null,
                      className: selectedBoxForDock.cls,
                      shortId: selectedTrackId ? shortTrackId(selectedTrackId) : null,
                      color: selectedTrackId
                        ? getTrackColor(selectedTrackId, selectedBoxForDock.cls)
                        : classColor(selectedBoxForDock.cls),
                      stateLabel:
                        selectedTrackId && selectedBoxForDock.temporal_role === "keyframe"
                          ? "关键帧"
                          : selectedTrackId && selectedBoxForDock.temporal_role === "derived"
                            ? "派生"
                            : selectedTrackId
                              ? "跨帧轨迹"
                              : "单帧",
                      stateTone:
                        selectedTrackId && selectedBoxForDock.temporal_role === "keyframe"
                          ? "emerald"
                          : selectedTrackId
                            ? "info"
                            : "muted",
                      occluded: Boolean(selectedBoxForDock.occluded),
                      locked: Boolean(selectedBoxForDock.is_locked),
                      hidden: Boolean(selectedBoxForDock.is_hidden),
                      readOnly: effectiveReadOnly,
                    }
                  : activeStickyTrack
                    ? {
                        numberLabel:
                          activeStickyTrack.trackNumber != null
                            ? `#${activeStickyTrack.trackNumber}`
                            : sceneTrackNumbers.has(activeStickyTrack.trackId)
                              ? `#${sceneTrackNumbers.get(activeStickyTrack.trackId)}`
                              : null,
                        className: activeStickyTrack.className,
                        shortId: shortTrackId(activeStickyTrack.trackId),
                        color: getTrackColor(
                          activeStickyTrack.trackId,
                          activeStickyTrack.className,
                        ),
                        stateLabel: "粘轨迹",
                        stateTone: "info",
                        readOnly: effectiveReadOnly,
                      }
                    : null
              }
              emptySummary={
                sceneTimelineSnapshot.tracks.length > 0
                  ? `选择标注查看跨帧状态（共 ${sceneTimelineSnapshot.tracks.length} 条轨迹）`
                  : "选择标注查看跨帧状态"
              }
              previousTarget={
                selectedBoxForDock && selectedTrackId
                  ? {
                      label: "上一轨迹帧",
                      frame: selectedTrackJumps.previousFrame,
                      onJump: (frame) => sceneTimelineSnapshot.seekToFrame(frame, selectedTrackId),
                    }
                  : null
              }
              nextTarget={
                selectedBoxForDock && selectedTrackId
                  ? {
                      label: "下一轨迹帧",
                      frame: selectedTrackJumps.nextFrame,
                      onJump: (frame) => sceneTimelineSnapshot.seekToFrame(frame, selectedTrackId),
                    }
                  : null
              }
              actions={
                !selectedBoxForDock && activeStickyTrack && onDetachStickyTrack
                  ? [
                      {
                        id: "detach-sticky",
                        label: "脱离轨迹",
                        shortcut: "Esc",
                        onClick: onDetachStickyTrack,
                      },
                    ]
                  : imageTrackContextActions
              }
            />
          ) : undefined
        }
        trailingSlot={
          <ViewportZoomControl
            scale={vp.scale}
            onZoomOut={handleZoomOut}
            onZoomIn={handleZoomIn}
            onFit={() => setFitTick((n) => n + 1)}
            onZoomPreset={handleZoomPreset}
          />
        }
      />
      <div className="relative flex min-h-0 flex-1 flex-col">
        <ImageStage
          continuousCreation={continuousCreation}
          bboxCreationMode={bboxCreationMode}
          resourceCoordinator={resourceCoordinator}
          maskCompareStore={maskCompareStore}
          rasterMaskRecords={displayedRasterMaskRecords}
          predictionRasterMaskRecords={predictionRasterMaskRecords}
          tiledMaskOverviewRecord={editingRasterMaskRecord}
          rasterMaskStatusById={rasterMaskStatusById}
          onRetryRasterMask={onRetryRasterMask}
          maskReadOnly={maskReadOnly || !!maskEditor?.tiledReadOnly || effectiveReadOnly}
          readOnly={effectiveReadOnly}
          fileUrl={effectiveFileUrl}
          imageSource={previewImageSource}
          onImageLoadedIdentityChange={setLoadedImageIdentity}
          onRetryImagePyramid={onRetryImagePyramid}
          mediaKey={effectiveMediaKey}
          blurhash={isPreviewFrame ? (previewTaskQuery.data?.blurhash ?? null) : blurhash}
          imageWidth={effectiveImageWidth}
          imageHeight={effectiveImageHeight}
          tool={tool}
          activeClass={activeClass}
          selectedId={isPreviewFrame ? (playbackDisplayTarget?.annotationId ?? null) : selectedId}
          selectedIds={isPreviewFrame ? [] : selectedIds}
          fadedAiIds={fadedAiIds}
          nudgeMap={nudgeMap}
          pendingGeomMap={pendingGeomMap}
          userBoxes={effectiveUserBoxes}
          neighborGhostBoxes={neighborGhostBoxes}
          aiBoxes={effectiveAiBoxes}
          spacePan={spacePan}
          onSpacePanDragStart={onSpacePanDragStart}
          vp={vp}
          setVp={setVp}
          fitTick={fitTick}
          pendingDrawing={pendingDrawing}
          onSelectBox={onSelectBox}
          onAcceptPrediction={onAcceptPrediction}
          onRejectPrediction={onRejectPrediction}
          onDeleteUserBox={onDeleteUserBox}
          secondaryBarHidden={secondaryBarHidden}
          onToggleSecondaryBar={onToggleSecondaryBar}
          canCrossFramePropagate={Boolean(sceneTimelineSnapshot)}
          onCrossFramePropagate={onCrossFramePropagate}
          onOpenTrackWorkbench={onOpenTrackWorkbench}
          onCommitDrawing={onCommitDrawing}
          onPatchShapeFlag={onPatchShapeFlag}
          clipboardActions={clipboardActions}
          onCommitRotatedBbox={onCommitRotatedBbox}
          onCommitRotateBbox={onCommitRotateBbox}
          onSamPrompt={onSamPrompt}
          pluginCandidates={pluginCandidates}
          mediaEnhance={comparison.mediaEnhance}
          pluginHeatmaps={comparison.heatmaps}
          showHeatmaps={comparison.showHeatmaps}
          samCandidates={samCandidates}
          samMaskRecords={samMaskRecords}
          onSelectSamMaskCandidate={onSelectSamMaskCandidate}
          samActiveIdx={samActiveIdx}
          samSessionPoints={samSessionPoints}
          samSessionScribbles={samSessionScribbles}
          samSessionExemplars={samSessionExemplars}
          samSubTool={samSubTool}
          samPolarity={samPolarity}
          onCommitMove={onCommitMove}
          onCommitResize={onCommitResize}
          onCommitPolygonGeometry={onCommitPolygonGeometry}
          onCommitKeypointGeometry={onCommitKeypointGeometry}
          onCursorMove={onCursorMove}
          onChangeUserBoxClass={onChangeUserBoxClass}
          onJoinSelected={onJoinSelected}
          onCropSelected={onCropSelected}
          onCommitPolygonSlice={onCommitPolygonSlice}
          onStageGeometry={onStageGeometry}
          polygonDraft={polygonDraft}
          keypointDraft={keypointDraft}
          keypointSchema={keypointSchema}
          canvasShapes={canvasShapes}
          canvasEditable={canvasEditable}
          canvasStroke={canvasStroke}
          onCanvasStrokeCommit={onCanvasStrokeCommit}
          historicalShapes={historicalShapes}
          maskEditor={maskEditor}
          onRefineSamCandidate={onRefineSamCandidate}
          projectRenderingConfig={projectRenderingConfig}
          issuePixelFeedbacks={issuePixelFeedbacks}
          highlightIssueId={highlightIssueId}
          onIssuePinClick={onIssuePinClick}
          issuePinDropArmed={issuePinDropArmed}
          onIssuePinDrop={onIssuePinDrop}
          annotationCommentCounts={annotationCommentCounts}
          onOpenAnnotationComments={onOpenAnnotationComments}
          overlay={
            <>
              {canvasEditable && (
                <CanvasToolbar
                  stroke={canvasStroke}
                  onSetStroke={onSetCanvasStroke}
                  shapeCount={canvasShapeCount}
                  onUndo={onUndoCanvasShape}
                  onClear={onClearCanvasShapes}
                  onCancel={onCancelCanvasDraft}
                  onDone={onDoneCanvasDraft}
                />
              )}
              {showMinimap && stageGeom.imgW > 0 && stageGeom.vpSize.w > 0 && (
                <Minimap
                  imgW={stageGeom.imgW}
                  imgH={stageGeom.imgH}
                  vpSize={stageGeom.vpSize}
                  vp={vp}
                  setVp={setVp}
                  thumbnailUrl={workbenchImagePreviewUrl(imageSource ?? null) ?? thumbnailUrl}
                  fileUrl={
                    imageSource?.kind === "single" ? imageSource.url : imageSource ? null : fileUrl
                  }
                  bottom={comparison.control && stageGeom.vpSize.w < 512 ? 52 : 12}
                />
              )}
              {overlays}
            </>
          }
        />
        {comparison.control && (
          <div className="absolute bottom-3 left-1/2 z-local-overlay flex w-max max-w-full -translate-x-1/2">
            {comparison.control}
          </div>
        )}
      </div>
      <ImagePlaybackDock
        stageRootRef={stageRootRef}
        taskId={effectiveTaskId}
        trackId={playbackActive ? (playbackTrackId ?? selectedTrackId) : selectedTrackId}
        selectedTrackLabel={selectedTrackLabel}
        frameState={playbackFrameState}
        playbackActive={playbackActive && committingTarget === null}
        committingTarget={committingTarget}
        onPlaybackActiveChange={handlePlaybackActiveChange}
        onDisplayPlaybackFrame={handleDisplayPlaybackFrame}
        playbackBlockedReason={playbackBlockedReason}
        onNavigateFrame={handleTimelineNavigate}
        onSelectTrack={handleSelectTimelineTrack}
        onRetryFrame={onRetryImagePyramid ? () => void onRetryImagePyramid() : undefined}
        mediaAdapter={mediaAdapter}
        dockPreference={playbackDock}
        onDockPreferenceChange={onPlaybackDockChange}
        onSceneContextChange={onSceneContextChange}
        onSceneTimelineSnapshotChange={handleSceneTimelineSnapshotChange}
        onPlaybackToggleChange={onPlaybackToggleChange}
        playObjectLoop={playObjectLoop}
        onPlayObjectLoopChange={setPlayObjectLoop}
        onPlaybackTrackChange={setPlaybackTrackId}
        onOpenTrackWorkbench={onOpenTrackWorkbench}
      />
    </div>
  );
}
