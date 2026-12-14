import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { CopyableError } from "@/components/ui/CopyableError";
import { useState } from "react";
import {
  Brush,
  Check,
  Eraser,
  Lasso,
  PaintBucket,
  Redo2,
  RotateCcw,
  Scissors,
  Undo2,
} from "lucide-react";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { cn } from "@/lib/utils";
import { ContextToolbar } from "./ContextToolbar";
import {
  MASK_BRUSH_MAX_PX,
  MASK_BRUSH_MIN_PX,
  type MaskEditorTool,
  type MaskOperationStatus,
  type MaskOperationPreview,
  type MaskInstanceOperationPreview,
} from "../state/useMaskEditor";
import type { MaskBrushShape } from "../stage/shared/geometry/maskBuffer";
import type {
  MaskConnectivity,
  MaskKernelShape,
  MaskOperationSpec,
} from "../stage/shared/geometry/maskOperations";
import type { MaskInstanceOperationSpec } from "../stage/shared/geometry/maskInstanceOperations";
import type { MaskEditBlockReason, MaskEditorPhase } from "../state/canEditMask";
import {
  MASK_EDIT_BLOCK_REASON_LABELS,
  type MaskPrimaryActions,
} from "../state/maskPrimaryActions";
import { StaticToolIcon } from "@/components/ui/WorkbenchToolIcon";
import {
  ToolNoticeBanner,
  ToolPanelFooter,
  ToolPanelHeader,
  ToolPanelSection,
  ToolParamSlider,
} from "./workbenchToolbarChrome";

interface MaskToolbarProps {
  actions: MaskPrimaryActions;
  onPrimaryAction: () => void;
  onSecondaryAction: () => void;
  active: boolean;
  tool: MaskEditorTool;
  brushShape: MaskBrushShape;
  connectivity: MaskConnectivity;
  radius: number;
  dirty: boolean;
  phase: MaskEditorPhase;
  canUndo: boolean;
  canRedo: boolean;
  canEdit: boolean;
  canCommit?: boolean;
  interactionFrozen?: boolean;
  largeCanvas?: boolean;
  editBlockReason?: MaskEditBlockReason | null;
  operationPreview: MaskOperationPreview | null;
  instanceOperationPreview: MaskInstanceOperationPreview | null;
  operationStatus: MaskOperationStatus;
  operationError?: unknown;
  onSetTool: (tool: MaskEditorTool) => void;
  onSetBrushShape: (shape: MaskBrushShape) => void;
  onSetConnectivity: (connectivity: MaskConnectivity) => void;
  onSetRadius: (radius: number) => void;
  onRunOperation: (name: string, operation: MaskOperationSpec) => Promise<boolean>;
  onRunInstanceOperation: (name: string, operation: MaskInstanceOperationSpec) => Promise<boolean>;
  onPrepareJoin?: (mode: "replace_sources" | "preserve_sources") => void;
  onPrepareOverlap?: (policy: "erase_same_class" | "erase_all") => void;
  canPrepareJoin?: boolean;
  joinSupportsReplace?: boolean;
  sliceUnavailableReason?: string | null;
  instanceCommitting?: boolean;
  instanceRefreshing?: boolean;
  instanceCommitError?: string | null;
  instanceCanRetry?: boolean;
  instanceCanRefresh?: boolean;
  instancePreviewDetail?: string | null;
  instancePreviewRows?: Array<{
    annotationId: string;
    version: number | null;
    changedPixels: number | null;
    status: "update" | "delete" | "source" | "unresolved";
  }>;
  instanceCommitBlocked?: boolean;
  onCommitAndPropagate?: () => void;
  onOpenConversion?: () => void;
  onUndo: () => void;
  onRedo: () => void;
}

const phaseLabel: Record<MaskEditorPhase, string> = {
  idle: "未激活",
  loading: "加载中",
  ready: "就绪",
  dirty: "未保存",
  saving: "保存中",
  error: "操作失败",
};

const operationLabel: Record<string, string> = {
  lasso_add: "套索添加",
  lasso_subtract: "套索扣除",
  fill_add: "区域填充",
  fill_subtract: "区域擦除",
  component_keep: "保留命中组件",
  component_delete: "删除命中组件",
  hole_fill: "填充命中孔洞",
  dilate: "膨胀",
  erode: "腐蚀",
  open: "开运算",
  close: "闭运算",
  smooth: "边界平滑",
  deburr: "去除小组件",
  fill_holes_all: "填充全部孔洞",
  fill_holes_small: "填充小孔洞",
  component_copy: "复制命中组件",
  split_components: "拆分组件",
  slice_mask: "直线切割",
};

const POINTER_TOOLS = [
  { value: "brush", Icon: Brush, label: "笔刷", text: "笔刷", title: "笔刷 (B)" },
  { value: "erase", Icon: Eraser, label: "橡皮", text: "橡皮", title: "橡皮 (E)" },
  { value: "lasso_add", Icon: Lasso, label: "套索添加", text: "添加", title: "套索添加" },
  { value: "lasso_subtract", Icon: Lasso, label: "套索扣除", text: "扣除", title: "套索扣除" },
] as const;

type MaskSettingsTab = "basic" | "region" | "morph" | "derive";

export function MaskToolbar({
  actions,
  onPrimaryAction,
  onSecondaryAction,
  tool,
  brushShape,
  connectivity,
  radius,
  dirty,
  phase,
  canUndo,
  canRedo,
  canEdit,
  largeCanvas = false,
  editBlockReason,
  operationPreview,
  instanceOperationPreview,
  operationStatus,
  operationError,
  onSetTool,
  onSetBrushShape,
  onSetConnectivity,
  onSetRadius,
  onRunOperation,
  onRunInstanceOperation,
  onPrepareJoin,
  onPrepareOverlap,
  canPrepareJoin = false,
  joinSupportsReplace = true,
  sliceUnavailableReason,
  instanceCommitError,
  instancePreviewDetail,
  instancePreviewRows = [],
  onCommitAndPropagate,
  onOpenConversion,
  onUndo,
  onRedo,
}: MaskToolbarProps) {
  const currentToolLabel =
    tool === "brush" ? "笔刷" : tool === "erase" ? "橡皮" : (operationLabel[tool] ?? "Mask 工具");
  const isVideoTrack = onCommitAndPropagate !== undefined;
  const [activeTab, setActiveTab] = useState<MaskSettingsTab>("basic");
  const [componentThreshold, setComponentThreshold] = useState(16);
  const [morphologyRadius, setMorphologyRadius] = useState(1);
  const [kernelShape, setKernelShape] = useState<MaskKernelShape>("disk");

  const runMorphology = (operation: "dilate" | "erode" | "open" | "close") => {
    void onRunOperation(operation, {
      type: "morphology",
      operation,
      kernelShape,
      radius: morphologyRadius,
    });
  };

  const badgeTone =
    phase === "error" ? "danger" : dirty || phase === "saving" ? "caution" : "neutral";

  const renderSettings = (close: () => void) => (
    <>
      <ToolPanelHeader
        testId="mask-toolbar-header"
        icon={
          <StaticToolIcon
            id={isVideoTrack ? "mask-track" : "mask"}
            group={isVideoTrack ? "track" : "draw"}
            size={16}
          />
        }
        title={isVideoTrack ? "Mask 轨迹编辑" : "Mask 编辑"}
        hotkey="M"
        badge={phaseLabel[phase]}
        badgeTone={badgeTone}
        closeAriaLabel="收起 Mask 设置"
        closeTitle="收起设置，继续绘制"
        onClose={close}
      />

      <div className="flex flex-wrap items-center gap-2" data-testid="mask-toolbar-controls">
        <SegmentedControl
          value={POINTER_TOOLS.find(({ value }) => value === tool)?.value ?? null}
          disabled={!canEdit}
          aria-label="Mask 绘制子工具"
          className="[&_button]:h-6 [&_button]:gap-1 [&_button]:px-2 [&_svg]:size-3"
          onValueChange={(next) => {
            if (next !== null) onSetTool(next);
          }}
        >
          {POINTER_TOOLS.map(({ value, Icon, label, text, title }) => (
            <SegmentedControlItem key={value} value={value} title={title} aria-label={label}>
              <Icon />
              {text}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>

        <div className="flex min-w-40 flex-1 items-center justify-end gap-2">
          {(tool === "brush" || tool === "erase") && (
            <div className="min-w-0 flex-1">
              <ToolParamSlider
                inputId="mask-radius"
                inputTestId="mask-radius-slider"
                label="半径"
                value={radius}
                min={MASK_BRUSH_MIN_PX}
                max={MASK_BRUSH_MAX_PX}
                step={1}
                unit="px"
                disabled={!canEdit}
                onChange={(next) => onSetRadius(Math.round(next))}
              />
            </div>
          )}

          <div
            className="flex shrink-0 items-center gap-0.5 border-l border-border pl-2"
            role="group"
            aria-label="笔画历史"
          >
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              onClick={onUndo}
              disabled={!canEdit || !canUndo}
              title="撤销笔画 (Ctrl+Z)"
            >
              <Undo2 />
              <span className="sr-only">撤销</span>
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              onClick={onRedo}
              disabled={!canEdit || !canRedo}
              title="重做笔画 (Ctrl+Y)"
            >
              <Redo2 />
              <span className="sr-only">重做</span>
            </Button>
          </div>
        </div>
      </div>

      <ToolPanelSection first={false}>
        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList className="w-full" aria-label="Mask 高级设置分组">
            <TabsTrigger value="basic">基础参数</TabsTrigger>
            <TabsTrigger value="region">区域与组件</TabsTrigger>
            <TabsTrigger value="morph">{largeCanvas ? "形态学 (ROI)" : "形态学"}</TabsTrigger>
            <TabsTrigger value="derive">派生与合并</TabsTrigger>
          </TabsList>

          <TabsContent value="basic" className="pt-2">
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs text-muted-foreground">笔刷形状</span>
                <SegmentedControl
                  value={brushShape}
                  disabled={!canEdit}
                  aria-label="笔刷形状"
                  onValueChange={(next) => {
                    if (next !== null) onSetBrushShape(next);
                  }}
                >
                  <SegmentedControlItem value="circle">圆形硬边</SegmentedControlItem>
                  <SegmentedControlItem value="square">方形硬边</SegmentedControlItem>
                </SegmentedControl>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs text-muted-foreground">连通邻域</span>
                <SegmentedControl
                  value={String(connectivity) as "4" | "8"}
                  disabled={!canEdit}
                  aria-label="连通邻域"
                  onValueChange={(next) => {
                    if (next !== null) onSetConnectivity(Number(next) as MaskConnectivity);
                  }}
                >
                  <SegmentedControlItem value="4">4 邻域</SegmentedControlItem>
                  <SegmentedControlItem value="8">8 邻域</SegmentedControlItem>
                </SegmentedControl>
              </div>
            </div>
          </TabsContent>

          <TabsContent value="region" className="flex flex-col gap-2.5 pt-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant={tool === "fill_add" ? "default" : "outline"}
                disabled={!canEdit || largeCanvas}
                onClick={() => onSetTool("fill_add")}
              >
                <PaintBucket />
                填充命中区域
              </Button>
              <Button
                type="button"
                size="xs"
                variant={tool === "fill_subtract" ? "default" : "outline"}
                disabled={!canEdit || largeCanvas}
                onClick={() => onSetTool("fill_subtract")}
              >
                擦除命中区域
              </Button>
              <Button
                type="button"
                size="xs"
                variant={tool === "component_keep" ? "default" : "outline"}
                disabled={!canEdit || largeCanvas}
                onClick={() => onSetTool("component_keep")}
              >
                保留命中组件
              </Button>
              <Button
                type="button"
                size="xs"
                variant={tool === "component_delete" ? "default" : "outline"}
                disabled={!canEdit || largeCanvas}
                onClick={() => onSetTool("component_delete")}
              >
                删除命中组件
              </Button>
              <Button
                type="button"
                size="xs"
                variant={tool === "component_copy" ? "default" : "outline"}
                disabled={!canEdit || largeCanvas}
                onClick={() => onSetTool("component_copy")}
              >
                复制命中组件为新实例
              </Button>
              <Button
                type="button"
                size="xs"
                variant={tool === "hole_fill" ? "default" : "outline"}
                disabled={!canEdit || largeCanvas}
                onClick={() => onSetTool("hole_fill")}
              >
                填充命中孔洞
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                面积阈值
                <Input
                  type="number"
                  min={1}
                  step={1}
                  value={componentThreshold}
                  disabled={!canEdit || largeCanvas}
                  aria-label="组件与孔洞面积阈值"
                  onChange={(event) =>
                    setComponentThreshold(Math.max(1, Number.parseInt(event.target.value, 10) || 1))
                  }
                  className="h-(--sc-ctrl-h-xs) w-16 font-sans tabular-nums"
                />
                <span>px</span>
              </label>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={!canEdit || largeCanvas}
                onClick={() =>
                  void onRunOperation("deburr", {
                    type: "remove_small_components",
                    maxArea: componentThreshold,
                    connectivity,
                  })
                }
              >
                去除小组件（≤ {componentThreshold}px）
              </Button>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={!canEdit || largeCanvas}
                onClick={() =>
                  void onRunOperation("fill_holes_small", {
                    type: "fill_holes",
                    mode: "max_area",
                    maxArea: componentThreshold,
                  })
                }
              >
                填充小孔洞（≤ {componentThreshold}px）
              </Button>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={!canEdit || largeCanvas}
                onClick={() =>
                  void onRunOperation("fill_holes_all", { type: "fill_holes", mode: "all" })
                }
              >
                填充全部孔洞
              </Button>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={!canEdit || largeCanvas}
                onClick={() =>
                  void onRunInstanceOperation("split_components", {
                    type: "split_components",
                    keep: "largest",
                    connectivity,
                  })
                }
              >
                拆分全部组件（保留最大）
              </Button>
            </div>
          </TabsContent>

          <TabsContent value="morph" className="flex flex-col gap-2.5 pt-2">
            <div className="grid grid-cols-2 items-center gap-3">
              <ToolParamSlider
                label="核半径"
                ariaLabel="形态学半径"
                value={morphologyRadius}
                min={1}
                max={32}
                step={1}
                unit="px"
                disabled={!canEdit}
                onChange={(next) =>
                  setMorphologyRadius(Math.max(1, Math.min(32, Math.round(next))))
                }
              />
              <div className="flex items-center justify-end gap-2">
                <span className="text-xs text-muted-foreground">结构元素</span>
                <SegmentedControl
                  value={kernelShape}
                  disabled={!canEdit}
                  aria-label="形态学结构元素"
                  onValueChange={(next) => {
                    if (next !== null) setKernelShape(next);
                  }}
                >
                  <SegmentedControlItem value="disk">圆盘</SegmentedControlItem>
                  <SegmentedControlItem value="square">方形</SegmentedControlItem>
                </SegmentedControl>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!canEdit}
                onClick={() => runMorphology("dilate")}
              >
                膨胀
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!canEdit}
                onClick={() => runMorphology("erode")}
              >
                腐蚀
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!canEdit}
                onClick={() => runMorphology("open")}
              >
                开运算
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!canEdit}
                onClick={() => runMorphology("close")}
              >
                闭运算
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!canEdit || largeCanvas}
                onClick={() =>
                  void onRunOperation("smooth", {
                    type: "smooth",
                    kernelShape,
                    radius: morphologyRadius,
                  })
                }
              >
                边界平滑（闭→开）
              </Button>
            </div>
          </TabsContent>

          <TabsContent value="derive" className="flex flex-wrap items-center gap-1.5 pt-2">
            {sliceUnavailableReason !== undefined && (
              <Button
                type="button"
                size="xs"
                variant={tool === "slice_mask" ? "default" : "outline"}
                disabled={!canEdit || sliceUnavailableReason !== null || dirty || largeCanvas}
                title={
                  sliceUnavailableReason ??
                  (dirty ? "请先保存当前 Mask 草稿" : "拖动两点定义切线，预览后确认")
                }
                onClick={() => onSetTool("slice_mask")}
              >
                <Scissors />
                直线切割为两个实例
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!canEdit || !onOpenConversion || dirty || largeCanvas}
              title={
                largeCanvas
                  ? "大画布全图转换超出同步预算"
                  : dirty
                    ? "请先保存当前 Mask 草稿"
                    : "打开标注转换中心"
              }
              onClick={() => onOpenConversion?.()}
            >
              转为紧致 BBox / Polygon
            </Button>
            {onPrepareJoin && (
              <>
                {joinSupportsReplace && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!canEdit || !canPrepareJoin || largeCanvas}
                    onClick={() => onPrepareJoin("replace_sources")}
                  >
                    合并已选 Mask（替换来源）
                  </Button>
                )}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || !canPrepareJoin || largeCanvas}
                  onClick={() => onPrepareJoin("preserve_sources")}
                >
                  合并为副本（保留来源）
                </Button>
              </>
            )}
            {onPrepareOverlap && (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || largeCanvas}
                  onClick={() => onPrepareOverlap("erase_same_class")}
                >
                  预览同类严格非重叠
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || largeCanvas}
                  onClick={() => onPrepareOverlap("erase_all")}
                >
                  预览全类严格非重叠
                </Button>
              </>
            )}
          </TabsContent>
        </Tabs>
      </ToolPanelSection>

      {!canEdit && editBlockReason && (
        <ToolNoticeBanner tone="caution">
          不可编辑：{MASK_EDIT_BLOCK_REASON_LABELS[editBlockReason]}
        </ToolNoticeBanner>
      )}
      {largeCanvas && (
        <ToolNoticeBanner tone="caution">
          大画布分块模式：形态学仅作用当前视口，全图扫描工具已禁用
        </ToolNoticeBanner>
      )}
      {tool === "slice_mask" && !instanceOperationPreview && (
        <ToolNoticeBanner tone="info">
          拖动两点定义直线，松手预览两块；较大块保留来源，像素相等时沿切线左侧保留。
        </ToolNoticeBanner>
      )}

      {operationPreview && (
        <ToolNoticeBanner tone="info">
          <strong className="font-medium text-foreground">
            {operationLabel[operationPreview.name] ?? operationPreview.name}
          </strong>{" "}
          · 变化 <span className="tabular-nums">{operationPreview.report.changedPixels} px</span> ·
          面积{" "}
          <span className="tabular-nums">
            {operationPreview.report.beforeArea}→{operationPreview.report.afterArea}
          </span>{" "}
          · 组件{" "}
          <span className="tabular-nums">
            {operationPreview.report.beforeComponents}→{operationPreview.report.afterComponents}
          </span>{" "}
          · 孔洞{" "}
          <span className="tabular-nums">
            {operationPreview.report.beforeHoles}→{operationPreview.report.afterHoles}
          </span>
        </ToolNoticeBanner>
      )}

      {instanceOperationPreview && (
        <div className="flex max-w-3xl basis-full flex-wrap items-center gap-2 rounded-lg bg-muted px-2.5 py-1.5">
          <span className="text-xs font-medium text-foreground">
            {instanceOperationPreview.plan.kind === "copy_component"
              ? "复制组件"
              : instanceOperationPreview.plan.kind === "copy_keyframe"
                ? "粘贴为新轨迹"
                : instanceOperationPreview.plan.kind === "join_masks"
                  ? "合并 Mask"
                  : instanceOperationPreview.plan.kind === "overlap"
                    ? "严格非重叠"
                    : instanceOperationPreview.plan.kind === "slice_mask"
                      ? "直线切割"
                      : "拆分组件"}
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">
            {instanceOperationPreview.plan.sourceCount} 个来源 →{" "}
            {instanceOperationPreview.plan.resultCount} 个结果
          </span>
          {instancePreviewDetail && (
            <span className="text-xs text-muted-foreground">{instancePreviewDetail}</span>
          )}
          {instancePreviewRows.length > 0 && (
            <ScrollArea
              className="flex max-h-20 basis-full flex-wrap gap-x-3 gap-y-1 overflow-y-auto overscroll-contain border-t border-border pt-1"
              aria-label="受影响 Mask 对象"
            >
              {instancePreviewRows.map((row) => (
                <span key={row.annotationId} className="text-xs tabular-nums text-muted-foreground">
                  <span className="font-mono">
                    {row.annotationId.slice(0, 8)}·v{row.version ?? "?"}
                    {row.changedPixels === null ? "" : `·${row.changedPixels}px`}
                  </span>
                  ·
                  {row.status === "delete"
                    ? "删除"
                    : row.status === "unresolved"
                      ? "未解决"
                      : row.status === "update"
                        ? "更新"
                        : "来源"}
                </span>
              ))}
            </ScrollArea>
          )}
          <span className="text-xs text-status-caution">待原子提交</span>
        </div>
      )}

      {instanceCommitError && (
        <ToolNoticeBanner tone="danger">
          <CopyableError message={instanceCommitError} />
        </ToolNoticeBanner>
      )}
      {operationStatus === "error" && (
        <ToolNoticeBanner tone="danger">
          高级操作失败：
          <CopyableError
            message={
              operationError instanceof Error
                ? operationError.message
                : String(operationError ?? "未知错误")
            }
          />
        </ToolNoticeBanner>
      )}

      <ToolPanelFooter
        testId="mask-toolbar-footer"
        hintTestId="mask-action-hint"
        hint={actions.hint}
      >
        <Button
          data-testid="mask-secondary-action"
          type="button"
          size="xs"
          variant="outline"
          onClick={onSecondaryAction}
          disabled={actions.secondary.disabled}
          title={`${actions.secondary.label} (Esc)`}
        >
          {actions.secondary.label}
        </Button>
        <Button
          data-testid="mask-primary-action"
          type="button"
          size="xs"
          variant={actions.primary.kind === "none" ? "ghost" : "default"}
          onClick={onPrimaryAction}
          disabled={actions.primary.disabled}
          title={`${actions.primary.label} (Enter) · ${actions.primary.description}`}
        >
          {["save", "apply_region", "commit_instances"].includes(actions.primary.kind) ? (
            <Check />
          ) : actions.primary.kind !== "none" ? (
            <RotateCcw />
          ) : null}
          {actions.primary.label}
        </Button>
        {onCommitAndPropagate && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onCommitAndPropagate}
            disabled={!dirty || actions.primary.kind !== "save" || actions.primary.disabled}
            title="保存人工纠错帧并选择定向重传播"
          >
            保存并传播
          </Button>
        )}
      </ToolPanelFooter>
    </>
  );

  return (
    <ContextToolbar
      id="mask"
      label="Mask"
      summaryLabel={`Mask 常用工具：${currentToolLabel}`}
      summaryTitle={`${currentToolLabel} · ${phaseLabel[phase]} · 悬停展开常用工具`}
      summary={
        <>
          <StaticToolIcon
            id={isVideoTrack ? "mask-track" : "mask"}
            group={isVideoTrack ? "track" : "draw"}
          />
          <span className="font-medium">{currentToolLabel}</span>
          {(tool === "brush" || tool === "erase") && (
            <span className="text-xs leading-none tabular-nums text-muted-foreground">
              {radius}px
            </span>
          )}
          {(dirty || phase === "saving" || phase === "error") && (
            <span
              role="status"
              aria-label={phaseLabel[phase]}
              className={cn(
                "size-1.5 rounded-full",
                phase === "error" ? "bg-status-danger" : "bg-status-caution",
              )}
            />
          )}
        </>
      }
      quickActions={[
        ...POINTER_TOOLS.map(({ value, label, Icon: ToolIcon }) => ({
          id: value,
          label,
          active: tool === value,
          disabled: !canEdit,
          onSelect: () => onSetTool(value),
          icon: (
            <>
              <ToolIcon className="size-3.5" />
              {value.startsWith("lasso") && (
                <span aria-hidden className="absolute bottom-0 right-0.5 text-2xs leading-none">
                  {value === "lasso_add" ? "+" : "−"}
                </span>
              )}
            </>
          ),
        })),
        {
          id: "undo",
          label: "撤销笔画",
          icon: <Undo2 className="size-3.5" />,
          disabled: !canEdit || !canUndo,
          onSelect: onUndo,
        },
      ]}
      primaryContent={
        (tool === "brush" || tool === "erase") && (
          <div className="w-full">
            <ToolParamSlider
              label="半径"
              value={radius}
              min={MASK_BRUSH_MIN_PX}
              max={MASK_BRUSH_MAX_PX}
              step={1}
              unit="px"
              disabled={!canEdit}
              onChange={(next) => onSetRadius(Math.round(next))}
            />
          </div>
        )
      }
    >
      {renderSettings}
    </ContextToolbar>
  );
}
