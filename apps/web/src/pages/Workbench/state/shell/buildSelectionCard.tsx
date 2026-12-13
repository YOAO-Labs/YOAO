import { useCallback, useMemo, type ComponentProps, type ReactNode } from "react";
import type { SelectedAnnotationCardProps } from "../../shell/SelectedAnnotationCard";
import { SelectionCardContent } from "../../shell/SelectionCardContent";
import { VideoTrackSidebarView } from "../../shell/VideoTrackSidebarView";
import type { FloatingPanelRect } from "../../shell/FloatingPanelShell";
import type { TrackFilter } from "../../stage/VideoTrackPanel";
import type { VideoTrackAnnotation } from "../../stage/videoStageTypes";
import type { TrackerSourceAnnotation } from "../useTrackerSeedCollection";
import { resolveVideoSelectionCardCollapsed } from "../useWorkbenchShellModel.helpers";

export interface BuildSelectionCardParams {
  selectionCardEligible: boolean;
  selectionCount: number;
  selectedAiBox: ComponentProps<typeof SelectionCardContent>["selectedAiBox"];
  selectedAnnotationForPanel: ComponentProps<typeof SelectionCardContent>["ann"];
  stageKind: ComponentProps<typeof SelectionCardContent>["stageKind"];
  isLocked: boolean;
  selectedIds: string[];
  imageWidth: number | null;
  imageHeight: number | null;
  videoFps: number | null;
  videoFrameIndex: number;
  setVideoFrameIndex: (frameIndex: number) => void;
  attributeSchema: ComponentProps<typeof SelectionCardContent>["attributeSchema"];
  imageMaskPersistenceMode: ComponentProps<typeof SelectionCardContent>["imageMaskPersistenceMode"];
  userBoxes: ComponentProps<typeof SelectionCardContent>["userBoxes"];
  visibleAnnotations: ComponentProps<typeof SelectionCardContent>["visibleAnnotations"];
  videoBatchTracks: ComponentProps<typeof SelectionCardContent>["videoBatchTracks"];
  annotationsSnapshotRef: ComponentProps<typeof SelectionCardContent>["annotationsSnapshotRef"];
  classes: string[];
  hiddenVideoTrackIds: Set<string>;
  lockedVideoTrackIds: Set<string>;
  rasterMaskStatusById: ReadonlyMap<
    string,
    NonNullable<ComponentProps<typeof SelectionCardContent>["rasterMaskStatus"]>
  >;
  rasterMaskRetry: ComponentProps<typeof SelectionCardContent>["rasterMaskRetry"];
  videoMaskKeyframeActions: ComponentProps<typeof SelectionCardContent>["videoMaskKeyframeActions"];
  renderTrackCard: ReactNode;
  threeDSelectionCard?: ComponentProps<typeof SelectionCardContent>["threeDSelectionCard"];
  sceneTrackNumbers?: ComponentProps<typeof SelectionCardContent>["sceneTrackNumbers"];
  onOpenSceneTrackWorkbench?: ComponentProps<
    typeof SelectionCardContent
  >["onOpenSceneTrackWorkbench"];
  setSelectedId: ComponentProps<typeof SelectionCardContent>["setSelectedId"];
  handleSelectBox: ComponentProps<typeof SelectionCardContent>["handleSelectBox"];
  requestVideoTool: ComponentProps<typeof SelectionCardContent>["requestVideoTool"];
  onStartBatchChangeClass: ComponentProps<typeof SelectionCardContent>["onStartBatchChangeClass"];
  onJoinSelectedPolygons: ComponentProps<typeof SelectionCardContent>["onJoinSelectedPolygons"];
  onBatchPatchFlag: ComponentProps<typeof SelectionCardContent>["onBatchPatchFlag"];
  onBatchDelete: ComponentProps<typeof SelectionCardContent>["onBatchDelete"];
  onVideoBatchDelete: NonNullable<ComponentProps<typeof VideoTrackSidebarView>["onDeleteTracks"]>;
  onComposeTracks: NonNullable<ComponentProps<typeof VideoTrackSidebarView>["onComposeTracks"]>;
  onVideoBatchRename: ComponentProps<typeof SelectionCardContent>["onVideoBatchRename"];
  onStartChangeClass: ComponentProps<typeof SelectionCardContent>["onStartChangeClass"];
  onDeleteBox: ComponentProps<typeof SelectionCardContent>["onDeleteBox"];
  onUpdateAttributes: ComponentProps<typeof SelectionCardContent>["onUpdateAttributes"];
  onPatchShapeFlag: ComponentProps<typeof SelectionCardContent>["onPatchShapeFlag"];
  acceptPrediction: ComponentProps<typeof SelectionCardContent>["acceptPrediction"];
  rejectPrediction: ComponentProps<typeof SelectionCardContent>["rejectPrediction"];
  refinePrediction: ComponentProps<typeof SelectionCardContent>["refinePrediction"];
  openAnnotationConversion: ComponentProps<typeof SelectionCardContent>["openAnnotationConversion"];
  enterImageRasterMaskEdit: ComponentProps<typeof SelectionCardContent>["enterImageRasterMaskEdit"];
  toggleHiddenVideoTrack: ComponentProps<typeof SelectionCardContent>["toggleHiddenVideoTrack"];
  toggleLockedVideoTrack: ComponentProps<typeof SelectionCardContent>["toggleLockedVideoTrack"];
  openPropagateDialog: (source: TrackerSourceAnnotation | TrackerSourceAnnotation[]) => void;
  floatingSelectionPosition: FloatingPanelRect;
  onSelectionPositionChange: (patch: Partial<FloatingPanelRect>) => void;
  floatingSelectionCollapsed: boolean;
  trackerDialogOpen: boolean;
  videoTrackerContentVisible: boolean;
  tool: string;
  maskEditorTool: string;
  collapseSelectionCard: () => void;
  expandSelectionCard: () => void;
  secondaryBarHidden: boolean;
  canUseSecondaryInference: boolean;
  setSecondaryBarHidden: (hidden: boolean) => void;
}

export function buildSelectionCard(
  params: BuildSelectionCardParams,
): SelectedAnnotationCardProps | null {
  const {
    selectionCardEligible,
    selectionCount,
    selectedAiBox,
    selectedAnnotationForPanel,
    stageKind,
    isLocked,
    selectedIds,
    imageWidth,
    imageHeight,
    videoFps,
    videoFrameIndex,
    setVideoFrameIndex,
    attributeSchema,
    imageMaskPersistenceMode,
    userBoxes,
    visibleAnnotations,
    videoBatchTracks,
    annotationsSnapshotRef,
    classes,
    hiddenVideoTrackIds,
    lockedVideoTrackIds,
    rasterMaskStatusById,
    rasterMaskRetry,
    videoMaskKeyframeActions,
    renderTrackCard,
    threeDSelectionCard,
    sceneTrackNumbers,
    onOpenSceneTrackWorkbench,
    setSelectedId,
    handleSelectBox,
    requestVideoTool,
    onStartBatchChangeClass,
    onJoinSelectedPolygons,
    onBatchPatchFlag,
    onBatchDelete,
    onVideoBatchDelete,
    onComposeTracks,
    onVideoBatchRename,
    onStartChangeClass,
    onDeleteBox,
    onUpdateAttributes,
    onPatchShapeFlag,
    acceptPrediction,
    rejectPrediction,
    refinePrediction,
    openAnnotationConversion,
    enterImageRasterMaskEdit,
    toggleHiddenVideoTrack,
    toggleLockedVideoTrack,
    openPropagateDialog,
    floatingSelectionPosition,
    onSelectionPositionChange,
    floatingSelectionCollapsed,
    trackerDialogOpen,
    videoTrackerContentVisible,
    tool,
    maskEditorTool,
    collapseSelectionCard,
    expandSelectionCard,
    secondaryBarHidden,
    canUseSecondaryInference,
    setSecondaryBarHidden,
  } = params;

  if (!selectionCardEligible || selectionCount < 1) return null;
  if (stageKind === "3d" && !threeDSelectionCard && !selectedAiBox) return null;
  const multi = selectionCount > 1;
  const activeAnn =
    selectedAnnotationForPanel ??
    (threeDSelectionCard && threeDSelectionCard.kind !== "multi-box"
      ? threeDSelectionCard.annotation
      : null);
  const trackNum = activeAnn?.track_id ? sceneTrackNumbers?.get(activeAnn.track_id) : undefined;
  const baseTitle = selectedAiBox?.cls ?? activeAnn?.class_name ?? "选中标注";
  const title = multi
    ? `${selectionCount} 个已选中 · 批量`
    : trackNum != null
      ? `#${trackNum} ${baseTitle}`
      : baseTitle;

  const children = (
    <SelectionCardContent
      stageKind={stageKind}
      isLocked={isLocked}
      multi={multi}
      count={selectionCount}
      ann={selectedAnnotationForPanel}
      selectedAiBox={selectedAiBox}
      selectedIds={selectedIds}
      imageWidth={imageWidth}
      imageHeight={imageHeight}
      videoFps={videoFps}
      videoFrameIndex={videoFrameIndex}
      setVideoFrameIndex={setVideoFrameIndex}
      attributeSchema={attributeSchema}
      imageMaskPersistenceMode={imageMaskPersistenceMode}
      userBoxes={userBoxes}
      visibleAnnotations={visibleAnnotations}
      videoBatchTracks={videoBatchTracks}
      annotationsSnapshotRef={annotationsSnapshotRef}
      classes={classes}
      hiddenVideoTrackIds={hiddenVideoTrackIds}
      lockedVideoTrackIds={lockedVideoTrackIds}
      rasterMaskStatus={
        selectedAnnotationForPanel || selectedAiBox
          ? rasterMaskStatusById.get((selectedAnnotationForPanel ?? selectedAiBox)!.id)
          : undefined
      }
      rasterMaskRetry={rasterMaskRetry}
      videoMaskKeyframeActions={videoMaskKeyframeActions}
      renderTrackCard={renderTrackCard}
      threeDSelectionCard={threeDSelectionCard}
      sceneTrackNumbers={sceneTrackNumbers}
      onOpenSceneTrackWorkbench={onOpenSceneTrackWorkbench}
      setSelectedId={setSelectedId}
      handleSelectBox={handleSelectBox}
      requestVideoTool={requestVideoTool}
      onStartBatchChangeClass={onStartBatchChangeClass}
      onJoinSelectedPolygons={onJoinSelectedPolygons}
      onBatchPatchFlag={onBatchPatchFlag}
      onBatchDelete={onBatchDelete}
      onVideoBatchDelete={onVideoBatchDelete}
      onBatchTrack={() => openPropagateDialog(videoBatchTracks)}
      onComposeTracks={onComposeTracks}
      onVideoBatchRename={onVideoBatchRename}
      onStartChangeClass={onStartChangeClass}
      onDeleteBox={onDeleteBox}
      onUpdateAttributes={onUpdateAttributes}
      onPatchShapeFlag={onPatchShapeFlag}
      acceptPrediction={acceptPrediction}
      rejectPrediction={rejectPrediction}
      refinePrediction={refinePrediction}
      openAnnotationConversion={openAnnotationConversion}
      enterImageRasterMaskEdit={enterImageRasterMaskEdit}
      toggleHiddenVideoTrack={toggleHiddenVideoTrack}
      toggleLockedVideoTrack={toggleLockedVideoTrack}
      openPropagateDialog={(source) =>
        openPropagateDialog(
          Array.isArray(source)
            ? (source as TrackerSourceAnnotation[])
            : (source as TrackerSourceAnnotation),
        )
      }
    />
  );

  return {
    title,
    position: floatingSelectionPosition,
    onPositionChange: onSelectionPositionChange,
    collapsed:
      resolveVideoSelectionCardCollapsed(
        floatingSelectionCollapsed,
        trackerDialogOpen,
        videoTrackerContentVisible,
      ) ||
      (stageKind === "image" && tool === "mask" && maskEditorTool === "slice_mask"),
    onCollapse: collapseSelectionCard,
    onExpand: expandSelectionCard,
    secondaryBarHidden,
    onToggleSecondaryBar: canUseSecondaryInference
      ? () => setSecondaryBarHidden(!secondaryBarHidden)
      : undefined,
    children,
  };
}

export interface UseWorkbenchSelectionCardParams extends Omit<
  BuildSelectionCardParams,
  "renderTrackCard"
> {
  mode: "annotate" | "review";
  selectedId: string | null;
  meUserId: string | undefined;
  reviewDisplayMode: ComponentProps<typeof VideoTrackSidebarView>["reviewDisplayMode"];
  trackSectionCollapsed: boolean;
  setTrackSectionCollapsed: (collapsed: boolean) => void;
  requestVideoSelection: ComponentProps<typeof VideoTrackSidebarView>["onSelectVideoObject"];
  handleVideoUpdate: ComponentProps<typeof VideoTrackSidebarView>["onUpdate"];
  handleVideoConvertToBboxes: ComponentProps<typeof VideoTrackSidebarView>["onConvertToBboxes"];
  setVideoBatchTracks: (tracks: VideoTrackAnnotation[]) => void;
  trackerJobsByAnnotation: ComponentProps<typeof VideoTrackSidebarView>["trackerJobsByAnnotation"];
  onCancelTrackerJob: ComponentProps<typeof VideoTrackSidebarView>["onCancelTrackerJob"];
  trackColorOverrides: ComponentProps<typeof VideoTrackSidebarView>["trackColorOverrides"];
  setVideoTrackColor: ComponentProps<typeof VideoTrackSidebarView>["onSetTrackColor"];
  handleUpdateTrackAttributes: ComponentProps<
    typeof VideoTrackSidebarView
  >["onUpdateTrackAttributes"];
  handleUpdateKeyframeAttributes: ComponentProps<
    typeof VideoTrackSidebarView
  >["onUpdateKeyframeAttributes"];
  handlePropagateKeyframe: ComponentProps<typeof VideoTrackSidebarView>["onPropagateKeyframe"];
  onOpenTrackWorkbench?: () => void;
  samplingStep: number;
  propagateOverwrite: ComponentProps<typeof VideoTrackSidebarView>["propagateOverwrite"];
}

export function useWorkbenchSelectionCard(params: UseWorkbenchSelectionCardParams) {
  const {
    mode,
    selectedId,
    meUserId,
    reviewDisplayMode,
    trackSectionCollapsed,
    setTrackSectionCollapsed,
    requestVideoSelection,
    handleVideoUpdate,
    handleVideoConvertToBboxes,
    setVideoBatchTracks,
    trackerJobsByAnnotation,
    onCancelTrackerJob,
    trackColorOverrides,
    setVideoTrackColor,
    handleUpdateTrackAttributes,
    handleUpdateKeyframeAttributes,
    handlePropagateKeyframe,
    onOpenTrackWorkbench,
    samplingStep,
    propagateOverwrite,
    ...cardParams
  } = params;

  const renderVideoTrackSidebar = useCallback(
    (frameFilter: TrackFilter, view: "roster" | "card" | "panel" = "roster") => (
      <VideoTrackSidebarView
        annotations={cardParams.visibleAnnotations}
        selectedId={selectedId}
        selectedIds={cardParams.selectedIds}
        frameIndex={cardParams.videoFrameIndex}
        userId={meUserId ?? null}
        trackFilter={frameFilter}
        view={view}
        onOpenTrackWorkbench={onOpenTrackWorkbench}
        fps={cardParams.videoFps}
        imageWidth={cardParams.imageWidth}
        imageHeight={cardParams.imageHeight}
        readOnly={cardParams.isLocked}
        hiddenTrackIds={cardParams.hiddenVideoTrackIds}
        lockedTrackIds={cardParams.lockedVideoTrackIds}
        classes={cardParams.classes}
        onSelect={cardParams.handleSelectBox}
        onSelectVideoObject={requestVideoSelection}
        onToggleHiddenTrack={cardParams.toggleHiddenVideoTrack}
        onToggleLockedTrack={cardParams.toggleLockedVideoTrack}
        onSeekFrame={cardParams.setVideoFrameIndex}
        reviewDisplayMode={mode === "review" ? reviewDisplayMode : undefined}
        trackSectionCollapsed={trackSectionCollapsed}
        onSetTrackSectionCollapsed={setTrackSectionCollapsed}
        onChangeUserBoxClass={cardParams.onStartChangeClass}
        onRenameTracks={cardParams.onVideoBatchRename}
        onDeleteTracks={cardParams.onVideoBatchDelete}
        onUpdate={handleVideoUpdate}
        onConvertToBboxes={handleVideoConvertToBboxes}
        onComposeTracks={cardParams.onComposeTracks}
        onVideoBatchTracksChange={setVideoBatchTracks}
        trackerJobsByAnnotation={trackerJobsByAnnotation}
        onPropagateTrack={cardParams.openPropagateDialog}
        onOpenPropagateDialog={cardParams.openPropagateDialog}
        onCancelTrackerJob={onCancelTrackerJob}
        trackColorOverrides={trackColorOverrides}
        onSetTrackColor={setVideoTrackColor}
        attributeSchema={cardParams.attributeSchema}
        onUpdateTrackAttributes={handleUpdateTrackAttributes}
        onUpdateKeyframeAttributes={handleUpdateKeyframeAttributes}
        onPropagateKeyframe={handlePropagateKeyframe}
        samplingStep={samplingStep}
        propagateOverwrite={propagateOverwrite}
      />
    ),
    [
      cardParams.visibleAnnotations,
      selectedId,
      cardParams.selectedIds,
      cardParams.videoFrameIndex,
      meUserId,
      cardParams.isLocked,
      cardParams.hiddenVideoTrackIds,
      cardParams.lockedVideoTrackIds,
      cardParams.classes,
      cardParams.handleSelectBox,
      requestVideoSelection,
      cardParams.toggleHiddenVideoTrack,
      cardParams.toggleLockedVideoTrack,
      cardParams.setVideoFrameIndex,
      mode,
      reviewDisplayMode,
      cardParams.onStartChangeClass,
      cardParams.onVideoBatchRename,
      cardParams.onVideoBatchDelete,
      handleVideoUpdate,
      handleVideoConvertToBboxes,
      cardParams.onComposeTracks,
      setVideoBatchTracks,
      trackerJobsByAnnotation,
      cardParams.openPropagateDialog,
      onCancelTrackerJob,
      trackColorOverrides,
      setVideoTrackColor,
      cardParams.attributeSchema,
      handleUpdateTrackAttributes,
      handleUpdateKeyframeAttributes,
      handlePropagateKeyframe,
      onOpenTrackWorkbench,
      samplingStep,
      propagateOverwrite,
      cardParams.videoFps,
      cardParams.imageWidth,
      cardParams.imageHeight,
      trackSectionCollapsed,
      setTrackSectionCollapsed,
    ],
  );

  const selectionCard = useMemo<SelectedAnnotationCardProps | null>(
    () =>
      buildSelectionCard({
        ...cardParams,
        renderTrackCard: renderVideoTrackSidebar("current", "card"),
      }),
    [cardParams, renderVideoTrackSidebar],
  );

  return { renderVideoTrackSidebar, selectionCard };
}
