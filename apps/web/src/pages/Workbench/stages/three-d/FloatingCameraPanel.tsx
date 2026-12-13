import { memo, useCallback, useMemo } from "react";
import type { CSSProperties } from "react";
import {
  ChevronDown,
  Columns2,
  Compass,
  Contrast,
  Maximize2,
  RotateCcw,
  Sparkles,
} from "lucide-react";

import type { AnnotationResponse, SensorCalibration } from "@/types";

import {
  clampFloatingPosition,
  useDragMove,
  type FloatingPanelBounds,
  type FloatingPanelPoint,
} from "../../shell/useDragMove";
import { useElementStyle } from "@/components/ui/useElementStyle";
import CameraProjectionView from "./CameraProjectionView";
import type { DisplayedCameraTelemetry } from "./pointCloudTiming";
import type { SceneBox } from "./PointCloudScene";

const CAM_PANEL =
  "flex flex-col w-[var(--cam-panel-w,210px)] rounded-md border border-border bg-card shadow-sm overflow-hidden";
const CAM_PANEL_FLOATING =
  "fixed left-[var(--cam-panel-x)] top-[var(--cam-panel-y)] z-local-5 pointer-events-auto";
const CAM_PANEL_DRAGGING = "select-none";
const CAM_PANEL_BAR =
  "flex h-(--sc-ctrl-h-sm) shrink-0 items-center justify-between gap-0.5 px-1 border-b border-border cursor-grab";
const FLOAT_TOGGLE_BTN =
  "inline-flex h-5 min-w-5 shrink-0 appearance-none items-center justify-center gap-0.5 rounded-sm border-0 bg-transparent px-1 text-xs leading-none whitespace-nowrap text-muted-foreground cursor-pointer hover:bg-accent hover:text-foreground";
const CAM_PANEL_TAB =
  "inline-flex h-(--sc-ctrl-h-sm) appearance-none items-center rounded-md border border-border bg-card px-(--sc-ctrl-px-sm) py-0 text-secondary-foreground shadow-sm cursor-pointer text-sm leading-none whitespace-nowrap hover:bg-accent hover:text-foreground";

interface FloatingCameraPanelProps {
  role: string;
  name: string;
  imageUrl: string | null | undefined;
  imageWidth?: number | null;
  imageHeight?: number | null;
  imageContentId?: string | null;
  imageFrameIndex?: number | null;
  playbackActive?: boolean;
  onDisplayedImageChange?: (detail: DisplayedCameraTelemetry) => void;
  calibration?: SensorCalibration | null;
  boxes: SceneBox[];
  highlightedIds: Set<string>;
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  cameraAnnotations?: readonly AnnotationResponse[];
  selectedCameraAnnotationId?: string | null;
  onOpenCamera2D?: (role: string, annotationId?: string) => void;
  bestForSelected?: boolean;
  getPointPositions?: () => Float32Array;
  showDepth?: boolean;
  pointDensity?: number;
  onCyclePointDensity?: () => void;
  enhanceContrast?: boolean;
  onToggleEnhanceContrast?: () => void;
  onMoveToCameraPose?: () => void;
  onSplit?: () => void;
  canSplit?: boolean;
  splitDisabledReason?: string | null;
  onEnlarge?: () => void;
  panelWidth?: number;
  autoCollapsed?: boolean;
  dragBounds?: FloatingPanelBounds | null;
  position?: FloatingPanelPoint | null;
  collapsed?: boolean;
  onPositionChange: (role: string, pos: FloatingPanelPoint | null) => void;
  onCollapsedChange: (role: string, collapsed: boolean) => void;
}

const DEFAULT_CAM_PANEL_WIDTH = 210;

export const FloatingCameraPanel = memo(function FloatingCameraPanel({
  role,
  name,
  pointDensity = 0,
  onCyclePointDensity,
  enhanceContrast = false,
  onToggleEnhanceContrast,
  onMoveToCameraPose,
  onSplit,
  canSplit = true,
  splitDisabledReason = null,
  onEnlarge,
  panelWidth = DEFAULT_CAM_PANEL_WIDTH,
  autoCollapsed = false,
  dragBounds,
  position = null,
  collapsed: collapsedProp,
  onPositionChange,
  onCollapsedChange,
  ...camProps
}: FloatingCameraPanelProps) {
  const collapsed = collapsedProp ?? autoCollapsed;
  const panelSize = useMemo(
    () => ({
      w: panelWidth,
      h: collapsed ? 28 : Math.max(112, Math.round(panelWidth * 0.8)),
    }),
    [collapsed, panelWidth],
  );
  const dragPosition = useMemo(
    () => position ?? { x: (dragBounds?.left ?? 0) + 12, y: (dragBounds?.top ?? 0) + 12 },
    [dragBounds?.left, dragBounds?.top, position],
  );

  const setCollapsed = useCallback(
    (next: boolean) => onCollapsedChange(role, next),
    [onCollapsedChange, role],
  );
  const setPosition = useCallback(
    (next: FloatingPanelPoint) => onPositionChange(role, next),
    [onPositionChange, role],
  );
  const freezeCurrentPosition = useCallback(
    (next: FloatingPanelPoint) => {
      if (!position) onPositionChange(role, next);
    },
    [onPositionChange, position, role],
  );
  const resetPosition = useCallback(() => onPositionChange(role, null), [onPositionChange, role]);
  const { handleProps, isDragging } = useDragMove({
    position: dragPosition,
    size: panelSize,
    bounds: dragBounds,
    onStart: freezeCurrentPosition,
    onChange: setPosition,
  });

  const rawFloatingPoint = position ?? (isDragging ? dragPosition : null);
  const floatingPoint = useMemo(
    () =>
      rawFloatingPoint ? clampFloatingPosition(rawFloatingPoint, panelSize, dragBounds) : null,
    [dragBounds, panelSize, rawFloatingPoint],
  );

  const panelRef = useElementStyle<HTMLDivElement>(
    useMemo(
      () =>
        ({
          "--cam-panel-w": `${panelWidth}px`,
          ...(floatingPoint
            ? {
                "--cam-panel-x": `${floatingPoint.x}px`,
                "--cam-panel-y": `${floatingPoint.y}px`,
              }
            : {}),
        }) as CSSProperties,
      [floatingPoint, panelWidth],
    ),
  );
  const tabRef = useElementStyle<HTMLDivElement>(
    floatingPoint
      ? ({
          "--cam-panel-x": `${floatingPoint.x}px`,
          "--cam-panel-y": `${floatingPoint.y}px`,
        } as CSSProperties)
      : undefined,
  );

  if (collapsed) {
    return (
      <div
        ref={tabRef}
        data-floating-camera-panel={role}
        className={`flex w-fit ${floatingPoint ? CAM_PANEL_FLOATING : ""}`}
      >
        <button
          type="button"
          className={CAM_PANEL_TAB}
          onClick={() => setCollapsed(false)}
          title="展开相机"
        >
          {name} ▸
        </button>
      </div>
    );
  }

  return (
    <div
      ref={panelRef}
      data-floating-camera-panel={role}
      className={[
        CAM_PANEL,
        floatingPoint ? CAM_PANEL_FLOATING : "",
        isDragging ? CAM_PANEL_DRAGGING : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-floating-panel
    >
      <div
        className={isDragging ? `${CAM_PANEL_BAR} !cursor-grabbing` : CAM_PANEL_BAR}
        onDoubleClick={resetPosition}
        title="拖动相机面板，双击归位"
        {...handleProps}
      >
        <div className="flex min-w-0 items-center gap-0.5">
          {onMoveToCameraPose && camProps.calibration && (
            <button
              type="button"
              className={FLOAT_TOGGLE_BTN}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onMoveToCameraPose();
              }}
              title="将 3D 主视角对齐到此相机位置"
              aria-label={`对齐 ${name} 3D 视角`}
            >
              <Compass className="size-3" aria-hidden="true" />
            </button>
          )}
          {onCyclePointDensity && camProps.calibration && (
            <button
              type="button"
              className={`${FLOAT_TOGGLE_BTN} font-sans tabular-nums ${pointDensity > 0 ? "bg-selected text-foreground" : ""}`}
              aria-pressed={pointDensity > 0}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onCyclePointDensity();
              }}
              title={`切换相机投影点云密度（当前 ${pointDensity}%）`}
              aria-label={`投影点云密度 ${pointDensity}%`}
            >
              <Sparkles className="size-3" />
              {pointDensity > 0 && <span>{pointDensity}%</span>}
            </button>
          )}
          {onToggleEnhanceContrast && (
            <button
              type="button"
              className={`${FLOAT_TOGGLE_BTN} ${enhanceContrast ? "bg-selected text-foreground" : ""}`}
              aria-pressed={enhanceContrast}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onToggleEnhanceContrast();
              }}
              title={enhanceContrast ? "关闭相机对比度增强" : "开启相机局部对比度增强"}
              aria-label={`${name}对比度增强`}
            >
              <Contrast className="size-3" />
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {onSplit && (
            <button
              type="button"
              disabled={!canSplit}
              data-testid={`camera-split-btn-${role}`}
              className={`${FLOAT_TOGGLE_BTN} disabled:cursor-not-allowed disabled:opacity-45`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onSplit();
              }}
              title={
                canSplit
                  ? `与 3D 并排查看 ${name}`
                  : (splitDisabledReason ?? "需要视口宽度 ≥ 1280px 以启用并排分屏")
              }
              aria-label={`并排查看 ${name}`}
            >
              <Columns2 className="size-3" />
            </button>
          )}
          {onEnlarge && (
            <button
              type="button"
              className={FLOAT_TOGGLE_BTN}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onEnlarge();
              }}
              title="放大相机"
              aria-label={`放大${name}`}
            >
              <Maximize2 className="size-3" />
            </button>
          )}
          {position && (
            <button
              type="button"
              className={FLOAT_TOGGLE_BTN}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                resetPosition();
              }}
              title="归位"
              aria-label={`归位${name}`}
            >
              <RotateCcw className="size-3" />
            </button>
          )}
          <button
            type="button"
            className={FLOAT_TOGGLE_BTN}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              setCollapsed(true);
            }}
            title="收起相机"
            aria-label={`收起${name}`}
          >
            <ChevronDown className="size-3" />
          </button>
        </div>
      </div>
      <CameraProjectionView
        role={role}
        name={name}
        pointDensity={pointDensity}
        enhanceContrast={enhanceContrast}
        {...camProps}
      />
    </div>
  );
});

export default FloatingCameraPanel;
