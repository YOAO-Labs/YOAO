import { CopyableError } from "@/components/ui/CopyableError";

import { useEffect, useId, useMemo, useState } from "react";

import { CapabilityWarningsPopover } from "./CapabilityWarningsPopover";
import { ContextToolbar, type ContextToolbarAction } from "./ContextToolbar";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import type {
  MLBackendCapability,
  MLBackendSupportedVariantGroup,
  MLModelCapability,
} from "@/api/ml-backends";
import type { AttributeField } from "@/api/projects";
import { VariantSelector } from "@/components/ml/VariantSelector";
import { hasSchemaProperties, SchemaForm, type JsonSchemaObject } from "../components/SchemaForm";
import {
  filterInteractiveParamsSchema,
  mergeInteractiveParamPrefs,
  partitionInteractiveParamsSchema,
  toInteractiveUiScope,
} from "../state/interactiveParams";
import { promptOfTool } from "../state/useWorkbenchShellModel.helpers";
import type { SamPolarity, Tool } from "../state/useWorkbenchState";
import type { TextOutputMode } from "../state/useInteractiveAI";
import type { CapabilityWarning } from "../state/useCapabilityValidation";
import { TOOL_REGISTRY, type ToolId } from "../stage/tools";
import {
  InteractivePresetIcon,
  isWorkbenchToolIconId,
  StaticToolIcon,
} from "@/components/ui/WorkbenchToolIcon";
import type {
  ActiveInteractivePreset,
  ProjectInteractivePreset,
} from "../state/interactivePresets";
import {
  TOOLBAR_FIELD_LABEL_CLASS as FIELD_LABEL_CLASS,
  TOOLBAR_SELECT_CLASS as SELECT_CLASS,
  ToolPanelHeader,
} from "./workbenchToolbarChrome";

export interface InteractiveToolBarProps {
  tool: Tool;
  presentationKey?: string;
  presentationHidden?: boolean;
  backendName: string | undefined;
  capability: MLBackendCapability | undefined;
  samPolarity: SamPolarity;
  onSetSamPolarity: (p: SamPolarity) => void;
  isLoading: boolean;
  isError: boolean;
  capabilityRecoveryOnly?: boolean;
  capabilityError?: string;
  onRetryCapabilities?: () => void;
  isCapabilityRetrying?: boolean;
  isRunning?: boolean;
  inferenceError?: string | null;
  candidateCount?: number;
  hasPromptSession?: boolean;
  activeCandidateIndex?: number;
  canAcceptCandidates?: boolean;
  candidateActionPending?: boolean;
  onCycleCandidate?: (dir: 1 | -1) => void;
  onAcceptCandidate?: () => void;
  onCancelCandidates?: () => void;
  canRetry?: boolean;
  onRetry?: () => void;
  exemplarOutputMode?: TextOutputMode;
  onSetExemplarOutputMode?: (mode: TextOutputMode) => void;
  singleFrameOutputGeometry?: "polygon" | "mask";
  onSetSingleFrameOutputGeometry?: (mode: "polygon" | "mask") => void;
  nativeMaskOutputDisabledReason?: string;
  maskPromptSourceLabel?: string;
  exemplarText?: string;
  onSetExemplarText?: (text: string) => void;
  exemplarThreshold?: number | null;
  onSetExemplarThreshold?: (thr: number | null) => void;
  exemplarThresholdDefault?: number;
  exemplarSessionActive?: boolean;
  models?: MLModelCapability[];
  activeModelId?: string;
  onSetActiveModelId?: (id: string) => void;
  capabilityWarnings?: CapabilityWarning[];
  onFillAttribute?: (field: AttributeField) => void;
  interactiveBackends?: Array<{ id: string; name: string }>;
  selectedInteractiveId?: string | null;
  onSelectInteractive?: (id: string) => void;
  variantGroups?: MLBackendSupportedVariantGroup[];
  variantCombinations?: string[][];
  variantDefaults?: Record<string, string>;
  variantValue?: Record<string, string>;
  onVariantChange?: (next: Record<string, unknown>) => void;
  paramsSchema?: JsonSchemaObject;
  primaryParamsSchema?: JsonSchemaObject;
  advancedParamsSchema?: JsonSchemaObject;
  paramsValue?: Record<string, unknown>;
  onParamsChange?: (next: Record<string, unknown>, editedSchema?: JsonSchemaObject) => void;
  presets?: readonly ProjectInteractivePreset[];
  activePreset?: ActiveInteractivePreset | null;
  hasPresetTempEdits?: boolean;
  presetHotkeys?: Readonly<Record<string, string>>;
  onSelectPreset?: (backendId: string, modeId: string) => void;
  onExitPreset?: () => void;
  onResetPresetParams?: () => void;
}

const MODEL_TASK_LABELS: Record<string, string> = {
  detect: "检测",
  obb: "旋转框检测",
  segment: "分割",
  pose: "关键点",
  classify: "分类",
  ocr: "文字识别",
  doc_layout: "版面分析",
  tracker: "视频追踪",
  interactive_seg: "交互式分割",
};

function modelTaskLabel(task: string | undefined): string {
  if (!task) return "其他";
  return MODEL_TASK_LABELS[task] ?? "其他";
}

function groupModelsByTask(models: MLModelCapability[]): Array<[string, MLModelCapability[]]> {
  const order: string[] = [];
  const buckets = new Map<string, MLModelCapability[]>();
  for (const m of models) {
    const task = m.task ?? "";
    if (!buckets.has(task)) {
      buckets.set(task, []);
      order.push(task);
    }
    buckets.get(task)!.push(m);
  }
  return order.map((task) => [task, buckets.get(task)!]);
}

const TOOL_HINT: Record<ToolId, string | null> = {
  select: null,
  box: null,
  "rotated-box": null,
  hand: null,
  polygon: null,
  polyline: null,
  keypoint: null,
  canvas: null,
  mask: null,
  "smart-point": "在画布上添加提示点，逐步修正分割范围",
  "smart-box": "框住目标区域，生成分割候选",
  "smart-scribble": "在当前 Mask 上添加或排除区域",
  "text-prompt": null,
  exemplar: "框选示例，可叠加文本查找相似目标",
  "magic-box": "框住目标，自动贴合边缘生成矩形",
};

function cn(...xs: Array<string | false | null | undefined>): string {
  return xs.filter(Boolean).join(" ");
}

export function InteractiveToolBar({
  tool,
  presentationKey,
  presentationHidden = false,
  backendName,
  capability,
  samPolarity,
  onSetSamPolarity,
  isLoading,
  isError,
  capabilityRecoveryOnly = false,
  capabilityError,
  onRetryCapabilities,
  isCapabilityRetrying = false,
  isRunning = false,
  inferenceError,
  candidateCount = 0,
  hasPromptSession = false,
  activeCandidateIndex = 0,
  canAcceptCandidates = false,
  candidateActionPending = false,
  onCycleCandidate,
  onAcceptCandidate,
  onCancelCandidates,
  canRetry,
  onRetry,
  exemplarOutputMode,
  onSetExemplarOutputMode,
  singleFrameOutputGeometry,
  onSetSingleFrameOutputGeometry,
  nativeMaskOutputDisabledReason,
  maskPromptSourceLabel,
  exemplarText,
  onSetExemplarText,
  exemplarThreshold,
  onSetExemplarThreshold,
  exemplarThresholdDefault,
  exemplarSessionActive,
  models,
  activeModelId,
  onSetActiveModelId,
  capabilityWarnings,
  onFillAttribute,
  interactiveBackends,
  selectedInteractiveId,
  onSelectInteractive,
  variantGroups,
  variantCombinations,
  variantDefaults,
  variantValue,
  onVariantChange,
  paramsSchema,
  primaryParamsSchema,
  advancedParamsSchema,
  paramsValue,
  onParamsChange,
  presets,
  activePreset,
  hasPresetTempEdits = false,
  presetHotkeys,
  onSelectPreset,
  onExitPreset,
  onResetPresetParams,
}: InteractiveToolBarProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedId = useId();
  const presetSelectBaseId = useId();
  const presetDescBaseId = useId();
  const groupedPresets = useMemo(() => {
    const list = presets ?? [];
    const order: string[] = [];
    const buckets = new Map<
      string,
      { backendId: string; backendName: string; items: ProjectInteractivePreset[] }
    >();
    for (const preset of list) {
      let bucket = buckets.get(preset.backendId);
      if (!bucket) {
        bucket = { backendId: preset.backendId, backendName: preset.backendName, items: [] };
        buckets.set(preset.backendId, bucket);
        order.push(preset.backendId);
      }
      bucket.items.push(preset);
    }
    return order.map((id) => buckets.get(id)!);
  }, [presets]);
  const activePresetHotkey = activePreset ? presetHotkeys?.[activePreset.key] : undefined;
  const hasExplicitPartition =
    primaryParamsSchema !== undefined || advancedParamsSchema !== undefined;
  const derivedParamsPartition = useMemo(
    () =>
      hasExplicitPartition
        ? undefined
        : partitionInteractiveParamsSchema(
            filterInteractiveParamsSchema(paramsSchema, {
              omitScoreThreshold: tool === "exemplar",
            }),
            toInteractiveUiScope(promptOfTool(tool)),
          ),
    [hasExplicitPartition, paramsSchema, tool],
  );
  const resolvedPrimaryParamsSchema = hasExplicitPartition
    ? primaryParamsSchema
    : derivedParamsPartition?.primary;
  const resolvedAdvancedParamsSchema = hasExplicitPartition
    ? advancedParamsSchema
    : derivedParamsPartition?.advanced;
  const handlePartitionParamsChange = (
    next: Record<string, unknown>,
    partitionSchema: JsonSchemaObject,
  ) => {
    if (!onParamsChange) return;
    const merged = mergeInteractiveParamPrefs(paramsValue, partitionSchema, next);
    onParamsChange(merged, partitionSchema);
  };
  const meta = TOOL_REGISTRY[tool];
  const hint = TOOL_HINT[tool];
  const hasVariants = !!variantGroups && variantGroups.length > 0 && !!onVariantChange;
  const supportsOutputGeometry = [
    "smart-point",
    "smart-box",
    "smart-scribble",
    "exemplar",
  ].includes(tool);

  const toolPrompt = TOOL_REGISTRY[tool]?.requiredPrompt;
  const modelList = models ?? [];
  const filteredModels =
    toolPrompt && toolPrompt !== "text"
      ? modelList.filter(
          (m) =>
            m.is_interactive === true &&
            m.task !== "tracker" &&
            (m.supported_prompts ?? []).includes(toolPrompt),
        )
      : modelList;
  const showModelSelector = filteredModels.length > 1 && !!onSetActiveModelId;

  const exemplarModel =
    tool === "exemplar"
      ? (filteredModels.find((m) => m.id === activeModelId) ?? filteredModels[0])
      : undefined;
  const exCaps = exemplarModel?.exemplar_capabilities;
  const exemplarNegative = exCaps?.negative_box !== false;
  const exemplarTextCombo = exCaps?.text_combination !== false;

  useEffect(() => {
    if (
      !capabilityRecoveryOnly &&
      tool === "exemplar" &&
      !exemplarNegative &&
      samPolarity === "negative"
    ) {
      onSetSamPolarity("positive");
    }
  }, [tool, exemplarNegative, samPolarity, onSetSamPolarity, capabilityRecoveryOnly]);

  const backendCands = interactiveBackends ?? [];
  const canSwitchBackend = backendCands.length >= 2 && !!onSelectInteractive;
  const warnings = capabilityWarnings ?? [];
  const totalCandidates = Number.isFinite(candidateCount)
    ? Math.max(0, Math.floor(candidateCount))
    : 0;
  const hasActiveCandidate =
    Number.isInteger(activeCandidateIndex) &&
    activeCandidateIndex >= 0 &&
    activeCandidateIndex < totalCandidates;
  const capabilityFailed = isError || !!capabilityError;
  const capabilityBusy = isLoading || isCapabilityRetrying;
  const inferenceStatus = candidateActionPending
    ? "候选处理中…"
    : isRunning
      ? "本轮推理中…"
      : inferenceError
        ? "本轮推理失败"
        : totalCandidates > 0
          ? "候选已就绪"
          : "等待提示";

  const supportsPolarity =
    tool === "smart-point" ||
    tool === "smart-scribble" ||
    (tool === "exemplar" && exemplarNegative);
  const canChoosePersistence =
    supportsOutputGeometry && (tool !== "exemplar" || exemplarOutputMode !== "box");
  const refinementSummary = ["smart-point", "smart-box", "smart-scribble"].includes(tool)
    ? maskPromptSourceLabel
    : undefined;
  const effectivePolarity = tool === "exemplar" && !exemplarNegative ? "positive" : samPolarity;
  const polarityLabel = `${effectivePolarity === "positive" ? "正" : "负"}${tool === "exemplar" ? "例框" : tool === "smart-scribble" ? "向笔迹" : "向点"}`;
  const outputLabel =
    tool === "magic-box"
      ? "矩形"
      : tool === "exemplar"
        ? { box: "框", mask: "Mask", both: "框 + Mask" }[exemplarOutputMode ?? "box"]
        : singleFrameOutputGeometry === "polygon"
          ? "多边形"
          : singleFrameOutputGeometry === "mask"
            ? "Mask"
            : undefined;
  const summaryText = tool === "exemplar" && exemplarTextCombo ? exemplarText?.trim() : undefined;
  const showSession = totalCandidates > 0 || isRunning || candidateActionPending;
  const canCancelSession =
    !!onCancelCandidates &&
    (showSession || hasPromptSession || exemplarSessionActive || canRetry || !!inferenceError);
  const capabilityStatusLabel = capabilityBusy
    ? "正在加载能力…"
    : capabilityFailed
      ? "能力协商失败"
      : capability
        ? "能力就绪"
        : "未获取能力";
  const polarityDot = (
    <span
      data-testid="interactive-summary-polarity"
      aria-label={polarityLabel}
      title={polarityLabel}
      className={cn(
        "flex size-3 shrink-0 items-center justify-center rounded-full text-canvas-selection-foreground",
        effectivePolarity === "positive" ? "bg-chart-emerald" : "bg-chart-rose",
      )}
    >
      <Icon name={effectivePolarity === "positive" ? "plus" : "minus"} size={9} />
    </span>
  );
  const exemplarConfidenceControl = !capabilityRecoveryOnly &&
    tool === "exemplar" &&
    onSetExemplarThreshold && (
      <div className="flex w-full min-w-0 flex-col gap-1.5" data-testid="exemplar-threshold">
        <div className="flex h-5 items-center gap-1.5">
          <span className={FIELD_LABEL_CLASS}>置信度</span>

          <span className="ml-auto text-sm tabular-nums text-muted-foreground">
            {(exemplarThreshold ?? exemplarThresholdDefault ?? 0.5).toFixed(2)}
            {exemplarThreshold == null && "*"}
          </span>
          {exemplarThreshold != null && (
            <button
              type="button"
              data-testid="exemplar-threshold-reset"
              aria-label="重置为后端默认阈值"
              onClick={() => onSetExemplarThreshold(null)}
              className="flex size-5 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
              title="重置为后端默认阈值 (*)"
            >
              <Icon name="rotate-ccw" size={11} />
            </button>
          )}
        </div>
        <input
          type="range"
          aria-label="示例召回阈值"
          min={0}
          max={1}
          step={0.05}
          value={exemplarThreshold ?? exemplarThresholdDefault ?? 0.5}
          onChange={(event) => onSetExemplarThreshold(Number(event.target.value))}
          className="w-full min-w-0 cursor-pointer accent-primary"
          title={
            exemplarSessionActive
              ? "拖动实时增减结果 (调高更准 / 调低更全)"
              : "拖框后开始 refine; 加正框扩召回 / Alt 或负极性加负框去误检"
          }
        />
      </div>
    );
  const renderPresetSelector = (compact: boolean) => {
    if (capabilityRecoveryOnly || !presets || presets.length === 0 || !onSelectPreset) {
      return null;
    }
    const selectId = `${compact ? "compact" : "panel"}-${presetSelectBaseId}`;
    const descId = `${compact ? "compact" : "panel"}-${presetDescBaseId}`;
    return (
      <div className="flex min-w-0 flex-col gap-1.5" data-testid="interactive-preset-section">
        <div className="flex min-h-5 flex-wrap items-center justify-between gap-1.5">
          <label htmlFor={selectId} className={FIELD_LABEL_CLASS}>
            模式预设
          </label>
          {activePreset && (
            <div className="flex items-center gap-1">
              {hasPresetTempEdits && onResetPresetParams && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="interactive-preset-reset"
                  disabled={isRunning || candidateActionPending}
                  onClick={onResetPresetParams}
                >
                  <Icon name="rotate-ccw" size={12} />
                  恢复预设默认
                </Button>
              )}
              {onExitPreset && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="interactive-preset-exit"
                  disabled={candidateActionPending}
                  onClick={onExitPreset}
                >
                  退出预设
                </Button>
              )}
            </div>
          )}
        </div>
        <select
          id={selectId}
          data-testid="interactive-preset-select"
          aria-label="模式预设"
          aria-describedby={activePreset?.mode.description ? descId : undefined}
          value={activePreset?.key ?? ""}
          disabled={candidateActionPending}
          onChange={(event) => {
            const nextKey = event.target.value;
            if (!nextKey) {
              onExitPreset?.();
              return;
            }
            const found = presets.find((item) => item.key === nextKey);
            if (found) onSelectPreset(found.backendId, found.mode.id);
          }}
          className={SELECT_CLASS}
        >
          <option value="">未选择预设</option>
          {groupedPresets.length > 1
            ? groupedPresets.map((group) => (
                <optgroup key={group.backendId} label={group.backendName}>
                  {group.items.map((preset) => (
                    <option key={preset.key} value={preset.key}>
                      {preset.mode.label}
                    </option>
                  ))}
                </optgroup>
              ))
            : presets.map((preset) => (
                <option key={preset.key} value={preset.key}>
                  {preset.mode.label}
                </option>
              ))}
        </select>
        {activePreset?.mode.description && (
          <p id={descId} className="m-0 text-xs text-muted-foreground">
            {activePreset.mode.description}
          </p>
        )}
      </div>
    );
  };
  const renderPrimary = (compact: boolean) => (
    <div
      data-testid="interactive-toolbar-primary"
      className={cn("flex w-full min-w-0 flex-col", compact ? "gap-2" : "gap-3")}
    >
      {!capabilityRecoveryOnly && (
        <>
          {renderPresetSelector(compact)}
          {!compact && (supportsPolarity || canChoosePersistence || tool === "exemplar") && (
            <div
              className={cn(
                "grid gap-3",
                tool === "exemplar" && supportsPolarity && canChoosePersistence
                  ? "grid-cols-3"
                  : "grid-cols-2",
              )}
            >
              {supportsPolarity && (
                <div className="flex min-w-0 flex-col gap-1.5">
                  <span className={FIELD_LABEL_CLASS}>提示方式</span>
                  <button
                    type="button"
                    data-testid="ai-tool-polarity"
                    aria-label={samPolarity === "positive" ? "切换到负向提示" : "切换到正向提示"}
                    title={
                      tool === "exemplar"
                        ? samPolarity === "positive"
                          ? "正框 (+)，扩召回；按 - 切负框"
                          : "负框 (−)，排误检；按 + 切正框"
                        : samPolarity === "positive"
                          ? "正向 (+)，按 - 切负向"
                          : "负向 (−)，按 + 切正向"
                    }
                    onClick={() =>
                      onSetSamPolarity(samPolarity === "positive" ? "negative" : "positive")
                    }
                    className={cn(SELECT_CLASS, "flex items-center gap-2 text-left hover:bg-muted")}
                  >
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        samPolarity === "positive" ? "bg-chart-emerald" : "bg-chart-rose",
                      )}
                    />
                    {polarityLabel}
                    <span className="ml-auto text-sm text-muted-foreground">切换</span>
                  </button>
                </div>
              )}
              {canChoosePersistence &&
                singleFrameOutputGeometry &&
                onSetSingleFrameOutputGeometry && (
                  <label
                    className="flex min-w-0 flex-col gap-1.5"
                    data-testid="single-frame-output-geometry"
                  >
                    <span className={FIELD_LABEL_CLASS}>
                      {tool === "exemplar" ? "分割保存为" : "保存为"}
                    </span>
                    <select
                      data-testid="single-frame-output-geometry-select"
                      aria-label="单帧提交几何"
                      value={singleFrameOutputGeometry}
                      onChange={(event) =>
                        onSetSingleFrameOutputGeometry(event.target.value as "polygon" | "mask")
                      }
                      className={SELECT_CLASS}
                      title={nativeMaskOutputDisabledReason ?? "单帧候选持久化几何"}
                    >
                      <option value="polygon">多边形</option>
                      <option value="mask" disabled={nativeMaskOutputDisabledReason != null}>
                        原生 Mask
                      </option>
                    </select>
                  </label>
                )}
              {tool === "exemplar" && exemplarOutputMode && onSetExemplarOutputMode && (
                <label className="flex min-w-0 flex-col gap-1.5" data-testid="exemplar-output-mode">
                  <span className={FIELD_LABEL_CLASS}>召回形态</span>
                  <select
                    data-testid="exemplar-output-mode-select"
                    aria-label="示例召回形态"
                    value={exemplarOutputMode}
                    onChange={(event) =>
                      onSetExemplarOutputMode(event.target.value as TextOutputMode)
                    }
                    className={SELECT_CLASS}
                    title="输出形态"
                  >
                    <option value="box">框</option>
                    <option value="mask">Mask</option>
                    <option value="both">框 + Mask</option>
                  </select>
                </label>
              )}
            </div>
          )}
          {maskPromptSourceLabel &&
            (tool === "smart-point" || tool === "smart-box" || tool === "smart-scribble") && (
              <div
                data-testid="mask-prompt-source"
                className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground"
                title="接纳后原位更新当前 Mask"
              >
                <Icon name="layers" size={13} />
                <span className="min-w-0 break-words">{maskPromptSourceLabel}</span>
              </div>
            )}
          {tool === "exemplar" && onSetExemplarText && exemplarTextCombo && (
            <label className="flex min-w-0 flex-col gap-1.5" data-testid="exemplar-text">
              <span className={FIELD_LABEL_CLASS}>
                目标文本 <span className="text-muted-foreground/70">可选</span>
              </span>
              <input
                type="text"
                aria-label="示例叠加文本"
                value={exemplarText ?? ""}
                onChange={(event) => onSetExemplarText(event.target.value)}
                placeholder="如 car . person"
                className={SELECT_CLASS}
                title="叠加文本概念，与示例框组合"
              />
            </label>
          )}
          {exemplarConfidenceControl}
          {hasSchemaProperties(resolvedPrimaryParamsSchema) &&
            resolvedPrimaryParamsSchema &&
            onParamsChange && (
              <div
                data-testid="interactive-toolbar-primary-params"
                className={cn(
                  "min-w-0 [&_input]:accent-primary [&_select]:h-8 [&_select]:rounded-lg",
                  !compact && "border-t border-border/50 pt-3",
                )}
              >
                <SchemaForm
                  schema={resolvedPrimaryParamsSchema}
                  value={paramsValue ?? {}}
                  onChange={(next) =>
                    handlePartitionParamsChange(next, resolvedPrimaryParamsSchema)
                  }
                  disabled={isRunning || candidateActionPending}
                />
              </div>
            )}
          <div
            className={
              showSession || canCancelSession
                ? compact
                  ? "flex min-w-0 flex-col gap-2"
                  : "flex min-w-0 flex-wrap items-center justify-between gap-2"
                : "sr-only"
            }
          >
            <div className="flex items-center justify-between gap-2">
              <span
                data-testid="interactive-candidate-count"
                className={cn(
                  "whitespace-nowrap text-xs tabular-nums text-muted-foreground",
                  !showSession && "sr-only",
                )}
                aria-live="polite"
              >
                候选 {hasActiveCandidate ? activeCandidateIndex + 1 : 0} / {totalCandidates}
              </span>
              {showSession && (
                <div className="flex items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="interactive-candidate-previous"
                    aria-label="上一个候选"
                    title="上一个候选"
                    disabled={
                      !hasActiveCandidate ||
                      totalCandidates < 2 ||
                      !onCycleCandidate ||
                      isRunning ||
                      candidateActionPending
                    }
                    onClick={() => onCycleCandidate?.(-1)}
                  >
                    <Icon name="chevron-left" size={13} />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="interactive-candidate-next"
                    aria-label="下一个候选"
                    title="下一个候选"
                    disabled={
                      !hasActiveCandidate ||
                      totalCandidates < 2 ||
                      !onCycleCandidate ||
                      isRunning ||
                      candidateActionPending
                    }
                    onClick={() => onCycleCandidate?.(1)}
                  >
                    <Icon name="chevron-right" size={13} />
                  </Button>
                </div>
              )}
            </div>
            {(showSession || canCancelSession) && (
              <div className="flex flex-wrap items-center gap-2">
                {showSession && (
                  <Button
                    type="button"
                    variant="primary"
                    size={compact ? "xs" : "sm"}
                    className="min-w-0 flex-1"
                    data-testid="interactive-candidate-accept"
                    disabled={
                      !hasActiveCandidate ||
                      !canAcceptCandidates ||
                      !onAcceptCandidate ||
                      isRunning ||
                      candidateActionPending
                    }
                    onClick={onAcceptCandidate}
                  >
                    <Icon name={candidateActionPending ? "loader2" : "check"} size={13} />
                    接受
                  </Button>
                )}
                {canCancelSession && (
                  <Button
                    type="button"
                    variant="ghost"
                    size={compact ? "xs" : "sm"}
                    data-testid="interactive-candidate-cancel"
                    disabled={!onCancelCandidates || candidateActionPending}
                    onClick={onCancelCandidates}
                  >
                    取消本轮
                  </Button>
                )}
              </div>
            )}
          </div>
          <div
            className={cn(
              "flex flex-wrap items-center gap-2",
              !isRunning && !candidateActionPending && !inferenceError && !canRetry && "sr-only",
            )}
          >
            <span
              data-testid="interactive-inference-status"
              role="status"
              className={cn(
                "flex items-center gap-1.5 text-sm",
                inferenceError ? "text-status-danger" : "text-muted-foreground",
              )}
            >
              {(isRunning || candidateActionPending) && <Icon name="loader2" size={12} />}
              {inferenceStatus}
            </span>
            {canRetry && onRetry && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={isRunning || candidateActionPending}
                onClick={onRetry}
                data-testid="interactive-prompt-retry"
              >
                <Icon name="rotate-ccw" size={12} />
                重试本轮
              </Button>
            )}
          </div>
        </>
      )}
      <span
        data-testid="interactive-capability-status"
        role="status"
        className={cn(
          "flex items-center gap-1.5 text-sm",
          capabilityFailed ? "text-status-danger" : "text-muted-foreground",
          !capabilityBusy && !capabilityFailed && "sr-only",
        )}
      >
        {capabilityBusy && <Icon name="loader2" size={12} />}
        {capabilityStatusLabel}
      </span>
      {capabilityFailed && (
        <div
          data-testid="interactive-capability-error"
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg bg-status-danger-soft p-2 text-sm text-status-danger"
        >
          <span role="alert" className="min-w-0 flex-1 break-words">
            能力协商：
            <CopyableError message={capabilityError ?? "无法获取后端能力"} />
          </span>
          {onRetryCapabilities && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="interactive-capability-retry"
              disabled={capabilityBusy}
              onClick={onRetryCapabilities}
            >
              <Icon name={capabilityBusy ? "loader2" : "rotate-ccw"} size={12} />
              {capabilityBusy ? "重试中…" : "重试能力协商"}
            </Button>
          )}
        </div>
      )}
      {!capabilityRecoveryOnly && inferenceError && (
        <div
          data-testid="interactive-inference-error"
          role="alert"
          className="min-w-0 break-words rounded-lg bg-status-danger-soft p-2 text-sm text-status-danger"
        >
          本轮推理：
          <CopyableError message={inferenceError} />
        </div>
      )}
    </div>
  );
  const quickActions: ContextToolbarAction[] = [];
  if (
    !capabilityRecoveryOnly &&
    (tool === "smart-point" ||
      tool === "smart-scribble" ||
      (tool === "exemplar" && exemplarNegative))
  ) {
    quickActions.push({
      id: "polarity",
      label: samPolarity === "positive" ? "切换到负向提示" : "切换到正向提示",
      shortLabel: samPolarity === "positive" ? "负向提示" : "正向提示",
      icon: <Icon name={samPolarity === "positive" ? "minus" : "plus"} size={14} />,
      onSelect: () => onSetSamPolarity(samPolarity === "positive" ? "negative" : "positive"),
    });
  }
  if (
    !capabilityRecoveryOnly &&
    canChoosePersistence &&
    singleFrameOutputGeometry &&
    onSetSingleFrameOutputGeometry
  ) {
    quickActions.push({
      id: "geometry",
      label: singleFrameOutputGeometry === "mask" ? "提交为多边形" : "提交为原生 Mask",
      shortLabel: singleFrameOutputGeometry === "mask" ? "多边形输出" : "Mask 输出",
      icon: <Icon name="layers" size={14} />,
      disabled: singleFrameOutputGeometry !== "mask" && nativeMaskOutputDisabledReason != null,
      onSelect: () =>
        onSetSingleFrameOutputGeometry(singleFrameOutputGeometry === "mask" ? "polygon" : "mask"),
    });
  }
  const renderToolIcon = (size: number) => {
    if (capabilityRecoveryOnly) {
      return <Icon name="info" size={size} />;
    }
    if (activePreset) {
      return (
        <InteractivePresetIcon
          icon={activePreset.mode.icon}
          fallbackToolId={activePreset.toolId}
          group="ai"
          size={size}
        />
      );
    }
    if (isWorkbenchToolIconId(tool)) {
      return <StaticToolIcon id={tool} group="ai" size={size} />;
    }
    return <Icon name={meta.icon} size={size} />;
  };
  if (presentationHidden) return null;
  return (
    <ContextToolbar
      key={presentationKey ?? tool}
      id="interactive"
      label="AI"
      summaryLabel={
        capabilityRecoveryOnly
          ? "AI 连接常用工具"
          : activePreset
            ? `${activePreset.mode.label}常用工具`
            : `${meta.label}常用工具`
      }
      summaryTitle={
        capabilityRecoveryOnly
          ? "恢复 AI 连接"
          : activePreset
            ? `${activePreset.mode.label}${activePreset.mode.description ? ` · ${activePreset.mode.description}` : ""}`
            : `${meta.label} · ${hint ?? ""}`
      }
      panelSize="compact"
      summary={
        <>
          {renderToolIcon(15)}
          {!capabilityRecoveryOnly && (
            <>
              {activePreset && (
                <span
                  data-testid="interactive-summary-preset"
                  className="max-w-28 truncate text-sm font-medium leading-none text-foreground"
                  title={activePreset.mode.label}
                >
                  {activePreset.mode.label}
                </span>
              )}
              {supportsPolarity && polarityDot}
              {refinementSummary ? (
                <span className="max-w-28 truncate text-sm leading-none" title={refinementSummary}>
                  {refinementSummary}
                </span>
              ) : (
                <>
                  {summaryText && (
                    <span className="max-w-24 truncate text-sm leading-none" title={summaryText}>
                      {summaryText}
                    </span>
                  )}
                  {outputLabel && (
                    <span className="text-sm leading-none text-muted-foreground">
                      {outputLabel}
                    </span>
                  )}
                </>
              )}
              {totalCandidates > 0 && (
                <span
                  className="text-xs leading-none tabular-nums text-muted-foreground"
                  aria-label={`候选 ${hasActiveCandidate ? activeCandidateIndex + 1 : 0} / ${totalCandidates}`}
                >
                  {hasActiveCandidate ? activeCandidateIndex + 1 : 0}/{totalCandidates}
                </span>
              )}
            </>
          )}
          {capabilityBusy || (!capabilityRecoveryOnly && (isRunning || candidateActionPending)) ? (
            <span
              aria-label={capabilityBusy ? capabilityStatusLabel : inferenceStatus}
              title={capabilityBusy ? capabilityStatusLabel : inferenceStatus}
            >
              <Icon name="loader2" size={12} className="animate-spin motion-reduce:animate-none" />
            </span>
          ) : capabilityFailed || (!capabilityRecoveryOnly && inferenceError) ? (
            <span
              aria-label={capabilityFailed ? "能力协商失败" : "本轮推理失败"}
              title={capabilityError ?? inferenceError ?? "能力协商失败"}
              className="text-status-caution"
            >
              <Icon name="warning" size={13} />
            </span>
          ) : null}
        </>
      }
      quickActions={quickActions}
      primaryContent={renderPrimary(true)}
    >
      {(close) => (
        <div className="flex min-w-0 flex-col gap-3" data-workbench-ai-toolbar>
          <ToolPanelHeader
            icon={renderToolIcon(16)}
            title={capabilityRecoveryOnly ? "AI 连接" : (activePreset?.mode.label ?? meta.label)}
            subtitle={
              capabilityRecoveryOnly
                ? "恢复模型连接后继续标注"
                : (activePreset?.mode.description ?? hint ?? undefined)
            }
            badge={
              !capabilityRecoveryOnly && activePreset
                ? hasPresetTempEdits
                  ? "预设 · 已微调"
                  : "预设"
                : undefined
            }
            badgeTone="info"
            hotkey={!capabilityRecoveryOnly ? activePresetHotkey : undefined}
            closeAriaLabel="收起 AI 设置"
            onClose={close}
          />
          {renderPrimary(false)}
          <div className="flex w-full items-center gap-1 border-t border-border/60 pt-3">
            <button
              type="button"
              data-testid="interactive-toolbar-advanced-toggle"
              aria-expanded={advancedOpen}
              aria-controls={advancedId}
              onClick={() => setAdvancedOpen((value) => !value)}
              className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Icon name="settings" size={13} />
              <span className="font-medium">模型与参数</span>
              <span
                className="ml-auto max-w-36 truncate text-xs text-muted-foreground"
                title={backendName}
              >
                {backendName ?? "未连接"}
              </span>
              <Icon name={advancedOpen ? "chevUp" : "chevDown"} size={12} />
            </button>
            <CapabilityWarningsPopover
              warnings={warnings}
              onFillAttribute={onFillAttribute}
              testId="ai-tool-capability-warnings"
              side="bottom"
              align="end"
            />
          </div>
          <section
            id={advancedId}
            data-testid="interactive-toolbar-advanced"
            aria-label="AI 高级设置"
            hidden={!advancedOpen}
            className="flex min-w-0 flex-col gap-3"
          >
            <div className="flex min-w-0 flex-col gap-3">
              <div className="grid min-w-0 grid-cols-2 gap-3">
                <label className="flex min-w-0 flex-col gap-1.5">
                  <span className={FIELD_LABEL_CLASS}>推理引擎</span>
                  <select
                    data-testid="ai-tool-backend-select"
                    aria-label="交互后端"
                    value={canSwitchBackend ? (selectedInteractiveId ?? "") : (backendName ?? "")}
                    disabled={!canSwitchBackend}
                    onChange={(event) => onSelectInteractive?.(event.target.value)}
                    className={cn(SELECT_CLASS, "min-w-0 max-w-full opacity-[0.85]")}
                    title="交互后端"
                  >
                    {canSwitchBackend ? (
                      backendCands.map((backend) => (
                        <option key={backend.id} value={backend.id}>
                          {backend.name}
                        </option>
                      ))
                    ) : (
                      <option
                        value={backendName ?? ""}
                        disabled={!backendName}
                        hidden={!backendName}
                      >
                        {backendName ?? "未绑定模型服务"}
                      </option>
                    )}
                  </select>
                </label>
                {showModelSelector && (
                  <label className="flex min-w-0 flex-col gap-1.5">
                    <span className={FIELD_LABEL_CLASS}>模型</span>
                    <select
                      data-testid="ai-tool-model-select"
                      aria-label="模型"
                      value={activeModelId ?? ""}
                      onChange={(event) => onSetActiveModelId?.(event.target.value)}
                      className={cn(SELECT_CLASS, "min-w-0 max-w-full cursor-pointer")}
                      title="模型"
                    >
                      {groupModelsByTask(filteredModels).map(([task, group]) => (
                        <optgroup key={task} label={modelTaskLabel(task)}>
                          {group.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.display_name || model.id}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </label>
                )}
                {!showModelSelector && (
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <span className={FIELD_LABEL_CLASS}>模型版本</span>
                    <span className="flex min-h-8 items-center text-sm [overflow-wrap:anywhere]">
                      {filteredModels.find((model) => model.id === activeModelId)?.display_name ??
                        capability?.version ??
                        "默认模型"}
                    </span>
                  </div>
                )}
                {hasVariants && (
                  <div className="col-span-2 flex flex-wrap gap-2 [&_select]:h-8 [&_select]:rounded-lg">
                    <VariantSelector
                      compact
                      supportedVariants={variantGroups}
                      variantCombinations={variantCombinations}
                      defaults={variantDefaults}
                      value={variantValue ?? {}}
                      onChange={(next) => onVariantChange?.(next)}
                    />
                  </div>
                )}
              </div>
            </div>

            {!capabilityRecoveryOnly &&
              hasSchemaProperties(resolvedAdvancedParamsSchema) &&
              resolvedAdvancedParamsSchema &&
              onParamsChange && (
                <div
                  data-testid="interactive-toolbar-params"
                  className="min-w-0 border-t border-border/50 pt-3 [&_input]:accent-primary [&_select]:h-8 [&_select]:rounded-lg"
                >
                  <SchemaForm
                    schema={resolvedAdvancedParamsSchema}
                    value={paramsValue ?? {}}
                    onChange={(next) =>
                      handlePartitionParamsChange(next, resolvedAdvancedParamsSchema)
                    }
                    disabled={isRunning || candidateActionPending}
                  />
                </div>
              )}

            <p
              className="m-0 border-t border-border/50 pt-2 text-xs text-muted-foreground"
              data-testid="interactive-capability-diagnostics"
            >
              {capability
                ? `能力：${capability.name}${capability.version ? ` · ${capability.version}` : ""}${capability.protocol_version ? ` · 协议 ${capability.protocol_version}` : ""}`
                : "尚无后端能力信息"}
            </p>
          </section>
        </div>
      )}
    </ContextToolbar>
  );
}
