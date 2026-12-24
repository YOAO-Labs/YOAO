import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/Button";
import { Input } from "@/components/shadcn/ui/input";
import { Progress } from "@/components/shadcn/ui/progress";
import type { VideoTrackerDirection, VideoTrackerPropagatePayload } from "@/api/videoTracker";
import { cn } from "@/lib/utils";
import { readDialogMemory, writeDialogMemory } from "../state/videoDialogMemory";
import {
  AI_PANEL_CONTEXT_BAR_CLASS,
  AI_PANEL_FOOTER_CLASS,
  AI_PANEL_SECTION_CLASS,
  AI_PANEL_SURFACE_CLASS,
} from "../shell/workbenchAiPanelChrome";

const SPAN_PRESETS = ["10", "30", "60"] as const;
const RANGE_PRESETS = [...SPAN_PRESETS, "next-keyframe", "end"] as const;

const TRACKER_FIELD_LABEL_CLASS = "text-xs font-medium text-foreground";
const TRACKER_FIELD_HELP_CLASS = "text-xs leading-normal text-muted-foreground";

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

type RangePresetValue = (typeof RANGE_PRESETS)[number];
type TrackerDialogMemory = {
  rangePreset: RangePresetValue;
  direction: VideoTrackerDirection;
  modelKey: string;
  samVariant: string;
};

function presetLabel(value: RangePresetValue, step: number): string {
  if (value === "next-keyframe") return "到下一关键帧";
  if (value === "end") return "到结尾";
  const n = Number(value);
  return step > 1 ? `${n} 格 (≈${n * step} 帧)` : `${n} 帧`;
}

export const TRACKER_MODEL_OPTIONS: Array<{ value: string; label: string; note?: string }> = [
  { value: "mock_bbox", label: "测试框（本地模拟）", note: "仅用于本地测试，不依赖模型服务。" },
  { value: "sam2_video", label: "SAM2 · 种子框追踪", note: "根据首帧种子框跨帧传播追踪。" },
  { value: "sam3_video", label: "SAM3 · 文本检测追踪", note: "按文本描述在每帧自动发现并追踪。" },
  {
    value: "sam3_video_interactive",
    label: "SAM3 · 点框交互追踪",
    note: "支持多帧添加点/框种子并进行跨帧追踪。",
  },
  {
    value: "sam3_video_combo",
    label: "SAM3 · 文本发现并逐目标追踪",
    note: "按文本发现新目标，并为每个目标建立独立轨迹。",
  },
];

const SAM_VARIANTS: Array<{ value: string; label: string }> = [
  { value: "", label: "默认（tiny）" },
  { value: "tiny", label: "tiny" },
  { value: "small", label: "small" },
  { value: "base_plus", label: "base_plus" },
  { value: "large", label: "large" },
];

const DIRECTION_META: Record<VideoTrackerDirection, { label: string; title: string }> = {
  forward: { label: "向后 →", title: "向后追踪：追踪到更晚（时间轴更右）的帧" },
  backward: { label: "← 向前", title: "向前追踪：追踪到更早（时间轴更左）的帧" },
  bidirectional: { label: "⇆ 双向", title: "双向追踪：同时向更早与更晚帧追踪" },
};

function estimateWindowCount(frameSpan: number, modelKey: string): number {
  const windowSize = modelKey.startsWith("sam3") ? 16 : 300;
  const frames = Math.max(1, frameSpan + 1);
  return Math.max(1, Math.ceil(frames / windowSize));
}

function supportsSeedCapture(modelKey: string): boolean {
  return modelKey === "sam3_video_interactive" || modelKey === "sam2_video";
}

function usesSamVariant(modelKey: string): boolean {
  return modelKey === "sam2_video";
}

export function visibleTrackerModelOptions(
  preferNonMockModel: boolean,
  isDev: boolean,
  supportedTrackers?: string[],
): typeof TRACKER_MODEL_OPTIONS {
  const visible =
    preferNonMockModel || !isDev
      ? TRACKER_MODEL_OPTIONS.filter((m) => m.value !== "mock_bbox")
      : TRACKER_MODEL_OPTIONS;
  if (supportedTrackers === undefined) return visible;
  const supported = new Set(supportedTrackers);
  return visible.filter(
    (model) =>
      model.value === "mock_bbox" ||
      supported.has(model.value) ||
      (model.value === "sam3_video_combo" &&
        supported.has("sam3_video") &&
        supported.has("sam3_video_interactive")),
  );
}

const DEFAULT_TRACKER_MEMORY: TrackerDialogMemory = {
  rangePreset: "30",
  direction: "forward",
  modelKey: "mock_bbox",
  samVariant: "",
};

export function resolveTrackerDefaultModel({
  projectDefaultModel,
  rememberedModel,
  preferNonMockModel,
  options = TRACKER_MODEL_OPTIONS,
}: {
  projectDefaultModel?: string | null;
  rememberedModel?: string | null;
  preferNonMockModel: boolean;
  options?: Array<{ value: string }>;
}): string {
  const values = new Set(options.map((model) => model.value));
  if (projectDefaultModel && values.has(projectDefaultModel)) return projectDefaultModel;
  if (rememberedModel && values.has(rememberedModel)) return rememberedModel;
  if (preferNonMockModel) {
    const realModel = options.find((model) => model.value !== "mock_bbox");
    if (realModel) return realModel.value;
  }
  return values.has("mock_bbox") ? "mock_bbox" : (options[0]?.value ?? "");
}

function hasOption<T extends string>(options: readonly T[], value: unknown): value is T {
  return typeof value === "string" && options.includes(value as T);
}

function validateTrackerMemory(value: unknown): TrackerDialogMemory | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<TrackerDialogMemory>;
  const modelValues = TRACKER_MODEL_OPTIONS.map((m) => m.value);
  const variantValues = SAM_VARIANTS.map((v) => v.value);
  return {
    rangePreset: hasOption(RANGE_PRESETS, raw.rangePreset)
      ? raw.rangePreset
      : DEFAULT_TRACKER_MEMORY.rangePreset,
    direction:
      raw.direction === "forward" ||
      raw.direction === "backward" ||
      raw.direction === "bidirectional"
        ? raw.direction
        : DEFAULT_TRACKER_MEMORY.direction,
    modelKey:
      typeof raw.modelKey === "string" && modelValues.includes(raw.modelKey)
        ? raw.modelKey
        : DEFAULT_TRACKER_MEMORY.modelKey,
    samVariant:
      typeof raw.samVariant === "string" && variantValues.includes(raw.samVariant)
        ? raw.samVariant
        : DEFAULT_TRACKER_MEMORY.samVariant,
  };
}

export interface TrackerSeedTargetSummary {
  targetId: number;
  pointCount: number;
  boxCount: number;
  frames: number[];
}

interface VideoTrackerPropagateDialogProps {
  open: boolean;
  visible?: boolean;
  frameIndex: number;
  minFrame?: number;
  maxFrame: number;
  nextKeyframeAfter: number | null;
  prevKeyframeBefore?: number | null;
  userId?: string | null;
  samplingStep?: number;
  projectDefaultModel?: string | null;
  preferNonMockModel?: boolean;
  supportedTrackers?: string[];
  textDrivenTrackers?: string[];
  trackerModelProviders?: Record<string, string[]>;
  isPolylineTrack?: boolean;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (payload: VideoTrackerPropagatePayload) => Promise<void>;
  onRangeChange?: (range: { startFrame: number; endFrame: number } | null) => void;
  brushedRange?: { startFrame: number; endFrame: number } | null;
  seedCollecting?: boolean;
  seedPointCount?: number;
  onToggleSeedCollecting?: () => void;
  onClearSeeds?: () => void;
  onNewSeedTarget?: () => void;
  seedTargets?: TrackerSeedTargetSummary[];
  activeSeedTargetId?: number;
  seedMode?: "point" | "box";
  onChangeSeedMode?: (mode: "point" | "box") => void;
  seedBoxCount?: number;
  sourceTrackClassName?: string | null;
  sourceless?: boolean;
  availableClasses?: string[];
  sourceCount?: number;
  sourceClassNames?: string[];
  tracking?: boolean;
  trackingWindow?: { current: number; total: number } | null;
}

export function VideoTrackerPropagateDialog({
  open,
  visible = true,
  frameIndex,
  minFrame = 0,
  maxFrame,
  nextKeyframeAfter,
  prevKeyframeBefore = null,
  userId,
  samplingStep = 1,
  projectDefaultModel = null,
  preferNonMockModel = false,
  supportedTrackers,
  textDrivenTrackers,
  trackerModelProviders = {},
  isPolylineTrack = false,
  submitting,
  onCancel,
  onSubmit,
  onRangeChange,
  brushedRange = null,
  seedCollecting = false,
  seedPointCount = 0,
  onToggleSeedCollecting,
  onClearSeeds,
  onNewSeedTarget,
  seedTargets = [],
  activeSeedTargetId = 1,
  seedMode = "point",
  onChangeSeedMode,
  seedBoxCount = 0,
  sourceTrackClassName = null,
  sourceless = false,
  availableClasses = [],
  sourceCount = 1,
  sourceClassNames = [],
  tracking = false,
  trackingWindow = null,
}: VideoTrackerPropagateDialogProps) {
  const initializedOpen = useRef(false);
  const modelHelpId = useId();
  const textHelpId = useId();
  const [direction, setDirection] = useState<VideoTrackerDirection>("forward");
  const [rangePreset, setRangePreset] = useState<RangePresetValue>("30");
  const [modelKey, setModelKey] = useState<string>("mock_bbox");
  const [samVariant, setSamVariant] = useState<string>("");
  const [outputGeometry, setOutputGeometry] = useState<"" | "bbox" | "polygon" | "mask">("");
  const [text, setText] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [customRange, setCustomRange] = useState<{ from: number; to: number } | null>(null);
  const [targetClass, setTargetClass] = useState<string>("");

  const modelOptions = useMemo(() => {
    const available = visibleTrackerModelOptions(
      preferNonMockModel,
      import.meta.env.DEV,
      supportedTrackers,
    );
    if (sourceless) return available;
    return available.filter((model) => model.value !== "sam3_video_combo");
  }, [preferNonMockModel, sourceless, supportedTrackers]);

  const isTextDrivenModel = useMemo(() => {
    const set = new Set(textDrivenTrackers ?? []);
    return (value: string) =>
      set.has(value) || value === "sam3_video" || value === "sam3_video_combo";
  }, [textDrivenTrackers]);
  const textDrivenActive = isTextDrivenModel(modelKey);
  const selectedModelDisabled = !modelOptions.some((model) => model.value === modelKey);
  const sourcelessLike = sourceless || modelKey === "sam3_video_combo";
  const operationScope = sourceCount >= 2 ? "batch" : sourceless ? "canvas" : "single";
  const scopeTitle =
    operationScope === "canvas"
      ? "发现新目标"
      : operationScope === "batch"
        ? `批量延展 ${sourceCount} 条轨迹`
        : "延展当前轨迹";
  const scopeDescription =
    operationScope === "canvas"
      ? "画布级操作：发现或播种多个新目标，不修改当前选中轨迹。"
      : operationScope === "batch"
        ? "只延展已选轨迹，结果分别回填原轨迹。"
        : `只延展当前选中轨迹${sourceTrackClassName ? `「${sourceTrackClassName}」` : ""}。`;
  const submitLabel =
    operationScope === "canvas"
      ? "开始发现"
      : operationScope === "batch"
        ? "开始批量延展"
        : "开始延展";
  const progressLabel =
    operationScope === "canvas"
      ? "正在发现目标…"
      : operationScope === "batch"
        ? "正在批量延展…"
        : "正在延展轨迹…";

  useEffect(() => {
    if (!open) {
      initializedOpen.current = false;
      return;
    }
    if (initializedOpen.current || modelOptions.length === 0) return;
    initializedOpen.current = true;
    const remembered =
      readDialogMemory(userId, "trackerPropagate", validateTrackerMemory) ?? DEFAULT_TRACKER_MEMORY;
    setDirection(remembered.direction);
    setRangePreset(remembered.rangePreset);
    setModelKey(
      resolveTrackerDefaultModel({
        projectDefaultModel,
        rememberedModel: remembered.modelKey,
        preferNonMockModel,
        options: modelOptions,
      }),
    );
    setSamVariant(remembered.samVariant);
    setText("");
    setError(null);
    setCustomRange(null);
  }, [open, preferNonMockModel, projectDefaultModel, userId, modelOptions]);

  useEffect(() => {
    if (open) setTargetClass(availableClasses[0] ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || !brushedRange) return;
    setCustomRange({ from: brushedRange.startFrame, to: brushedRange.endFrame });
  }, [open, brushedRange]);

  const grid = Math.max(1, Math.round(samplingStep));

  const derivedRange = useMemo(() => {
    if (rangePreset === "next-keyframe") {
      if (direction === "backward") {
        if (prevKeyframeBefore !== null && prevKeyframeBefore < frameIndex) {
          return { from: prevKeyframeBefore, to: frameIndex };
        }
        return { from: Math.max(minFrame, frameIndex - 30), to: frameIndex };
      }
      if (nextKeyframeAfter !== null && nextKeyframeAfter > frameIndex) {
        return { from: frameIndex, to: nextKeyframeAfter };
      }
      return { from: frameIndex, to: Math.min(maxFrame, frameIndex + 30) };
    }
    if (rangePreset === "end") {
      return direction === "backward"
        ? { from: minFrame, to: frameIndex }
        : { from: frameIndex, to: maxFrame };
    }
    const span = Number(rangePreset) * grid;
    if (direction === "backward") {
      return { from: Math.max(minFrame, frameIndex - span), to: frameIndex };
    }
    if (direction === "bidirectional") {
      return {
        from: Math.max(minFrame, frameIndex - span),
        to: Math.min(maxFrame, frameIndex + span),
      };
    }
    return { from: frameIndex, to: Math.min(maxFrame, frameIndex + span) };
  }, [
    direction,
    frameIndex,
    grid,
    maxFrame,
    minFrame,
    nextKeyframeAfter,
    prevKeyframeBefore,
    rangePreset,
  ]);

  const range = customRange
    ? {
        from: clamp(customRange.from, minFrame, maxFrame),
        to: clamp(customRange.to, minFrame, maxFrame),
      }
    : derivedRange;

  const estimatedWindows = estimateWindowCount(range.to - range.from, modelKey);

  const displayedSeedTargets = useMemo(() => {
    const targets = [...seedTargets].sort((a, b) => a.targetId - b.targetId);
    if (
      seedPointCount + seedBoxCount > 0 &&
      !targets.some((target) => target.targetId === activeSeedTargetId)
    ) {
      targets.push({
        targetId: activeSeedTargetId,
        pointCount: 0,
        boxCount: 0,
        frames: [],
      });
      targets.sort((a, b) => a.targetId - b.targetId);
    }
    return targets;
  }, [activeSeedTargetId, seedBoxCount, seedPointCount, seedTargets]);

  useEffect(() => {
    if (!open || !visible) {
      onRangeChange?.(null);
      return;
    }
    onRangeChange?.({ startFrame: range.from, endFrame: range.to });
    return () => onRangeChange?.(null);
  }, [open, visible, range.from, range.to, onRangeChange]);

  if (!open) return null;

  const handleSubmit = async () => {
    if (isPolylineTrack) {
      setError("折线轨迹暂不支持自动追踪，请改用矩形框、多边形或手动标注关键帧。");
      return;
    }
    if (range.from > range.to) {
      setError("起始帧不能晚于结束帧，请重新选择帧范围。");
      return;
    }
    if (selectedModelDisabled) {
      setError("当前项目没有可用的追踪模型，请前往项目设置连接支持视频追踪的模型服务。");
      return;
    }
    const trimmedText = text.trim();
    if (textDrivenActive && !trimmedText) {
      setError("请先填写目标描述，再启动文本驱动追踪。");
      return;
    }
    if (sourceless && supportsSeedCapture(modelKey) && seedPointCount + seedBoxCount === 0) {
      setError("请先点击「落点选目标」或「画框选目标」在画布添加种子。");
      return;
    }
    if (sourcelessLike && !availableClasses.includes(targetClass)) {
      setError("请先在上方选择新目标的类别。");
      return;
    }
    try {
      await onSubmit({
        from_frame: range.from,
        to_frame: range.to,
        model_key: modelKey,
        direction,
        sam_variant: usesSamVariant(modelKey) ? samVariant || undefined : undefined,
        text: textDrivenActive ? trimmedText : undefined,
        output_geometry: outputGeometry || undefined,
        target_class_name: sourcelessLike ? targetClass : undefined,
        target_tool_unit_id: sourcelessLike ? "bbox" : undefined,
      });
      writeDialogMemory(userId, "trackerPropagate", {
        rangePreset,
        direction,
        modelKey,
        samVariant,
      });
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "无法启动追踪，请检查网络连接或模型服务状态后重试。",
      );
    }
  };

  const activeModelOption = modelOptions.find((option) => option.value === modelKey);
  const trackingProgressValue =
    trackingWindow && trackingWindow.total > 0
      ? Math.min(100, Math.round((trackingWindow.current / trackingWindow.total) * 100))
      : null;

  const scopeBadgeLabel =
    operationScope === "canvas"
      ? "画布新建"
      : operationScope === "batch"
        ? `批量 ${sourceCount} 轨`
        : "单轨延展";
  const impactSummaryText =
    operationScope === "batch"
      ? `延展已选 ${sourceCount} 条轨迹（${sourceClassNames.length === 1 ? `「${sourceClassNames[0]}」` : `${sourceClassNames.length} 类`}）`
      : operationScope === "canvas"
        ? `发现或播种新目标${targetClass ? ` · 类别「${targetClass}」` : ""}`
        : `延展当前轨迹${sourceTrackClassName ? `「${sourceTrackClassName}」` : ""}`;

  return (
    <section
      aria-label={scopeTitle}
      data-testid="video-tracker-propagate-dialog"
      className={cn(AI_PANEL_SURFACE_CLASS, "@container/tracker-panel")}
    >
      {tracking ? (
        <div className="flex h-full flex-col">
          <div data-testid="tracker-panel-header" className={AI_PANEL_CONTEXT_BAR_CLASS}>
            <div
              data-testid="tracker-progress"
              role="status"
              aria-live="polite"
              className="flex min-w-0 flex-1 items-center gap-1.5"
            >
              <Icon
                name="loader2"
                size={14}
                className="animate-spin motion-reduce:animate-none text-status-info"
              />
              <h2 className="truncate text-xs font-semibold text-foreground" title={progressLabel}>
                {progressLabel}
              </h2>
            </div>
            {trackingWindow && trackingWindow.total > 1 && (
              <Badge
                variant="ai"
                data-testid="tracker-progress-window"
                className="shrink-0 tabular-nums"
              >
                第 {trackingWindow.current}/{trackingWindow.total} 窗
              </Badge>
            )}
          </div>
          <div className="flex flex-1 flex-col gap-3 px-3 py-3">
            <p className={TRACKER_FIELD_HELP_CLASS} role="status">
              正在处理 F{range.from} → F{range.to}，结果将先进入候选审阅。
            </p>
            {trackingProgressValue !== null && trackingWindow && trackingWindow.total > 1 && (
              <Progress
                value={trackingProgressValue}
                aria-label={`${scopeTitle}进度 ${trackingProgressValue}%`}
                className="h-1.5"
              />
            )}
            <p className={TRACKER_FIELD_HELP_CLASS}>隐藏或切换标签不会中止后台任务。</p>
          </div>
          <footer className={AI_PANEL_FOOTER_CLASS}>
            <Button variant="default" size="sm" onClick={onCancel} className="w-full">
              隐藏面板（后台继续）
            </Button>
          </footer>
        </div>
      ) : (
        <>
          <div data-testid="tracker-panel-header" className={AI_PANEL_CONTEXT_BAR_CLASS}>
            <div
              data-testid="tracker-scope-summary"
              className="flex min-w-0 flex-1 items-center gap-1.5"
            >
              <Badge variant="ai" className="shrink-0">
                {scopeBadgeLabel}
              </Badge>
              <span
                data-testid="tracker-impact-summary"
                className="truncate text-xs text-muted-foreground"
                title={scopeDescription}
              >
                {impactSummaryText}
              </span>
            </div>
            <kbd className="shrink-0 rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground">
              Ctrl+B
            </kbd>
          </div>

          <ScrollArea className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <section
              aria-labelledby="tracker-settings-heading"
              data-testid="tracker-settings-section"
              className={cn(AI_PANEL_SECTION_CLASS, "flex flex-col gap-2.5")}
            >
              <h3 id="tracker-settings-heading" className="sr-only">
                本次追踪
              </h3>
              <fieldset className="m-0 min-w-0 border-0 p-0">
                <legend className={cn(TRACKER_FIELD_LABEL_CLASS, "mb-1.5 block w-full p-0")}>
                  追踪方向
                </legend>
                <SegmentedControl
                  aria-label="追踪方向"
                  value={direction}
                  onValueChange={(next) => {
                    if (next === null) return;
                    setDirection(next);
                    setCustomRange(null);
                  }}
                  className="grid w-full grid-cols-3"
                >
                  {(["forward", "backward", "bidirectional"] as VideoTrackerDirection[]).map(
                    (d) => (
                      <SegmentedControlItem
                        key={d}
                        value={d}
                        data-testid={`tracker-direction-${d}`}
                        title={DIRECTION_META[d].title}
                        onClick={() => {
                          if (direction === d && customRange) setCustomRange(null);
                        }}
                      >
                        {DIRECTION_META[d].label}
                      </SegmentedControlItem>
                    ),
                  )}
                </SegmentedControl>
              </fieldset>

              <div className="grid grid-cols-1 gap-2 @min-[260px]/tracker-panel:grid-cols-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <label htmlFor="tracker-range-preset" className={TRACKER_FIELD_LABEL_CLASS}>
                    帧范围
                  </label>
                  <NativeSelect
                    id="tracker-range-preset"
                    size="sm"
                    wrapperClassName="w-full"
                    value={rangePreset}
                    onChange={(e) => {
                      setRangePreset(e.target.value as RangePresetValue);
                      setCustomRange(null);
                    }}
                  >
                    {RANGE_PRESETS.map((preset) => (
                      <option key={preset} value={preset}>
                        {presetLabel(preset, grid)}
                      </option>
                    ))}
                  </NativeSelect>
                </div>

                {modelKey !== "mock_bbox" && (
                  <div className="flex min-w-0 flex-col gap-1">
                    <label htmlFor="tracker-output-geometry" className={TRACKER_FIELD_LABEL_CLASS}>
                      输出几何
                    </label>
                    <NativeSelect
                      id="tracker-output-geometry"
                      size="sm"
                      wrapperClassName="w-full"
                      data-testid="tracker-output-geometry"
                      value={outputGeometry}
                      onChange={(event) =>
                        setOutputGeometry(event.target.value as typeof outputGeometry)
                      }
                    >
                      <option value="">跟随轨迹</option>
                      <option value="mask">掩膜</option>
                      <option value="polygon">多边形</option>
                      <option value="bbox">矩形框</option>
                    </NativeSelect>
                  </div>
                )}
              </div>

              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor="tracker-model" className={TRACKER_FIELD_LABEL_CLASS}>
                  追踪模型
                </label>
                <NativeSelect
                  id="tracker-model"
                  size="sm"
                  wrapperClassName="w-full"
                  value={modelKey}
                  onChange={(e) => setModelKey(e.target.value)}
                  disabled={modelOptions.length === 0}
                  aria-describedby={activeModelOption?.note ? modelHelpId : undefined}
                >
                  {modelKey && !modelOptions.some((model) => model.value === modelKey) && (
                    <option value={modelKey} disabled hidden>
                      已选追踪模型（暂不可用）
                    </option>
                  )}
                  {modelOptions.length === 0 && (
                    <option value="" disabled hidden>
                      无可用追踪模型
                    </option>
                  )}
                  {modelOptions.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                      {trackerModelProviders[m.value]?.length
                        ? ` · ${trackerModelProviders[m.value].join(" / ")}`
                        : ""}
                    </option>
                  ))}
                </NativeSelect>
                {activeModelOption?.note && (
                  <p id={modelHelpId} className={TRACKER_FIELD_HELP_CLASS}>
                    {activeModelOption.note}
                  </p>
                )}
              </div>

              {(sourcelessLike || usesSamVariant(modelKey)) && (
                <div className="grid grid-cols-1 gap-2 @min-[260px]/tracker-panel:grid-cols-2">
                  {sourcelessLike && (
                    <div className="flex min-w-0 flex-col gap-1">
                      <label htmlFor="tracker-target-class" className={TRACKER_FIELD_LABEL_CLASS}>
                        目标类别
                      </label>
                      <NativeSelect
                        id="tracker-target-class"
                        size="sm"
                        wrapperClassName="w-full"
                        value={targetClass}
                        onChange={(e) => setTargetClass(e.target.value)}
                        data-testid="tracker-target-class"
                        disabled={availableClasses.length === 0}
                      >
                        {targetClass && !availableClasses.includes(targetClass) && (
                          <option value={targetClass} disabled hidden>
                            已选类别（暂不可用）
                          </option>
                        )}
                        {availableClasses.length === 0 && (
                          <option value="" disabled hidden>
                            暂无类别
                          </option>
                        )}
                        {availableClasses.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </NativeSelect>
                    </div>
                  )}

                  {usesSamVariant(modelKey) && (
                    <div className="flex min-w-0 flex-col gap-1">
                      <label htmlFor="tracker-sam-variant" className={TRACKER_FIELD_LABEL_CLASS}>
                        尺寸
                      </label>
                      <NativeSelect
                        id="tracker-sam-variant"
                        size="sm"
                        wrapperClassName="w-full"
                        value={samVariant}
                        onChange={(e) => setSamVariant(e.target.value)}
                      >
                        {SAM_VARIANTS.map((v) => (
                          <option key={v.value} value={v.value}>
                            {v.label}
                          </option>
                        ))}
                      </NativeSelect>
                    </div>
                  )}
                </div>
              )}
            </section>

            {(supportsSeedCapture(modelKey) || textDrivenActive) && (
              <section
                aria-labelledby="tracker-prompt-heading"
                className={cn(AI_PANEL_SECTION_CLASS, "flex flex-col gap-2")}
              >
                <div className="flex items-center gap-1.5">
                  <Icon
                    name={textDrivenActive ? "type" : "cursor"}
                    size={13}
                    className="text-muted-foreground"
                  />
                  <h3 id="tracker-prompt-heading" className="text-xs font-semibold text-foreground">
                    {textDrivenActive ? "文本目标" : "目标种子"}
                  </h3>
                </div>

                {supportsSeedCapture(modelKey) && (
                  <>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <SegmentedControl
                        aria-label="种子类型"
                        value={seedMode}
                        onValueChange={(next) => {
                          if (next !== null) onChangeSeedMode?.(next);
                        }}
                        disabled={submitting}
                      >
                        {(["point", "box"] as const).map((m) => (
                          <SegmentedControlItem
                            key={m}
                            value={m}
                            data-testid={`tracker-seed-mode-${m}`}
                          >
                            {m === "point" ? "点" : "框"}
                          </SegmentedControlItem>
                        ))}
                      </SegmentedControl>
                      <Button
                        type="button"
                        variant={seedCollecting ? "primary" : "default"}
                        size="sm"
                        onClick={onToggleSeedCollecting}
                        disabled={submitting}
                        data-testid="tracker-seed-toggle"
                        data-workbench-video-tool-command
                        aria-pressed={seedCollecting}
                      >
                        <Icon name="cursor" size={13} />
                        {seedCollecting
                          ? seedMode === "box"
                            ? "画框中…"
                            : "落点中…"
                          : seedMode === "box"
                            ? "画框选目标"
                            : "落点选目标"}
                      </Button>
                      {(seedPointCount > 0 || seedBoxCount > 0) && sourceless && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={onNewSeedTarget}
                          disabled={submitting}
                          data-testid="tracker-seed-new-target"
                          title="后续落点或框归入新目标，各成一条轨迹"
                        >
                          + 新目标
                        </Button>
                      )}
                      {(seedPointCount > 0 || seedBoxCount > 0) && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={onClearSeeds}
                          disabled={submitting}
                        >
                          清空
                        </Button>
                      )}
                    </div>

                    {displayedSeedTargets.length > 0 && (
                      <ul
                        data-testid="tracker-seed-count"
                        className="m-0 flex list-none flex-col divide-y divide-border overflow-hidden rounded-md border border-border p-0"
                        aria-label="目标种子摘要"
                      >
                        {displayedSeedTargets.map((target) => {
                          const isActive = target.targetId === activeSeedTargetId;
                          const frames = [...new Set(target.frames)].sort((a, b) => a - b);
                          return (
                            <li
                              key={target.targetId}
                              data-testid={`tracker-seed-target-${target.targetId}`}
                              aria-current={isActive ? "true" : undefined}
                              className={cn(
                                "flex min-w-0 items-center justify-between gap-2 px-2.5 py-2",
                                isActive && "bg-selected",
                              )}
                            >
                              <div className="flex min-w-0 flex-col gap-0.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-medium text-foreground">
                                    目标 {target.targetId}
                                  </span>
                                  {isActive && <Badge variant="ai">当前</Badge>}
                                </div>
                                <span className="tabular-nums text-xs text-muted-foreground">
                                  {frames.length > 0
                                    ? `帧 ${frames.map((frame) => `F${frame}`).join("、")}`
                                    : "等待在画布添加种子"}
                                </span>
                              </div>
                              <div className="flex shrink-0 flex-wrap justify-end gap-1">
                                <Badge variant="outline" className="tabular-nums">
                                  {target.pointCount} 点
                                </Badge>
                                <Badge variant="outline" className="tabular-nums">
                                  {target.boxCount} 框
                                </Badge>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </>
                )}

                {textDrivenActive && (
                  <div className="flex min-w-0 flex-col gap-1">
                    <label htmlFor="tracker-text-input" className={TRACKER_FIELD_LABEL_CLASS}>
                      目标描述
                    </label>
                    <Input
                      id="tracker-text-input"
                      type="text"
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      placeholder="例如：the red car"
                      aria-describedby={textHelpId}
                      aria-invalid={Boolean(error && !text.trim())}
                      data-testid="tracker-text-input"
                    />
                    <p id={textHelpId} className={TRACKER_FIELD_HELP_CLASS}>
                      模型按描述在每帧发现并追踪目标。
                    </p>
                  </div>
                )}
              </section>
            )}

            <section
              aria-labelledby="tracker-impact-heading"
              className={cn(AI_PANEL_SECTION_CLASS, "flex items-center justify-between gap-2")}
            >
              <div className="flex items-center gap-1.5">
                <Icon name="clock" size={13} className="text-muted-foreground" />
                <h3
                  id="tracker-impact-heading"
                  className="text-xs font-normal text-muted-foreground"
                >
                  处理范围
                </h3>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs tabular-nums text-foreground">
                <span className="font-medium">
                  {grid > 1 ? (
                    <>
                      G{Math.round(range.from / grid)} → G{Math.round(range.to / grid)} (F
                      {range.from} → F{range.to})
                    </>
                  ) : (
                    <>
                      F{range.from} → F{range.to}
                    </>
                  )}
                </span>
                {customRange && (
                  <Badge variant="default" data-testid="tracker-range-custom">
                    自定义
                  </Badge>
                )}
                {estimatedWindows > 1 && (
                  <span data-testid="tracker-window-estimate" className="text-muted-foreground">
                    ≈{estimatedWindows} 窗
                  </span>
                )}
              </div>
            </section>

            {(selectedModelDisabled || isPolylineTrack || error) && (
              <div className="flex flex-col gap-2 px-3 py-2.5" aria-live="polite">
                {selectedModelDisabled && (
                  <p className="rounded-md bg-status-caution-soft px-2.5 py-2 text-xs leading-normal text-status-caution">
                    当前项目没有可用的追踪模型。请在「项目设置 →
                    模型服务」中启用并连接支持视频追踪的后端后重试。
                  </p>
                )}
                {isPolylineTrack && (
                  <p
                    data-testid="tracker-polyline-unsupported"
                    className="rounded-md bg-status-danger-soft px-2.5 py-2 text-xs leading-normal text-status-danger"
                  >
                    折线轨迹暂不支持自动追踪，请改用矩形框、多边形或手动标注关键帧。
                  </p>
                )}
                {error && (
                  <p
                    role="alert"
                    className="rounded-md bg-status-danger-soft px-2.5 py-2 text-xs leading-normal text-status-danger"
                  >
                    <CopyableError message={error} />
                  </p>
                )}
              </div>
            )}
          </ScrollArea>

          <footer className={AI_PANEL_FOOTER_CLASS}>
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>Shift + 时间轴拖选范围</span>
              <span>结果先进入候选审阅</span>
            </div>
            <Button
              variant="primary"
              size="sm"
              className="w-full"
              onClick={handleSubmit}
              disabled={
                submitting ||
                selectedModelDisabled ||
                isPolylineTrack ||
                (sourcelessLike && !availableClasses.includes(targetClass))
              }
            >
              <Icon
                name={submitting ? "loader2" : "bot"}
                size={13}
                className={cn(submitting && "animate-spin motion-reduce:animate-none")}
              />
              {submitting ? progressLabel : submitLabel}
            </Button>
          </footer>
        </>
      )}
    </section>
  );
}
