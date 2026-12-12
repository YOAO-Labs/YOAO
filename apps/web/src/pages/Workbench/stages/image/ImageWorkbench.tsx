import type { CommitPolygonSlice } from "../../stage/usePolygonSlice";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import type { PlaybackDockPreference } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { ImagePlaybackDock } from "./ImagePlaybackDock";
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
import type { PendingDrawing, SamPolarity, SamSubTool, Tool } from "../../state/useWorkbenchState";
import type { ImageViewportStore } from "../../state/useViewportTransform";
import type { KeypointDraftHandle, PolygonDraftHandle } from "../../stage/tools";
import type { UseMaskEditorReturn } from "../../state/useMaskEditor";
import type { ImageContextMenuClipboardActions } from "../../stage/imageStageContextMenu";
import type { RasterMaskRenderRecord } from "../../stage/shared/rasterMaskRender";
import type { RasterMaskRecordStatus } from "../../stage/shared/useRasterMaskRecords";
import type { MaskCompareTileStore } from "../../stage/shared/maskCompareTileStore";
import type { WorkbenchImageSource } from "../../stage/imagePyramid";
import { workbenchImagePreviewUrl } from "../../stage/useWorkbenchImageSource";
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
  playbackDock?: PlaybackDockPreference;
  onPlaybackDockChange?: (next: PlaybackDockPreference) => void;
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
  playbackDock,
  onPlaybackDockChange,
  reviewDiffMode,
  onSetReviewDiffMode,
}: ImageWorkbenchProps) {
  const vp = useStore(imageViewport);
  const setVp = imageViewport.setState;
  const stageRootRef = useRef<HTMLDivElement>(null);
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
    (controlId: ViewportDisplayControlId, { inPopover }: { inPopover: boolean }) => {
      switch (controlId) {
        case "fillOpacity":
          return (
            <FillOpacityDisplayControl
              value={workbenchConfig.common.fillOpacity}
              onChange={(fillOpacity) => onWorkbenchConfigChange({ common: { fillOpacity } })}
              inPopover={inPopover}
            />
          );
        case "strokeWidth":
          return (
            <StrokeWidthDisplayControl
              value={workbenchConfig.common.strokeWidth}
              onChange={(strokeWidth) => onWorkbenchConfigChange({ common: { strokeWidth } })}
              inPopover={inPopover}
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
              onToggle={() =>
                onWorkbenchConfigChange({
                  image: { smoothImage: !workbenchConfig.image.smoothImage },
                })
              }
            />
          );
        case "neighborOverlay":
          return (
            <NeighborOverlayDisplayControl
              common={workbenchConfig.common}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "gridOverlay":
          return (
            <SnapGridDisplayControl
              enabled={workbenchConfig.image.snapToGrid}
              lockedFields={lockedFields}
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
          maskReadOnly={maskReadOnly || !!maskEditor?.tiledReadOnly}
          readOnly={readOnly}
          fileUrl={fileUrl}
          imageSource={imageSource}
          onRetryImagePyramid={onRetryImagePyramid}
          mediaKey={mediaKey}
          blurhash={blurhash}
          imageWidth={imageWidth}
          imageHeight={imageHeight}
          tool={tool}
          activeClass={activeClass}
          selectedId={selectedId}
          selectedIds={selectedIds}
          fadedAiIds={fadedAiIds}
          nudgeMap={nudgeMap}
          pendingGeomMap={pendingGeomMap}
          userBoxes={userBoxes}
          aiBoxes={aiBoxes}
          spacePan={spacePan}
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
          onCommitDrawing={onCommitDrawing}
          onPatchShapeFlag={onPatchShapeFlag}
          clipboardActions={clipboardActions}
          onCommitRotatedBbox={onCommitRotatedBbox}
          onCommitRotateBbox={onCommitRotateBbox}
          onSamPrompt={onSamPrompt}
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
                  bottom={12}
                />
              )}
              {overlays}
            </>
          }
        />
      </div>
      <ImagePlaybackDock
        stageRootRef={stageRootRef}
        taskId={taskId}
        hasSelection={selectedId !== null || selectedIds.length > 0}
        frameReady={stageGeom.imgW > 0}
        playbackActive={playbackActive}
        onPlaybackActiveChange={onPlaybackActiveChange}
        playbackBlockedReason={playbackBlockedReason}
        onNavigateSceneFrame={onNavigateSceneFrame}
        onRetryFrame={onRetryImagePyramid ? () => void onRetryImagePyramid() : undefined}
        dockPreference={playbackDock}
        onDockPreferenceChange={onPlaybackDockChange}
      />
    </div>
  );
}
