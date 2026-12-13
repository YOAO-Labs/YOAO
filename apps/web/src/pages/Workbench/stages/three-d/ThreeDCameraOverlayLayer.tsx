import type { CameraPanelState } from "@/api/auth";
import type { AnnotationResponse, SensorCalibration } from "@/types";
import type { FloatingPanelBounds } from "../../shell/useDragMove";
import FloatingCameraPanel from "./FloatingCameraPanel";
import type { DisplayedCameraTelemetry } from "./pointCloudTiming";
import { extractOriginalContentId } from "./pointCloudTiming";
import type { SceneBox } from "./PointCloudScene";
import type { Anchor } from "./geometry/cameraAnchor";
import {
  CAMERA_STACK_VISIBLE,
  HORIZONTAL_ANCHOR_CLASS,
  SIDE_RAIL_ANCHORS,
} from "./ThreeDWorkbench.helpers";

const CAMERA_LAYER = "absolute inset-0 z-local-3 pointer-events-none";
const CAM_GROUP =
  "absolute flex gap-2.5 max-h-[calc(100%-24px)] overflow-visible pointer-events-none [&>*]:pointer-events-auto";
const SIDE_RAIL_BASE =
  "absolute top-[calc(var(--top-toolbar-height)+8px)] bottom-3 flex flex-col justify-center gap-2.5 overflow-visible pointer-events-none [&>*]:pointer-events-auto";
const SIDE_RAIL_CLASS = {
  left: `${SIDE_RAIL_BASE} left-3 items-start`,
  right: `${SIDE_RAIL_BASE} right-3 items-end`,
} as const;

export function computeFloatingCameraPanelWidth(viewportHeight: number | null): number {
  if (viewportHeight == null || !Number.isFinite(viewportHeight) || viewportHeight >= 460) {
    return 210;
  }
  return Math.max(128, Math.min(210, Math.round((viewportHeight - 88) * 0.56)));
}

export interface ThreeDCameraViewItem {
  role: string;
  name: string;
  image_url?: string | null;
  width?: number | null;
  height?: number | null;
  original_identity?: { content_id?: string | null } | null;
  calibration?: SensorCalibration | null;
}

export interface ThreeDCameraOverlayLayerProps {
  showFloatingPanels: boolean;
  excludedRole?: string | null;
  excludedRoles?: ReadonlySet<string>;
  frameIndex?: number | null;
  playbackActive?: boolean;
  onDisplayedImageChange?: (detail: DisplayedCameraTelemetry) => void;
  cameraGroups: readonly (readonly [Anchor, ThreeDCameraViewItem[]])[];
  boxes: SceneBox[];
  highlightedIds: Set<string>;
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  cameraAnnotationsByRole?: Readonly<Record<string, readonly AnnotationResponse[]>>;
  selectedCameraAnnotationId?: string | null;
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
  onOpenCamera2D: (role: string, annotationId?: string) => void;
  onSplitCamera?: (role: string) => void;
  canSplit?: boolean;
  splitDisabledReason?: string | null;
}

const EMPTY_CAMERA_ANNOTATIONS: readonly AnnotationResponse[] = [];

export function ThreeDCameraOverlayLayer({
  showFloatingPanels,
  excludedRole = null,
  excludedRoles,
  frameIndex = null,
  playbackActive = false,
  onDisplayedImageChange,
  cameraGroups,
  boxes,
  highlightedIds,
  onSelectBox,
  cameraAnnotationsByRole,
  selectedCameraAnnotationId = null,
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
  onOpenCamera2D,
  onSplitCamera,
  canSplit = true,
  splitDisabledReason = null,
}: ThreeDCameraOverlayLayerProps) {
  if (!showFloatingPanels) return null;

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
      cameraAnnotations={cameraAnnotationsByRole?.[cam.role] ?? EMPTY_CAMERA_ANNOTATIONS}
      selectedCameraAnnotationId={selectedCameraAnnotationId}
      onOpenCamera2D={onOpenCamera2D}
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
      onSplit={onSplitCamera ? () => onSplitCamera(cam.role) : undefined}
      canSplit={canSplit}
      splitDisabledReason={splitDisabledReason}
      onEnlarge={() => onOpenCamera2D(cam.role)}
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

  const isExcluded = (role: string) => role === excludedRole || Boolean(excludedRoles?.has(role));

  const horizontalGroups = (["top", "bottom", "overflow"] as const)
    .map(
      (anchor) =>
        [anchor, (groupMap.get(anchor) ?? []).filter((cam) => !isExcluded(cam.role))] as const,
    )
    .filter(([, cams]) => cams.length > 0);
  const sideRails = (["left", "right"] as const)
    .map((side) => {
      const items: Array<{ cam: ThreeDCameraViewItem; index: number }> = [];
      for (const anchor of SIDE_RAIL_ANCHORS[side]) {
        const cams = groupMap.get(anchor);
        if (!cams) continue;
        cams.forEach((cam, index) => {
          if (!isExcluded(cam.role)) items.push({ cam, index });
        });
      }
      return [side, items] as const;
    })
    .filter(([, items]) => items.length > 0);

  return (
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
  );
}
