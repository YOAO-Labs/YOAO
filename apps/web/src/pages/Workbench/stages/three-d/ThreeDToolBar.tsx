import {
  Check,
  Circle,
  Eye,
  EyeOff,
  FlipHorizontal2,
  Lasso,
  Maximize2,
  Move,
  RotateCw,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/shadcn/ui/button";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Icon } from "@/components/ui/Icon";
import { StaticToolIcon } from "@/components/ui/WorkbenchToolIcon";
import { ContextToolbar, type ContextToolbarAction } from "../../shell/ContextToolbar";
import {
  ToolNoticeBanner,
  ToolPanelFooter,
  ToolPanelHeader,
  ToolPanelSection,
} from "../../shell/workbenchToolbarChrome";
import type { SceneTemporalScope, ThreeDTool } from "../../state/useWorkbenchState";
import {
  summarizeMeasurement,
  type MeasurementPath,
  type MeasurementSummary,
} from "./geometry/measurement";
import type { PointMaskDepthGate, PointMaskDrawConflictMode } from "./geometry/pointMaskOps";

export type ThreeDTransformMode = "translate" | "rotate" | "scale";
export type ThreeDPointMaskSelectMode = "rect" | "lasso" | "polygon" | "brush";

export interface ThreeDToolBarProps {
  tool: ThreeDTool;
  boxScope?: SceneTemporalScope;
  readOnly: boolean;
  transformMode: ThreeDTransformMode;
  onSetTransformMode: (mode: ThreeDTransformMode) => void;
  allowPitchRollGizmo?: boolean;
  onToggleAllowPitchRollGizmo?: () => void;
  hasSelectedBox: boolean;
  selectedBoxEditable: boolean;
  selectedBoxLabel?: string | null;
  onFitSizeAndBottom: () => void;
  onFitSize: () => void;
  onFitBottom: () => void;
  onFitYaw: () => void;
  onFlipHeading: () => void;
  activeClass: string;
  canPlaceBox?: boolean;
  boxPlaceClass?: string | null;
  boxCreationSaving?: boolean;
  boxCreationIssue?: string | null;
  isBoxSelecting?: boolean;
  activeClassBoxSize?: readonly [number, number, number];
  onChangeActiveClassBoxSize?: (size: [number, number, number]) => void;
  onResetActiveClassBoxSize?: () => void;
  onExitTool: () => void;
  pointMaskSelectMode: ThreeDPointMaskSelectMode;
  canPlacePointMask: boolean;
  onSetPointMaskSelectMode: (mode: ThreeDPointMaskSelectMode) => void;
  pointMaskDrawMode?: PointMaskDrawConflictMode;
  onSetPointMaskDrawMode?: (mode: PointMaskDrawConflictMode) => void;
  pointMaskDepthGate?: PointMaskDepthGate;
  onChangePointMaskDepthGate?: (patch: Partial<PointMaskDepthGate>) => void;
  pointMaskBrushRadiusPx?: number;
  onChangePointMaskBrushRadiusPx?: (radiusPx: number) => void;
  regionGrowRadiusM?: number;
  onChangeRegionGrowRadiusM?: (radiusM: number) => void;
  measurementDraftCount: number;
  measurementDraftSummary: MeasurementSummary | null;
  completedMeasurements: readonly MeasurementPath[];
  onCompleteMeasurement: () => void;
  onClearMeasurementDraft: () => void;
  onClearAllMeasurements: () => void;
  onToggleMeasurementVisible: (id: string) => void;
  onDeleteMeasurement: (id: string) => void;
}

const TRANSFORM_LABEL: Record<ThreeDTransformMode, string> = {
  translate: "平移 G",
  rotate: "旋转 R",
  scale: "缩放 T",
};

const SELECT_MODE_LABEL: Record<ThreeDPointMaskSelectMode, string> = {
  rect: "矩形",
  lasso: "套索",
  polygon: "多边形",
  brush: "3D 笔刷",
};

export function ThreeDToolBar({
  tool,
  boxScope,
  readOnly,
  transformMode,
  onSetTransformMode,
  allowPitchRollGizmo = false,
  onToggleAllowPitchRollGizmo,
  hasSelectedBox,
  selectedBoxEditable,
  selectedBoxLabel,
  onFitSizeAndBottom,
  onFitSize,
  onFitBottom,
  onFitYaw,
  onFlipHeading,
  activeClass,
  canPlaceBox = true,
  boxPlaceClass,
  boxCreationSaving = false,
  boxCreationIssue = null,
  isBoxSelecting = false,
  activeClassBoxSize,
  onChangeActiveClassBoxSize,
  onResetActiveClassBoxSize,
  onExitTool,
  pointMaskSelectMode,
  canPlacePointMask,
  onSetPointMaskSelectMode,
  pointMaskDrawMode = "unlabeled_only",
  onSetPointMaskDrawMode,
  pointMaskDepthGate,
  onChangePointMaskDepthGate,
  pointMaskBrushRadiusPx = 28,
  onChangePointMaskBrushRadiusPx,
  regionGrowRadiusM = 0.45,
  onChangeRegionGrowRadiusM,
  measurementDraftCount,
  measurementDraftSummary,
  completedMeasurements,
  onCompleteMeasurement,
  onClearMeasurementDraft,
  onClearAllMeasurements,
  onToggleMeasurementVisible,
  onDeleteMeasurement,
}: ThreeDToolBarProps) {
  if (tool === "select") {
    const canTransform = !readOnly && hasSelectedBox && selectedBoxEditable;
    const quickActions: ContextToolbarAction[] = [
      {
        id: "translate",
        label: "平移模式 (G)",
        icon: <Move className="size-3.5" />,
        active: transformMode === "translate",
        disabled: !canTransform,
        onSelect: () => onSetTransformMode("translate"),
      },
      {
        id: "rotate",
        label: "旋转模式 (R)",
        icon: <RotateCw className="size-3.5" />,
        active: transformMode === "rotate",
        disabled: !canTransform,
        onSelect: () => onSetTransformMode("rotate"),
      },
      {
        id: "scale",
        label: "缩放模式 (T)",
        icon: <Maximize2 className="size-3.5" />,
        active: transformMode === "scale",
        disabled: !canTransform,
        onSelect: () => onSetTransformMode("scale"),
      },
      {
        id: "fit",
        label: "一键贴合点云 (Z)",
        shortLabel: "一键贴合 (Z)",
        icon: <Sparkles className="size-3.5" />,
        disabled: !canTransform,
        onSelect: onFitSizeAndBottom,
      },
      {
        id: "flip-heading",
        label: "翻转朝向 180° (Shift+F)",
        shortLabel: "翻转 180°",
        icon: <FlipHorizontal2 className="size-3.5" />,
        disabled: !canTransform,
        onSelect: onFlipHeading,
      },
    ];

    return (
      <ContextToolbar
        key="3d:select"
        id="threed-select"
        label="3D 选择"
        panelSize="compact"
        summaryLabel="3D 选择常用设置"
        summary={
          <>
            <Icon name="cursor" size={14} />
            <span className="font-medium">{TRANSFORM_LABEL[transformMode]}</span>
            {selectedBoxLabel && (
              <span className="max-w-28 truncate text-xs leading-none text-muted-foreground">
                {selectedBoxLabel}
              </span>
            )}
          </>
        }
        quickActions={quickActions}
      >
        {(close) => (
          <div className="flex min-w-0 flex-col gap-3">
            <ToolPanelHeader
              icon={<Icon name="cursor" size={15} />}
              title="3D 选择与变换"
              subtitle={
                selectedBoxLabel ? `已选 ${selectedBoxLabel}` : "选中 3D 框后可切换变换与贴合"
              }
              hotkey="V"
              closeAriaLabel="收起 3D 选择设置"
              onClose={close}
            />
            <ToolPanelSection title="Gizmo 变换模式" first>
              <div className="flex flex-col gap-2">
                <SegmentedControl
                  value={transformMode}
                  disabled={!canTransform}
                  aria-label="3D 变换模式"
                  onValueChange={(next) => {
                    if (next !== null) onSetTransformMode(next);
                  }}
                >
                  <SegmentedControlItem value="translate">平移 G</SegmentedControlItem>
                  <SegmentedControlItem value="rotate">旋转 R</SegmentedControlItem>
                  <SegmentedControlItem value="scale">缩放 T</SegmentedControlItem>
                </SegmentedControl>
                {onToggleAllowPitchRollGizmo && (
                  <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>旋转解锁俯仰 / 翻滚轴</span>
                    <input
                      type="checkbox"
                      checked={allowPitchRollGizmo}
                      onChange={onToggleAllowPitchRollGizmo}
                      className="size-3.5 accent-primary"
                    />
                  </label>
                )}
              </div>
            </ToolPanelSection>
            <ToolPanelSection title="一键贴合">
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canTransform}
                  onClick={onFitSizeAndBottom}
                >
                  贴合 (Z)
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canTransform}
                  onClick={onFitSize}
                >
                  收尺寸 (Shift+Z)
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canTransform}
                  onClick={onFitBottom}
                >
                  贴地 (Alt+Z)
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canTransform}
                  title="点云稀疏时主轴可能反转 180°"
                  onClick={onFitYaw}
                >
                  朝向拟合（实验）
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canTransform}
                  title="将当前 3D 框朝向翻转 180°"
                  onClick={onFlipHeading}
                >
                  翻转 180° (Shift+F)
                </Button>
              </div>
            </ToolPanelSection>
            <ToolPanelFooter hint="双击框聚焦 · G/R/T 切模式 · Alt+方向键微调 · Shift+F 翻转" />
          </div>
        )}
      </ContextToolbar>
    );
  }

  if (tool === "box") {
    const resolvedBoxClass = boxPlaceClass ?? activeClass;
    const boxIcon = boxScope === "track" ? "3d-box-track" : "3d-box";
    const creationPhase = boxCreationSaving
      ? "saving"
      : boxCreationIssue
        ? "error"
        : isBoxSelecting
          ? "drawing"
          : "armed";

    return (
      <ContextToolbar
        key="3d:box"
        id="threed-box"
        label="3D 连续建框"
        panelSize="compact"
        summaryLabel="3D 连续建框设置"
        summary={
          <span
            data-testid={canPlaceBox ? "three-d-creation-status" : undefined}
            data-phase={canPlaceBox ? creationPhase : undefined}
            className="inline-flex items-center gap-2 leading-none"
          >
            <StaticToolIcon id={boxIcon} />
            {boxCreationIssue ? (
              <span className="truncate font-medium text-status-danger" title={boxCreationIssue}>
                {boxCreationIssue}
              </span>
            ) : (
              <>
                <span className="font-medium">连续建框</span>
                {resolvedBoxClass && (
                  <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-xs font-medium leading-none text-primary">
                    {resolvedBoxClass}
                  </span>
                )}
                {boxCreationSaving && (
                  <span className="text-xs leading-none text-status-caution">保存中…</span>
                )}
                {!boxCreationSaving && isBoxSelecting && (
                  <span className="text-xs leading-none text-muted-foreground">拟合中…</span>
                )}
              </>
            )}
          </span>
        }
        quickActions={[
          {
            id: "exit-box",
            label: "退出连续建框 (Esc)",
            icon: <Move className="size-3.5" />,
            onSelect: onExitTool,
          },
        ]}
      >
        {(close) => (
          <div className="flex min-w-0 flex-col gap-3">
            <ToolPanelHeader
              icon={<StaticToolIcon id={boxIcon} size={16} />}
              title="3D 连续建框"
              subtitle="单击按当前类别模板落框 · 拖拽框选点云自动拟合"
              hotkey="B"
              badge={activeClass || "待命"}
              badgeTone="info"
              closeAriaLabel="收起 3D 连续建框设置"
              onClose={close}
            />
            {activeClass && activeClassBoxSize && onChangeActiveClassBoxSize && (
              <ToolPanelSection title={`${activeClass} 默认尺寸 (m)`} first>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { label: "长 L", idx: 0 },
                      { label: "宽 W", idx: 1 },
                      { label: "高 H", idx: 2 },
                    ] as const
                  ).map(({ label, idx }) => (
                    <label
                      key={label}
                      className="flex flex-col gap-0.5 text-xs text-muted-foreground"
                    >
                      <span>{label}</span>
                      <input
                        type="number"
                        min={0.1}
                        max={30}
                        step={0.1}
                        aria-label={`${activeClass} 默认${label}`}
                        value={Number(activeClassBoxSize[idx].toFixed(2))}
                        onChange={(event) => {
                          const parsed = Number.parseFloat(event.target.value);
                          if (!Number.isFinite(parsed) || parsed <= 0) return;
                          const next: [number, number, number] = [
                            activeClassBoxSize[0],
                            activeClassBoxSize[1],
                            activeClassBoxSize[2],
                          ];
                          next[idx] = parsed;
                          onChangeActiveClassBoxSize(next);
                        }}
                        className="h-(--sc-ctrl-h-xs) w-full rounded-sm border border-border bg-background px-1.5 font-sans text-xs tabular-nums text-foreground"
                      />
                    </label>
                  ))}
                </div>
                {onResetActiveClassBoxSize && (
                  <div className="mt-1.5 flex justify-end">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={onResetActiveClassBoxSize}
                    >
                      恢复预设
                    </Button>
                  </div>
                )}
              </ToolPanelSection>
            )}
            <ToolPanelFooter hint="中键绕框旋转 · WASD+QE 漫游 · Esc 返回选择">
              <Button type="button" size="xs" variant="outline" onClick={onExitTool}>
                退出建框
              </Button>
            </ToolPanelFooter>
          </div>
        )}
      </ContextToolbar>
    );
  }

  if (tool === "point-mask") {
    return (
      <ContextToolbar
        key="3d:point-mask"
        id="threed-point-mask"
        label="3D 点云分割"
        panelSize="compact"
        summaryLabel="3D 点云分割设置"
        summary={
          <>
            <StaticToolIcon id="3d-point-mask" group="threed" />
            <span className="font-medium">{SELECT_MODE_LABEL[pointMaskSelectMode]}</span>
            <span className="text-xs leading-none text-muted-foreground">Alt 减点</span>
          </>
        }
        quickActions={[
          {
            id: "rect",
            label: "矩形选点",
            icon: <Square className="size-3.5" />,
            active: pointMaskSelectMode === "rect",
            disabled: !canPlacePointMask,
            onSelect: () => onSetPointMaskSelectMode("rect"),
          },
          {
            id: "lasso",
            label: "套索选点",
            icon: <Lasso className="size-3.5" />,
            active: pointMaskSelectMode === "lasso",
            disabled: !canPlacePointMask,
            onSelect: () => onSetPointMaskSelectMode("lasso"),
          },
          {
            id: "polygon",
            label: "多边形选点",
            icon: <StaticToolIcon id="polygon" group="threed" size={14} />,
            active: pointMaskSelectMode === "polygon",
            disabled: !canPlacePointMask,
            onSelect: () => onSetPointMaskSelectMode("polygon"),
          },
          {
            id: "brush",
            label: "3D 笔刷选点",
            icon: <Circle className="size-3.5" />,
            active: pointMaskSelectMode === "brush",
            disabled: !canPlacePointMask,
            onSelect: () => onSetPointMaskSelectMode("brush"),
          },
        ]}
      >
        {(close) => (
          <div className="flex min-w-0 flex-col gap-3">
            <ToolPanelHeader
              icon={<StaticToolIcon id="3d-point-mask" group="threed" size={16} />}
              title="3D 点云分割"
              subtitle="双击点云自动欧氏聚类生长"
              hotkey="P"
              closeAriaLabel="收起 3D 点云分割设置"
              onClose={close}
            />
            <ToolPanelSection title="选点方式" scope="preference" first>
              <SegmentedControl
                value={pointMaskSelectMode}
                disabled={!canPlacePointMask}
                aria-label="点云选点方式"
                onValueChange={(next) => {
                  if (next !== null) onSetPointMaskSelectMode(next);
                }}
              >
                <SegmentedControlItem value="rect">矩形</SegmentedControlItem>
                <SegmentedControlItem value="lasso">套索</SegmentedControlItem>
                <SegmentedControlItem value="polygon">多边形</SegmentedControlItem>
                <SegmentedControlItem value="brush">笔刷</SegmentedControlItem>
              </SegmentedControl>
              {pointMaskSelectMode === "brush" && onChangePointMaskBrushRadiusPx && (
                <div className="mt-2 flex flex-col gap-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted-foreground">笔刷半径</span>
                    <span className="font-sans tabular-nums text-foreground">
                      {pointMaskBrushRadiusPx} px
                    </span>
                  </div>
                  <input
                    type="range"
                    min={10}
                    max={80}
                    step={2}
                    aria-label="3D 笔刷半径"
                    value={pointMaskBrushRadiusPx}
                    onChange={(event) =>
                      onChangePointMaskBrushRadiusPx(Number.parseInt(event.target.value, 10))
                    }
                    className="w-full cursor-pointer accent-primary"
                  />
                </div>
              )}
            </ToolPanelSection>
            {onSetPointMaskDrawMode && (
              <ToolPanelSection title="冲突保护">
                <SegmentedControl
                  value={pointMaskDrawMode}
                  aria-label="点云分割冲突保护"
                  onValueChange={(next) => {
                    if (next !== null) onSetPointMaskDrawMode(next);
                  }}
                >
                  <SegmentedControlItem value="unlabeled_only">仅未标</SegmentedControlItem>
                  <SegmentedControlItem value="overwrite">覆盖</SegmentedControlItem>
                  <SegmentedControlItem value="overlay">叠加</SegmentedControlItem>
                </SegmentedControl>
              </ToolPanelSection>
            )}
            {pointMaskDepthGate && onChangePointMaskDepthGate && (
              <ToolPanelSection title="深度分层门控">
                <div className="flex flex-col gap-2">
                  <label className="flex cursor-pointer items-center justify-between text-xs text-muted-foreground">
                    <span>仅选取相机深度区间内点云</span>
                    <input
                      type="checkbox"
                      checked={pointMaskDepthGate.enabled}
                      onChange={() =>
                        onChangePointMaskDepthGate({ enabled: !pointMaskDepthGate.enabled })
                      }
                      className="size-3.5 accent-primary"
                    />
                  </label>
                  {pointMaskDepthGate.enabled && (
                    <div className="grid grid-cols-2 gap-1.5">
                      <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                        <span>近端 (m)</span>
                        <input
                          type="number"
                          min={0}
                          max={200}
                          step={1}
                          aria-label="深度门控近端"
                          value={pointMaskDepthGate.minDepthM}
                          onChange={(event) => {
                            const value = Number.parseFloat(event.target.value);
                            if (Number.isFinite(value) && value >= 0) {
                              onChangePointMaskDepthGate({ minDepthM: value });
                            }
                          }}
                          className="h-(--sc-ctrl-h-xs) w-full rounded-sm border border-border bg-background px-1.5 font-sans text-xs tabular-nums text-foreground"
                        />
                      </label>
                      <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                        <span>远端 (m)</span>
                        <input
                          type="number"
                          min={1}
                          max={300}
                          step={1}
                          aria-label="深度门控远端"
                          value={pointMaskDepthGate.maxDepthM}
                          onChange={(event) => {
                            const value = Number.parseFloat(event.target.value);
                            if (Number.isFinite(value) && value > 0) {
                              onChangePointMaskDepthGate({ maxDepthM: value });
                            }
                          }}
                          className="h-(--sc-ctrl-h-xs) w-full rounded-sm border border-border bg-background px-1.5 font-sans text-xs tabular-nums text-foreground"
                        />
                      </label>
                    </div>
                  )}
                </div>
              </ToolPanelSection>
            )}
            {onChangeRegionGrowRadiusM && (
              <ToolPanelSection title="双击聚类生长半径">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <input
                    type="range"
                    min={0.15}
                    max={1.5}
                    step={0.05}
                    aria-label="聚类生长半径"
                    value={regionGrowRadiusM}
                    onChange={(event) =>
                      onChangeRegionGrowRadiusM(Number.parseFloat(event.target.value))
                    }
                    className="min-w-0 flex-1 cursor-pointer accent-primary"
                  />
                  <span className="shrink-0 font-sans tabular-nums text-foreground">
                    {regionGrowRadiusM.toFixed(2)} m
                  </span>
                </div>
              </ToolPanelSection>
            )}
            {!canPlacePointMask && (
              <ToolNoticeBanner tone="caution">
                当前项目未启用 point_mask_3d 类别，无法创建 3D 分割。
              </ToolNoticeBanner>
            )}
            <ToolPanelFooter hint="Alt 减点 · 双击点云自动聚类生长 · Esc 取消" />
          </div>
        )}
      </ContextToolbar>
    );
  }

  return (
    <ContextToolbar
      key="3d:measure"
      id="threed-measure"
      label="3D 测量"
      panelSize="compact"
      summaryLabel="3D 测量状态"
      summary={
        <span
          data-testid="measurement-status"
          className="inline-flex items-center gap-2 leading-none"
        >
          <StaticToolIcon id="3d-measure" group="threed" />
          <span className="font-medium">测量</span>
          <span className="text-xs leading-none tabular-nums text-muted-foreground">
            {measurementDraftSummary
              ? `${measurementDraftSummary.distance3d.toFixed(2)} m · ${measurementDraftCount} 点`
              : `${completedMeasurements.length} 条`}
          </span>
        </span>
      }
      quickActions={[
        {
          id: "finish",
          label: "完成当前测量 (Enter)",
          shortLabel: "完成当前",
          icon: <Check className="size-3.5" />,
          disabled: measurementDraftCount < 2,
          onSelect: onCompleteMeasurement,
        },
        {
          id: "clear-draft",
          label: "取消草稿 (Esc)",
          shortLabel: "取消草稿",
          icon: <Trash2 className="size-3.5" />,
          disabled: measurementDraftCount === 0,
          onSelect: onClearMeasurementDraft,
        },
      ]}
    >
      {(close) => (
        <div className="flex min-w-0 flex-col gap-3" data-testid="measurement-panel">
          <ToolPanelHeader
            icon={<StaticToolIcon id="3d-measure" group="threed" size={16} />}
            title="3D 测量"
            subtitle={`当前草稿 ${measurementDraftCount}/64 点 · 会话内最多 20 条`}
            hotkey="M"
            badge={
              measurementDraftSummary
                ? `${measurementDraftSummary.distance3d.toFixed(2)} m`
                : `${completedMeasurements.length} 条`
            }
            badgeTone="info"
            closeAriaLabel="收起 3D 测量设置"
            onClose={close}
          />
          {measurementDraftSummary && (
            <ToolNoticeBanner tone="info">
              三维总长{" "}
              <span className="font-medium tabular-nums">
                {measurementDraftSummary.distance3d.toFixed(2)} m
              </span>{" "}
              · 水平{" "}
              <span className="tabular-nums">
                {measurementDraftSummary.horizontalDistance.toFixed(2)} m
              </span>{" "}
              · 高差{" "}
              <span className="tabular-nums">
                {measurementDraftSummary.elevationChange >= 0 ? "+" : ""}
                {measurementDraftSummary.elevationChange.toFixed(2)} m
              </span>
            </ToolNoticeBanner>
          )}
          {completedMeasurements.length > 0 && (
            <ToolPanelSection title={`已保存测量（${completedMeasurements.length}）`}>
              <div className="flex flex-col divide-y divide-border/60">
                {completedMeasurements.map((item, idx) => {
                  const summary = summarizeMeasurement(item.anchors);
                  return (
                    <div key={item.id} className="flex items-center gap-2 py-1.5 text-xs">
                      <span className="tabular-nums text-muted-foreground">#{idx + 1}</span>
                      <span className="tabular-nums text-foreground">
                        {summary ? `${summary.distance3d.toFixed(2)} m` : "--"}
                      </span>
                      {summary && (
                        <span className="tabular-nums text-muted-foreground">
                          水平 {summary.horizontalDistance.toFixed(2)} m · ΔZ{" "}
                          {summary.elevationChange >= 0 ? "+" : ""}
                          {summary.elevationChange.toFixed(2)} m
                        </span>
                      )}
                      <div className="ml-auto flex items-center gap-0.5">
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={item.visible ? "隐藏测量" : "显示测量"}
                          onClick={() => onToggleMeasurementVisible(item.id)}
                        >
                          {item.visible ? <Eye /> : <EyeOff />}
                        </Button>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label="删除测量"
                          onClick={() => onDeleteMeasurement(item.id)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </ToolPanelSection>
          )}
          <ToolPanelFooter hint="点选点云吸附锚点 · Enter 完成 · Esc 取消">
            {completedMeasurements.length > 0 && (
              <Button type="button" size="xs" variant="ghost" onClick={onClearAllMeasurements}>
                全部清除
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={measurementDraftCount < 2}
              onClick={onCompleteMeasurement}
            >
              <Check />
              完成当前
            </Button>
          </ToolPanelFooter>
        </div>
      )}
    </ContextToolbar>
  );
}
