import type { ProposalCandidateItemV1 } from "@/api/pluginUi";
import { PluginProposalOverlay } from "./PluginProposalOverlay";
import { CopyableError } from "@/components/ui/CopyableError";
import { Button } from "@/components/ui/Button";
import { useTheme } from "@/hooks/useTheme";
import type { TrackerReviewProjection } from "@/hooks/videoTrackerReviewScope";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useWorkbenchFocusLoss } from "../state/useWorkbenchFocusLoss";
import { isWorkbenchInteractionBlocked } from "../state/workbenchInteractionGuards";
import { markWorkbenchPrimaryAssetReady } from "../state/workbenchReadySignal";
import { isMaskHotkeyBlocked } from "../state/hotkeys";
import type {
  CSSProperties,
  ReactNode,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  Dispatch,
  SetStateAction,
} from "react";
import { Stage, Layer, Line, Circle, Group, Image as KonvaImage, Rect } from "react-konva";
import type Konva from "konva";
import { Icon } from "@/components/ui/Icon";
import { ContextMenu } from "@/components/ui/ContextMenu";
import type { DropdownItem } from "@/components/ui/DropdownMenu";
import type {
  AnnotationResponse,
  TaskVideoFrameTimetableResponse,
  TaskVideoManifestResponse,
  VideoBboxGeometry,
  VideoPolygonGeometry,
  VideoPolylineGeometry,
  VideoRotatedBboxGeometry,
  VideoKeypointGeometry,
  Keypoint,
  KeypointSchema,
  VideoSamplingConfig,
  VideoTrackGeometry,
  VideoTrackMaskGeometry,
  VideoTrackPolygonGeometry,
  VideoTrackPolylineGeometry,
} from "@/types";
import type { WorkbenchCommonPreferences, WorkbenchImagePreferences } from "@/api/auth";
import type { AnnotationFeedback } from "@/api/feedbacks";
import { useElementSize, useViewportTransform } from "../state/useViewportTransform";
import type { Viewport } from "../state/useViewportTransform";
import { useVideoIssueView } from "./useVideoIssueView";
import { useVideoTimelineWindow } from "./useVideoTimelineWindow";
import { captureVideoIssueViewport } from "./videoIssueViewport";
import { MIN_VISIBLE_SPAN } from "./timelineCoords";
import type { VideoTimelineWindowControls } from "./videoStageControls";
import type { PendingDrawing, VideoTool } from "../state/useWorkbenchState";
import type { DiffMode } from "../modes/types";
import { ViewportDisplayHeader, ViewportZoomControl } from "../shell/ViewportDisplayHeader";
import type { ViewportDisplayControlId } from "../shell/viewportDisplayRegistry";
import {
  FillOpacityDisplayControl,
  FocusSelectionDisplayControl,
  LabelOverlayDisplayControl,
  MediaEnhanceDisplayControl,
  MinimapDisplayControl,
  ObjectColorModeDisplayControl,
  PixelSamplingDisplayControl,
  ReviewDiffModeControl,
  StrokeWidthDisplayControl,
  VideoTrajectoryDisplayControl,
} from "../shell/workbenchDisplayControls";
import {
  fitZoomPresetViewport,
  stepFillOpacity,
  zoomViewportAroundCenter,
} from "../shell/workbenchDisplayControls.helpers";
import type { LockableField, WorkbenchConfigPatch } from "../state/useWorkbenchConfig";
import {
  resolveObjectColorForCanvas,
  useFocusSelectionBehavior,
  useObjectColorMode,
} from "../state/objectColorModeStore";
import {
  needsPixelEnhancementPass,
  resolveMediaEnhanceFullParams,
  useMediaEnhanceAdvanced,
} from "./shared/mediaImageEnhancer";
import { Minimap } from "./Minimap";
import { LazyVideoGpuUnderlay } from "../engine-gpu/LazyVideoGpuUnderlay";
import type {
  VideoGpuMaskOverlayInput,
  VideoGpuPresentation,
  VideoGpuVectorOverlayInput,
} from "../engine-gpu/VideoGpuUnderlay";
import {
  useUnifiedWebGpuExperiment,
  type GpuStagePickController,
} from "../engine-gpu/unifiedGpuExperiment";
import { useImageGpuHover } from "./image/useImageGpuHover";
import { VideoKonvaMediaLayer, pickMediaImageSource } from "./VideoKonvaMediaLayer";
import { VideoKonvaTracksLayer } from "./VideoKonvaTracksLayer";
import { VideoKonvaMaskLayer } from "./VideoKonvaMaskLayer";
import { MaskOverlayLayer } from "./overlays/MaskOverlayLayer";
import { MaskCompareTileLayer, useMaskCompareViewportTiles } from "./overlays/MaskCompareTileLayer";
import {
  maskCompareCompanionVisible,
  type MaskCompareTileStore,
} from "./shared/maskCompareTileStore";
import type { UseMaskEditorReturn } from "../state/useMaskEditor";
import { MaskBuffer } from "./shared/geometry/maskBuffer";
import { canEditMask } from "../state/canEditMask";
import { VideoKonvaOverlayLayer } from "./VideoKonvaOverlayLayer";
import { VideoKonvaIssueLayer } from "./VideoKonvaIssueLayer";
import {
  VideoKonvaInteractionLayer,
  type VideoHandleBox,
  type VideoPreviewBox,
  type VideoHandleObb,
  type VideoPreviewObb,
  type VideoHandleKeypoints,
  type VideoPolyEditPreview,
} from "./VideoKonvaInteractionLayer";
import type { PlaybackDockPreference } from "@/api/auth";
import {
  DEFAULT_PLAYBACK_DOCK_LAYOUT,
  PlaybackDock,
  usePlaybackDockConstraints,
} from "../playback/PlaybackDock";
import {
  OVERVIEW_ONLY,
  type PlaybackDockLayout,
  type TimelineTabs,
} from "../playback/playbackDockModel";
import {
  useVideoPlaybackDockModel,
  type VideoDockPlaybackRate,
} from "../playback/useVideoPlaybackDockModel";
import type {
  VideoLargeFrameStep,
  VideoSegmentTimelineRange,
  VideoTimelineChapter,
  VideoTimelineChapterControls,
} from "./videoTimelineTypes";
import { VideoQcWarnings } from "./VideoQcWarnings";
import {
  useVideoKonvaInteraction,
  isSamProbeTool,
  resolveVideoPointerHit,
} from "./videoKonvaInteraction";
import { videoIntrinsicSize, clientToVideoNorm, videoNormToClient } from "./videoKonvaCoordinates";
import { deriveVideoFrameViews, visibleInReviewMode, type VideoLabelView } from "./videoFrameViews";
import { useVideoReferenceConfig } from "./videoReferencePredict";
import { classColor, colorToHex, cssVarToHex, getTrackColor, hexToRgb, hexToRgba } from "./colors";
import { useVideoPolygonDraft } from "./useVideoPolygonDraft";
import { CLOSE_DISTANCE } from "./tools/PolygonTool";
import {
  deriveTrackNumber,
  isAnyVideoSingleFrame,
  isAnyVideoTrack,
  isVideoBbox,
  isVideoMask,
  isVideoPolygon,
  isVideoPolygonTrack,
  isVideoPolyline,
  isVideoPolylineTrack,
  isVideoTrack,
  normalizeGeom,
  resolveTrackAtFrame,
  resolveVideoMaskTrackAtFrame,
  resolveVideoPolygonTrackAtFrame,
  resolveVideoPolylineTrackAtFrame,
  shapeIou,
  shortTrackId,
  sortedKeyframes,
  upsertKeyframe,
  upsertPointsKeyframe,
} from "./videoStageGeometry";
import {
  buildSelectedTrackTimeline,
  nextVisibleKeyframeFrame,
  visibleKeyframesForTimeline,
} from "./videoTrackTimeline";
import { deriveVideoTrackContext } from "./videoTrackContext";
import { removeOutsideFrame } from "./videoTrackOutside";
import {
  useVideoMaskFrames,
  type VideoMaskCandidate,
  type VideoMaskRenderRecord,
} from "./videoMaskFrames";
import { useVideoTrackActions } from "./useVideoTrackActions";
import { buildVideoContextMenuItems } from "./videoContextMenuItems";
import type { VideoMaskKeyframeActionHandlers } from "./videoMaskKeyframeActions";
import { openCanvasMenuFromKey, useCanvasContextMenu } from "./useCanvasContextMenu";
import type {
  VideoManagedTrackAnnotation,
  VideoTrackCompositionOptions,
  VideoTrackConversionOptions,
  VideoSamPrompt,
} from "./videoStageTypes";
import {
  buildTrackLabelText,
  DEFAULT_ANNOTATION_VISUAL,
  shouldShowLabel,
  type AnnotationVisualConfig,
} from "./annotationVisual";
import { clampScale } from "./shared/viewport/zoom";
import { fitNormalizedRegion } from "./shared/viewport/region";
import { useVideoPlaybackController } from "./useVideoPlaybackController";
import type { VideoLoopRegion } from "./videoNavigationState";
import { collectPredictedFrames, resolveAiBoxAtFrame } from "./aiBoxFrames";
import {
  collectFrameCategories,
  nextInCategory,
  nextCategory,
  type FrameObjectRef,
} from "./frameObjectCycle";
import type { VideoDrawingDraft, VideoStageControls } from "./videoStageControls";
import { VideoKonvaAiLayer } from "./VideoKonvaAiLayer";
import { VideoSamCandidateOverlay, type VideoSamCandidateShape } from "./VideoSamCandidateOverlay";
import { SelectionOverlay } from "./SelectionOverlay";
import { keypointColorByIndex } from "./ImageStageShapes";
import { pickTopRasterMaskAt, type RasterMaskRenderRecord } from "./shared/rasterMaskRender";
import {
  VideoTrackContextBanners,
  VideoTrackContextBar,
  type VideoTrackContextBarProps,
} from "./VideoTrackContextBar";
import { VideoStageCommentBadges } from "./VideoStageCommentBadges";
import type { AiBox } from "../state/transforms";
import { WORKBENCH_CROSSHAIR_CURSOR, WORKBENCH_SELECT_CURSOR } from "./workbenchToolCursor";
import styles from "./VideoKonvaStage.module.css";

const SAM_PROBE_STROKE = "#a855f7";
const EMPTY_SAM_CANDIDATES: VideoSamCandidateShape[] = [];
const EMPTY_SAM_MASK_RECORDS: RasterMaskRenderRecord<"interactive">[] = [];
const EMPTY_SESSION_POINTS: { pt: [number, number]; polarity: 1 | 0; obj?: number }[] = [];
const EMPTY_SESSION_BOXES: { bbox: [number, number, number, number]; obj?: number }[] = [];
const EMPTY_ANNOTATIONS: AnnotationResponse[] = [];
const EMPTY_VIDEO_LABELS: VideoLabelView[] = [];
const EMPTY_MASK_RECORDS: VideoMaskRenderRecord[] = [];
const EMPTY_ENTRIES: never[] = [];
const EMPTY_AI_BOXES: AiBox[] = [];
const EMPTY_LOCKED = new Set<string>();
const EMPTY_SELECTED_IDS: string[] = [];
const EMPTY_MASK_CANDIDATES: VideoMaskCandidate[] = [];
const MASK_OPERATION_PREVIEW_COLOR = [245, 158, 11] as const;
const MASK_INSTANCE_PREVIEW_COLOR = [14, 165, 233] as const;

interface VideoKonvaStageProps {
  overlays?: ReactNode;
  maskCompareStore?: MaskCompareTileStore | null;
  manifest: TaskVideoManifestResponse | undefined;
  frameTimetable?: TaskVideoFrameTimetableResponse;
  isLoading?: boolean;
  error?: unknown;
  onVideoNode?: (node: HTMLVideoElement | null) => void;
  sourceStatus?: "idle" | "preparing" | "ready" | "refreshing" | "error";
  sourceContentKey?: string | null;
  sourceError?: string | null;
  onSourceRetry?: () => void;
  onSourceRecover?: () => void;
  onSourcePrimed?: () => void;
  onPlaybackActiveChange?: (active: boolean) => void;
  onPauseIntent?: () => void;
  isSourceReady?: () => boolean;
  frameIndex?: number;
  autoFitOnResize?: boolean;
  focusSelectionEnabled?: boolean;
  trackContinueAutoAdvance?: boolean;
  performanceTier?: WorkbenchCommonPreferences["performanceTier"];
  onFrameIndexChange?: (frameIndex: number) => void;
  annotations?: AnnotationResponse[];
  annotationWritesPending?: boolean;
  aiBoxes?: AiBox[];
  selectedId?: string | null;
  hiddenTrackIds?: Set<string>;
  reviewDisplayMode?: DiffMode;
  onSetReviewDiffMode?: (mode: DiffMode) => void;
  trackColorOverrides?: Record<string, string>;
  activeClass?: string;
  keypointSchema?: KeypointSchema | null;
  pendingDrawing?: PendingDrawing;
  issuePixelFeedbacks?: AnnotationFeedback[];
  issueHighlightId?: string | null;
  annotationCommentCounts?: Record<string, number>;
  onOpenAnnotationComments?: (annotationId: string) => void;
  onIssuePinClick?: (id: string) => void;
  issuePinDropArmed?: boolean;
  issueNavigationPending?: boolean;
  onIssuePinDrop?: (x: number, y: number, frame?: number) => void;
  onSeekIssueFrame?: (frame: number) => void;
  visual?: AnnotationVisualConfig;
  videoTool?: VideoTool;
  isVideoToolEnabled?: (t: VideoTool) => boolean;
  spacePan?: boolean;
  onSpacePanDragStart?: () => void;
  readOnly?: boolean;
  lockedTrackIds?: Set<string>;
  selectedIds?: string[];
  onSelect?: (id: string | null, opts?: { shift?: boolean; source?: "task-reset" }) => void;
  onCursorMove?: (pt: { x: number; y: number } | null) => void;
  onCreate?: (frameIndex: number, geom: { x: number; y: number; w: number; h: number }) => void;
  onCreatePointsTrack?: (
    type: "video_track_polygon" | "video_track_polyline",
    frameIndex: number,
    points: [number, number][],
  ) => void;
  onCreatePoints?: (
    type: "video_polygon" | "video_polyline",
    frameIndex: number,
    points: [number, number][],
  ) => void;
  onCreateKeypoints?: (frameIndex: number, points: Keypoint[]) => void;
  onPendingDraw?: (
    kind: "video_bbox" | "video_track_bbox" | "video_rotated_bbox",
    frameIndex: number,
    geom: { x: number; y: number; w: number; h: number },
    anchor: { left: number; top: number },
  ) => void;
  onUpdate?: (
    annotation: AnnotationResponse,
    geometry:
      | VideoBboxGeometry
      | VideoTrackGeometry
      | VideoTrackMaskGeometry
      | VideoPolygonGeometry
      | VideoPolylineGeometry
      | VideoRotatedBboxGeometry
      | VideoKeypointGeometry
      | VideoTrackPolygonGeometry
      | VideoTrackPolylineGeometry,
  ) => void;
  onSamPrompt?: (prompt: VideoSamPrompt) => void;
  pluginCandidates?: readonly ProposalCandidateItemV1[];
  samCandidates?: VideoSamCandidateShape[];
  samMaskRecords?: readonly RasterMaskRenderRecord<"interactive">[];
  onSelectSamMaskCandidate?: (candidateId: string) => void;
  samActiveIdx?: number;
  samSessionPoints?: { pt: [number, number]; polarity: 1 | 0; obj?: number }[];
  samSessionBoxes?: { bbox: [number, number, number, number]; obj?: number }[];
  maskCandidates?: VideoMaskCandidate[];
  maskEditor?: UseMaskEditorReturn;
  onMaskCommit?: () => void;
  onMaskCancel?: () => void;
  samPolarity?: "positive" | "negative";
  onChangeUserBoxClass?: (id: string) => void;
  onComposeTracks?: (options: VideoTrackCompositionOptions) => void;
  onConvertToBboxes?: (
    annotation: AnnotationResponse,
    options: VideoTrackConversionOptions,
  ) => void;
  onDelete?: (annotation: AnnotationResponse) => void;
  onAcceptPrediction?: (b: AiBox) => void;
  onRejectPrediction?: (b: AiBox) => void;
  onPropagateTrack?: (annotation: VideoManagedTrackAnnotation) => void;
  onOpenTrackWorkbench?: () => void;
  onToggleHiddenTrack?: (trackId: string) => void;
  onToggleLockedTrack?: (trackId: string) => void;
  maskKeyframeActions?: VideoMaskKeyframeActionHandlers;
  chapters?: VideoTimelineChapter[];
  timelineChapterControls?: VideoTimelineChapterControls;
  propagateRange?: VideoLoopRegion | null;
  trackerReview?: TrackerReviewProjection | null;
  reviewReference?: VideoTrackContextBarProps["reviewReference"];
  onSeekReviewFrame?: (frame: number) => void;
  segmentRange?: VideoSegmentTimelineRange | null;
  videoSampling?: VideoSamplingConfig | null;
  defaultPlaybackRate?: number;
  largeFrameStep?: VideoLargeFrameStep;
  playbackDock?: PlaybackDockPreference;
  onPlaybackDockChange?: (next: PlaybackDockPreference) => void;
  userId?: string | null;
  workbenchCommon?: WorkbenchCommonPreferences;
  workbenchImage?: WorkbenchImagePreferences;
  lockedFields?: readonly LockableField[];
  onWorkbenchConfigChange?: (patch: WorkbenchConfigPatch) => void;
}

const CONTEXT_MENU_DRAG_THRESHOLD_PX = 5;

export const VideoKonvaStage = forwardRef<VideoStageControls, VideoKonvaStageProps>(
  function VideoKonvaStage(
    {
      maskCompareStore,
      overlays,
      manifest,
      frameTimetable,
      isLoading = false,
      error,
      onVideoNode,
      sourceStatus,
      sourceContentKey,
      sourceError,
      onSourceRetry,
      onSourceRecover,
      onSourcePrimed,
      onPlaybackActiveChange,
      onPauseIntent,
      isSourceReady,
      frameIndex: controlledFrameIndex,
      autoFitOnResize = true,
      focusSelectionEnabled = false,
      trackContinueAutoAdvance = false,
      performanceTier = "standard",
      onFrameIndexChange,
      annotations = EMPTY_ANNOTATIONS,
      annotationWritesPending,
      aiBoxes = EMPTY_AI_BOXES,
      selectedId = null,
      hiddenTrackIds,
      reviewDisplayMode,
      onSetReviewDiffMode,
      trackColorOverrides,
      activeClass = "",
      keypointSchema = null,
      pendingDrawing = null,
      issuePixelFeedbacks,
      issueHighlightId,
      annotationCommentCounts,
      onOpenAnnotationComments,
      onIssuePinClick,
      issuePinDropArmed,
      issueNavigationPending,
      onIssuePinDrop,
      onSeekIssueFrame,
      visual = DEFAULT_ANNOTATION_VISUAL,
      videoTool = "select",
      isVideoToolEnabled,
      spacePan = false,
      onSpacePanDragStart,
      readOnly = false,
      lockedTrackIds = EMPTY_LOCKED,
      selectedIds = EMPTY_SELECTED_IDS,
      onSelect,
      onCursorMove,
      onCreate,
      onCreatePointsTrack,
      onCreatePoints,
      onCreateKeypoints,
      onPendingDraw,
      onUpdate,
      onSamPrompt,
      pluginCandidates,
      samCandidates = EMPTY_SAM_CANDIDATES,
      samMaskRecords = EMPTY_SAM_MASK_RECORDS,
      onSelectSamMaskCandidate,
      samActiveIdx = 0,
      samSessionPoints = EMPTY_SESSION_POINTS,
      samSessionBoxes = EMPTY_SESSION_BOXES,
      maskCandidates = EMPTY_MASK_CANDIDATES,
      maskEditor,
      onMaskCommit,
      onMaskCancel,
      samPolarity,
      onChangeUserBoxClass,
      onComposeTracks,
      onConvertToBboxes,
      onDelete,
      onAcceptPrediction,
      onRejectPrediction,
      onPropagateTrack,
      onOpenTrackWorkbench,
      onToggleHiddenTrack,
      onToggleLockedTrack,
      maskKeyframeActions,
      chapters = [],
      propagateRange = null,
      trackerReview,
      reviewReference,
      onSeekReviewFrame,
      segmentRange = null,
      videoSampling = null,
      defaultPlaybackRate,
      largeFrameStep = 10,
      playbackDock,
      onPlaybackDockChange,
      userId,
      workbenchCommon,
      workbenchImage,
      lockedFields = [],
      onWorkbenchConfigChange,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const stageRef = useRef<Konva.Stage>(null);
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
    const setVideoNode = useCallback(
      (node: HTMLVideoElement | null) => {
        videoRef.current = node;
        setVideoEl(node);
        onVideoNode?.(node);
      },
      [onVideoNode],
    );

    const videoStageRootRef = useRef<HTMLDivElement>(null);
    const [sessionPlaybackRate, setSessionPlaybackRate] = useState<VideoDockPlaybackRate>(() =>
      defaultPlaybackRate === 0.25 ||
      defaultPlaybackRate === 0.5 ||
      defaultPlaybackRate === 1 ||
      defaultPlaybackRate === 2 ||
      defaultPlaybackRate === 4
        ? defaultPlaybackRate
        : 1,
    );
    useEffect(() => {
      if (
        defaultPlaybackRate === 0.25 ||
        defaultPlaybackRate === 0.5 ||
        defaultPlaybackRate === 1 ||
        defaultPlaybackRate === 2 ||
        defaultPlaybackRate === 4
      ) {
        setSessionPlaybackRate(defaultPlaybackRate);
      }
    }, [defaultPlaybackRate]);
    const [localDockLayout, setLocalDockLayout] = useState<PlaybackDockLayout>(
      playbackDock ?? DEFAULT_PLAYBACK_DOCK_LAYOUT,
    );
    const dockLayout = playbackDock ?? localDockLayout;
    const handleDockLayoutChange = useCallback(
      (next: PlaybackDockLayout) => {
        setLocalDockLayout(next);
        onPlaybackDockChange?.({ expanded: next.expanded, height: Math.round(next.height) });
      },
      [onPlaybackDockChange],
    );
    const [dockTabs, setDockTabs] = useState<TimelineTabs>(OVERVIEW_ONLY);
    const { maxTimelineHeight, constrainedReason } = usePlaybackDockConstraints(videoStageRootRef);

    const { ref: setContainerNode, size: viewportSize } = useElementSize(containerRef);
    const { vp, vpRef, setVp: setViewport, fit, zoomAt: zoomViewportAt } = useViewportTransform();
    const sourceKey = JSON.stringify([manifest?.task_id ?? null, manifest?.video_url ?? null]);
    const logicalSourceKey = sourceContentKey ?? sourceKey;
    const gpuSinkScopeKey = useId();
    const gpuSourceIdentity = useMemo(
      () => JSON.stringify([sourceKey, logicalSourceKey, manifest?.metadata_generation_id]),
      [sourceKey, logicalSourceKey, manifest?.metadata_generation_id],
    );
    const sourceOwnerRef = useRef({ key: sourceKey, epoch: 0 });
    if (sourceOwnerRef.current.key !== sourceKey) {
      sourceOwnerRef.current = { key: sourceKey, epoch: sourceOwnerRef.current.epoch + 1 };
    }
    const sourceEpoch = sourceOwnerRef.current.epoch;
    const cancelIssueRestoreRef = useRef<() => void>(() => {});
    const interruptListenersRef = useRef(new Set<() => void>());
    const interruptMountedRef = useRef(false);
    useLayoutEffect(() => {
      interruptMountedRef.current = true;
      const listeners = interruptListenersRef.current;
      return () => {
        interruptMountedRef.current = false;
        listeners.clear();
      };
    }, []);
    const interruptIssueNavigation = useCallback(() => {
      cancelIssueRestoreRef.current();
      for (const listener of [...interruptListenersRef.current]) listener();
    }, []);
    const subscribeIssueNavigationInterrupt = useCallback(
      (listener: () => void) => {
        if (!interruptMountedRef.current || sourceOwnerRef.current.epoch !== sourceEpoch)
          return () => {};
        interruptListenersRef.current.add(listener);
        return () => {
          interruptListenersRef.current.delete(listener);
        };
      },
      [sourceEpoch],
    );
    const timelineWindowControlsRef = useRef<VideoTimelineWindowControls | null>(null);
    const runViewCommand = useCallback(
      (command: () => void) => {
        if (sourceOwnerRef.current.epoch !== sourceEpoch) return;
        interruptIssueNavigation();
        command();
      },
      [interruptIssueNavigation, sourceEpoch],
    );
    const setVp: Dispatch<SetStateAction<Viewport>> = useCallback(
      (next) => runViewCommand(() => setViewport(next)),
      [runViewCommand, setViewport],
    );
    const zoomAt = useCallback(
      (x: number, y: number, scale: number) => runViewCommand(() => zoomViewportAt(x, y, scale)),
      [runViewCommand, zoomViewportAt],
    );

    const [panning, setPanning] = useState(false);
    const panRef = useRef<{ x: number; y: number } | null>(null);
    const maskStrokeRef = useRef<{ lastX: number; lastY: number } | null>(null);
    const maskLassoRef = useRef<[number, number][] | null>(null);
    const [maskLassoPoints, setMaskLassoPoints] = useState<[number, number][]>([]);
    const [maskCursor, setMaskCursor] = useState<{ x: number; y: number } | null>(null);
    const maskCreationOwnerRef = useRef<{ tool: VideoTool; frameIndex: number } | null>(null);
    const maskToolActive = videoTool === "mask" || videoTool === "mask-track";

    const selectedTrack = useMemo(() => {
      const a = annotations.find((x) => x.id === selectedId);
      return a && isVideoTrack(a) ? a : null;
    }, [annotations, selectedId]);
    const selectedContextTrack = useMemo(() => {
      const annotation = annotations.find((item) => item.id === selectedId);
      return annotation && isAnyVideoTrack(annotation) ? annotation : null;
    }, [annotations, selectedId]);
    const selectedManagedTrack = useMemo<VideoManagedTrackAnnotation | null>(() => {
      const annotation = annotations.find((item) => item.id === selectedId);
      return annotation &&
        (isVideoTrack(annotation) || annotation.geometry.type === "video_track_mask")
        ? (annotation as VideoManagedTrackAnnotation)
        : null;
    }, [annotations, selectedId]);
    const selectedMaskAnnotation = useMemo(() => {
      const annotation = annotations.find((item) => item.id === selectedId);
      return annotation &&
        (isVideoMask(annotation) || annotation.geometry.type === "video_track_mask")
        ? annotation
        : null;
    }, [annotations, selectedId]);

    const noopSelect = useCallback(() => {}, []);
    const noopCreate = useCallback(() => {}, []);
    const noopUpdate = useCallback(() => {}, []);

    const [nativeSize, setNativeSize] = useState<{
      epoch: number;
      video: HTMLVideoElement;
      w: number;
      h: number;
    } | null>(null);
    useEffect(() => {
      if (!videoEl || !manifest?.video_url) return;
      let disposed = false;
      const expectedSource = new URL(manifest.video_url, document.baseURI).href;
      const readSize = () => {
        if (
          disposed ||
          sourceOwnerRef.current.epoch !== sourceEpoch ||
          videoEl.currentSrc !== expectedSource ||
          videoEl.readyState < HTMLMediaElement.HAVE_METADATA ||
          videoEl.videoWidth <= 0 ||
          videoEl.videoHeight <= 0
        )
          return;
        setNativeSize({
          epoch: sourceEpoch,
          video: videoEl,
          w: videoEl.videoWidth,
          h: videoEl.videoHeight,
        });
      };
      readSize();
      videoEl.addEventListener("loadedmetadata", readSize);
      return () => {
        disposed = true;
        videoEl.removeEventListener("loadedmetadata", readSize);
      };
    }, [manifest?.video_url, sourceEpoch, videoEl]);
    const metadataWidth = manifest?.metadata.width;
    const metadataHeight = manifest?.metadata.height;
    const hasMetadataSize =
      typeof metadataWidth === "number" &&
      Number.isFinite(metadataWidth) &&
      metadataWidth > 0 &&
      typeof metadataHeight === "number" &&
      Number.isFinite(metadataHeight) &&
      metadataHeight > 0;
    const hasNativeSize = nativeSize?.epoch === sourceEpoch && nativeSize.video === videoEl;
    const hasRealMediaSize = hasMetadataSize || hasNativeSize;
    const size = useMemo(
      () =>
        hasMetadataSize
          ? { w: metadataWidth, h: metadataHeight }
          : hasNativeSize && nativeSize
            ? { w: nativeSize.w, h: nativeSize.h }
            : videoIntrinsicSize(metadataWidth, metadataHeight),
      [hasMetadataSize, hasNativeSize, metadataHeight, metadataWidth, nativeSize],
    );
    const maskCompareViewport = useMemo(() => {
      if (!maskCompareStore || vp.scale <= 0 || viewportSize.w <= 0 || viewportSize.h <= 0)
        return null;
      const x0 = Math.max(0, -vp.tx / vp.scale);
      const y0 = Math.max(0, -vp.ty / vp.scale);
      const x1 = Math.min(size.w, (viewportSize.w - vp.tx) / vp.scale);
      const y1 = Math.min(size.h, (viewportSize.h - vp.ty) / vp.scale);
      return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
    }, [maskCompareStore, size.h, size.w, viewportSize.h, viewportSize.w, vp.scale, vp.tx, vp.ty]);
    const maskOperationPreviewBuffer = useMemo(() => {
      const preview = maskEditor?.operationPreview;
      if (!preview || preview.alpha.length !== size.w * size.h) return null;
      const buffer = new MaskBuffer({ width: size.w, height: size.h });
      buffer.replaceAlpha(preview.alpha);
      return buffer;
    }, [maskEditor?.operationPreview, size.h, size.w]);
    const maskInstancePreviewBuffer = useMemo(() => {
      const preview = maskEditor?.instanceOperationPreview;
      if (!preview || preview.plan.focusAlpha.length !== size.w * size.h) return null;
      const buffer = new MaskBuffer({ width: size.w, height: size.h });
      buffer.replaceAlpha(preview.plan.focusAlpha);
      return buffer;
    }, [maskEditor?.instanceOperationPreview, size.h, size.w]);

    const contextMenu = useCanvasContextMenu();
    const [contextMenuTargetId, setContextMenuTargetId] = useState<string | null>(null);
    const rightDownRef = useRef<{ x: number; y: number } | null>(null);
    const closeContextMenu = useCallback(() => {
      contextMenu.close();
      setContextMenuTargetId(null);
    }, [contextMenu]);

    const predictedFrames = useMemo(() => collectPredictedFrames(aiBoxes), [aiBoxes]);

    const controller = useVideoPlaybackController({
      manifest,
      gpuSinkScopeKey,
      onSourceRecover,
      onSourcePrimed,
      onPauseIntent,
      isSourceReady,
      frameTimetable,
      videoRef,
      controlledFrameIndex,
      onFrameIndexChange,
      onSelect,
      performanceTier,
      videoSampling,
      defaultPlaybackRate: sessionPlaybackRate,
      annotations,
      annotationWritesPending,
      predictedFrames,
      selectedId,
      selectedTrack,
      trackColorOverrides,
      hiddenTrackIds: hiddenTrackIds ?? EMPTY_LOCKED,
      lockedTrackIds,
      readOnly,
      drag: null,
      currentFrameEntries: EMPTY_ENTRIES,
      issuePixelFeedbacks,
      onUpdate: (onUpdate ?? noopUpdate) as Parameters<
        typeof useVideoPlaybackController
      >[0]["onUpdate"],
      onToggleHiddenTrack,
      onToggleLockedTrack,
      onPropagateTrack,
    });

    const {
      frameIndex,
      isPlaybackActive,
      jogPlayback,
      playbackError,
      displayBitmap,
      frameSource,
      preciseSourceState,
      precisePaintedFrameIndex,
      markPreciseFramePainted,
      getPausedNativeFrame,
      hideUnverifiedPausedVideo,
      framePresentation,
      markFramePresented,
      cachedRanges,
      samplingStep,
      maxFrame,
      timebase,
      globalTimelineDensity,
      issueFrames,
      bookmarks,
      loopRegion,
      showPlaybackOverlay,
      schedulePlaybackOverlayHide,
      setNormalizedLoopRegion,
      clearLoopRegion,
      seekOverlayByFrames: seekOverlayByFramesInternal,
      controls: controllerControls,
    } = controller;
    const { timelineWindow, setTimelineWindow } = useVideoTimelineWindow({
      sourceKey: logicalSourceKey,
      maxFrame,
      minSpan: Math.min(MIN_VISIBLE_SPAN, maxFrame),
      frameIndex,
      controlsRef: timelineWindowControlsRef,
      onInteraction: interruptIssueNavigation,
    });
    useLayoutEffect(() => {
      onPlaybackActiveChange?.(isPlaybackActive);
    }, [isPlaybackActive, onPlaybackActiveChange]);
    const controls = useMemo<typeof controllerControls>(
      () => ({
        ...controllerControls,
        togglePlayback: () => runViewCommand(controllerControls.togglePlayback),
        jogPlayback: (direction) => runViewCommand(() => controllerControls.jogPlayback(direction)),
        pausePlayback: (options) => {
          if (options?.snapToGrid === false) {
            if (sourceOwnerRef.current.epoch === sourceEpoch)
              controllerControls.pausePlayback(options);
            return;
          }
          runViewCommand(() => controllerControls.pausePlayback(options));
        },
        seekByFrames: (delta, options) =>
          runViewCommand(() => controllerControls.seekByFrames(delta, options)),
        seekGrid: (direction, options) =>
          runViewCommand(() => controllerControls.seekGrid(direction, options)),
        microStep: (direction, options) =>
          runViewCommand(() => controllerControls.microStep(direction, options)),
        seekToKeyframe: (direction, options) =>
          runViewCommand(() => controllerControls.seekToKeyframe(direction, options)),
        seekToFrame: (frame, options) =>
          runViewCommand(() => controllerControls.seekToFrame(frame, options)),
        seekToFrameReady: (frame, options) => {
          if (sourceOwnerRef.current.epoch !== sourceEpoch)
            return Promise.resolve({ status: "cancelled", frameIndex: frame, source: null });
          cancelIssueRestoreRef.current();
          return controllerControls.seekToFrameReady(frame, options);
        },
        jumpHistory: (direction) => runViewCommand(() => controllerControls.jumpHistory(direction)),
      }),
      [controllerControls, runViewCommand, sourceEpoch],
    );
    const { seekToFrame, pausePlayback } = controls;
    const seekOverlayByFrames = useCallback(
      (...args: Parameters<typeof seekOverlayByFramesInternal>) =>
        runViewCommand(() => seekOverlayByFramesInternal(...args)),
      [runViewCommand, seekOverlayByFramesInternal],
    );

    const effectiveSelectedTrackTimeline = useMemo(
      () =>
        selectedContextTrack
          ? buildSelectedTrackTimeline(
              selectedContextTrack.geometry,
              selectedContextTrack.geometry.type === "video_track_mask" ? "held" : "interpolated",
            )
          : null,
      [selectedContextTrack],
    );
    const effectiveSelectedTrackColor = useMemo(
      () =>
        selectedContextTrack
          ? getTrackColor(
              selectedContextTrack.geometry.track_id,
              selectedContextTrack.class_name,
              trackColorOverrides,
            )
          : undefined,
      [selectedContextTrack, trackColorOverrides],
    );
    const trackContext = useMemo(
      () =>
        selectedContextTrack
          ? deriveVideoTrackContext(selectedContextTrack.geometry, frameIndex)
          : null,
      [frameIndex, selectedContextTrack],
    );

    const pendingDraft = useMemo(() => {
      if (
        !pendingDrawing ||
        (pendingDrawing.kind !== "video_bbox" &&
          pendingDrawing.kind !== "video_track_bbox" &&
          pendingDrawing.kind !== "video_rotated_bbox") ||
        pendingDrawing.frameIndex !== frameIndex
      ) {
        return null;
      }
      return { geom: pendingDrawing.geom, className: activeClass || "未分类" };
    }, [activeClass, frameIndex, pendingDrawing]);

    const pendingPointsDraft = useMemo(() => {
      if (
        !pendingDrawing ||
        (pendingDrawing.kind !== "video_polygon" &&
          pendingDrawing.kind !== "video_polyline" &&
          pendingDrawing.kind !== "video_track_polygon" &&
          pendingDrawing.kind !== "video_track_polyline") ||
        pendingDrawing.frameIndex !== frameIndex ||
        !pendingDrawing.points?.length
      ) {
        return null;
      }
      return {
        points: pendingDrawing.points,
        closed:
          pendingDrawing.kind === "video_polygon" || pendingDrawing.kind === "video_track_polygon",
      };
    }, [frameIndex, pendingDrawing]);

    const pendingKeypoints = useMemo(
      () =>
        pendingDrawing?.kind === "video_keypoint" && pendingDrawing.frameIndex === frameIndex
          ? pendingDrawing.points
          : null,
      [frameIndex, pendingDrawing],
    );

    const [pendingGeometryOverrides, setPendingGeometryOverrides] = useState<
      Map<string, AnnotationResponse["geometry"]>
    >(() => new Map());
    useEffect(() => {
      setPendingGeometryOverrides((prev) => (prev.size === 0 ? prev : new Map()));
    }, [annotations]);

    const effectiveAnnotations = useMemo(() => {
      if (pendingGeometryOverrides.size === 0) return annotations;
      return annotations.map((ann) => {
        const override = pendingGeometryOverrides.get(ann.id);
        return override ? { ...ann, geometry: override } : ann;
      });
    }, [annotations, pendingGeometryOverrides]);

    const handleOptimisticUpdate = useCallback(
      (
        annotation: AnnotationResponse,
        geometry: Parameters<NonNullable<VideoKonvaStageProps["onUpdate"]>>[1],
      ) => {
        setPendingGeometryOverrides((prev) => {
          const next = new Map(prev);
          next.set(annotation.id, geometry);
          return next;
        });
        onUpdate?.(annotation, geometry);
      },
      [onUpdate],
    );

    const objectColorState = useObjectColorMode();
    const focusSelectionBehavior = useFocusSelectionBehavior();
    const mediaEnhanceAdvanced = useMediaEnhanceAdvanced();
    const mediaEnhanceParams = useMemo(
      () =>
        resolveMediaEnhanceFullParams(workbenchImage?.cssImageFilter ?? "", mediaEnhanceAdvanced),
      [mediaEnhanceAdvanced, workbenchImage?.cssImageFilter],
    );
    const unifiedGpuEnabled = useUnifiedWebGpuExperiment();
    const { resolved: theme } = useTheme();
    const occludedDotFillHex = useMemo(() => cssVarToHex("--sc-canvas-surface", theme), [theme]);
    const [videoPresentation, setVideoPresentation] = useState<VideoGpuPresentation>("none");
    const [gpuPickController, setGpuPickController] = useState<GpuStagePickController | null>(null);
    const videoGpuPresenting =
      videoPresentation === "webgpu" || videoPresentation === "webgl2-media-fallback";
    const videoGpuVectorActive =
      videoPresentation === "webgpu" || videoPresentation === "webgpu-overlay";
    const activeVideoGpuPickController = videoGpuVectorActive ? gpuPickController : null;
    const [showTrackTrajectories, setShowTrackTrajectories] = useState(true);
    const referenceConfig = useVideoReferenceConfig();
    const frameViews = useMemo(
      () =>
        deriveVideoFrameViews({
          annotations: effectiveAnnotations,
          frameIndex,
          selectedId,
          selectedIds,
          hiddenTrackIds,
          lockedTrackIds,
          reviewDisplayMode,
          trackColorOverrides,
          visual,
          referenceConfig,
          pendingDraft,
          samplingStep,
          objectColorState,
        }),
      [
        effectiveAnnotations,
        frameIndex,
        hiddenTrackIds,
        lockedTrackIds,
        objectColorState,
        pendingDraft,
        referenceConfig,
        reviewDisplayMode,
        samplingStep,
        selectedId,
        selectedIds,
        trackColorOverrides,
        visual,
      ],
    );

    const annotationById = useMemo(
      () => new Map(annotations.map((annotation) => [annotation.id, annotation])),
      [annotations],
    );
    const maskAnnotations = useMemo(
      () =>
        annotations.filter(
          (annotation) =>
            annotation.geometry.type === "video_mask" ||
            annotation.geometry.type === "video_track_mask",
        ),
      [annotations],
    );
    const visibleMaskAnnotations = useMemo(() => {
      if (maskAnnotations.length === 0) return EMPTY_ANNOTATIONS;
      return maskAnnotations.filter((annotation) => {
        if (annotation.is_hidden) return false;
        if (annotation.geometry.type === "video_mask") {
          return (
            annotation.geometry.frame_index === frameIndex &&
            visibleInReviewMode("legacy", reviewDisplayMode)
          );
        }
        if (annotation.geometry.type !== "video_track_mask") return false;
        if (hiddenTrackIds?.has(annotation.geometry.track_id)) return false;
        const resolved = resolveVideoMaskTrackAtFrame(annotation.geometry, frameIndex);
        return resolved !== null && visibleInReviewMode(resolved.source, reviewDisplayMode);
      });
    }, [frameIndex, hiddenTrackIds, maskAnnotations, reviewDisplayMode]);
    const maskColorForAnnotation = useCallback(
      (annotation: AnnotationResponse) => {
        if (annotation.geometry.type === "video_mask") {
          return resolveObjectColorForCanvas(
            annotation.id,
            annotation.class_name,
            objectColorState,
          );
        }
        if (annotation.geometry.type !== "video_track_mask") return "#a855f7";
        if (objectColorState.mode === "random") {
          return resolveObjectColorForCanvas(
            annotation.geometry.track_id,
            annotation.class_name,
            objectColorState,
          );
        }
        return colorToHex(
          getTrackColor(annotation.geometry.track_id, annotation.class_name, trackColorOverrides),
        );
      },
      [objectColorState, trackColorOverrides],
    );
    const maskColorForPrediction = useCallback(
      (prediction: AiBox) => colorToHex(classColor(prediction.cls)),
      [],
    );
    const maskEditorColor = useMemo(
      () =>
        hexToRgb(
          selectedMaskAnnotation
            ? maskColorForAnnotation(selectedMaskAnnotation)
            : colorToHex(classColor(activeClass || "mask")),
        ),
      [activeClass, maskColorForAnnotation, selectedMaskAnnotation],
    );
    const maskRecords = useVideoMaskFrames({
      taskId: manifest?.task_id ?? null,
      annotations: visibleMaskAnnotations,
      candidates: maskCandidates,
      predictions: aiBoxes,
      frameIndex,
      selectedId,
      colorForAnnotation: maskColorForAnnotation,
      colorForPrediction: maskColorForPrediction,
    });
    const committedMaskRecords = useMemo(
      () =>
        maskRecords.length === 0
          ? EMPTY_MASK_RECORDS
          : maskRecords.filter((record) => record.source === "annotation"),
      [maskRecords],
    );
    const selectableMaskRecords = useMemo(
      () =>
        maskRecords.length === 0
          ? EMPTY_MASK_RECORDS
          : maskRecords.filter((record) => record.source !== "tracker"),
      [maskRecords],
    );
    const maskTrackNumbers = useMemo(
      () =>
        deriveTrackNumber(
          annotations.filter(isAnyVideoTrack) as Array<
            AnnotationResponse & {
              geometry:
                | VideoTrackGeometry
                | VideoTrackPolygonGeometry
                | VideoTrackPolylineGeometry
                | VideoTrackMaskGeometry;
            }
          >,
        ),
      [annotations],
    );
    const maskLabels = useMemo<VideoLabelView[]>(() => {
      if (committedMaskRecords.length === 0) return EMPTY_VIDEO_LABELS;
      return committedMaskRecords.flatMap((record) => {
        const annotation = annotationById.get(record.id);
        if (
          !annotation ||
          !shouldShowLabel(record.selected, visual.labelVisibility) ||
          (annotation.geometry.type !== "video_mask" &&
            annotation.geometry.type !== "video_track_mask")
        )
          return [];
        const resolved =
          annotation.geometry.type === "video_track_mask"
            ? resolveVideoMaskTrackAtFrame(annotation.geometry, frameIndex)
            : null;
        const stateSuffix = resolved?.occluded
          ? "遮挡"
          : resolved && resolved.keyframeFrame !== frameIndex
            ? `保持 F${resolved.keyframeFrame}`
            : undefined;
        return [
          {
            key: `mask-label-${record.cacheKey}`,
            geom: record.geom,
            color: record.color,
            text: buildTrackLabelText(
              {
                className: annotation.class_name,
                trackNumber:
                  annotation.geometry.type === "video_track_mask"
                    ? maskTrackNumbers.get(annotation.id)
                    : undefined,
                stateSuffix,
                attributes:
                  resolved?.attributes ??
                  (annotation as { attributes?: Record<string, unknown> | null }).attributes ??
                  null,
              },
              visual.labelContent.track,
            ),
          },
        ];
      });
    }, [
      annotationById,
      committedMaskRecords,
      frameIndex,
      maskTrackNumbers,
      visual.labelContent.track,
      visual.labelVisibility,
    ]);
    const displayedMaskRecords = useMemo(
      () =>
        maskRecords.length === 0
          ? EMPTY_MASK_RECORDS
          : maskRecords.filter((record) => {
              if (
                !maskCompareCompanionVisible(maskCompareStore?.display, {
                  source: record.source === "prediction" ? "ai" : record.source,
                  id: record.id,
                })
              )
                return false;
              return (
                !(maskEditor?.active && selectedId) ||
                record.source === "tracker" ||
                record.id !== selectedId
              );
            }),
      [maskCompareStore, maskEditor?.active, maskRecords, selectedId],
    );
    const maskCompareActive = !!maskCompareStore?.display;
    const displayedSamMaskRecords = maskCompareCompanionVisible(maskCompareStore?.display, {
      source: "ai",
    })
      ? samMaskRecords
      : [];

    const frameAiBoxes = useMemo(() => {
      if (aiBoxes.length === 0) return EMPTY_AI_BOXES;
      const maskBounds = new Map(
        maskRecords
          .filter((record) => record.source === "prediction")
          .map((record) => [record.id, record.geom]),
      );
      return aiBoxes
        .map((box) => resolveAiBoxAtFrame(box, frameIndex))
        .filter((box): box is (typeof aiBoxes)[number] => box !== null)
        .map((box) => {
          const bounds = maskBounds.get(box.id);
          return bounds ? { ...box, ...bounds } : box;
        });
    }, [aiBoxes, frameIndex, maskRecords]);
    const selectedAiBox = useMemo(
      () => frameAiBoxes.find((b) => b.id === selectedId) ?? null,
      [frameAiBoxes, selectedId],
    );

    const frameCategories = useMemo(() => {
      const ai: FrameObjectRef[] = frameAiBoxes.map((b) => ({ id: b.id, x: b.x, y: b.y }));
      const entries = frameViews.entries.map((entry) => {
        const ann = annotationById.get(entry.id);
        return {
          id: entry.id,
          x: entry.geom.x,
          y: entry.geom.y,
          isTrack: Boolean(ann && isVideoTrack(ann)),
        };
      });
      for (const mask of committedMaskRecords) {
        entries.push({ id: mask.id, x: mask.geom.x, y: mask.geom.y, isTrack: mask.isTrack });
      }
      const carryOverGhosts = frameViews.carryOverGhosts.map((g) => ({
        id: g.id,
        x: g.geom.x,
        y: g.geom.y,
      }));
      const selectedTrackGhost = frameViews.ghost
        ? { id: frameViews.ghost.id, x: frameViews.ghost.geom.x, y: frameViews.ghost.geom.y }
        : null;
      return collectFrameCategories({ ai, entries, carryOverGhosts, selectedTrackGhost });
    }, [
      annotationById,
      committedMaskRecords,
      frameAiBoxes,
      frameViews.carryOverGhosts,
      frameViews.entries,
      frameViews.ghost,
    ]);

    const cycleInCategory = useCallback(
      (dir: -1 | 1) => {
        const next = nextInCategory(frameCategories, selectedId, dir);
        if (next) onSelect?.(next);
      },
      [frameCategories, onSelect, selectedId],
    );

    const stepCategory = useCallback(
      (dir: -1 | 1) => {
        const next = nextCategory(frameCategories, selectedId, dir);
        if (next) onSelect?.(next);
      },
      [frameCategories, onSelect, selectedId],
    );

    const focusObject = useCallback(
      (id: string) => {
        if (!viewportSize.w || !viewportSize.h || !size.w || !size.h) return;
        const ai = frameAiBoxes.find((b) => b.id === id);
        const geom = ai
          ? { x: ai.x, y: ai.y, w: ai.w, h: ai.h }
          : (frameViews.entries.find((e) => e.id === id)?.geom ??
            frameViews.carryOverGhosts.find((g) => g.id === id)?.geom ??
            committedMaskRecords.find((mask) => mask.id === id)?.geom ??
            null);
        if (!geom) return;
        const cur = vpRef.current;
        const cx = (geom.x + geom.w / 2) * size.w;
        const cy = (geom.y + geom.h / 2) * size.h;
        const objMaxDimPx = Math.max(geom.w * size.w, geom.h * size.h, 1);
        let scale = cur.scale;
        if (focusSelectionBehavior === "zoom" && objMaxDimPx * scale < 48) {
          scale = clampScale(140 / objMaxDimPx);
        }
        const margin = 48;
        const screenCx = cx * scale + cur.tx;
        const screenCy = cy * scale + cur.ty;
        const outOfView =
          screenCx < margin ||
          screenCx > viewportSize.w - margin ||
          screenCy < margin ||
          screenCy > viewportSize.h - margin;
        if (focusSelectionBehavior !== "center" && !outOfView && scale === cur.scale) return;
        setViewport({
          scale,
          tx: viewportSize.w / 2 - cx * scale,
          ty: viewportSize.h / 2 - cy * scale,
        });
      },
      [
        committedMaskRecords,
        focusSelectionBehavior,
        frameAiBoxes,
        frameViews.carryOverGhosts,
        frameViews.entries,
        setViewport,
        size.h,
        size.w,
        viewportSize.h,
        viewportSize.w,
        vpRef,
      ],
    );

    const videoTracks = useMemo(() => annotations.filter(isVideoTrack), [annotations]);
    const qualityWarnings = useMemo(() => {
      if (isPlaybackActive) return [];
      const warnings: string[] = [];
      const maxGap = Math.max(30, Math.round(timebase.fps * 2));
      for (const ann of videoTracks) {
        const keyframes = sortedKeyframes(ann.geometry);
        for (let i = 1; i < keyframes.length; i++) {
          const gap = keyframes[i].frame_index - keyframes[i - 1].frame_index;
          if (gap > maxGap) {
            warnings.push(
              `${ann.class_name} ${shortTrackId(ann.geometry.track_id)} 关键帧间隔 ${gap} 帧`,
            );
            break;
          }
        }
      }
      const entries = frameViews.entries;
      for (const entry of entries) {
        if (entry.geom.w < 0.003 || entry.geom.h < 0.003)
          warnings.push(`${entry.className} 当前帧存在极小框`);
      }
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const a = entries[i];
          const b = entries[j];
          if (a.className === b.className && shapeIou(a.geom, b.geom) > 0.9) {
            warnings.push(`${a.className} 当前帧存在高度重叠框`);
          }
        }
      }
      return [...new Set(warnings)].slice(0, 3);
    }, [frameViews.entries, isPlaybackActive, timebase.fps, videoTracks]);

    const selectedExcludedIds = useMemo(() => {
      const ids = new Set<string>(selectedIds);
      if (selectedId) ids.add(selectedId);
      return ids;
    }, [selectedId, selectedIds]);

    const interaction = useVideoKonvaInteraction({
      containerRef,
      vpRef,
      size,
      annotations: effectiveAnnotations,
      entries: frameViews.entries,
      maskEntries: selectableMaskRecords,
      ghost: frameViews.ghost,
      carryOverGhosts: frameViews.carryOverGhosts,
      frameAiBoxes,
      gpuPickController: activeVideoGpuPickController,
      gpuExcludedIds: selectedExcludedIds,
      selectedTrack,
      videoTool,
      creationEnabled:
        (videoTool === "box" || videoTool === "track" || videoTool === "rotated-box") &&
        (!isVideoToolEnabled || isVideoToolEnabled(videoTool)),
      readOnly,
      isPlaybackActive,
      lockedTrackIds,
      frameIndex,
      trackContinueAutoAdvance,
      onSelect: onSelect ?? noopSelect,
      onCreate: onCreate ?? noopCreate,
      onPendingDraw,
      onUpdate: onUpdate ? handleOptimisticUpdate : noopUpdate,
      onSamPrompt,
      samPolarity,
    });
    const { drag, isDragging, subscribeLiveDrag } = interaction;
    const isDraggingRef = useRef(isDragging);
    isDraggingRef.current = isDragging;
    const pointDrag =
      (drag?.kind === "polyMove" || drag?.kind === "polyVertex") &&
      drag.id === selectedId &&
      drag.frameIndex === frameIndex &&
      !readOnly &&
      !isPlaybackActive
        ? drag
        : null;
    const polyEditPreview = useMemo<VideoPolyEditPreview | null>(() => {
      if (!pointDrag) return null;
      const entry = frameViews.entries.find((e) => e.id === pointDrag.id);
      if (!entry) return null;
      return {
        id: entry.id,
        points: pointDrag.current,
        holes: pointDrag.kind === "polyMove" ? pointDrag.currentHoles : entry.holes,
        open: Boolean(entry.open),
        color: entry.color,
      };
    }, [frameViews.entries, pointDrag]);
    const videoGpuExcludedIds = useMemo(() => {
      const activeDragId =
        polyEditPreview?.id ??
        (drag && "id" in drag && typeof drag.id === "string" ? drag.id : null);
      if (!activeDragId || selectedExcludedIds.has(activeDragId)) return selectedExcludedIds;
      const ids = new Set<string>(selectedExcludedIds);
      ids.add(activeDragId);
      return ids;
    }, [drag, polyEditPreview?.id, selectedExcludedIds]);
    const editLayerRef = useRef<Konva.Layer>(null);
    const polyVertexRefs = useRef<(Konva.Circle | null)[]>([]);
    const creationScopeHintRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      if (!isDragging) return;
      return subscribeLiveDrag((live) => {
        if (!live) return;
        if (live.kind === "polyMove" || live.kind === "polyVertex") {
          const pts = live.current;
          for (let i = 0; i < pts.length; i += 1) {
            const node = polyVertexRefs.current[i];
            if (node) {
              node.setAttrs({ x: pts[i][0] * size.w, y: pts[i][1] * size.h });
            }
          }
          editLayerRef.current?.batchDraw();
          return;
        }
        if (live.kind === "draw" && creationScopeHintRef.current) {
          const geom = normalizeGeom(live.start, live.current);
          const curVp = vpRef.current;
          const left = Math.max(
            8,
            Math.min(curVp.tx + geom.x * size.w * curVp.scale, viewportSize.w - 240),
          );
          const top = Math.max(
            8,
            Math.min(curVp.ty + geom.y * size.h * curVp.scale - 30, viewportSize.h - 90),
          );
          creationScopeHintRef.current.style.setProperty("--creation-scope-left", `${left}px`);
          creationScopeHintRef.current.style.setProperty("--creation-scope-top", `${top}px`);
        }
      });
    }, [isDragging, subscribeLiveDrag, size.w, size.h, vpRef, viewportSize.w, viewportSize.h]);

    const pointsDraft = useVideoPolygonDraft();
    const pointsOwnerRef = useRef<VideoDrawingDraft | null>(null);
    const [pointsCursor, setPointsCursor] = useState<{ x: number; y: number } | null>(null);
    const isPointsClosedTool = videoTool === "polygon" || videoTool === "polygon-track";
    const isPointsDrawTool =
      isPointsClosedTool || videoTool === "polyline" || videoTool === "polyline-track";
    const pointsDrawEnabled =
      isPointsDrawTool &&
      !readOnly &&
      !isPlaybackActive &&
      (!isVideoToolEnabled || isVideoToolEnabled(videoTool));

    const pointFromClientEvt = useCallback(
      (clientX: number, clientY: number) => {
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) return null;
        return clientToVideoNorm(clientX, clientY, rect, vpRef.current, size);
      },
      [size, vpRef],
    );

    const [keypointDraft, setKeypointDraft] = useState<Keypoint[]>([]);
    const keypointOwnerRef = useRef<VideoDrawingDraft | null>(null);
    const keypointDrawEnabled =
      videoTool === "keypoint" &&
      !pendingDrawing &&
      !readOnly &&
      !isPlaybackActive &&
      (keypointSchema?.nodes.length ?? 0) > 0 &&
      (!isVideoToolEnabled || isVideoToolEnabled(videoTool));
    useEffect(() => {
      if (!keypointOwnerRef.current) return;
      keypointOwnerRef.current = null;
      setKeypointDraft([]);
    }, [frameIndex, keypointSchema?.nodes.length, videoTool]);

    const videoGpuHoverController =
      !isPlaybackActive &&
      !spacePan &&
      !panning &&
      !isDragging &&
      videoTool === "select" &&
      !pointsDrawEnabled &&
      !keypointDrawEnabled &&
      !maskToolActive &&
      !issuePinDropArmed &&
      !issueNavigationPending
        ? activeVideoGpuPickController
        : null;
    const { hoveredGpuId, probeHover, clearHover } = useImageGpuHover(
      videoGpuHoverController,
      containerRef,
      `${gpuSourceIdentity}#f${frameIndex}`,
      vp,
      viewportSize,
    );

    useEffect(() => {
      if (
        !maskEditor?.active ||
        selectedMaskAnnotation ||
        maskCreationOwnerRef.current?.frameIndex !== frameIndex
      )
        maskCreationOwnerRef.current = null;
    }, [frameIndex, maskEditor?.active, selectedMaskAnnotation]);

    const cancelPointsDraft = useCallback(() => {
      pointsOwnerRef.current = null;
      pointsDraft.cancel();
      setPointsCursor(null);
    }, [pointsDraft]);

    const getDrawingDraft = useCallback((): VideoDrawingDraft | null => {
      if (pointsDraft.draft?.points.length && pointsOwnerRef.current)
        return { ...pointsOwnerRef.current };
      if (keypointDraft.length && keypointOwnerRef.current) return { ...keypointOwnerRef.current };
      return interaction.getDrawingDraft();
    }, [interaction, keypointDraft.length, pointsDraft.draft]);

    const discardDrawingDraft = useCallback(() => {
      cancelPointsDraft();
      keypointOwnerRef.current = null;
      setKeypointDraft([]);
      interaction.discardDrawingDraft();
    }, [cancelPointsDraft, interaction]);

    const commitPointsDraft = useCallback(() => {
      const owner = pointsOwnerRef.current;
      if (!owner) return;
      const pts = pointsDraft.commit();
      pointsOwnerRef.current = null;
      setPointsCursor(null);
      if (!pts) return;
      if (owner.tool === "polygon-track" || owner.tool === "polyline-track") {
        onCreatePointsTrack?.(
          owner.tool === "polyline-track" ? "video_track_polyline" : "video_track_polygon",
          owner.frameIndex,
          pts,
        );
      } else {
        onCreatePoints?.(
          owner.tool === "polyline" ? "video_polyline" : "video_polygon",
          owner.frameIndex,
          pts,
        );
      }
    }, [pointsDraft, onCreatePointsTrack, onCreatePoints]);

    const handleStagePointerDown = useCallback(
      (e: Parameters<typeof interaction.onStagePointerDown>[0]) => {
        if (issuePinDropArmed || issueNavigationPending) {
          e.cancelBubble = true;
          return;
        }
        if (spacePan || panRef.current || isWorkbenchInteractionBlocked(e.evt)) return;
        if ((e.evt.ctrlKey || e.evt.metaKey) && samMaskRecords.length > 0) {
          const point = pointFromClientEvt(e.evt.clientX, e.evt.clientY);
          const candidate = point ? pickTopRasterMaskAt(samMaskRecords, point) : null;
          if (candidate) {
            e.cancelBubble = true;
            onSelectSamMaskCandidate?.(candidate.id);
            return;
          }
        }
        const selectedTrackId = selectedManagedTrack?.geometry.track_id;
        const maskEditable =
          !!maskEditor &&
          !maskKeyframeActions?.busy &&
          canEditMask({
            taskReadOnly: !!readOnly || isPlaybackActive || maskCompareActive,
            annotationLocked: !!selectedMaskAnnotation?.is_locked,
            trackLocked: !!selectedTrackId && lockedTrackIds.has(selectedTrackId),
            segmentLocked: false,
            editorPhase:
              maskEditor.phase ??
              (maskEditor.dirty ? "dirty" : maskEditor.active ? "ready" : "idle"),
          });
        if (maskToolActive && maskEditor && maskEditable) {
          const native = e.evt;
          if (native.button !== 0) return;
          const point = pointFromClientEvt(native.clientX, native.clientY);
          if (!point) return;
          e.cancelBubble = true;
          containerRef.current?.setPointerCapture?.(native.pointerId);
          if (!selectedMaskAnnotation && !maskCreationOwnerRef.current) {
            maskCreationOwnerRef.current = { tool: videoTool, frameIndex };
          }
          if (!maskEditor.active) maskEditor.beginBlank();
          const x = point.x * size.w;
          const y = point.y * size.h;
          if (maskEditor.tool === "fill_add" || maskEditor.tool === "fill_subtract") {
            void maskEditor.runOperation(maskEditor.tool, {
              type: "flood_fill",
              x,
              y,
              value: maskEditor.tool === "fill_add" ? 255 : 0,
              connectivity: maskEditor.connectivity,
            });
            setMaskCursor(point);
            return;
          }
          if (maskEditor.tool === "lasso_add" || maskEditor.tool === "lasso_subtract") {
            maskLassoRef.current = [[x, y]];
            setMaskLassoPoints([[x, y]]);
            setMaskCursor(point);
            return;
          }
          if (maskEditor.tool === "component_keep" || maskEditor.tool === "component_delete") {
            void maskEditor.runOperation(maskEditor.tool, {
              type: "component",
              action: maskEditor.tool === "component_keep" ? "keep" : "delete",
              x,
              y,
              connectivity: maskEditor.connectivity,
            });
            setMaskCursor(point);
            return;
          }
          if (maskEditor.tool === "component_copy") {
            void maskEditor.runInstanceOperation("copy_component", {
              type: "copy_component",
              x,
              y,
              connectivity: maskEditor.connectivity,
            });
            setMaskCursor(point);
            return;
          }
          if (maskEditor.tool === "hole_fill") {
            void maskEditor.runOperation(maskEditor.tool, {
              type: "fill_holes",
              mode: "hit",
              x,
              y,
            });
            setMaskCursor(point);
            return;
          }
          maskEditor.beginStroke();
          maskEditor.paintAt(x, y);
          maskStrokeRef.current = { lastX: x, lastY: y };
          setMaskCursor(point);
          return;
        }
        if (keypointDrawEnabled) {
          const native = e.evt;
          if (native.button !== 0 && native.button !== 2) return;
          const pt = pointFromClientEvt(native.clientX, native.clientY);
          if (!pt) return;
          e.cancelBubble = true;
          if (keypointDraft.length === 0) {
            onSelect?.(null);
            keypointOwnerRef.current = { kind: "keypoint", tool: videoTool, frameIndex };
          }
          const next = [
            ...keypointDraft,
            { x: pt.x, y: pt.y, v: native.button === 2 ? 0 : native.altKey ? 1 : 2 } as Keypoint,
          ];
          if (next.length >= (keypointSchema?.nodes.length ?? 0)) {
            onCreateKeypoints?.(keypointOwnerRef.current?.frameIndex ?? frameIndex, next);
            keypointOwnerRef.current = null;
            setKeypointDraft([]);
          } else {
            setKeypointDraft(next);
          }
          return;
        }
        if (pointsDrawEnabled) {
          const native = e.evt;
          if (native.button !== 0) return;
          const pt = pointFromClientEvt(native.clientX, native.clientY);
          if (!pt) return;
          const pts = pointsDraft.draft?.points;
          if (isPointsClosedTool && pts && pts.length >= 3) {
            const [fx, fy] = pts[0];
            if (Math.hypot(pt.x - fx, pt.y - fy) <= CLOSE_DISTANCE) {
              commitPointsDraft();
              return;
            }
          }
          if (!pts?.length)
            pointsOwnerRef.current = { kind: "points", tool: videoTool, frameIndex };
          pointsDraft.addPoint(pt, isPointsClosedTool);
          return;
        }
        interaction.onStagePointerDown(e);
      },
      [
        commitPointsDraft,
        frameIndex,
        interaction,
        issuePinDropArmed,
        issueNavigationPending,
        isPlaybackActive,
        isPointsClosedTool,
        lockedTrackIds,
        maskCompareActive,
        maskEditor,
        maskKeyframeActions?.busy,
        maskToolActive,
        keypointDraft,
        keypointDrawEnabled,
        keypointSchema?.nodes.length,
        onCreateKeypoints,
        onSelect,
        onSelectSamMaskCandidate,
        pointFromClientEvt,
        pointsDrawEnabled,
        pointsDraft,
        readOnly,
        samMaskRecords,
        selectedManagedTrack,
        selectedMaskAnnotation,
        size.h,
        size.w,
        spacePan,
        videoTool,
      ],
    );

    useEffect(() => {
      if (!maskToolActive || !maskEditor) return;
      const onKey = (event: KeyboardEvent) => {
        if (isMaskHotkeyBlocked(event)) return;
        if (maskCompareActive) return;
        const command = event.ctrlKey || event.metaKey;
        const selectedTrackId = selectedManagedTrack?.geometry.track_id;
        const phase =
          maskEditor.phase ?? (maskEditor.dirty ? "dirty" : maskEditor.active ? "ready" : "idle");
        const editable = canEditMask({
          taskReadOnly: !!readOnly || isPlaybackActive,
          annotationLocked: !!selectedMaskAnnotation?.is_locked,
          trackLocked: !!selectedTrackId && lockedTrackIds.has(selectedTrackId),
          segmentLocked: false,
          editorPhase: phase,
        });
        if (command && (event.key.toLowerCase() === "z" || event.key.toLowerCase() === "y")) {
          const isRedo = event.key.toLowerCase() === "y" || event.shiftKey;
          const canHandle = isRedo ? maskEditor.canRedo : maskEditor.canUndo;
          if (!editable || canHandle) {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (!editable) return;
            if (isRedo) maskEditor.redo();
            else maskEditor.undo();
            return;
          }
        }
        if (event.key === "b" || event.key === "B") {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!editable) return;
          maskEditor.setMode("brush");
        } else if (event.key === "e" || event.key === "E") {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (!editable) return;
          maskEditor.setMode("erase");
        } else if (event.key === "Enter") {
          event.preventDefault();
          event.stopImmediatePropagation();
          onMaskCommit?.();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopImmediatePropagation();
          onMaskCancel?.();
        }
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [
      isPlaybackActive,
      lockedTrackIds,
      maskCompareActive,
      maskEditor,
      onMaskCancel,
      onMaskCommit,
      readOnly,
      selectedManagedTrack,
      selectedMaskAnnotation,
      maskToolActive,
    ]);

    useEffect(() => {
      if (!pointsDrawEnabled && pointsDraft.draft) cancelPointsDraft();
    }, [cancelPointsDraft, pointsDrawEnabled, pointsDraft.draft]);
    const draftFrameRef = useRef(frameIndex);
    useEffect(() => {
      if (draftFrameRef.current === frameIndex) return;
      draftFrameRef.current = frameIndex;
      if (pointsDraft.draft) cancelPointsDraft();
    }, [cancelPointsDraft, frameIndex, pointsDraft.draft]);
    useEffect(() => {
      if (!pointsDrawEnabled) return;
      const onKey = (e: KeyboardEvent) => {
        if (isWorkbenchInteractionBlocked(e)) return;
        if (e.key === "Enter") {
          e.preventDefault();
          commitPointsDraft();
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancelPointsDraft();
        } else if (e.key === "Backspace") {
          e.preventDefault();
          pointsDraft.removeLastPoint();
        }
      };
      window.addEventListener("keydown", onKey, true);
      return () => window.removeEventListener("keydown", onKey, true);
    }, [pointsDrawEnabled, cancelPointsDraft, commitPointsDraft, pointsDraft]);

    const interactionEditable = !readOnly && !isPlaybackActive;
    const handleBox = useMemo<VideoHandleBox | null>(() => {
      if (!interactionEditable || !selectedId) return null;
      const liveGeom =
        drag && (drag.kind === "move" || drag.kind === "resize") && drag.id === selectedId
          ? drag.current
          : null;
      const entry = frameViews.entries.find((e) => e.id === selectedId);
      if (entry) {
        if (entry.points || entry.rotatedBbox || entry.keypoints) return null;
        const ann = annotations.find((a) => a.id === entry.id);
        const trackId = ann && isVideoTrack(ann) ? ann.geometry.track_id : null;
        if (trackId && lockedTrackIds.has(trackId)) return null;
        return { id: entry.id, geom: liveGeom ?? entry.geom, color: entry.color };
      }
      const ghost = frameViews.ghost;
      if (ghost && ghost.id === selectedId) {
        if (ghost.points) return null;
        if (selectedTrack && lockedTrackIds.has(selectedTrack.geometry.track_id)) return null;
        return { id: ghost.id, geom: liveGeom ?? ghost.geom, color: ghost.color };
      }
      return null;
    }, [
      annotations,
      drag,
      frameViews.entries,
      frameViews.ghost,
      interactionEditable,
      lockedTrackIds,
      selectedId,
      selectedTrack,
    ]);

    const handleObb = useMemo<VideoHandleObb | null>(() => {
      if (!interactionEditable || !selectedId) return null;
      const entry = frameViews.entries.find((item) => item.id === selectedId);
      if (!entry?.rotatedBbox) return null;
      const live =
        drag &&
        (drag.kind === "obbMove" || drag.kind === "obbResize" || drag.kind === "obbRotate") &&
        drag.id === selectedId
          ? drag.current
          : entry.rotatedBbox;
      return { id: selectedId, geometry: live, color: entry.color };
    }, [drag, frameViews.entries, interactionEditable, selectedId]);

    const handleKeypoints = useMemo<VideoHandleKeypoints | null>(() => {
      if (!interactionEditable || !selectedId) return null;
      const entry = frameViews.entries.find((item) => item.id === selectedId);
      if (!entry?.keypoints) return null;
      const points =
        drag?.kind === "keypointNode" && drag.id === selectedId ? drag.current : entry.keypoints;
      return { id: selectedId, points, color: entry.color };
    }, [drag, frameViews.entries, interactionEditable, selectedId]);

    const preview = useMemo<VideoPreviewBox | null>(() => {
      if (!drag) return null;
      if (drag.kind === "samProbe") {
        return drag.mode === "bbox" || drag.mode === "exemplar"
          ? { geom: normalizeGeom(drag.start, drag.current), color: SAM_PROBE_STROKE }
          : null;
      }
      if (drag.kind === "draw") {
        const drawColor =
          videoTool === "track" && selectedTrack
            ? getTrackColor(
                selectedTrack.geometry.track_id,
                selectedTrack.class_name,
                trackColorOverrides,
              )
            : classColor(activeClass);
        return { geom: normalizeGeom(drag.start, drag.current), color: drawColor };
      }
      if (drag.kind === "move" || drag.kind === "resize") {
        const c =
          frameViews.entries.find((e) => e.id === drag.id)?.color ??
          (frameViews.ghost?.id === drag.id ? frameViews.ghost.color : null) ??
          classColor(activeClass);
        return { geom: drag.current, color: c };
      }
      return null;
    }, [
      activeClass,
      drag,
      frameViews.entries,
      frameViews.ghost,
      selectedTrack,
      trackColorOverrides,
      videoTool,
    ]);

    const previewObb = useMemo<VideoPreviewObb | null>(() => {
      if (
        !drag ||
        (drag.kind !== "obbMove" && drag.kind !== "obbResize" && drag.kind !== "obbRotate")
      )
        return null;
      const color =
        frameViews.entries.find((entry) => entry.id === drag.id)?.color ?? classColor(activeClass);
      return { geometry: drag.current, color };
    }, [activeClass, drag, frameViews.entries]);

    const creationScopeHint = (() => {
      const at = (tool: VideoTool, sourceFrame: number, point: { x: number; y: number }) => {
        if (sourceFrame !== frameIndex) return null;
        const isTrack =
          tool === "track" ||
          tool === "polygon-track" ||
          tool === "polyline-track" ||
          tool === "mask-track";
        return {
          text: isTrack ? "新建轨迹，从当前源帧开始" : "仅当前源帧",
          frameIndex: sourceFrame,
          left: Math.max(8, Math.min(vp.tx + point.x * size.w * vp.scale, viewportSize.w - 240)),
          top: Math.max(8, Math.min(vp.ty + point.y * size.h * vp.scale - 30, viewportSize.h - 90)),
        };
      };
      if (pendingDrawing && "frameIndex" in pendingDrawing) {
        const { kind, frameIndex: sourceFrame, geom } = pendingDrawing;
        if (kind === "video_mask") {
          const owner = maskCreationOwnerRef.current;
          return owner && !selectedMaskAnnotation ? at(owner.tool, sourceFrame, geom) : null;
        }
        const tool =
          kind === "video_track_bbox"
            ? "track"
            : kind === "video_track_polygon"
              ? "polygon-track"
              : kind === "video_track_polyline"
                ? "polyline-track"
                : "box";
        return at(tool, sourceFrame, geom);
      }
      const pointsOwner = pointsOwnerRef.current;
      const draftPoints = pointsDraft.draft?.points;
      const lastPoint = draftPoints?.[draftPoints.length - 1];
      if (pointsOwner && lastPoint)
        return at(pointsOwner.tool, pointsOwner.frameIndex, { x: lastPoint[0], y: lastPoint[1] });
      const keypointOwner = keypointOwnerRef.current;
      const lastKeypoint = keypointDraft[keypointDraft.length - 1];
      if (keypointOwner && lastKeypoint)
        return at(keypointOwner.tool, keypointOwner.frameIndex, lastKeypoint);
      const boxOwner = interaction.getDrawingDraft();
      if (boxOwner && drag?.kind === "draw" && !interaction.continuingTrack)
        return at(boxOwner.tool, boxOwner.frameIndex, normalizeGeom(drag.start, drag.current));
      const maskOwner = maskCreationOwnerRef.current;
      if (maskOwner && maskEditor?.dirty && maskCursor && !selectedMaskAnnotation)
        return at(maskOwner.tool, maskOwner.frameIndex, maskCursor);
      return null;
    })();

    const selectedAnnotation = useMemo(
      () => annotations.find((ann) => ann.id === selectedId) ?? null,
      [annotations, selectedId],
    );
    const contextMenuAnnotation = useMemo(
      () => annotations.find((ann) => ann.id === contextMenuTargetId) ?? null,
      [annotations, contextMenuTargetId],
    );
    const selectedVideoBboxes = useMemo(
      () => annotations.filter((ann) => isVideoBbox(ann) && selectedIds.includes(ann.id)),
      [annotations, selectedIds],
    );
    const trackActions = useVideoTrackActions({
      selectedTrack: selectedManagedTrack,
      frameIndex,
      readOnly,
      hiddenTrackIds: hiddenTrackIds ?? EMPTY_LOCKED,
      lockedTrackIds,
      onUpdate: onUpdate ?? noopUpdate,
      onToggleHiddenTrack,
      onToggleLockedTrack,
      onPropagateTrack,
    });
    const selectedTrackCurrentKeyframe = useMemo(
      () => selectedTrack?.geometry.keyframes.find((kf) => kf.frame_index === frameIndex) ?? null,
      [frameIndex, selectedTrack],
    );
    const selectedManagedCurrentKeyframe = useMemo(
      () =>
        selectedManagedTrack?.geometry.keyframes.find(
          (keyframe) => keyframe.frame_index === frameIndex,
        ) ?? null,
      [frameIndex, selectedManagedTrack],
    );

    const stickyTrackHint = useMemo(() => {
      if (videoTool !== "track" || !selectedTrack) return null;
      const num = deriveTrackNumber(videoTracks).get(selectedTrack.id);
      const label =
        num != null
          ? `#${num} ${selectedTrack.class_name}`
          : `${shortTrackId(selectedTrack.geometry.track_id)} ${selectedTrack.class_name}`;
      return { label, hasKeyframeAtFrame: selectedTrackCurrentKeyframe != null };
    }, [videoTool, selectedTrack, videoTracks, selectedTrackCurrentKeyframe]);
    const canDeleteSelectedTrackKeyframe = Boolean(
      selectedManagedTrack &&
      selectedManagedCurrentKeyframe &&
      !readOnly &&
      !selectedManagedTrack.is_locked &&
      !trackActions.selectedTrackLocked &&
      selectedManagedTrack.geometry.keyframes.length > 1 &&
      (selectedManagedTrack.geometry.type !== "video_track_mask" ||
        (maskKeyframeActions && !maskKeyframeActions.busy)),
    );
    const deleteSelectedTrackKeyframe = useCallback(() => {
      if (
        !selectedManagedTrack ||
        !selectedManagedCurrentKeyframe ||
        !canDeleteSelectedTrackKeyframe
      )
        return false;
      if (selectedManagedTrack.geometry.type === "video_track_mask") {
        maskKeyframeActions?.deleteCurrentKeyframe(selectedManagedTrack);
      } else {
        (onUpdate ?? noopUpdate)(selectedManagedTrack, {
          ...selectedManagedTrack.geometry,
          keyframes: sortedKeyframes(selectedManagedTrack.geometry).filter(
            (keyframe) => keyframe.frame_index !== frameIndex,
          ),
        });
      }
      return true;
    }, [
      canDeleteSelectedTrackKeyframe,
      frameIndex,
      maskKeyframeActions,
      noopUpdate,
      onUpdate,
      selectedManagedCurrentKeyframe,
      selectedManagedTrack,
    ]);

    const contextMenuItems = useMemo<DropdownItem[]>(
      () =>
        !contextMenu.open
          ? []
          : buildVideoContextMenuItems({
              contextMenuAnnotation,
              selectedAnnotation,
              contextMenuTargetId,
              selectedVideoBboxes,
              readOnly,
              frameIndex,
              trackActions,
              canDeleteSelectedTrackKeyframe,
              deleteSelectedTrackKeyframe,
              onChangeUserBoxClass,
              onComposeTracks,
              onConvertToBboxes,
              onDelete,
              onPropagateTrack,
              onToggleHiddenTrack,
              onToggleLockedTrack,
              hiddenTrackIds,
              lockedTrackIds,
              maskKeyframeActions,
            }),
      [
        canDeleteSelectedTrackKeyframe,
        contextMenu.open,
        contextMenuAnnotation,
        contextMenuTargetId,
        deleteSelectedTrackKeyframe,
        frameIndex,
        onChangeUserBoxClass,
        onComposeTracks,
        onConvertToBboxes,
        onDelete,
        onPropagateTrack,
        maskKeyframeActions,
        onToggleHiddenTrack,
        onToggleLockedTrack,
        readOnly,
        selectedAnnotation,
        selectedVideoBboxes,
        trackActions,
        hiddenTrackIds,
        lockedTrackIds,
      ],
    );

    const handleContextMenu = useCallback(
      (evt: ReactMouseEvent<HTMLDivElement>) => {
        evt.preventDefault();
        if (issuePinDropArmed || issueNavigationPending) return;
        if (keypointDrawEnabled) return;
        const down = rightDownRef.current;
        rightDownRef.current = null;
        closeContextMenu();
        if (
          down &&
          Math.hypot(evt.clientX - down.x, evt.clientY - down.y) >= CONTEXT_MENU_DRAG_THRESHOLD_PX
        )
          return;
        if (readOnly) return;
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) return;
        const point = clientToVideoNorm(evt.clientX, evt.clientY, rect, vpRef.current, size);
        if (!point) return;
        const resolved = resolveVideoPointerHit({
          point,
          clientX: evt.clientX,
          clientY: evt.clientY,
          containerRect: rect,
          size,
          scale: vpRef.current.scale,
          gpuPickController: activeVideoGpuPickController,
          excludedIds: videoGpuExcludedIds,
          entries: frameViews.entries,
          maskEntries: committedMaskRecords,
          ghost: frameViews.ghost,
          carryOverGhosts: EMPTY_ENTRIES,
          includeAiBoxes: false,
          includeCarryOverGhosts: false,
        });
        const hitId =
          resolved?.kind === "entry" || resolved?.kind === "mask" ? resolved.hit.id : null;
        if (!hitId) return;
        const hitAnn = annotations.find((a) => a.id === hitId);
        if (!hitAnn || (!isAnyVideoSingleFrame(hitAnn) && !isAnyVideoTrack(hitAnn))) {
          if (hitAnn) onSelect?.(hitId);
          return;
        }
        setContextMenuTargetId(hitId);
        if (isVideoBbox(hitAnn) && selectedIds.includes(hitId) && selectedVideoBboxes.length > 1) {
          contextMenu.openAt(evt.clientX, evt.clientY);
          return;
        }
        onSelect?.(hitId);
        contextMenu.openAt(evt.clientX, evt.clientY);
      },
      [
        activeVideoGpuPickController,
        annotations,
        closeContextMenu,
        committedMaskRecords,
        contextMenu,
        frameViews.entries,
        frameViews.ghost,
        issuePinDropArmed,
        issueNavigationPending,
        keypointDrawEnabled,
        onSelect,
        readOnly,
        selectedIds,
        selectedVideoBboxes.length,
        size,
        videoGpuExcludedIds,
        vpRef,
      ],
    );

    const fitViewport = useCallback(() => {
      runViewCommand(() => fit(viewportSize.w, viewportSize.h, size.w, size.h));
    }, [fit, runViewCommand, size.h, size.w, viewportSize.h, viewportSize.w]);

    const setActualSize = useCallback(() => {
      if (!viewportSize.w || !viewportSize.h) {
        setVp({ scale: 1, tx: 0, ty: 0 });
        return;
      }
      setVp({
        scale: 1,
        tx: (viewportSize.w - size.w) / 2,
        ty: (viewportSize.h - size.h) / 2,
      });
    }, [setVp, size.h, size.w, viewportSize.h, viewportSize.w]);

    const issueView = useVideoIssueView({
      sourceKey: logicalSourceKey,
      taskId: manifest?.task_id ?? null,
      frameIndex,
      selectedId,
      viewport: vp,
      setViewport,
      containerSize: viewportSize,
      mediaSize: size,
      hasRealMediaSize,
      sourceReady: isSourceReady?.() ?? true,
      autoFitOnResize,
      focusSelectionEnabled,
      focusObject,
      timelineRef: timelineWindowControlsRef,
    });
    cancelIssueRestoreRef.current = issueView.cancelIssueRestore;
    const issueViewport = captureVideoIssueViewport(vp, viewportSize, size);

    useEffect(() => {
      const onWheel = (e: WheelEvent) => {
        if (isWorkbenchInteractionBlocked(e)) return;
        const el = containerRef.current;
        if (!el) return;
        if (e.target instanceof Element && e.target.closest("[data-playback-dock]")) return;
        const rect = el.getBoundingClientRect();
        if (
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom
        )
          return;
        if (
          e.shiftKey &&
          !(e.ctrlKey || e.metaKey) &&
          !e.altKey &&
          workbenchCommon &&
          onWorkbenchConfigChange
        ) {
          const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
          if (delta !== 0) {
            e.preventDefault();
            const nextOpacity = stepFillOpacity(workbenchCommon.fillOpacity, delta);
            if (nextOpacity !== workbenchCommon.fillOpacity) {
              onWorkbenchConfigChange({ common: { fillOpacity: nextOpacity } });
            }
            return;
          }
        }
        const point = clientToVideoNorm(e.clientX, e.clientY, rect, vpRef.current, size);
        const inFrame = !!point && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1;
        if (
          !maskCompareActive &&
          maskToolActive &&
          maskEditor &&
          !(e.ctrlKey || e.metaKey) &&
          inFrame &&
          Math.abs(e.deltaY) > Math.abs(e.deltaX)
        ) {
          e.preventDefault();
          maskEditor.setRadius(maskEditor.radius + (e.deltaY < 0 ? 2 : -2));
          return;
        }
        if (!(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
        zoomAt(e.clientX - rect.left, e.clientY - rect.top, vpRef.current.scale * factor);
      };
      window.addEventListener("wheel", onWheel, { capture: true, passive: false });
      return () => window.removeEventListener("wheel", onWheel, { capture: true });
    }, [
      maskCompareActive,
      maskEditor,
      maskToolActive,
      onWorkbenchConfigChange,
      size,
      vpRef,
      workbenchCommon,
      zoomAt,
    ]);

    useEffect(() => {
      const isInputFocused = (el: EventTarget | null) =>
        el instanceof HTMLElement &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.tagName === "SELECT" ||
          el.isContentEditable ||
          Boolean(el.closest('[role="slider"], [role="combobox"], [role="listbox"]')));
      const onKeyDown = (e: KeyboardEvent) => {
        if (isWorkbenchInteractionBlocked(e)) return;
        if (isInputFocused(e.target)) return;
        if (
          (e.key === "f" || e.key === "F") &&
          e.shiftKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey
        ) {
          e.preventDefault();
          fitViewport();
          return;
        }
        if (e.code === "Digit0" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          e.stopImmediatePropagation();
          setActualSize();
          return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key !== "Home" && e.key !== "End") return;
        const track = selectedManagedTrack;
        const frames = track
          ? track.geometry.type === "video_track_mask"
            ? visibleKeyframesForTimeline(track.geometry).map((keyframe) => keyframe.frame_index)
            : track.geometry.keyframes.map((keyframe) => keyframe.frame_index)
          : [];
        if (e.key === "Home") {
          const fallback = segmentRange ? segmentRange.workStartFrame : 0;
          const frame = frames.length > 0 ? Math.min(...frames) : fallback;
          e.preventDefault();
          seekToFrame(frame, { recordHistory: true });
          return;
        }
        const fallback = segmentRange ? segmentRange.workEndFrame : maxFrame;
        const frame = frames.length > 0 ? Math.max(...frames) : fallback;
        e.preventDefault();
        seekToFrame(frame, { recordHistory: true });
      };
      window.addEventListener("keydown", onKeyDown, true);
      return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [fitViewport, maxFrame, seekToFrame, segmentRange, selectedManagedTrack, setActualSize]);

    const seekManagedKeyframe = useCallback(
      (dir: -1 | 1, options?: { recordHistory?: boolean }) => {
        if (!selectedContextTrack) return;
        const next = nextVisibleKeyframeFrame(selectedContextTrack.geometry, frameIndex, dir);
        if (next != null) seekToFrame(next, options);
      },
      [frameIndex, seekToFrame, selectedContextTrack],
    );

    const normToClient = useCallback(
      (pt: { x: number; y: number }) => {
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) return null;
        const p = videoNormToClient(pt, rect, vpRef.current, size);
        return { left: p.x, top: p.y };
      },
      [size, vpRef],
    );

    const focusRegion = useCallback(
      (bbox: { x0: number; y0: number; x1: number; y1: number }) => {
        setVp((current) =>
          fitNormalizedRegion(
            current,
            bbox,
            { width: size.w, height: size.h },
            { width: viewportSize.w, height: viewportSize.h },
          ),
        );
      },
      [setVp, size.h, size.w, viewportSize.h, viewportSize.w],
    );

    const toggleManagedTrackOccluded = useCallback(() => {
      if (selectedManagedTrack?.geometry.type === "video_track_mask") return;
      trackActions.toggleSelectedTrackOccluded();
    }, [selectedManagedTrack, trackActions]);

    const contextTrackLocked = Boolean(
      selectedContextTrack &&
      (selectedContextTrack.is_locked ||
        lockedTrackIds.has(selectedContextTrack.geometry.track_id)),
    );
    const contextFrameWritesBlocked = Boolean(
      readOnly ||
      contextTrackLocked ||
      isPlaybackActive ||
      maskCompareActive ||
      pendingDrawing ||
      (segmentRange &&
        (frameIndex < segmentRange.workStartFrame || frameIndex > segmentRange.workEndFrame)),
    );
    const contextWritesBlocked = contextFrameWritesBlocked || !!maskEditor?.active;
    const maskOutsideAction = useMemo(() => {
      const geometry = selectedManagedTrack?.geometry;
      if (
        geometry?.type !== "video_track_mask" ||
        !maskKeyframeActions ||
        maskKeyframeActions.busy ||
        contextFrameWritesBlocked ||
        maskEditor?.dirty ||
        maskEditor?.phase === "saving" ||
        maskEditor?.operationStatus === "computing" ||
        maskEditor?.operationPreview ||
        maskEditor?.instanceOperationPreview
      )
        return null;

      if (trackContext?.state === "keyframe" || trackContext?.state === "held") {
        return "标记 outside";
      }
      if (
        trackContext?.state === "outside" &&
        geometry.outside?.some(
          (range) =>
            range.source !== "prediction" && range.from <= frameIndex && frameIndex <= range.to,
        ) &&
        resolveVideoMaskTrackAtFrame(removeOutsideFrame(geometry, frameIndex), frameIndex)
      ) {
        return "恢复显示";
      }
      return null;
    }, [
      contextFrameWritesBlocked,
      frameIndex,
      maskEditor,
      maskKeyframeActions,
      selectedManagedTrack,
      trackContext?.state,
    ]);
    const toggleManagedTrackOutside = useCallback(() => {
      if (selectedManagedTrack?.geometry.type === "video_track_mask") {
        if (maskOutsideAction) maskKeyframeActions?.toggleCurrentOutside(selectedManagedTrack);
        return;
      }
      trackActions.toggleSelectedTrackOutside();
    }, [maskKeyframeActions, maskOutsideAction, selectedManagedTrack, trackActions]);
    const materializeContextKeyframe = useCallback(() => {
      if (
        !selectedContextTrack ||
        !onUpdate ||
        contextWritesBlocked ||
        trackContext?.state !== "interpolated"
      )
        return;
      const geometry = selectedContextTrack.geometry;
      if (geometry.type === "video_track_bbox") {
        const resolved = resolveTrackAtFrame(geometry, frameIndex);
        if (resolved)
          onUpdate(
            selectedContextTrack,
            upsertKeyframe(geometry, frameIndex, resolved.geom, { source: "manual" }),
          );
      } else if (geometry.type === "video_track_polygon") {
        const resolved = resolveVideoPolygonTrackAtFrame(geometry, frameIndex);
        if (resolved)
          onUpdate(
            selectedContextTrack,
            upsertPointsKeyframe(geometry, frameIndex, resolved.points),
          );
      } else if (geometry.type === "video_track_polyline") {
        const resolved = resolveVideoPolylineTrackAtFrame(geometry, frameIndex);
        if (resolved)
          onUpdate(
            selectedContextTrack,
            upsertPointsKeyframe(geometry, frameIndex, resolved.points),
          );
      }
    }, [contextWritesBlocked, frameIndex, onUpdate, selectedContextTrack, trackContext?.state]);
    const contextActions = useMemo<NonNullable<VideoTrackContextBarProps["actions"]>>(() => {
      if (!selectedContextTrack || !trackContext) return [];
      const actions: Array<NonNullable<VideoTrackContextBarProps["actions"]>[number]> = [];
      if (maskOutsideAction) {
        actions.push({
          id: "outside",
          label: maskOutsideAction,
          shortcut: "O",
          onClick: toggleManagedTrackOutside,
        });
      }
      if (contextWritesBlocked) return actions;
      const geometry = selectedContextTrack.geometry;
      if (trackContext.state === "interpolated" && onUpdate) {
        actions.push({ id: "materialize", label: "补关键帧", onClick: materializeContextKeyframe });
      }
      if (geometry.type === "video_track_bbox" && onUpdate) {
        const canRestore =
          trackContext.state === "outside" &&
          visibleKeyframesForTimeline(removeOutsideFrame(geometry, frameIndex)).length > 0;
        if (
          trackContext.state === "keyframe" ||
          trackContext.state === "interpolated" ||
          canRestore
        ) {
          actions.push({
            id: "outside",
            label: trackContext.state === "outside" ? "恢复显示" : "标记 outside",
            shortcut: "O",
            onClick: toggleManagedTrackOutside,
          });
        }
      }
      if (
        selectedManagedTrack &&
        onPropagateTrack &&
        trackContext.state !== "outside" &&
        trackContext.state !== "unavailable"
      ) {
        actions.push({
          id: "propagate",
          label: "延展轨迹",
          onClick: trackActions.propagateSelectedTrack,
        });
      }
      if (geometry.type === "video_track_bbox" && onOpenTrackWorkbench) {
        actions.push({
          id: "track-workbench",
          label: "轨迹操作…",
          onClick: onOpenTrackWorkbench,
        });
      }
      return actions;
    }, [
      contextWritesBlocked,
      frameIndex,
      maskOutsideAction,
      materializeContextKeyframe,
      onOpenTrackWorkbench,
      onPropagateTrack,
      onUpdate,
      selectedContextTrack,
      selectedManagedTrack,
      toggleManagedTrackOutside,
      trackActions,
      trackContext,
    ]);
    const seekContextFrame = useCallback(
      (frame: number) => {
        pausePlayback();
        seekToFrame(frame, { recordHistory: true });
      },
      [pausePlayback, seekToFrame],
    );

    useImperativeHandle(
      ref,
      () => ({
        ...controls,
        subscribeIssueNavigationInterrupt,
        captureIssueView: issueView.captureIssueView,
        waitForIssueViewReady: issueView.waitForIssueViewReady,
        beginIssueRestore: issueView.beginIssueRestore,
        getDrawingDraft,
        discardDrawingDraft,
        seekToKeyframe: seekManagedKeyframe,
        toggleSelectedTrackOutside: toggleManagedTrackOutside,
        toggleSelectedTrackOccluded: toggleManagedTrackOccluded,
        toggleSelectedTrackHidden: trackActions.toggleSelectedTrackHidden,
        toggleSelectedTrackLocked: trackActions.toggleSelectedTrackLocked,
        propagateSelectedTrack: trackActions.propagateSelectedTrack,
        normToClient,
        deleteSelectedTrackKeyframe,
        cycleInCategory,
        stepCategory,
        focusObject: (id) => runViewCommand(() => focusObject(id)),
        focusRegion,
      }),
      [
        controls,
        cycleInCategory,
        deleteSelectedTrackKeyframe,
        discardDrawingDraft,
        focusObject,
        focusRegion,
        getDrawingDraft,
        issueView.beginIssueRestore,
        issueView.captureIssueView,
        issueView.waitForIssueViewReady,
        normToClient,
        runViewCommand,
        seekManagedKeyframe,
        stepCategory,
        subscribeIssueNavigationInterrupt,
        toggleManagedTrackOccluded,
        toggleManagedTrackOutside,
        trackActions,
      ],
    );

    const beginPan = useCallback(
      (evt: ReactPointerEvent<HTMLDivElement>) => {
        if (evt.button === 2 && keypointDrawEnabled) return;
        const isSpacePan = evt.button === 0 && spacePan;
        const isPan = evt.button === 2 || isSpacePan;
        if (evt.button === 2) rightDownRef.current = { x: evt.clientX, y: evt.clientY };
        if (!isPan) return;
        evt.preventDefault();
        if (isSpacePan) onSpacePanDragStart?.();
        panRef.current = { x: evt.clientX, y: evt.clientY };
        evt.currentTarget.setPointerCapture?.(evt.pointerId);
        pausePlayback();
        setPanning(true);
      },
      [keypointDrawEnabled, onSpacePanDragStart, pausePlayback, spacePan],
    );

    const panPendingDeltaRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
    const panRafRef = useRef<number | null>(null);
    const resetPan = useWorkbenchFocusLoss(() => {
      if (panRafRef.current !== null) window.cancelAnimationFrame(panRafRef.current);
      panRafRef.current = null;
      panPendingDeltaRef.current = { dx: 0, dy: 0 };
      panRef.current = null;
      setPanning(false);
    });
    useLayoutEffect(resetPan, [resetPan, manifest?.task_id, videoTool, readOnly]);
    useEffect(
      () => () => {
        if (panRafRef.current !== null) window.cancelAnimationFrame(panRafRef.current);
      },
      [],
    );

    const onPointerMove = useCallback(
      (evt: ReactPointerEvent<HTMLDivElement>) => {
        const start = panRef.current;
        if (start) {
          const dx = evt.clientX - start.x;
          const dy = evt.clientY - start.y;
          panRef.current = { x: evt.clientX, y: evt.clientY };
          panPendingDeltaRef.current.dx += dx;
          panPendingDeltaRef.current.dy += dy;
          if (panRafRef.current === null) {
            panRafRef.current = window.requestAnimationFrame(() => {
              panRafRef.current = null;
              const { dx: accDx, dy: accDy } = panPendingDeltaRef.current;
              panPendingDeltaRef.current.dx = 0;
              panPendingDeltaRef.current.dy = 0;
              if (accDx !== 0 || accDy !== 0) {
                setVp((cur) => ({ ...cur, tx: cur.tx + accDx, ty: cur.ty + accDy }));
              }
            });
          }
          return;
        }
        if (isDraggingRef.current) return;
        showPlaybackOverlay();
        if (onCursorMove || pointsDrawEnabled || maskToolActive) {
          const rect = containerRef.current?.getBoundingClientRect();
          const pt = rect
            ? clientToVideoNorm(evt.clientX, evt.clientY, rect, vpRef.current, size)
            : null;
          const inFrame = pt && pt.x >= 0 && pt.x <= 1 && pt.y >= 0 && pt.y <= 1 ? pt : null;
          onCursorMove?.(inFrame);
          if (pointsDrawEnabled) setPointsCursor(inFrame);
          if (maskToolActive && !maskCompareActive) setMaskCursor(inFrame);
        }
        const maskStroke = maskStrokeRef.current;
        const maskLasso = maskLassoRef.current;
        const selectedTrackId = selectedManagedTrack?.geometry.track_id;
        const maskEditable =
          !!maskEditor &&
          canEditMask({
            taskReadOnly: !!readOnly || isPlaybackActive || maskCompareActive,
            annotationLocked: !!selectedMaskAnnotation?.is_locked,
            trackLocked: !!selectedTrackId && lockedTrackIds.has(selectedTrackId),
            segmentLocked: false,
            editorPhase:
              maskEditor.phase ??
              (maskEditor.dirty ? "dirty" : maskEditor.active ? "ready" : "idle"),
          });
        if (maskLasso && maskEditor && maskEditable) {
          const point = pointFromClientEvt(evt.clientX, evt.clientY);
          if (point) {
            const next: [number, number] = [point.x * size.w, point.y * size.h];
            const previous = maskLasso[maskLasso.length - 1];
            if (!previous || Math.hypot(next[0] - previous[0], next[1] - previous[1]) >= 1) {
              maskLasso.push(next);
              setMaskLassoPoints([...maskLasso]);
            }
          }
        } else if (maskStroke && maskEditor && maskEditable) {
          const point = pointFromClientEvt(evt.clientX, evt.clientY);
          if (point) {
            const x = point.x * size.w;
            const y = point.y * size.h;
            const dx = x - maskStroke.lastX;
            const dy = y - maskStroke.lastY;
            const distance = Math.hypot(dx, dy);
            const count = Math.max(1, Math.floor(distance / Math.max(1, maskEditor.radius / 2)));
            for (let index = 1; index <= count; index += 1) {
              const ratio = index / count;
              maskEditor.paintAt(maskStroke.lastX + dx * ratio, maskStroke.lastY + dy * ratio);
            }
            maskStrokeRef.current = { lastX: x, lastY: y };
          }
        } else {
          probeHover(evt.clientX, evt.clientY);
        }
      },
      [
        isPlaybackActive,
        lockedTrackIds,
        maskCompareActive,
        maskEditor,
        onCursorMove,
        pointFromClientEvt,
        pointsDrawEnabled,
        probeHover,
        readOnly,
        selectedMaskAnnotation,
        selectedManagedTrack,
        setVp,
        showPlaybackOverlay,
        size,
        maskToolActive,
        vpRef,
      ],
    );

    const endPan = useCallback(() => {
      if (maskStrokeRef.current) {
        maskStrokeRef.current = null;
        maskEditor?.endStroke();
      }
      const lasso = maskLassoRef.current;
      if (lasso) {
        maskLassoRef.current = null;
        setMaskLassoPoints([]);
        if (maskEditor && !maskCompareActive && lasso.length >= 3) {
          void maskEditor.runOperation(maskEditor.tool, {
            type: "polygon",
            points: lasso,
            value: maskEditor.tool === "lasso_subtract" ? 0 : 255,
          });
        }
      }
      panRef.current = null;
      setPanning(false);
    }, [maskCompareActive, maskEditor]);

    useEffect(() => {
      if (!maskCompareActive) return;
      if (maskStrokeRef.current) maskEditor?.endStroke();
      maskStrokeRef.current = null;
      maskLassoRef.current = null;
      setMaskLassoPoints([]);
      setMaskCursor(null);
    }, [maskCompareActive, maskEditor]);

    const onPointerLeave = useCallback(() => {
      clearHover();
      onCursorMove?.(null);
      setPointsCursor(null);
      setMaskCursor(null);
      schedulePlaybackOverlayHide();
    }, [clearHover, onCursorMove, schedulePlaybackOverlayHide]);

    const creationEnabled =
      (videoTool === "box" || videoTool === "track" || videoTool === "rotated-box") &&
      (!isVideoToolEnabled || isVideoToolEnabled(videoTool));
    const samProbeTool = isSamProbeTool(videoTool);
    const videoMaskBrushRing =
      maskToolActive && (maskEditor?.tool === "brush" || maskEditor?.tool === "erase");
    const videoCrosshairActive =
      issuePinDropArmed ||
      creationEnabled ||
      pointsDrawEnabled ||
      keypointDrawEnabled ||
      samProbeTool ||
      (maskToolActive && !videoMaskBrushRing);
    const videoStageCursor = videoCrosshairActive
      ? WORKBENCH_CROSSHAIR_CURSOR
      : videoTool === "select" && hoveredGpuId && !isDragging && !isPlaybackActive
        ? "pointer"
        : WORKBENCH_SELECT_CURSOR;

    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      el.style.setProperty("--video-stage-cursor", videoStageCursor);
    }, [videoStageCursor]);

    const cursorClass = issueNavigationPending
      ? "cursor-wait"
      : panning
        ? styles.rootPanning
        : spacePan
          ? styles.toolGrab
          : videoCrosshairActive
            ? styles.toolCrosshair
            : videoTool === "select"
              ? styles.toolSelect
              : "";

    const [showMinimap, setShowMinimap] = useState(true);
    const videoMinimapVisible = showMinimap && viewportSize.w > 0 && viewportSize.h > 0;
    const handleHeaderZoomIn = useCallback(() => {
      setVp((cur) => zoomViewportAroundCenter(cur, clampScale(cur.scale * 1.2), viewportSize));
    }, [setVp, viewportSize]);
    const handleHeaderZoomOut = useCallback(() => {
      setVp((cur) => zoomViewportAroundCenter(cur, clampScale(cur.scale / 1.2), viewportSize));
    }, [setVp, viewportSize]);
    const handleHeaderZoomPreset = useCallback(
      (targetScale: number) => {
        setVp(fitZoomPresetViewport(clampScale(targetScale), viewportSize, size));
      },
      [setVp, size, viewportSize],
    );
    const renderDisplayControl = useCallback(
      (
        controlId: ViewportDisplayControlId,
        { inPopover, controlId: domId }: { inPopover: boolean; controlId?: string },
      ) => {
        switch (controlId) {
          case "fillOpacity":
            if (!workbenchCommon || !onWorkbenchConfigChange) return null;
            return (
              <FillOpacityDisplayControl
                value={workbenchCommon.fillOpacity}
                onChange={(fillOpacity) => onWorkbenchConfigChange({ common: { fillOpacity } })}
                inPopover={inPopover}
                controlId={domId}
              />
            );
          case "strokeWidth":
            if (!workbenchCommon || !onWorkbenchConfigChange) return null;
            return (
              <StrokeWidthDisplayControl
                value={workbenchCommon.strokeWidth}
                onChange={(strokeWidth) => onWorkbenchConfigChange({ common: { strokeWidth } })}
                inPopover={inPopover}
                controlId={domId}
              />
            );
          case "objectColorMode":
            return <ObjectColorModeDisplayControl inPopover={inPopover} />;
          case "labelOverlay":
            if (!workbenchCommon || !onWorkbenchConfigChange) return null;
            return (
              <LabelOverlayDisplayControl
                common={workbenchCommon}
                onConfigChange={onWorkbenchConfigChange}
                inPopover={inPopover}
              />
            );
          case "videoTrajectory":
            return (
              <VideoTrajectoryDisplayControl
                showTrajectory={showTrackTrajectories}
                onToggleTrajectory={() => setShowTrackTrajectories((prev) => !prev)}
                inPopover={inPopover}
              />
            );
          case "mediaEnhance":
            if (!workbenchImage || !onWorkbenchConfigChange) return null;
            return (
              <MediaEnhanceDisplayControl
                image={workbenchImage}
                lockedFields={lockedFields}
                onConfigChange={onWorkbenchConfigChange}
                inPopover={inPopover}
              />
            );
          case "pixelSampling":
            if (!workbenchImage || !onWorkbenchConfigChange) return null;
            return (
              <PixelSamplingDisplayControl
                smoothImage={workbenchImage.smoothImage}
                lockedFields={lockedFields}
                inPopover={inPopover}
                controlId={domId}
                onToggle={() =>
                  onWorkbenchConfigChange({
                    image: { smoothImage: !workbenchImage.smoothImage },
                  })
                }
              />
            );
          case "focusSelection":
            if (!workbenchCommon || !onWorkbenchConfigChange) return null;
            return (
              <FocusSelectionDisplayControl
                enabled={workbenchCommon.focusSelectionEnabled}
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
        showMinimap,
        showTrackTrajectories,
        workbenchCommon,
        workbenchImage,
      ],
    );

    useEffect(() => {
      if (
        manifest?.task_id &&
        (frameSource === "webcodecs" || frameSource === "video-bitmap" || sourceStatus === "ready")
      ) {
        markWorkbenchPrimaryAssetReady(manifest.task_id);
      }
    }, [manifest?.task_id, frameSource, sourceStatus]);

    const combinedOverlayLabels = useMemo(
      () => (maskLabels.length === 0 ? frameViews.labels : [...frameViews.labels, ...maskLabels]),
      [frameViews.labels, maskLabels],
    );
    const annotationMaskRecords = useMemo(
      () => displayedMaskRecords.filter((record) => record.source === "annotation"),
      [displayedMaskRecords],
    );
    const selectedIdsSet = useMemo(() => new Set(selectedIds), [selectedIds]);
    const videoGpuCompareTiles = useMaskCompareViewportTiles(
      maskCompareStore,
      maskCompareViewport,
      unifiedGpuEnabled && videoGpuVectorActive,
    );
    const videoGpuVectorInput = useMemo<VideoGpuVectorOverlayInput | null>(() => {
      if (!unifiedGpuEnabled || size.w <= 0 || size.h <= 0) return null;
      return {
        imgW: size.w,
        imgH: size.h,
        visual,
        keypointSchema,
        entries: frameViews.entries,
        previews: showTrackTrajectories ? frameViews.previews : EMPTY_ENTRIES,
        ghost: frameViews.ghost,
        carryOverGhosts: frameViews.carryOverGhosts,
        occludedDotFillHex,
        excludedIds: videoGpuExcludedIds,
      };
    }, [
      frameViews.carryOverGhosts,
      frameViews.entries,
      frameViews.ghost,
      frameViews.previews,
      keypointSchema,
      occludedDotFillHex,
      showTrackTrajectories,
      size.h,
      size.w,
      unifiedGpuEnabled,
      videoGpuExcludedIds,
      visual,
    ]);
    const videoGpuMaskInput = useMemo<VideoGpuMaskOverlayInput | null>(() => {
      if (!unifiedGpuEnabled || size.w <= 0 || size.h <= 0) return null;
      return {
        imgW: size.w,
        imgH: size.h,
        visual,
        fadedOpacity: 0.35,
        objectColorState,
        videoMaskRecords: displayedMaskRecords.filter((rec) => rec.source !== "tracker"),
        compareTiles: videoGpuCompareTiles,
        excludedIds: videoGpuExcludedIds,
      };
    }, [
      displayedMaskRecords,
      objectColorState,
      size.h,
      size.w,
      unifiedGpuEnabled,
      videoGpuCompareTiles,
      videoGpuExcludedIds,
      visual,
    ]);
    const konvaTrackEntries = useMemo(
      () =>
        videoGpuVectorActive
          ? frameViews.entries.filter((entry) => videoGpuExcludedIds.has(entry.id))
          : frameViews.entries,
      [frameViews.entries, videoGpuExcludedIds, videoGpuVectorActive],
    );
    const konvaVideoMaskRecords = useMemo(
      () =>
        videoGpuVectorActive
          ? displayedMaskRecords.filter(
              (rec) => rec.source === "tracker" || videoGpuExcludedIds.has(rec.id),
            )
          : displayedMaskRecords,
      [displayedMaskRecords, videoGpuExcludedIds, videoGpuVectorActive],
    );
    const showMaskEditor = !maskCompareActive && maskToolActive;
    const activeMaskEditor = maskEditor?.active ? maskEditor : null;
    const handleAiSelect = useCallback((id: string) => onSelect?.(id), [onSelect]);
    const handleOverlaySeek = useCallback(
      (frame: number) => {
        showPlaybackOverlay();
        pausePlayback({ snapToGrid: false });
        seekToFrame(frame, { recordHistory: true });
      },
      [pausePlayback, seekToFrame, showPlaybackOverlay],
    );

    const dockSource = useVideoPlaybackDockModel({
      frameIndex,
      maxFrame,
      samplingStep,
      largeFrameStep,
      timebase,
      isPlaying: isPlaybackActive,
      jogPlayback,
      playbackError,
      onRetryPlayback: () => {
        onSourceRetry?.();
        controls.togglePlayback();
      },
      rate: sessionPlaybackRate,
      onRateChange: setSessionPlaybackRate,
      cachedRanges,
      loopRegion,
      propagateRange,
      trackerReview,
      segmentRange,
      bookmarks,
      chapters,
      issueFrames,
      globalTimelineDensity,
      selectedTrackTimeline: effectiveSelectedTrackTimeline,
      selectedTrackId: selectedContextTrack?.geometry.track_id ?? null,
      annotations,
      trackColorOverrides,
      onSeek: handleOverlaySeek,
      onSeekIssueFrame,
      onSeekByFrames: seekOverlayByFrames,
      onTogglePlay: controls.togglePlayback,
      onSeekKeyframe: (direction) => controls.seekToKeyframe(direction),
      onLoopRegionChange: (region) => {
        if (region) setNormalizedLoopRegion(region);
        else clearLoopRegion();
      },
      onSelectAnnotation: onSelect ? (annotationId) => onSelect(annotationId) : undefined,
    });

    if (isLoading || (sourceStatus === "preparing" && !manifest?.video_url)) {
      return (
        <div className={styles.loadingState}>
          <Icon name="loader2" className="spin" />{" "}
          {isLoading ? "加载视频信息…" : "正在核验并准备视频原件…"}
        </div>
      );
    }
    if (error || !manifest) {
      return (
        <div className={styles.errorState}>
          <Icon name="warning" size={28} /> 视频信息暂时不可用
        </div>
      );
    }
    if (sourceError) {
      return (
        <div className={styles.errorState} role="alert" data-testid="video-original-error">
          <Icon name="warning" size={28} />
          <CopyableError message={sourceError} />
          <Button size="sm" onClick={onSourceRetry}>
            重新准备视频
          </Button>
        </div>
      );
    }

    const annotationCommentBadgesInteractive =
      videoTool === "select" &&
      !pendingDrawing &&
      !isPlaybackActive &&
      !drag &&
      !pointsDraft.draft &&
      keypointDraft.length === 0 &&
      !maskToolActive &&
      !maskCompareActive &&
      !issuePinDropArmed &&
      !issueNavigationPending;

    const keyboardMenuTarget =
      !readOnly &&
      !keypointDrawEnabled &&
      !issuePinDropArmed &&
      !issueNavigationPending &&
      selectedAnnotation &&
      (isAnyVideoSingleFrame(selectedAnnotation) || isAnyVideoTrack(selectedAnnotation))
        ? selectedAnnotation
        : null;

    const canvas = (
      <div
        ref={setContainerNode}
        data-testid="video-konva-stage"
        data-video-unified-gpu={unifiedGpuEnabled}
        data-video-pixel-enhancement={needsPixelEnhancementPass(mediaEnhanceParams)}
        data-video-playback-backend={
          isPlaybackActive ? (videoGpuPresenting ? videoPresentation : "native") : undefined
        }
        data-video-overlay-backend={videoGpuVectorActive ? "webgpu" : "konva"}
        data-video-frame-source={
          frameSource === "webcodecs"
            ? "webcodecs"
            : frameSource === "video-bitmap"
              ? "native-bitmap"
              : "video"
        }
        data-video-precise-state={preciseSourceState}
        data-video-frame-index={frameIndex}
        data-video-draft-point-count={pointsDraft.draft?.points.length ?? 0}
        data-video-painted-frame-index={precisePaintedFrameIndex ?? -1}
        data-video-view-ready={issueView.viewReady ? "true" : "false"}
        data-video-view-center-x={issueViewport?.center_x}
        data-video-view-center-y={issueViewport?.center_y}
        data-video-view-zoom={issueViewport?.zoom}
        data-media-x={vp.tx}
        data-media-y={vp.ty}
        data-media-width={size.w * vp.scale}
        data-media-height={size.h * vp.scale}
        data-active-class={activeClass}
        className={`${styles.root} ${cursorClass}`}
        tabIndex={0}
        role="region"
        aria-label="视频标注画布"
        aria-haspopup={keyboardMenuTarget ? "menu" : undefined}
        onKeyDown={(event) => {
          if (!keyboardMenuTarget) return;
          openCanvasMenuFromKey(event, (x, y) => {
            setContextMenuTargetId(keyboardMenuTarget.id);
            contextMenu.openAt(x, y);
          });
        }}
        onContextMenu={handleContextMenu}
        onPointerDown={issuePinDropArmed || issueNavigationPending ? undefined : beginPan}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onPointerLeave={onPointerLeave}
        onDoubleClick={isPointsDrawTool || keypointDrawEnabled ? undefined : fitViewport}
      >
        <div className={styles.konvaHost}>
          <video
            ref={setVideoNode}
            data-testid="video-konva-source"
            src={manifest.video_url || undefined}
            poster={manifest.poster_url ?? undefined}
            crossOrigin="anonymous"
            preload="auto"
            playsInline
            className={`${styles.videoPlane}${videoGpuPresenting ? ` ${styles.videoPlaneGpuHidden}` : !isPlaybackActive && (displayBitmap || hideUnverifiedPausedVideo) ? ` ${styles.videoPlaneHidden}` : ""}${workbenchImage?.smoothImage === false ? ` ${styles.videoPlanePixelated}` : ""}`}
            // eslint-disable-next-line no-restricted-syntax -- GPU-composited video plane tracks viewport affine transform without 2D canvas blits.
            style={
              {
                "--video-w": `${size.w}px`,
                "--video-h": `${size.h}px`,
                "--video-tx": `${vp.tx}px`,
                "--video-ty": `${vp.ty}px`,
                "--video-scale": vp.scale,
                "--video-filter": workbenchImage?.cssImageFilter?.trim() || "none",
              } as CSSProperties
            }
          />
          <LazyVideoGpuUnderlay
            enabled={unifiedGpuEnabled || needsPixelEnhancementPass(mediaEnhanceParams)}
            forceWebGl2Fallback={!unifiedGpuEnabled}
            gpuSinkScopeKey={gpuSinkScopeKey}
            sourceIdentity={gpuSourceIdentity}
            canvasWidth={viewportSize.w || 1}
            canvasHeight={viewportSize.h || 1}
            panX={vp.tx}
            panY={vp.ty}
            scale={vp.scale}
            videoEl={videoEl}
            getPausedNativeFrame={getPausedNativeFrame}
            displayFrame={displayBitmap}
            frameIndex={frameIndex}
            preciseFrameIndex={frameSource === "webcodecs" ? frameIndex : null}
            onPreciseFramePainted={markPreciseFramePainted}
            framePresentation={framePresentation}
            onFramePresented={markFramePresented}
            imageWidth={size.w}
            imageHeight={size.h}
            isPlaybackActive={isPlaybackActive}
            imageSmoothingEnabled={workbenchImage?.smoothImage ?? true}
            mediaEnhance={mediaEnhanceParams}
            videoVectorInput={videoGpuVectorInput}
            videoMaskInput={videoGpuMaskInput}
            onPresentingChange={setVideoPresentation}
            onPickControllerChange={setGpuPickController}
          />
          <Stage
            ref={stageRef}
            width={viewportSize.w || 1}
            height={viewportSize.h || 1}
            x={vp.tx}
            y={vp.ty}
            scaleX={vp.scale}
            scaleY={vp.scale}
            onPointerDown={handleStagePointerDown}
            onDblClick={isPointsDrawTool ? commitPointsDraft : undefined}
          >
            <VideoKonvaMediaLayer
              videoEl={videoEl}
              bitmap={displayBitmap?.bitmap ?? null}
              frameIndex={frameIndex}
              preciseFrameIndex={frameSource === "webcodecs" ? frameIndex : null}
              onPreciseFramePainted={markPreciseFramePainted}
              framePresentation={framePresentation}
              onFramePresented={markFramePresented}
              size={size}
              viewport={viewportSize}
              isPlaybackActive={isPlaybackActive}
              smoothing={workbenchImage?.smoothImage ?? true}
              mediaFilter={workbenchImage?.cssImageFilter?.trim() || ""}
              externalGpuPresenting={videoGpuPresenting}
            />
            <Layer name="video-annotations" listening={false}>
              <VideoKonvaTracksLayer
                entries={konvaTrackEntries}
                hiddenEntryId={polyEditPreview?.id ?? null}
                previews={
                  !videoGpuVectorActive && showTrackTrajectories
                    ? frameViews.previews
                    : EMPTY_ENTRIES
                }
                ghost={videoGpuVectorActive ? null : frameViews.ghost}
                carryOverGhosts={videoGpuVectorActive ? EMPTY_ENTRIES : frameViews.carryOverGhosts}
                size={size}
                scale={vp.scale}
                visual={visual}
                keypointSchema={keypointSchema}
                isPlaybackActive={isPlaybackActive}
              />
              {konvaVideoMaskRecords.length > 0 && (
                <VideoKonvaMaskLayer
                  records={konvaVideoMaskRecords}
                  size={size}
                  scale={vp.scale}
                  visual={visual}
                />
              )}
              {!videoGpuVectorActive && maskCompareStore && (
                <MaskCompareTileLayer
                  as={Group}
                  store={maskCompareStore}
                  viewport={maskCompareViewport}
                />
              )}
            </Layer>
            {showMaskEditor &&
              (activeMaskEditor?.buffer ||
                maskOperationPreviewBuffer ||
                maskInstancePreviewBuffer) && (
                <Layer name="video-mask-editor" listening={false}>
                  {activeMaskEditor?.buffer && !maskOperationPreviewBuffer && (
                    <MaskOverlayLayer
                      as={Group}
                      buffer={activeMaskEditor.buffer}
                      revision={activeMaskEditor.revision}
                      imgW={size.w}
                      imgH={size.h}
                      opacity={visual.fillOpacitySelected}
                      color={maskEditorColor}
                      visible
                    />
                  )}
                  {maskOperationPreviewBuffer && (
                    <MaskOverlayLayer
                      as={Group}
                      buffer={maskOperationPreviewBuffer}
                      revision={maskEditor?.operationPreview?.id ?? 0}
                      imgW={size.w}
                      imgH={size.h}
                      opacity={visual.fillOpacitySelected}
                      color={MASK_OPERATION_PREVIEW_COLOR}
                      visible
                    />
                  )}
                  {maskInstancePreviewBuffer && (
                    <MaskOverlayLayer
                      as={Group}
                      buffer={maskInstancePreviewBuffer}
                      revision={maskEditor?.instanceOperationPreview?.id ?? 0}
                      imgW={size.w}
                      imgH={size.h}
                      opacity={visual.fillOpacitySelected}
                      color={MASK_INSTANCE_PREVIEW_COLOR}
                      visible
                    />
                  )}
                </Layer>
              )}
            <Layer name="video-labels" listening={frameAiBoxes.length > 0}>
              <VideoKonvaOverlayLayer
                pendingDraft={pendingDraft}
                labels={combinedOverlayLabels}
                size={size}
                scale={vp.scale}
                visual={visual}
                isPlaybackActive={isPlaybackActive}
                useBatchLabels={videoGpuVectorActive}
              />
              <VideoKonvaAiLayer
                boxes={frameAiBoxes}
                size={size}
                scale={vp.scale}
                selectedId={selectedId}
                listening={videoTool === "select" && !readOnly && !isDragging && !isPlaybackActive}
                visual={visual}
                onSelect={handleAiSelect}
              />
              {displayedSamMaskRecords.length > 0 && (
                <Group name="sam-native-mask-candidates" listening={false}>
                  {[...displayedSamMaskRecords]
                    .sort((left, right) => left.zOrder - right.zOrder)
                    .map((record) => (
                      <Group key={record.cacheKey} id={record.id} listening={false}>
                        <KonvaImage
                          image={record.image}
                          x={record.bounds.x * size.w}
                          y={record.bounds.y * size.h}
                          width={record.bounds.w * size.w}
                          height={record.bounds.h * size.h}
                          opacity={record.selected ? 0.58 : 0.28}
                          imageSmoothingEnabled={false}
                          listening={false}
                        />
                        {record.selected && (
                          <Rect
                            x={record.bounds.x * size.w}
                            y={record.bounds.y * size.h}
                            width={record.bounds.w * size.w}
                            height={record.bounds.h * size.h}
                            stroke={SAM_PROBE_STROKE}
                            strokeWidth={2 / vp.scale}
                            dash={[6 / vp.scale, 4 / vp.scale]}
                            listening={false}
                          />
                        )}
                      </Group>
                    ))}
                </Group>
              )}
            </Layer>
            <Layer ref={editLayerRef} name="video-edit">
              {showMaskEditor && maskLassoPoints.length > 1 && (
                <Line
                  name="mask-lasso-preview"
                  points={maskLassoPoints.flatMap(([x, y]) => [x, y])}
                  stroke={maskEditor?.tool === "lasso_subtract" ? "#f97316" : "#22c55e"}
                  strokeWidth={2 / vp.scale}
                  dash={[5 / vp.scale, 3 / vp.scale]}
                  lineCap="round"
                  lineJoin="round"
                  listening={false}
                />
              )}
              <VideoKonvaInteractionLayer
                size={size}
                scale={vp.scale}
                drag={drag}
                subscribeLiveDrag={subscribeLiveDrag}
                handleBox={handleBox}
                preview={preview}
                handleObb={handleObb}
                previewObb={previewObb}
                handleKeypoints={handleKeypoints}
                polyEditPreview={polyEditPreview}
                onResizeHandlePointerDown={interaction.onResizeHandlePointerDown}
                onObbResizePointerDown={interaction.onObbResizePointerDown}
                onObbRotatePointerDown={interaction.onObbRotatePointerDown}
                onKeypointPointerDown={interaction.onKeypointPointerDown}
              />
              {showMaskEditor &&
                maskCursor &&
                maskEditor &&
                (maskEditor.tool === "brush" || maskEditor.tool === "erase") && (
                  <Circle
                    name="video-mask-cursor"
                    x={maskCursor.x * size.w}
                    y={maskCursor.y * size.h}
                    radius={maskEditor.radius}
                    stroke={maskEditor.mode === "erase" ? "#64748b" : "#dc2626"}
                    strokeWidth={1.5 / vp.scale}
                    dash={[4 / vp.scale, 3 / vp.scale]}
                    listening={false}
                  />
                )}
              {pointsDraft.draft &&
                pointsDraft.draft.points.length > 0 &&
                (() => {
                  const hex = colorToHex(classColor(activeClass));
                  const isPolyline = !pointsDraft.draft.closed;
                  const ps = pointsDraft.draft.points;
                  const flat = ps.flatMap(([px, py]) => [px * size.w, py * size.h]);
                  if (pointsCursor) flat.push(pointsCursor.x * size.w, pointsCursor.y * size.h);
                  const canClose =
                    !isPolyline &&
                    ps.length >= 3 &&
                    !!pointsCursor &&
                    Math.hypot(pointsCursor.x - ps[0][0], pointsCursor.y - ps[0][1]) <=
                      CLOSE_DISTANCE;
                  return (
                    <Group name="points-draft" listening={false}>
                      <Line
                        points={flat}
                        closed={!isPolyline}
                        stroke={hex}
                        strokeWidth={1.5 / vp.scale}
                        dash={[6 / vp.scale, 4 / vp.scale]}
                        lineCap="round"
                        lineJoin="round"
                        fill={isPolyline ? undefined : hexToRgba(hex, visual.fillOpacity)}
                        listening={false}
                      />
                      {ps.map(([px, py], i) => (
                        <Circle
                          key={i}
                          x={px * size.w}
                          y={py * size.h}
                          radius={(i === 0 ? 4.5 : 3) / vp.scale}
                          fill={i === 0 && canClose ? hex : "white"}
                          stroke={hex}
                          strokeWidth={1.5 / vp.scale}
                          listening={false}
                        />
                      ))}
                    </Group>
                  );
                })()}
              {pendingPointsDraft &&
                (() => {
                  const hex = colorToHex(classColor(activeClass));
                  return (
                    <Group name="pending-points-draft" listening={false}>
                      <Line
                        points={pendingPointsDraft.points.flatMap(([px, py]) => [
                          px * size.w,
                          py * size.h,
                        ])}
                        closed={pendingPointsDraft.closed}
                        stroke={hex}
                        strokeWidth={2 / vp.scale}
                        dash={[6 / vp.scale, 4 / vp.scale]}
                        lineCap="round"
                        lineJoin="round"
                        fill={
                          pendingPointsDraft.closed ? hexToRgba(hex, visual.fillOpacity) : undefined
                        }
                        listening={false}
                      />
                      {pendingPointsDraft.points.map(([px, py], index) => (
                        <Circle
                          key={`pending-video-point-${index}`}
                          x={px * size.w}
                          y={py * size.h}
                          radius={3 / vp.scale}
                          fill="white"
                          stroke={hex}
                          strokeWidth={1.5 / vp.scale}
                          listening={false}
                        />
                      ))}
                    </Group>
                  );
                })()}
              {(keypointDraft.length > 0 || pendingKeypoints) &&
                (() => {
                  const points = pendingKeypoints ?? keypointDraft;
                  const pending = !!pendingKeypoints;
                  return (
                    <Group
                      name={pending ? "pending-keypoint-draft" : "keypoint-draft"}
                      listening={false}
                    >
                      {(keypointSchema?.edges ?? []).map(([from, to], index) => {
                        const a = points[from];
                        const b = points[to];
                        if (!a || !b || a.v === 0 || b.v === 0) return null;
                        return (
                          <Line
                            key={`keypoint-draft-edge-${index}`}
                            points={[a.x * size.w, a.y * size.h, b.x * size.w, b.y * size.h]}
                            stroke={colorToHex(classColor(activeClass))}
                            strokeWidth={1.5 / vp.scale}
                            dash={pending ? [6 / vp.scale, 4 / vp.scale] : undefined}
                            opacity={a.v === 1 || b.v === 1 ? 0.6 : 1}
                          />
                        );
                      })}
                      {points.map((point, index) => {
                        const color = keypointColorByIndex(index, keypointSchema);
                        return (
                          <Circle
                            key={`keypoint-draft-${index}`}
                            x={point.x * size.w}
                            y={point.y * size.h}
                            radius={(point.v === 0 ? 2.5 : 4) / vp.scale}
                            fill={
                              point.v === 2
                                ? color
                                : point.v === 1
                                  ? "white"
                                  : hexToRgba(color, 0.25)
                            }
                            stroke={point.v === 0 ? undefined : color}
                            strokeWidth={1.5 / vp.scale}
                          />
                        );
                      })}
                    </Group>
                  );
                })()}
              {!readOnly &&
                !isPlaybackActive &&
                selectedId &&
                (() => {
                  const entry = frameViews.entries.find((e) => e.id === selectedId);
                  if (!entry?.points) return null;
                  const ann = annotations.find((a) => a.id === selectedId);
                  const editablePoly =
                    ann &&
                    (isVideoPolygon(ann) ||
                      isVideoPolyline(ann) ||
                      isVideoPolygonTrack(ann) ||
                      isVideoPolylineTrack(ann));
                  if (!ann || !editablePoly) return null;
                  const livePoints = pointDrag?.current ?? entry.points;
                  const hex = colorToHex(entry.color);
                  return (
                    <Group name="poly-edit" listening={!isDragging}>
                      {livePoints.map(([px, py], i) => (
                        <Circle
                          key={i}
                          ref={(el) => {
                            polyVertexRefs.current[i] = el;
                          }}
                          x={px * size.w}
                          y={py * size.h}
                          radius={5 / vp.scale}
                          hitStrokeWidth={10 / vp.scale}
                          fill="white"
                          stroke={hex}
                          strokeWidth={1.5 / vp.scale}
                          perfectDrawEnabled={false}
                          shadowForStrokeEnabled={false}
                          onPointerDown={(e) =>
                            interaction.onVertexPointerDown(selectedId, i, livePoints, e)
                          }
                        />
                      ))}
                    </Group>
                  );
                })()}
              {pluginCandidates && pluginCandidates.length > 0 && (
                <PluginProposalOverlay
                  candidates={pluginCandidates}
                  width={size.w}
                  height={size.h}
                  scale={vp.scale}
                />
              )}
              {(samCandidates.length > 0 ||
                samSessionPoints.length > 0 ||
                samSessionBoxes.length > 0) && (
                <Group name="sam-candidates" listening={false}>
                  <VideoSamCandidateOverlay
                    candidates={samCandidates}
                    activeIdx={samActiveIdx}
                    previewAsBbox={videoTool === "magic-box"}
                    sessionPoints={samSessionPoints}
                    sessionBoxes={samSessionBoxes}
                    width={size.w}
                    height={size.h}
                    scale={vp.scale}
                  />
                </Group>
              )}
              {((issuePixelFeedbacks?.length ?? 0) > 0 ||
                issuePinDropArmed ||
                issueNavigationPending) && (
                <VideoKonvaIssueLayer
                  pixelIssues={(issuePixelFeedbacks ?? []).filter(
                    (f) => f.kind === "issue" && f.anchor_type === "pixel" && !!f.anchor_position,
                  )}
                  frameIndex={frameIndex}
                  size={size}
                  scale={vp.scale}
                  highlightId={issueHighlightId}
                  onPinClick={onIssuePinClick}
                  dropArmed={issuePinDropArmed || issueNavigationPending}
                  onDrop={issueNavigationPending ? undefined : onIssuePinDrop}
                />
              )}
            </Layer>
          </Stage>
          {creationScopeHint && (
            <div
              ref={creationScopeHintRef}
              data-testid="video-creation-scope-hint"
              data-source-frame-index={creationScopeHint.frameIndex}
              className="pointer-events-none absolute left-[var(--creation-scope-left)] top-[var(--creation-scope-top)] z-local-3 max-w-[calc(100%-16px)] rounded border border-border bg-card px-2 py-1 text-xs text-foreground shadow-sm"
              // eslint-disable-next-line no-restricted-syntax -- Position follows the actual creation preview through viewport transforms.
              style={
                {
                  "--creation-scope-left": `${creationScopeHint.left}px`,
                  "--creation-scope-top": `${creationScopeHint.top}px`,
                } as CSSProperties
              }
            >
              {creationScopeHint.text}
            </div>
          )}
          <div
            data-video-overlay
            className={styles.frameMarker}
            // eslint-disable-next-line no-restricted-syntax -- 帧矩形随 vp 动态变化,经 CSS 变量注入。
            style={
              {
                "--frame-left": `${vp.tx}px`,
                "--frame-top": `${vp.ty}px`,
                "--frame-w": `${size.w * vp.scale}px`,
                "--frame-h": `${size.h * vp.scale}px`,
              } as CSSProperties
            }
          />
          <VideoStageCommentBadges
            entries={frameViews.entries}
            maskRecords={annotationMaskRecords}
            annotations={annotations}
            counts={drag ? undefined : annotationCommentCounts}
            imgW={size.w}
            imgH={size.h}
            vp={vp}
            viewportSize={viewportSize}
            selectedIds={selectedIdsSet}
            onOpenAnnotationComments={onOpenAnnotationComments}
            interactive={annotationCommentBadgesInteractive}
          />
          {selectedAiBox && !readOnly && videoTool === "select" && (
            <SelectionOverlay
              box={selectedAiBox}
              isAi
              imgW={size.w}
              imgH={size.h}
              vp={vp}
              onAccept={() => onAcceptPrediction?.(selectedAiBox)}
              onReject={() => onRejectPrediction?.(selectedAiBox)}
            />
          )}
        </div>
        <VideoQcWarnings warnings={qualityWarnings} />
        <ContextMenu
          open={contextMenu.open && contextMenuItems.length > 0}
          x={contextMenu.x}
          y={contextMenu.y}
          trigger={containerRef.current}
          items={contextMenuItems}
          onClose={closeContextMenu}
        />
        {videoMinimapVisible && (
          <Minimap
            imgW={size.w}
            imgH={size.h}
            vpSize={viewportSize}
            vp={vp}
            setVp={setVp}
            thumbnailUrl={manifest.poster_url ?? null}
            fileUrl={null}
            frameSource={
              pickMediaImageSource(isPlaybackActive, videoEl, displayBitmap?.bitmap ?? null) ?? null
            }
            frameVersion={frameIndex}
            isLive={isPlaybackActive}
            currentFrameIndex={frameIndex}
            maxFrame={maxFrame}
            cachedFrameRanges={cachedRanges}
            bottom={12}
          />
        )}
      </div>
    );
    return (
      <div ref={videoStageRootRef} className="relative flex min-h-0 flex-1 flex-col">
        <ViewportDisplayHeader
          surface="video"
          userId={userId}
          renderControl={renderDisplayControl}
          leadingSlot={
            reviewDisplayMode !== undefined && onSetReviewDiffMode ? (
              <ReviewDiffModeControl
                diffMode={reviewDisplayMode}
                onSetDiffMode={onSetReviewDiffMode}
              />
            ) : undefined
          }
          contextSlot={
            <VideoTrackContextBar
              inline
              frameIndex={frameIndex}
              track={
                selectedContextTrack
                  ? {
                      numberLabel: (() => {
                        const num = deriveTrackNumber(videoTracks).get(selectedContextTrack.id);
                        return num != null ? `#${num}` : null;
                      })(),
                      className: selectedContextTrack.class_name,
                      shortId: shortTrackId(selectedContextTrack.geometry.track_id),
                      color:
                        effectiveSelectedTrackColor ?? classColor(selectedContextTrack.class_name),
                      locked: contextTrackLocked,
                      hidden: Boolean(hiddenTrackIds?.has(selectedContextTrack.geometry.track_id)),
                      readOnly,
                    }
                  : null
              }
              context={trackContext}
              onSeekFrame={seekContextFrame}
              actions={contextActions}
            />
          }
          trailingSlot={
            <ViewportZoomControl
              scale={vp.scale}
              onZoomOut={handleHeaderZoomOut}
              onZoomIn={handleHeaderZoomIn}
              onFit={fitViewport}
              onZoomPreset={handleHeaderZoomPreset}
            />
          }
        />
        <VideoTrackContextBanners
          hasTrack={Boolean(selectedContextTrack)}
          trackerReview={trackerReview}
          reviewReference={reviewReference}
          stickyHint={contextWritesBlocked ? null : stickyTrackHint}
        />
        <div className="relative flex min-h-0 flex-1 flex-col">
          {canvas}
          {overlays}
        </div>
        <PlaybackDock
          source={dockSource}
          layout={dockLayout}
          onLayoutChange={handleDockLayoutChange}
          tabs={dockTabs}
          onTabsChange={setDockTabs}
          maxTimelineHeight={maxTimelineHeight}
          constrainedReason={constrainedReason}
          timelineWindow={timelineWindow}
          onTimelineWindowUserChange={setTimelineWindow}
          banner={
            trackerReview ? (
              <div
                data-workbench-tracker-review=""
                className="flex min-h-(--sc-ctrl-h-sm) min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border bg-card px-(--sc-pad-box-x) text-xs text-card-foreground"
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
              >
                <span
                  data-testid="timeline-tracker-review-scope"
                  data-review-job-id={trackerReview.jobId}
                  className="font-sans tabular-nums"
                >
                  审阅 {trackerReview.scope.instanceIds.length} 个目标 · F
                  {trackerReview.scope.fromFrame}–F{trackerReview.scope.toFrame} · 所选待审{" "}
                  {trackerReview.selectedPending} · 全部待审 {trackerReview.jobPending}
                </span>
                {trackerReview.remainingIntervals.length > 0 && (
                  <div className="flex min-w-0 max-w-full items-center gap-1 overflow-x-auto [scrollbar-width:none]">
                    <span className="shrink-0 text-muted-foreground">剩余</span>
                    {trackerReview.remainingIntervals.map(({ fromFrame, toFrame }) => (
                      <Button
                        key={`${fromFrame}:${toFrame}`}
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={!onSeekReviewFrame}
                        data-testid={`timeline-tracker-review-remaining-${fromFrame}-${toFrame}`}
                        aria-label={`查看剩余区间 F${fromFrame}–F${toFrame}`}
                        onClick={() => onSeekReviewFrame?.(fromFrame)}
                        className="shrink-0 font-sans tabular-nums"
                      >
                        F{fromFrame}–F{toFrame}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            ) : undefined
          }
          testId="video-playback-dock"
        />
      </div>
    );
  },
);
