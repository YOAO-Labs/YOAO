import type { Dispatch, Ref, SetStateAction } from "react";
import { createPortal } from "react-dom";
import type { CameraPanelState } from "@/api/auth";
import { CopyableError } from "@/components/ui/CopyableError";
import type { useCameraAnnotationMembers } from "@/hooks/useCameraAnnotationMembers";
import type { useAnnotations } from "@/hooks/useTasks";
import type { SensorCalibration } from "@/types";

type TaskAnnotation = NonNullable<ReturnType<typeof useAnnotations>["data"]>[number];
import type { ThreeDTool } from "@/pages/Workbench/state/useWorkbenchState";
import type { FloatingPanelBounds } from "../../shell/useDragMove";
import CameraProjectionView from "./CameraProjectionView";
import FloatingCameraPanel from "./FloatingCameraPanel";
import type { DisplayedCameraTelemetry } from "./pointCloudTiming";
import { extractOriginalContentId } from "./pointCloudTiming";
import type { SceneBox } from "./PointCloudScene";
import type { Anchor } from "./geometry/cameraAnchor";
import type { SeedRect } from "./geometry/frustum";
import type { Psr } from "./geometry/triview";
import {
  CAMERA_STACK_VISIBLE,
  HORIZONTAL_ANCHOR_CLASS,
  SIDE_RAIL_ANCHORS,
} from "./ThreeDWorkbench.helpers";

const BTN =
  "appearance-none px-2.5 py-1 rounded-sm border border-border bg-background text-foreground cursor-pointer text-sm hover:border-strong hover:text-foreground disabled:text-muted-foreground/65 disabled:cursor-not-allowed disabled:opacity-65";
const BTN_ACTIVE =
  "border-strong! bg-selected! text-foreground! shadow-[inset_0_-2px_0_var(--sc-foreground)]";
const SELECT_CTL =
  "appearance-none min-w-[84px] px-1.5 py-1 rounded-sm border border-border bg-background text-foreground text-sm";
const DELETE_BTN =
  "appearance-none mt-1.5 px-2.5 py-1 rounded-sm border border-status-danger bg-transparent text-status-danger cursor-pointer text-sm hover:bg-status-danger-soft";
const CAMERA_LAYER = "absolute inset-0 z-local-3 pointer-events-none";
const CAM_GROUP =
  "absolute flex gap-2.5 max-h-[calc(100%-24px)] overflow-visible pointer-events-none [&>*]:pointer-events-auto";
const SIDE_RAIL_BASE =
  "absolute top-[calc(var(--top-toolbar-height)+8px)] bottom-3 flex flex-col justify-center gap-2.5 overflow-visible pointer-events-none [&>*]:pointer-events-auto";
const SIDE_RAIL_CLASS = {
  left: `${SIDE_RAIL_BASE} left-3 items-start`,
  right: `${SIDE_RAIL_BASE} right-3 items-end`,
} as const;
const CAM_MODAL =
  "fixed left-[var(--camera-edit-left)] top-[var(--camera-edit-top)] w-[var(--camera-edit-width)] h-[var(--camera-edit-height)] z-workbench-modal flex items-center justify-center overflow-hidden p-3 bg-black/70";
const CAM_MODAL_BODY =
  "relative flex w-fit max-w-full max-h-full flex-col gap-2 overflow-hidden p-3 rounded-md border border-border bg-card shadow-sm";

export function computeFloatingCameraPanelWidth(viewportHeight: number | null): number {
  if (viewportHeight == null || !Number.isFinite(viewportHeight) || viewportHeight >= 460) {
    return 210;
  }
  return Math.max(128, Math.min(210, Math.round((viewportHeight - 88) * 0.56)));
}
const CAM_MODAL_HEADER = "flex items-center justify-between gap-2 min-w-0 shrink-0";
const CAM_MODAL_CLOSE =
  "inline-flex h-(--sc-ctrl-h-xs) shrink-0 appearance-none items-center px-(--sc-ctrl-px-xs) rounded-sm border border-border bg-background text-foreground cursor-pointer text-xs leading-none whitespace-nowrap hover:border-strong hover:text-foreground";
const CAM_MODAL_TOOL_GROUP = "flex min-w-0 flex-wrap items-center gap-1.5";
const CAM_MODAL_SEED =
  "inline-flex h-(--sc-ctrl-h-xs) shrink-0 appearance-none items-center px-(--sc-ctrl-px-xs) rounded-sm border border-border bg-background text-foreground cursor-pointer text-xs leading-none whitespace-nowrap hover:border-strong hover:text-foreground";
const CAM_MODAL_SEED_ACTIVE =
  "border-strong! bg-selected! text-foreground! shadow-[inset_0_-2px_0_var(--sc-foreground)]";
const CAM_MODAL_MEMBER_BAR =
  "absolute bottom-9 left-4 right-4 z-local-1 flex flex-wrap items-center justify-center gap-2 pointer-events-none";
const CAM_MODAL_MEMBER_CARD =
  "flex flex-wrap items-center gap-2 rounded-md border border-border bg-card/95 px-2.5 py-1.5 text-sm text-foreground shadow-sm pointer-events-auto";
const CAM_MODAL_SWITCH =
  "absolute top-1/2 z-local-1 w-9 h-12 -translate-y-1/2 rounded-md border border-border bg-background text-foreground cursor-pointer hover:border-strong hover:text-foreground";
const CAM_MODAL_PREV = "left-4";
const CAM_MODAL_NEXT = "right-4";

export interface ThreeDCameraViewItem {
  role: string;
  name: string;
  image_url?: string | null;
  width?: number | null;
  height?: number | null;
  original_identity?: { content_id?: string | null } | null;
  calibration?: SensorCalibration | null;
}

type CameraMembersHandle = ReturnType<typeof useCameraAnnotationMembers>;
type CameraMemberData = NonNullable<CameraMembersHandle["data"]>;
type CameraMemberRecord = CameraMemberData["items"][number];
type CameraMemberBbox = NonNullable<CameraMemberData["projected_bbox"]>;

export interface ThreeDCameraOverlayLayerProps {
  showFloatingPanels: boolean;
  frameIndex?: number | null;
  playbackActive?: boolean;
  onDisplayedImageChange?: (detail: DisplayedCameraTelemetry) => void;
  cameraGroups: readonly (readonly [Anchor, ThreeDCameraViewItem[]])[];
  cameras: ThreeDCameraViewItem[];
  boxes: SceneBox[];
  highlightedIds: Set<string>;
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  bestCameraRole: string | null;
  getPointPositions?: () => Float32Array;
  depthOn: boolean;
  cameraPointDensity?: number;
  onCycleCameraPointDensity?: () => void;
  cameraEnhanceContrast?: boolean;
  onToggleCameraEnhanceContrast?: () => void;
  onMoveToCameraPose?: (calibration: SensorCalibration) => void;
  autoCollapseCameras: boolean;
  qualitySafeFloatBounds: FloatingPanelBounds | null;
  cameraPanels: Record<string, CameraPanelState>;
  onCameraPanelPosition: (role: string, pos: { x: number; y: number } | null) => void;
  onCameraPanelCollapsed: (role: string, collapsed: boolean) => void;
  enlargedCam: ThreeDCameraViewItem | null;
  calibrationSheetOpen: boolean;
  cameraModalRef: Ref<HTMLDivElement>;
  setEnlargedRole: Dispatch<SetStateAction<string | null>>;
  readOnly: boolean;
  boxPlaceClass: string | null;
  seedMode: boolean;
  setSeedMode: Dispatch<SetStateAction<boolean>>;
  manualBboxMode: boolean;
  setManualBboxMode: Dispatch<SetStateAction<boolean>>;
  setBoxCreationIssue: Dispatch<SetStateAction<string | null>>;
  boxCreationSaving: boolean;
  boxCreationIssue: string | null;
  enlargedCalibrationSource?: {
    calibration?: SensorCalibration | null;
    calibration_revision?: number | null;
    calibration_digest?: string | null;
  } | null;
  setCalibrationSheetOpen: Dispatch<SetStateAction<boolean>>;
  cycleEnlargedCamera: (delta: -1 | 1) => void;
  selectedAnn: TaskAnnotation | null;
  cameraMembers: CameraMembersHandle;
  enlargedCameraMember: CameraMemberRecord | null;
  onManualBboxCommit: (bbox: CameraMemberBbox) => Promise<void>;
  onManualVisibilityChange: (
    visibility: "visible" | "occluded" | "truncated" | "unknown",
  ) => Promise<void>;
  onDeleteManualBbox: () => Promise<void>;
  onSeedBox: (rect: SeedRect, calibration: SensorCalibration) => void;
  threeDTool: ThreeDTool;
  selectedPsrEditable: boolean;
  selectedBox: SceneBox | null;
  onEditPsr: (psr: Psr, commit: boolean) => void;
  onCancelCameraEdit: (boxId: string, original: Psr) => void;
  onCameraEditError: () => void;
}

export function ThreeDCameraOverlayLayer({
  showFloatingPanels,
  frameIndex = null,
  playbackActive = false,
  onDisplayedImageChange,
  cameraGroups,
  cameras,
  boxes,
  highlightedIds,
  onSelectBox,
  bestCameraRole,
  getPointPositions,
  depthOn,
  cameraPointDensity = 0,
  onCycleCameraPointDensity,
  cameraEnhanceContrast = false,
  onToggleCameraEnhanceContrast,
  onMoveToCameraPose,
  autoCollapseCameras,
  qualitySafeFloatBounds,
  cameraPanels,
  onCameraPanelPosition,
  onCameraPanelCollapsed,
  enlargedCam,
  calibrationSheetOpen,
  cameraModalRef,
  setEnlargedRole,
  readOnly,
  boxPlaceClass,
  seedMode,
  setSeedMode,
  manualBboxMode,
  setManualBboxMode,
  setBoxCreationIssue,
  boxCreationSaving,
  boxCreationIssue,
  enlargedCalibrationSource,
  setCalibrationSheetOpen,
  cycleEnlargedCamera,
  selectedAnn,
  cameraMembers,
  enlargedCameraMember,
  onManualBboxCommit,
  onManualVisibilityChange,
  onDeleteManualBbox,
  onSeedBox,
  threeDTool,
  selectedPsrEditable,
  selectedBox,
  onEditPsr,
  onCancelCameraEdit,
  onCameraEditError,
}: ThreeDCameraOverlayLayerProps) {
  const viewportHeight = qualitySafeFloatBounds
    ? Math.max(0, qualitySafeFloatBounds.bottom - qualitySafeFloatBounds.top)
    : null;
  const floatingPanelWidth = computeFloatingCameraPanelWidth(viewportHeight);
  const groupMap = new Map(cameraGroups);
  const renderCameraPanel = (cam: ThreeDCameraViewItem, index: number) => (
    <FloatingCameraPanel
      key={cam.role}
      role={cam.role}
      name={cam.name}
      imageUrl={cam.image_url}
      imageWidth={cam.width}
      imageHeight={cam.height}
      imageContentId={extractOriginalContentId(cam.image_url, cam.original_identity)}
      imageFrameIndex={frameIndex}
      playbackActive={playbackActive}
      onDisplayedImageChange={onDisplayedImageChange}
      calibration={cam.calibration}
      boxes={boxes}
      highlightedIds={highlightedIds}
      onSelectBox={onSelectBox}
      bestForSelected={cam.role === bestCameraRole}
      getPointPositions={getPointPositions}
      showDepth={depthOn}
      pointDensity={cameraPointDensity}
      onCyclePointDensity={onCycleCameraPointDensity}
      enhanceContrast={cameraEnhanceContrast}
      onToggleEnhanceContrast={onToggleCameraEnhanceContrast}
      onMoveToCameraPose={
        onMoveToCameraPose && cam.calibration
          ? () => onMoveToCameraPose(cam.calibration!)
          : undefined
      }
      onEnlarge={() => setEnlargedRole(cam.role)}
      panelWidth={floatingPanelWidth}
      autoCollapsed={autoCollapseCameras || index >= CAMERA_STACK_VISIBLE}
      dragBounds={qualitySafeFloatBounds}
      position={
        cameraPanels[cam.role]?.x != null && cameraPanels[cam.role]?.y != null
          ? {
              x: cameraPanels[cam.role]!.x!,
              y: cameraPanels[cam.role]!.y!,
            }
          : null
      }
      collapsed={cameraPanels[cam.role]?.collapsed}
      onPositionChange={onCameraPanelPosition}
      onCollapsedChange={onCameraPanelCollapsed}
    />
  );

  const horizontalGroups = (["top", "bottom", "overflow"] as const)
    .map((anchor) => [anchor, groupMap.get(anchor) ?? []] as const)
    .filter(([, cams]) => cams.length > 0);
  const sideRails = (["left", "right"] as const)
    .map((side) => {
      const items: Array<{ cam: ThreeDCameraViewItem; index: number }> = [];
      for (const anchor of SIDE_RAIL_ANCHORS[side]) {
        const cams = groupMap.get(anchor);
        if (!cams) continue;
        cams.forEach((cam, index) => items.push({ cam, index }));
      }
      return [side, items] as const;
    })
    .filter(([, items]) => items.length > 0);

  return (
    <>
      {showFloatingPanels && (
        <div className={CAMERA_LAYER} data-testid="camera-panel-layer">
          {horizontalGroups.map(([anchor, cams]) => (
            <div key={anchor} className={`${CAM_GROUP} ${HORIZONTAL_ANCHOR_CLASS[anchor]}`}>
              {cams.map((cam, index) => renderCameraPanel(cam, index))}
            </div>
          ))}
          {sideRails.map(([side, items]) => (
            <div key={side} data-camera-rail={side} className={SIDE_RAIL_CLASS[side]}>
              {items.map(({ cam, index }) => renderCameraPanel(cam, index))}
            </div>
          ))}
        </div>
      )}

      {enlargedCam &&
        !calibrationSheetOpen &&
        createPortal(
          <div
            ref={cameraModalRef}
            className={CAM_MODAL}
            data-testid="camera-modal"
            onClick={() => setEnlargedRole(null)}
            role="presentation"
          >
            <div
              className={CAM_MODAL_BODY}
              data-testid="camera-modal-body"
              onClick={(e) => e.stopPropagation()}
              role="presentation"
            >
              <div className={CAM_MODAL_HEADER}>
                <div className={CAM_MODAL_TOOL_GROUP}>
                  {!readOnly && enlargedCam.calibration && boxPlaceClass && (
                    <button
                      type="button"
                      className={
                        seedMode ? `${CAM_MODAL_SEED} ${CAM_MODAL_SEED_ACTIVE}` : CAM_MODAL_SEED
                      }
                      onClick={() => {
                        setBoxCreationIssue(null);
                        setManualBboxMode(false);
                        setSeedMode((v) => !v);
                      }}
                      aria-pressed={seedMode}
                      title="在相机图上拖一个 2D 框,自动在 3D 里生成框(视锥选点拟合)"
                    >
                      {seedMode
                        ? boxCreationSaving
                          ? `正在保存 ${boxPlaceClass}`
                          : boxCreationIssue
                            ? `保存失败 · 重试 ${boxPlaceClass}`
                            : `连续种框 · ${boxPlaceClass} · 拖矩形`
                        : "种框 ⊹"}
                    </button>
                  )}
                  {enlargedCam.calibration && onMoveToCameraPose && (
                    <button
                      type="button"
                      className={CAM_MODAL_SEED}
                      onClick={() => {
                        onMoveToCameraPose(enlargedCam.calibration!);
                        setEnlargedRole(null);
                      }}
                    >
                      对齐 3D 视角
                    </button>
                  )}
                  {enlargedCam.calibration && onCycleCameraPointDensity && (
                    <button
                      type="button"
                      className={
                        cameraPointDensity > 0
                          ? `${CAM_MODAL_SEED} ${CAM_MODAL_SEED_ACTIVE}`
                          : CAM_MODAL_SEED
                      }
                      aria-pressed={cameraPointDensity > 0}
                      onClick={onCycleCameraPointDensity}
                    >
                      投影点云 {cameraPointDensity}%
                    </button>
                  )}
                  {onToggleCameraEnhanceContrast && (
                    <button
                      type="button"
                      className={
                        cameraEnhanceContrast
                          ? `${CAM_MODAL_SEED} ${CAM_MODAL_SEED_ACTIVE}`
                          : CAM_MODAL_SEED
                      }
                      aria-pressed={cameraEnhanceContrast}
                      onClick={onToggleCameraEnhanceContrast}
                    >
                      对比度增强
                    </button>
                  )}
                  {enlargedCalibrationSource?.calibration &&
                    enlargedCalibrationSource.calibration_revision &&
                    enlargedCalibrationSource.calibration_digest && (
                      <button
                        type="button"
                        className={CAM_MODAL_SEED}
                        onClick={() => {
                          setSeedMode(false);
                          setManualBboxMode(false);
                          setCalibrationSheetOpen(true);
                        }}
                      >
                        标定 · R{enlargedCalibrationSource.calibration_revision}
                      </button>
                    )}
                </div>
                <button
                  type="button"
                  className={CAM_MODAL_CLOSE}
                  onClick={() => setEnlargedRole(null)}
                >
                  关闭 ✕
                </button>
              </div>
              <div className="relative flex min-h-0 justify-center">
                {cameras.length > 1 && (
                  <>
                    <button
                      type="button"
                      className={`${CAM_MODAL_SWITCH} ${CAM_MODAL_PREV}`}
                      onClick={() => cycleEnlargedCamera(-1)}
                      title="上一视角"
                      aria-label="上一视角"
                    >
                      <span aria-hidden="true" className="text-control-xl leading-none">
                        ‹
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`${CAM_MODAL_SWITCH} ${CAM_MODAL_NEXT}`}
                      onClick={() => cycleEnlargedCamera(1)}
                      title="下一视角"
                      aria-label="下一视角"
                    >
                      <span aria-hidden="true" className="text-control-xl leading-none">
                        ›
                      </span>
                    </button>
                  </>
                )}
                {selectedAnn?.scene_track_id && enlargedCam.calibration && (
                  <div className={CAM_MODAL_MEMBER_BAR}>
                    <div className={CAM_MODAL_MEMBER_CARD}>
                      <span className="font-medium">多相机 2D 成员</span>
                      {cameraMembers.query.isLoading ? (
                        <span className="text-muted-foreground">读取中…</span>
                      ) : cameraMembers.query.isError ? (
                        <span
                          role="alert"
                          className="text-status-caution"
                          title={
                            cameraMembers.query.error instanceof Error
                              ? cameraMembers.query.error.message
                              : "请检查相机标定与图像尺寸"
                          }
                        >
                          2D 成员不可用：
                          <CopyableError
                            message={
                              cameraMembers.query.error instanceof Error
                                ? cameraMembers.query.error.message
                                : "上下文读取失败"
                            }
                          />
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={manualBboxMode ? `${BTN} ${BTN_ACTIVE}` : BTN}
                            disabled={
                              readOnly || cameraMembers.busy || !cameraMembers.data?.track_revision
                            }
                            onClick={() => {
                              setSeedMode(false);
                              setManualBboxMode((value) => !value);
                            }}
                          >
                            {manualBboxMode
                              ? "退出 2D 编辑"
                              : enlargedCameraMember
                                ? "编辑 2D 框"
                                : "创建 2D 框"}
                          </button>
                          {!enlargedCameraMember && cameraMembers.data?.projected_bbox && (
                            <button
                              type="button"
                              className={BTN}
                              disabled={readOnly || cameraMembers.busy}
                              onClick={() =>
                                void onManualBboxCommit(cameraMembers.data!.projected_bbox!)
                              }
                            >
                              采用当前投影
                            </button>
                          )}
                          {enlargedCameraMember && (
                            <>
                              <select
                                className={SELECT_CTL}
                                value={enlargedCameraMember.visibility}
                                disabled={readOnly || cameraMembers.busy}
                                aria-label="2D 成员可见性"
                                onChange={(event) =>
                                  void onManualVisibilityChange(
                                    event.target.value as
                                      | "visible"
                                      | "occluded"
                                      | "truncated"
                                      | "unknown",
                                  )
                                }
                              >
                                <option value="visible">可见</option>
                                <option value="occluded">遮挡</option>
                                <option value="truncated">截断</option>
                                <option value="unknown">未知</option>
                              </select>
                              {enlargedCameraMember.residual && (
                                <span className="text-xs text-muted-foreground">
                                  IoU {enlargedCameraMember.residual.iou.toFixed(2)} · 边差{" "}
                                  {enlargedCameraMember.residual.max_edge_residual_px.toFixed(1)}px
                                </span>
                              )}
                              {enlargedCameraMember.relation_status === "stale" && (
                                <button
                                  type="button"
                                  className={BTN}
                                  disabled={readOnly || cameraMembers.busy}
                                  onClick={() => void onManualBboxCommit(enlargedCameraMember.bbox)}
                                >
                                  标定已变更 · 重新确认
                                </button>
                              )}
                              <button
                                type="button"
                                className={DELETE_BTN}
                                disabled={readOnly || cameraMembers.busy}
                                onClick={() => void onDeleteManualBbox()}
                              >
                                删除 2D 框
                              </button>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                )}
                <CameraProjectionView
                  name={enlargedCam.name}
                  imageUrl={enlargedCam.image_url}
                  imageWidth={enlargedCam.width}
                  imageHeight={enlargedCam.height}
                  calibration={enlargedCam.calibration}
                  boxes={boxes}
                  highlightedIds={highlightedIds}
                  onSelectBox={onSelectBox}
                  bestForSelected={enlargedCam.role === bestCameraRole}
                  getPointPositions={getPointPositions}
                  showDepth={depthOn}
                  pointDensity={cameraPointDensity}
                  enhanceContrast={cameraEnhanceContrast}
                  seedMode={seedMode && !manualBboxMode}
                  interactionDisabled={readOnly || boxCreationSaving || cameraMembers.busy}
                  onSeedBox={onSeedBox}
                  editableBox={
                    threeDTool === "select" && selectedPsrEditable && !seedMode && !manualBboxMode
                      ? selectedBox
                      : null
                  }
                  onEditPsr={onEditPsr}
                  onCancelEditPsr={onCancelCameraEdit}
                  onEditError={onCameraEditError}
                  manualBbox={enlargedCameraMember?.bbox ?? null}
                  manualBboxMode={manualBboxMode}
                  manualBboxStale={enlargedCameraMember?.relation_status === "stale"}
                  onManualBboxCommit={(bbox) => void onManualBboxCommit(bbox)}
                  expanded
                />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
