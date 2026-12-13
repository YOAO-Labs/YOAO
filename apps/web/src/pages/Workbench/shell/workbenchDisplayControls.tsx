import {
  Axis3d,
  Box,
  Camera,
  Contrast,
  Crosshair,
  Droplets,
  Grid3x3,
  Layers,
  Map as MapIcon,
  Mountain,
  Palette,
  RotateCcw,
  Route,
  Scan,
  Shuffle,
  Sparkles,
  Tag,
} from "lucide-react";

import type {
  WorkbenchCommonPreferences,
  WorkbenchImagePreferences,
  WorkbenchPointcloudPreferences,
} from "@/api/auth";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/shadcn/ui/popover";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { cn } from "@/lib/utils";
import type { CameraDisplayState } from "../layout/workbenchLayoutExecutor";
import type { DiffMode } from "../modes/types";
import type { PointCloudColorMode } from "../stages/three-d/geometry/pointcloudFrame";
import type { AoiBoxState } from "../stages/three-d/geometry/aoiBox";
import type { PointBudgetConfig } from "../stages/three-d/rendering/autoPointBudget";
import type { PointCloudElevationFilter } from "../stages/three-d/PointCloudScene";
import type { LockableField, WorkbenchConfigPatch } from "../state/useWorkbenchConfig";
import {
  reshuffleObjectColorSeed,
  resolveEffectiveFocusSelectionMode,
  setFocusSelectionBehavior,
  setObjectColorMode,
  toggleOrReshuffleObjectColorMode,
  useFocusSelectionBehavior,
  useObjectColorMode,
  type EffectiveFocusSelectionMode,
} from "../state/objectColorModeStore";
import {
  readVideoReferenceSetting,
  useVideoReferenceConfig,
  writeVideoReferenceSetting,
  type VideoReferenceSetting,
} from "../stage/videoReferencePredict";
import { ViewportHeaderScrubControl, ViewportHeaderToggle } from "./ViewportDisplayHeader";
import {
  MEDIA_ENHANCE_PRESETS,
  parseCssImageFilter,
  serializeCssImageFilter,
} from "./workbenchDisplayControls.helpers";
import {
  resetMediaEnhanceAdvanced,
  setMediaEnhanceGamma,
  updateMediaEnhanceClahe,
  useMediaEnhanceAdvanced,
} from "../stage/shared/mediaImageEnhancer";

const CTL_BTN =
  "inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center justify-center gap-(--sc-ctrl-gap-xs) rounded-sm px-(--sc-ctrl-px-xs-icon) text-xs leading-none font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45";

const CTL_BTN_ACTIVE = "bg-selected text-foreground";

const POPOVER_ROW_BTN =
  "inline-flex h-(--sc-ctrl-h-xs) items-center justify-center rounded-sm border border-border bg-background px-2 text-xs leading-none font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45";

const POPOVER_ROW_BTN_ACTIVE = "border-foreground/30 bg-selected text-foreground";

const LABEL_VISIBILITY_OPTIONS: ReadonlyArray<{
  value: WorkbenchCommonPreferences["labelVisibility"];
  label: string;
  shortLabel: string;
}> = [
  { value: "always", label: "全部显示", shortLabel: "标签" },
  { value: "selected", label: "仅选中", shortLabel: "仅选中" },
  { value: "none", label: "隐藏标签", shortLabel: "隐标签" },
];

const CULL_MODE_OPTIONS: ReadonlyArray<{
  value: WorkbenchPointcloudPreferences["neighborPointCull"];
  label: string;
}> = [
  { value: "keep", label: "保留" },
  { value: "cull", label: "剔除" },
  { value: "align", label: "对齐" },
];

export function FillOpacityDisplayControl({
  value,
  onChange,
  inPopover,
}: {
  value: number;
  onChange: (next: number) => void;
  inPopover: boolean;
}) {
  return (
    <ViewportHeaderScrubControl
      label="填充透明度"
      value={value}
      min={0}
      max={0.8}
      step={0.05}
      formatValue={(v) => `${Math.round(v * 100)}%`}
      onChange={onChange}
      icon={<Droplets className="size-3.5" />}
      inPopover={inPopover}
    />
  );
}

export function StrokeWidthDisplayControl({
  value,
  onChange,
  inPopover,
}: {
  value: number;
  onChange: (next: number) => void;
  inPopover: boolean;
}) {
  return (
    <ViewportHeaderScrubControl
      label="边框线宽"
      value={value}
      min={0.5}
      max={6}
      step={0.5}
      formatValue={(v) => `${v.toFixed(1)}px`}
      onChange={onChange}
      icon={<Scan className="size-3.5" />}
      inPopover={inPopover}
    />
  );
}

const MANUAL_BUDGET_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "25万", value: 250_000 },
  { label: "50万", value: 500_000 },
  { label: "100万", value: 1_000_000 },
  { label: "300万", value: 3_000_000 },
];

export function PointSizeDisplayControl({
  value,
  onChange,
  pointBudget,
  onChangePointBudget,
  inPopover,
}: {
  value: number;
  onChange: (next: number) => void;
  pointBudget?: PointBudgetConfig;
  onChangePointBudget?: (patch: Partial<PointBudgetConfig>) => void;
  inPopover: boolean;
}) {
  const budgetFooter =
    pointBudget && onChangePointBudget ? (
      <div className="flex flex-col gap-2 border-t border-border pt-2">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-foreground">渲染点预算</span>
          <span className="font-sans tabular-nums text-muted-foreground">
            {pointBudget.mode === "auto"
              ? "自动"
              : `${Math.round(pointBudget.manualBudget / 10_000)}万`}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-1" role="group" aria-label="点预算模式">
          <button
            type="button"
            aria-pressed={pointBudget.mode === "auto"}
            onClick={() => onChangePointBudget({ mode: "auto" })}
            className={cn(POPOVER_ROW_BTN, pointBudget.mode === "auto" && POPOVER_ROW_BTN_ACTIVE)}
          >
            自动自适应
          </button>
          <button
            type="button"
            aria-pressed={pointBudget.mode === "manual"}
            onClick={() => onChangePointBudget({ mode: "manual" })}
            className={cn(POPOVER_ROW_BTN, pointBudget.mode === "manual" && POPOVER_ROW_BTN_ACTIVE)}
          >
            手动上限
          </button>
        </div>
        {pointBudget.mode === "manual" && (
          <div className="grid grid-cols-4 gap-1">
            {MANUAL_BUDGET_PRESETS.map((preset) => (
              <button
                key={preset.value}
                type="button"
                aria-pressed={pointBudget.manualBudget === preset.value}
                onClick={() => onChangePointBudget({ mode: "manual", manualBudget: preset.value })}
                className={cn(
                  POPOVER_ROW_BTN,
                  "px-1",
                  pointBudget.manualBudget === preset.value && POPOVER_ROW_BTN_ACTIVE,
                )}
              >
                {preset.label}
              </button>
            ))}
          </div>
        )}
      </div>
    ) : undefined;

  return (
    <ViewportHeaderScrubControl
      label="点云点大小"
      value={value}
      min={0.01}
      max={0.3}
      step={0.01}
      formatValue={(v) => v.toFixed(2)}
      onChange={onChange}
      icon={<Sparkles className="size-3.5" />}
      inPopover={inPopover}
      popoverFooter={budgetFooter}
    />
  );
}

export function LabelOverlayDisplayControl({
  common,
  onConfigChange,
  inPopover,
}: {
  common: WorkbenchCommonPreferences;
  onConfigChange: (patch: WorkbenchConfigPatch) => void;
  inPopover: boolean;
}) {
  const current =
    LABEL_VISIBILITY_OPTIONS.find((item) => item.value === common.labelVisibility) ??
    LABEL_VISIBILITY_OPTIONS[0];
  const isActive = common.labelVisibility !== "none";

  if (inPopover) {
    return (
      <div className="flex items-center gap-1" role="group" aria-label="标签显示模式">
        {LABEL_VISIBILITY_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            aria-pressed={common.labelVisibility === opt.value}
            onClick={() => onConfigChange({ common: { labelVisibility: opt.value } })}
            className={cn(
              POPOVER_ROW_BTN,
              common.labelVisibility === opt.value && POPOVER_ROW_BTN_ACTIVE,
            )}
          >
            {opt.shortLabel}
          </button>
        ))}
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, isActive && CTL_BTN_ACTIVE)}
        title={`标签与浮标：${current.label}`}
        aria-label="标签与浮标"
        data-testid="viewport-ctl-label-overlay"
      >
        <Tag className="size-3.5" />
        <span>{current.shortLabel}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">标注标签可见性</span>
            <div className="grid grid-cols-3 gap-1" role="group" aria-label="标注标签可见性">
              {LABEL_VISIBILITY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={common.labelVisibility === opt.value}
                  onClick={() => onConfigChange({ common: { labelVisibility: opt.value } })}
                  className={cn(
                    POPOVER_ROW_BTN,
                    common.labelVisibility === opt.value && POPOVER_ROW_BTN_ACTIVE,
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center justify-between border-t border-border pt-2">
            <span className="text-xs text-foreground">显示评论徽标</span>
            <button
              type="button"
              aria-pressed={common.showAnnotationComments}
              onClick={() =>
                onConfigChange({
                  common: { showAnnotationComments: !common.showAnnotationComments },
                })
              }
              className={cn(
                POPOVER_ROW_BTN,
                common.showAnnotationComments && POPOVER_ROW_BTN_ACTIVE,
              )}
            >
              {common.showAnnotationComments ? "已开启" : "已关闭"}
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function MediaEnhanceDisplayControl({
  image,
  lockedFields,
  onConfigChange,
  inPopover,
}: {
  image: WorkbenchImagePreferences;
  lockedFields: readonly LockableField[];
  onConfigChange: (patch: WorkbenchConfigPatch) => void;
  inPopover: boolean;
}) {
  const locked = lockedFields.includes("cssImageFilter");
  const parsed = parseCssImageFilter(image.cssImageFilter);
  const advanced = useMediaEnhanceAdvanced();
  const active =
    image.cssImageFilter.trim().length > 0 ||
    Math.abs(advanced.gamma - 1) >= 0.01 ||
    advanced.clahe.enabled;

  const applyParams = (
    patch: Partial<{ brightness: number; contrast: number; invert: boolean }>,
  ) => {
    const next = serializeCssImageFilter({
      brightness: patch.brightness ?? parsed.brightness,
      contrast: patch.contrast ?? parsed.contrast,
      invert: patch.invert ?? parsed.invert,
    });
    onConfigChange({ image: { cssImageFilter: next } });
  };

  const resetAll = () => {
    onConfigChange({ image: { cssImageFilter: "" } });
    resetMediaEnhanceAdvanced();
  };

  if (inPopover) {
    return (
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={locked}
          aria-pressed={advanced.clahe.enabled}
          title={locked ? "由项目渲染配置锁定" : "开关局部对比度增强 (CLAHE)"}
          onClick={() => updateMediaEnhanceClahe({ enabled: !advanced.clahe.enabled })}
          className={cn(POPOVER_ROW_BTN, advanced.clahe.enabled && POPOVER_ROW_BTN_ACTIVE)}
        >
          CLAHE
        </button>
        <button
          type="button"
          disabled={locked}
          aria-pressed={parsed.invert}
          title={locked ? "由项目渲染配置锁定" : "快速反色切换"}
          onClick={() => applyParams({ invert: !parsed.invert })}
          className={cn(POPOVER_ROW_BTN, parsed.invert && POPOVER_ROW_BTN_ACTIVE)}
        >
          反色
        </button>
        <button
          type="button"
          disabled={locked || !active}
          onClick={resetAll}
          className={POPOVER_ROW_BTN}
        >
          重置
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        disabled={locked}
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title={
          locked
            ? "画面滤镜由项目渲染配置锁定"
            : "画面增强（仅作用于图像，亮度 / 对比度 / Gamma / CLAHE / 反色）"
        }
        aria-label="画面滤镜"
        data-testid="viewport-ctl-media-enhance"
      >
        <Contrast className="size-3.5" />
        <span>{advanced.clahe.enabled ? "CLAHE" : "滤镜"}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">画面增强（隔离图层）</span>
            {active && (
              <button type="button" onClick={resetAll} className={CTL_BTN}>
                <RotateCcw className="size-3" />
                <span>重置</span>
              </button>
            )}
          </div>
          <div className="grid grid-cols-4 gap-1">
            {MEDIA_ENHANCE_PRESETS.map((preset) => {
              const selected =
                image.cssImageFilter.trim() === preset.filter &&
                !advanced.clahe.enabled &&
                Math.abs(advanced.gamma - 1) < 0.01;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    onConfigChange({ image: { cssImageFilter: preset.filter } });
                    if (preset.id === "default") resetMediaEnhanceAdvanced();
                  }}
                  className={cn(POPOVER_ROW_BTN, "px-1", selected && POPOVER_ROW_BTN_ACTIVE)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="flex items-center justify-between text-muted-foreground">
              <span>亮度</span>
              <span className="font-sans tabular-nums text-foreground">
                {Math.round(parsed.brightness * 100)}%
              </span>
            </span>
            <input
              type="range"
              aria-label="亮度"
              min={0.5}
              max={2}
              step={0.05}
              value={parsed.brightness}
              onChange={(e) => applyParams({ brightness: Number(e.target.value) })}
              className="h-1.5 w-full accent-foreground"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="flex items-center justify-between text-muted-foreground">
              <span>对比度</span>
              <span className="font-sans tabular-nums text-foreground">
                {Math.round(parsed.contrast * 100)}%
              </span>
            </span>
            <input
              type="range"
              aria-label="对比度"
              min={0.5}
              max={2}
              step={0.05}
              value={parsed.contrast}
              onChange={(e) => applyParams({ contrast: Number(e.target.value) })}
              className="h-1.5 w-full accent-foreground"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="flex items-center justify-between text-muted-foreground">
              <span>Gamma</span>
              <span className="font-sans tabular-nums text-foreground">
                {advanced.gamma.toFixed(2)}
              </span>
            </span>
            <input
              type="range"
              aria-label="Gamma"
              min={0.4}
              max={2.5}
              step={0.05}
              value={advanced.gamma}
              onChange={(e) => setMediaEnhanceGamma(Number(e.target.value))}
              className="h-1.5 w-full accent-foreground"
            />
          </label>
          <div className="flex flex-col gap-2 border-t border-border pt-2">
            <div className="flex items-center justify-between">
              <span className="text-xs text-foreground">CLAHE 局部对比度</span>
              <button
                type="button"
                aria-pressed={advanced.clahe.enabled}
                onClick={() => updateMediaEnhanceClahe({ enabled: !advanced.clahe.enabled })}
                className={cn(POPOVER_ROW_BTN, advanced.clahe.enabled && POPOVER_ROW_BTN_ACTIVE)}
              >
                {advanced.clahe.enabled ? "已开启" : "已关闭"}
              </button>
            </div>
            {advanced.clahe.enabled && (
              <>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="flex items-center justify-between text-muted-foreground">
                    <span>裁剪上限</span>
                    <span className="font-sans tabular-nums text-foreground">
                      {advanced.clahe.clipLimit.toFixed(1)}
                    </span>
                  </span>
                  <input
                    type="range"
                    aria-label="CLAHE 裁剪上限"
                    min={1}
                    max={6}
                    step={0.5}
                    value={advanced.clahe.clipLimit}
                    onChange={(e) => updateMediaEnhanceClahe({ clipLimit: Number(e.target.value) })}
                    className="h-1.5 w-full accent-foreground"
                  />
                </label>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">网格分块</span>
                  <div className="flex items-center gap-1">
                    {([4, 8, 12] as const).map((grid) => (
                      <button
                        key={grid}
                        type="button"
                        aria-pressed={advanced.clahe.tilesX === grid}
                        onClick={() => updateMediaEnhanceClahe({ tilesX: grid, tilesY: grid })}
                        className={cn(
                          POPOVER_ROW_BTN,
                          "px-1.5",
                          advanced.clahe.tilesX === grid && POPOVER_ROW_BTN_ACTIVE,
                        )}
                      >
                        {grid}×{grid}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
          <div className="flex items-center justify-between border-t border-border pt-2">
            <span className="text-xs text-foreground">反色显示</span>
            <button
              type="button"
              aria-pressed={parsed.invert}
              onClick={() => applyParams({ invert: !parsed.invert })}
              className={cn(POPOVER_ROW_BTN, parsed.invert && POPOVER_ROW_BTN_ACTIVE)}
            >
              {parsed.invert ? "已开启" : "已关闭"}
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function PixelSamplingDisplayControl({
  smoothImage,
  lockedFields,
  onToggle,
}: {
  smoothImage: boolean;
  lockedFields: readonly LockableField[];
  onToggle: () => void;
}) {
  const locked = lockedFields.includes("smoothImage");
  return (
    <ViewportHeaderToggle
      active={!smoothImage}
      disabled={locked}
      onClick={onToggle}
      ariaLabel={smoothImage ? "切换为锐利像素（关闭平滑）" : "切换为像素平滑"}
      title={
        locked
          ? "像素采样方式由项目渲染配置锁定"
          : smoothImage
            ? "当前：像素平滑（点击切换为锐利像素）"
            : "当前：锐利像素（点击开启像素平滑）"
      }
      testId="viewport-ctl-pixel-sampling"
    >
      <Grid3x3 className="size-3.5" />
      <span>{smoothImage ? "平滑" : "锐利"}</span>
    </ViewportHeaderToggle>
  );
}

const FOCUS_MODE_OPTIONS: ReadonlyArray<{
  value: EffectiveFocusSelectionMode;
  label: string;
  shortLabel: string;
}> = [
  { value: "off", label: "不跟随", shortLabel: "聚焦" },
  { value: "center", label: "居中定位", shortLabel: "居中" },
  { value: "zoom", label: "缩放聚焦", shortLabel: "缩放" },
];

const VIDEO_REFERENCE_OPTIONS: ReadonlyArray<{
  value: VideoReferenceSetting;
  label: string;
}> = [
  { value: "off", label: "关闭" },
  { value: "linear", label: "线性" },
  { value: "kalman-stable", label: "稳态卡尔曼" },
  { value: "kalman-agile", label: "敏捷卡尔曼" },
];

export function ObjectColorModeDisplayControl({ inPopover }: { inPopover: boolean }) {
  const { mode, seed } = useObjectColorMode();
  const isRandom = mode === "random";

  if (inPopover) {
    return (
      <div className="flex items-center gap-1" role="group" aria-label="对象着色模式">
        <button
          type="button"
          aria-pressed={!isRandom}
          onClick={() => setObjectColorMode("class")}
          className={cn(POPOVER_ROW_BTN, !isRandom && POPOVER_ROW_BTN_ACTIVE)}
        >
          类别色
        </button>
        <button
          type="button"
          aria-pressed={isRandom}
          onClick={() => setObjectColorMode("random")}
          className={cn(POPOVER_ROW_BTN, isRandom && POPOVER_ROW_BTN_ACTIVE)}
        >
          随机色
        </button>
        <button
          type="button"
          title="重新生成随机配色"
          aria-label="重排随机色"
          onClick={reshuffleObjectColorSeed}
          className={POPOVER_ROW_BTN}
        >
          <Shuffle className="size-3" />
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, isRandom && CTL_BTN_ACTIVE)}
        title={
          isRandom
            ? `当前：按对象随机配色（种子 #${seed}，Shift+H 切换 / 重排）`
            : "当前：按类别配色（点击切换按对象随机色，快捷键 Shift+H）"
        }
        aria-label="对象着色模式"
        data-testid="viewport-ctl-object-color-mode"
      >
        {isRandom ? <Shuffle className="size-3.5" /> : <Palette className="size-3.5" />}
        <span>{isRandom ? "随机色" : "类别色"}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">对象着色</span>
            {isRandom && (
              <span className="font-sans text-xs tabular-nums text-muted-foreground">#{seed}</span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-1" role="group" aria-label="对象着色模式">
            <button
              type="button"
              aria-pressed={!isRandom}
              onClick={() => setObjectColorMode("class")}
              className={cn(POPOVER_ROW_BTN, !isRandom && POPOVER_ROW_BTN_ACTIVE)}
            >
              按类别配色
            </button>
            <button
              type="button"
              aria-pressed={isRandom}
              onClick={toggleOrReshuffleObjectColorMode}
              className={cn(POPOVER_ROW_BTN, isRandom && POPOVER_ROW_BTN_ACTIVE)}
            >
              {isRandom ? "重排随机色" : "按对象随机"}
            </button>
          </div>
          <p className="text-xs text-muted-foreground">
            同一轨迹跨帧保持一致随机色，按 Shift+H 可快速切换或重排。
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function FocusSelectionDisplayControl({
  enabled,
  onToggle,
  onSetEnabled,
  inPopover = false,
}: {
  enabled: boolean;
  onToggle?: () => void;
  onSetEnabled?: (enabled: boolean) => void;
  inPopover?: boolean;
}) {
  const behavior = useFocusSelectionBehavior();
  const effective = resolveEffectiveFocusSelectionMode(enabled, behavior);
  const activeOption =
    FOCUS_MODE_OPTIONS.find((item) => item.value === effective) ?? FOCUS_MODE_OPTIONS[0];

  const applyMode = (next: EffectiveFocusSelectionMode) => {
    if (next === "off") {
      if (onSetEnabled) onSetEnabled(false);
      else if (enabled) onToggle?.();
      return;
    }
    setFocusSelectionBehavior(next);
    if (onSetEnabled) onSetEnabled(true);
    else if (!enabled) onToggle?.();
  };

  if (inPopover) {
    return (
      <div className="flex items-center gap-1" role="group" aria-label="选中对象相机行为">
        {FOCUS_MODE_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            aria-pressed={effective === opt.value}
            onClick={() => applyMode(opt.value)}
            className={cn(POPOVER_ROW_BTN, effective === opt.value && POPOVER_ROW_BTN_ACTIVE)}
          >
            {opt.value === "off" ? "关闭" : opt.shortLabel}
          </button>
        ))}
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, effective !== "off" && CTL_BTN_ACTIVE)}
        aria-label="选中自动聚焦"
        title={`选中对象视口行为：${activeOption.label}`}
        data-testid="viewport-ctl-focus-selection"
      >
        <Crosshair className="size-3.5" />
        <span>{activeOption.shortLabel}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">选中对象视口行为</span>
          <div className="grid grid-cols-3 gap-1" role="group" aria-label="选中对象视口行为">
            {FOCUS_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={effective === opt.value}
                onClick={() => applyMode(opt.value)}
                className={cn(POPOVER_ROW_BTN, effective === opt.value && POPOVER_ROW_BTN_ACTIVE)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            居中仅平移视口保持缩放；缩放聚焦会对极小目标自动放大。
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function VideoTrajectoryDisplayControl({
  showTrajectory,
  onToggleTrajectory,
  inPopover,
}: {
  showTrajectory: boolean;
  onToggleTrajectory: () => void;
  inPopover: boolean;
}) {
  const refConfig = useVideoReferenceConfig();
  const refSetting = readVideoReferenceSetting();
  const active = showTrajectory || refConfig.mode !== "off";

  if (inPopover) {
    return (
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-pressed={showTrajectory}
          onClick={onToggleTrajectory}
          className={cn(POPOVER_ROW_BTN, showTrajectory && POPOVER_ROW_BTN_ACTIVE)}
        >
          路径
        </button>
        <button
          type="button"
          aria-pressed={refConfig.mode !== "off"}
          onClick={() => writeVideoReferenceSetting(refConfig.mode === "off" ? "linear" : "off")}
          className={cn(POPOVER_ROW_BTN, refConfig.mode !== "off" && POPOVER_ROW_BTN_ACTIVE)}
        >
          预测
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        aria-label="参考预测与轨迹"
        title="切换轨迹路径显示与运动参考预测"
        data-testid="viewport-ctl-video-trajectory"
      >
        <Route className="size-3.5" />
        <span>轨迹</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">显示轨迹运动路径</span>
            <button
              type="button"
              aria-pressed={showTrajectory}
              onClick={onToggleTrajectory}
              className={cn(POPOVER_ROW_BTN, showTrajectory && POPOVER_ROW_BTN_ACTIVE)}
            >
              {showTrajectory ? "已开启" : "已关闭"}
            </button>
          </div>
          <div className="flex flex-col gap-1.5 border-t border-border pt-2">
            <span className="text-xs font-medium text-foreground">参考预测模型</span>
            <div className="grid grid-cols-2 gap-1" role="group" aria-label="参考预测模型">
              {VIDEO_REFERENCE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={refSetting === opt.value}
                  onClick={() => writeVideoReferenceSetting(opt.value)}
                  className={cn(
                    POPOVER_ROW_BTN,
                    refSetting === opt.value && POPOVER_ROW_BTN_ACTIVE,
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function MinimapDisplayControl({
  visible,
  onToggle,
}: {
  visible: boolean;
  onToggle: () => void;
}) {
  return (
    <ViewportHeaderToggle
      active={visible}
      onClick={onToggle}
      ariaLabel="缩略导航图"
      title={visible ? "隐藏缩略导航图" : "显示缩略导航图"}
      testId="viewport-ctl-minimap"
    >
      <MapIcon className="size-3.5" />
      <span>导航图</span>
    </ViewportHeaderToggle>
  );
}

export function SnapGridDisplayControl({
  enabled,
  lockedFields,
  onToggle,
}: {
  enabled: boolean;
  lockedFields: readonly LockableField[];
  onToggle: () => void;
}) {
  const locked = lockedFields.includes("snapToGrid");
  return (
    <ViewportHeaderToggle
      active={enabled}
      disabled={locked}
      onClick={onToggle}
      ariaLabel="像素网格吸附"
      title={locked ? "网格吸附由项目渲染配置锁定" : "切换像素网格吸附"}
      testId="viewport-ctl-grid-overlay"
    >
      <Grid3x3 className="size-3.5" />
      <span>吸附</span>
    </ViewportHeaderToggle>
  );
}

const POINT_COLOR_MODE_OPTIONS: ReadonlyArray<{
  value: PointCloudColorMode;
  label: string;
  shortLabel: string;
}> = [
  { value: "height", label: "高度 (P2–P98)", shortLabel: "高度" },
  { value: "intensity", label: "反射强度", shortLabel: "强度" },
  { value: "distance", label: "径向距离", shortLabel: "距离" },
  { value: "native_rgb", label: "原生 RGB", shortLabel: "原生 RGB" },
  { value: "camera_rgb", label: "相机 RGB", shortLabel: "相机 RGB" },
];

export function PointColorDisplayControl({
  pointcloud,
  hasCameras,
  hasIntensity = false,
  hasNativeRgb = false,
  colorMode,
  onSelectColorMode,
  onConfigChange,
  inPopover,
}: {
  pointcloud: WorkbenchPointcloudPreferences;
  hasCameras: boolean;
  hasIntensity?: boolean;
  hasNativeRgb?: boolean;
  colorMode?: PointCloudColorMode;
  onSelectColorMode?: (mode: PointCloudColorMode) => void;
  onConfigChange: (patch: WorkbenchConfigPatch) => void;
  inPopover: boolean;
}) {
  const effectiveMode: PointCloudColorMode =
    colorMode ?? (pointcloud.colorizeWithCamera && hasCameras ? "camera_rgb" : "height");
  const cameraActive = effectiveMode === "camera_rgb" && hasCameras;
  const activeOption =
    POINT_COLOR_MODE_OPTIONS.find((opt) => opt.value === effectiveMode) ??
    POINT_COLOR_MODE_OPTIONS[0];

  const isModeDisabled = (mode: PointCloudColorMode): boolean => {
    if (mode === "intensity") return !hasIntensity;
    if (mode === "native_rgb") return !hasNativeRgb;
    if (mode === "camera_rgb") return !hasCameras;
    return false;
  };

  const selectMode = (mode: PointCloudColorMode) => {
    if (onSelectColorMode) {
      onSelectColorMode(mode);
      return;
    }
    onConfigChange({ pointcloud: { colorizeWithCamera: mode === "camera_rgb" } });
  };

  if (inPopover) {
    return (
      <div className="flex flex-wrap items-center justify-end gap-1">
        {POINT_COLOR_MODE_OPTIONS.map((opt) => {
          const disabled = isModeDisabled(opt.value);
          return (
            <button
              key={opt.value}
              type="button"
              disabled={disabled}
              aria-pressed={effectiveMode === opt.value}
              onClick={() => selectMode(opt.value)}
              className={cn(POPOVER_ROW_BTN, effectiveMode === opt.value && POPOVER_ROW_BTN_ACTIVE)}
            >
              {opt.shortLabel}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, effectiveMode !== "height" && CTL_BTN_ACTIVE)}
        title={`点云着色模式：${activeOption.label}`}
        aria-label="点云着色"
        data-testid="viewport-ctl-point-color"
      >
        <Palette className="size-3.5" />
        <span>{activeOption.shortLabel}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">点云着色模式</span>
            <div className="grid grid-cols-2 gap-1" role="group" aria-label="点云着色模式">
              {POINT_COLOR_MODE_OPTIONS.map((opt) => {
                const disabled = isModeDisabled(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={disabled}
                    aria-pressed={effectiveMode === opt.value}
                    title={
                      disabled
                        ? opt.value === "camera_rgb"
                          ? "当前帧无可用标定相机"
                          : `当前点云不含 ${opt.shortLabel} 通道`
                        : opt.label
                    }
                    onClick={() => selectMode(opt.value)}
                    className={cn(
                      POPOVER_ROW_BTN,
                      effectiveMode === opt.value && POPOVER_ROW_BTN_ACTIVE,
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
          {!onSelectColorMode && (
            <div className="flex items-center justify-between border-t border-border pt-2">
              <span className="text-xs font-medium text-foreground">相机 RGB 上色</span>
              <button
                type="button"
                disabled={!hasCameras}
                aria-pressed={pointcloud.colorizeWithCamera}
                onClick={() =>
                  onConfigChange({
                    pointcloud: { colorizeWithCamera: !pointcloud.colorizeWithCamera },
                  })
                }
                className={cn(
                  POPOVER_ROW_BTN,
                  pointcloud.colorizeWithCamera && hasCameras && POPOVER_ROW_BTN_ACTIVE,
                )}
              >
                {!hasCameras ? "无相机" : pointcloud.colorizeWithCamera ? "已开启" : "已关闭"}
              </button>
            </div>
          )}
          {cameraActive && (
            <>
              <label className="flex flex-col gap-1 text-xs">
                <span className="flex items-center justify-between text-muted-foreground">
                  <span>对比度</span>
                  <span className="font-sans tabular-nums text-foreground">
                    {pointcloud.colorizeContrast.toFixed(2)}
                  </span>
                </span>
                <input
                  type="range"
                  aria-label="上色对比度"
                  min={0.5}
                  max={2.5}
                  step={0.05}
                  value={pointcloud.colorizeContrast}
                  onChange={(e) =>
                    onConfigChange({ pointcloud: { colorizeContrast: Number(e.target.value) } })
                  }
                  className="h-1.5 w-full accent-foreground"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs">
                <span className="flex items-center justify-between text-muted-foreground">
                  <span>亮度</span>
                  <span className="font-sans tabular-nums text-foreground">
                    {pointcloud.colorizeBrightness.toFixed(2)}
                  </span>
                </span>
                <input
                  type="range"
                  aria-label="上色亮度"
                  min={-0.5}
                  max={0.5}
                  step={0.05}
                  value={pointcloud.colorizeBrightness}
                  onChange={(e) =>
                    onConfigChange({ pointcloud: { colorizeBrightness: Number(e.target.value) } })
                  }
                  className="h-1.5 w-full accent-foreground"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs">
                <span className="flex items-center justify-between text-muted-foreground">
                  <span>Gamma</span>
                  <span className="font-sans tabular-nums text-foreground">
                    {pointcloud.colorizeGamma.toFixed(2)}
                  </span>
                </span>
                <input
                  type="range"
                  aria-label="上色 Gamma"
                  min={0.5}
                  max={3}
                  step={0.05}
                  value={pointcloud.colorizeGamma}
                  onChange={(e) =>
                    onConfigChange({ pointcloud: { colorizeGamma: Number(e.target.value) } })
                  }
                  className="h-1.5 w-full accent-foreground"
                />
              </label>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ThreeDZSliceGroundDisplayControl({
  filter,
  bounds,
  onChange,
  onReset,
  inPopover,
}: {
  filter: PointCloudElevationFilter;
  bounds: { min: number; max: number };
  onChange: (patch: Partial<PointCloudElevationFilter>) => void;
  onReset: () => void;
  inPopover: boolean;
}) {
  const active = filter.hideGround || filter.zSliceEnabled;
  const minBound = Number.isFinite(bounds.min) ? Math.floor(bounds.min * 10) / 10 : -5;
  const maxBound = Number.isFinite(bounds.max)
    ? Math.max(minBound + 0.5, Math.ceil(bounds.max * 10) / 10)
    : 10;

  if (inPopover) {
    return (
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-pressed={filter.hideGround}
          onClick={() => onChange({ hideGround: !filter.hideGround })}
          className={cn(POPOVER_ROW_BTN, filter.hideGround && POPOVER_ROW_BTN_ACTIVE)}
        >
          隐地面
        </button>
        <button
          type="button"
          aria-pressed={filter.zSliceEnabled}
          onClick={() => onChange({ zSliceEnabled: !filter.zSliceEnabled })}
          className={cn(POPOVER_ROW_BTN, filter.zSliceEnabled && POPOVER_ROW_BTN_ACTIVE)}
        >
          Z 切片
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="高程切片与隐藏地面点"
        aria-label="高程与去地面"
        data-testid="viewport-ctl-z-slice-ground"
      >
        <Mountain className="size-3.5" />
        <span>
          {filter.hideGround && filter.zSliceEnabled
            ? "隐地+切片"
            : filter.hideGround
              ? "隐地面"
              : filter.zSliceEnabled
                ? "Z 切片"
                : "高程"}
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">快速隐藏地面</span>
            <button
              type="button"
              aria-pressed={filter.hideGround}
              onClick={() => onChange({ hideGround: !filter.hideGround })}
              className={cn(POPOVER_ROW_BTN, filter.hideGround && POPOVER_ROW_BTN_ACTIVE)}
            >
              {filter.hideGround ? "已开启" : "已关闭"}
            </button>
          </div>
          {filter.hideGround && (
            <label className="flex flex-col gap-1 text-xs">
              <span className="flex items-center justify-between text-muted-foreground">
                <span>离地阈值</span>
                <span className="font-sans tabular-nums text-foreground">
                  +{filter.groundOffset.toFixed(2)}m
                </span>
              </span>
              <input
                type="range"
                aria-label="离地阈值"
                min={0.05}
                max={0.8}
                step={0.05}
                value={filter.groundOffset}
                onChange={(e) => onChange({ groundOffset: Number(e.target.value) })}
                className="h-1.5 w-full accent-foreground"
              />
            </label>
          )}
          <div className="flex flex-col gap-2 border-t border-border pt-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">Z 轴高程切片</span>
              <div className="flex items-center gap-1">
                {active && (
                  <button
                    type="button"
                    onClick={onReset}
                    className={CTL_BTN}
                    title="重置高程与去地面过滤"
                  >
                    <RotateCcw className="size-3" />
                  </button>
                )}
                <button
                  type="button"
                  aria-pressed={filter.zSliceEnabled}
                  onClick={() => onChange({ zSliceEnabled: !filter.zSliceEnabled })}
                  className={cn(POPOVER_ROW_BTN, filter.zSliceEnabled && POPOVER_ROW_BTN_ACTIVE)}
                >
                  {filter.zSliceEnabled ? "已开启" : "已关闭"}
                </button>
              </div>
            </div>
            {filter.zSliceEnabled && (
              <>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="flex items-center justify-between text-muted-foreground">
                    <span>最低 Z</span>
                    <span className="font-sans tabular-nums text-foreground">
                      {filter.zMin.toFixed(1)}m
                    </span>
                  </span>
                  <input
                    type="range"
                    aria-label="最低 Z"
                    min={minBound}
                    max={maxBound}
                    step={0.1}
                    value={Math.max(minBound, Math.min(maxBound, filter.zMin))}
                    onChange={(e) => {
                      const nextMin = Number(e.target.value);
                      onChange({
                        zMin: nextMin,
                        ...(nextMin > filter.zMax ? { zMax: nextMin } : {}),
                      });
                    }}
                    className="h-1.5 w-full accent-foreground"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="flex items-center justify-between text-muted-foreground">
                    <span>最高 Z</span>
                    <span className="font-sans tabular-nums text-foreground">
                      {filter.zMax.toFixed(1)}m
                    </span>
                  </span>
                  <input
                    type="range"
                    aria-label="最高 Z"
                    min={minBound}
                    max={maxBound}
                    step={0.1}
                    value={Math.max(minBound, Math.min(maxBound, filter.zMax))}
                    onChange={(e) => {
                      const nextMax = Number(e.target.value);
                      onChange({
                        zMax: nextMax,
                        ...(nextMax < filter.zMin ? { zMin: nextMax } : {}),
                      });
                    }}
                    className="h-1.5 w-full accent-foreground"
                  />
                </label>
              </>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function NeighborOverlayDisplayControl({
  common,
  pointcloud,
  onConfigChange,
  inPopover,
}: {
  common: WorkbenchCommonPreferences;
  pointcloud?: WorkbenchPointcloudPreferences;
  onConfigChange: (patch: WorkbenchConfigPatch) => void;
  inPopover: boolean;
}) {
  const active = common.crossFrameOverlayEnabled || Boolean(pointcloud?.neighborPointOverlay);

  if (!pointcloud) {
    return (
      <ViewportHeaderToggle
        active={common.crossFrameOverlayEnabled}
        onClick={() =>
          onConfigChange({
            common: { crossFrameOverlayEnabled: !common.crossFrameOverlayEnabled },
          })
        }
        ariaLabel="邻帧参考"
        title="显示前后相邻帧的标注框参考"
        testId="viewport-ctl-neighbor-overlay"
      >
        <Layers className="size-3.5" />
        <span>邻帧</span>
      </ViewportHeaderToggle>
    );
  }

  if (inPopover) {
    return (
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-pressed={common.crossFrameOverlayEnabled}
          onClick={() =>
            onConfigChange({
              common: { crossFrameOverlayEnabled: !common.crossFrameOverlayEnabled },
            })
          }
          className={cn(POPOVER_ROW_BTN, common.crossFrameOverlayEnabled && POPOVER_ROW_BTN_ACTIVE)}
        >
          框参考
        </button>
        <button
          type="button"
          aria-pressed={pointcloud.neighborPointOverlay}
          onClick={() =>
            onConfigChange({
              pointcloud: { neighborPointOverlay: !pointcloud.neighborPointOverlay },
            })
          }
          className={cn(POPOVER_ROW_BTN, pointcloud.neighborPointOverlay && POPOVER_ROW_BTN_ACTIVE)}
        >
          叠点云
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="跨帧框参考与邻帧点云叠加"
        aria-label="邻帧参考"
        data-testid="viewport-ctl-neighbor-overlay"
      >
        <Layers className="size-3.5" />
        <span>邻帧</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs text-foreground">跨帧标注框参考</span>
            <button
              type="button"
              aria-pressed={common.crossFrameOverlayEnabled}
              onClick={() =>
                onConfigChange({
                  common: { crossFrameOverlayEnabled: !common.crossFrameOverlayEnabled },
                })
              }
              className={cn(
                POPOVER_ROW_BTN,
                common.crossFrameOverlayEnabled && POPOVER_ROW_BTN_ACTIVE,
              )}
            >
              {common.crossFrameOverlayEnabled ? "已开启" : "已关闭"}
            </button>
          </div>
          <div className="flex items-center justify-between border-t border-border pt-2">
            <span className="text-xs text-foreground">邻帧点云叠加</span>
            <button
              type="button"
              aria-pressed={pointcloud.neighborPointOverlay}
              onClick={() =>
                onConfigChange({
                  pointcloud: { neighborPointOverlay: !pointcloud.neighborPointOverlay },
                })
              }
              className={cn(
                POPOVER_ROW_BTN,
                pointcloud.neighborPointOverlay && POPOVER_ROW_BTN_ACTIVE,
              )}
            >
              {pointcloud.neighborPointOverlay ? "已开启" : "已关闭"}
            </button>
          </div>
          {pointcloud.neighborPointOverlay && (
            <>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">叠加帧数</span>
                <div className="flex items-center gap-1">
                  {([1, 2, 3] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={pointcloud.neighborPointOverlayK === k}
                      onClick={() => onConfigChange({ pointcloud: { neighborPointOverlayK: k } })}
                      className={cn(
                        POPOVER_ROW_BTN,
                        "font-sans tabular-nums",
                        pointcloud.neighborPointOverlayK === k && POPOVER_ROW_BTN_ACTIVE,
                      )}
                    >
                      ±{k}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">动态点处理</span>
                <div className="flex items-center gap-1">
                  {CULL_MODE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={pointcloud.neighborPointCull === opt.value}
                      onClick={() =>
                        onConfigChange({ pointcloud: { neighborPointCull: opt.value } })
                      }
                      className={cn(
                        POPOVER_ROW_BTN,
                        pointcloud.neighborPointCull === opt.value && POPOVER_ROW_BTN_ACTIVE,
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ThreeDCuboidHelpersDisplayControl({
  showHeadingIndicator,
  showEdgeDimensions,
  vicinityMargin,
  applyVicinityInMainView,
  onToggleHeading,
  onToggleEdgeDimensions,
  onVicinityMarginChange,
  onToggleApplyVicinityInMainView,
  inPopover,
}: {
  showHeadingIndicator: boolean;
  showEdgeDimensions: boolean;
  vicinityMargin: number;
  applyVicinityInMainView: boolean;
  onToggleHeading: () => void;
  onToggleEdgeDimensions: () => void;
  onVicinityMarginChange: (margin: number) => void;
  onToggleApplyVicinityInMainView: () => void;
  inPopover: boolean;
}) {
  const active = showHeadingIndicator || showEdgeDimensions || applyVicinityInMainView;

  if (inPopover) {
    return (
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-pressed={showHeadingIndicator}
          onClick={onToggleHeading}
          className={cn(POPOVER_ROW_BTN, showHeadingIndicator && POPOVER_ROW_BTN_ACTIVE)}
        >
          朝向
        </button>
        <button
          type="button"
          aria-pressed={showEdgeDimensions}
          onClick={onToggleEdgeDimensions}
          className={cn(POPOVER_ROW_BTN, showEdgeDimensions && POPOVER_ROW_BTN_ACTIVE)}
        >
          尺寸
        </button>
        <button
          type="button"
          aria-pressed={applyVicinityInMainView}
          onClick={onToggleApplyVicinityInMainView}
          className={cn(POPOVER_ROW_BTN, applyVicinityInMainView && POPOVER_ROW_BTN_ACTIVE)}
        >
          裁切
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title={`框体辅助：朝向 / 尺寸 / 周边裁切 (${vicinityMargin.toFixed(1)}m)`}
        aria-label="框体辅助与裁切"
        data-testid="viewport-ctl-cuboid-helpers"
      >
        <Box className="size-3.5" />
        <span className="font-sans tabular-nums">
          {applyVicinityInMainView ? `裁切 ${vicinityMargin.toFixed(1)}m` : "框体"}
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs text-foreground">显示朝向指示 (+X)</span>
            <button
              type="button"
              aria-pressed={showHeadingIndicator}
              onClick={onToggleHeading}
              className={cn(POPOVER_ROW_BTN, showHeadingIndicator && POPOVER_ROW_BTN_ACTIVE)}
            >
              {showHeadingIndicator ? "已开启" : "已关闭"}
            </button>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-xs text-foreground">显示实时边长 (L/W/H)</span>
            <button
              type="button"
              aria-pressed={showEdgeDimensions}
              onClick={onToggleEdgeDimensions}
              className={cn(POPOVER_ROW_BTN, showEdgeDimensions && POPOVER_ROW_BTN_ACTIVE)}
            >
              {showEdgeDimensions ? "已开启" : "已关闭"}
            </button>
          </div>
          <div className="flex flex-col gap-1.5 border-t border-border pt-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="flex items-center justify-between text-muted-foreground">
                <span>框体周边范围</span>
                <span className="font-sans tabular-nums text-foreground">
                  ±{vicinityMargin.toFixed(1)}m
                </span>
              </span>
              <input
                type="range"
                aria-label="框体周边范围"
                min={0.2}
                max={6}
                step={0.1}
                value={vicinityMargin}
                onChange={(e) => onVicinityMarginChange(Number(e.target.value))}
                className="h-1.5 w-full accent-foreground"
              />
            </label>
            <div className="flex items-center justify-between">
              <span className="text-xs text-foreground">同步裁切 3D 主视口</span>
              <button
                type="button"
                aria-pressed={applyVicinityInMainView}
                onClick={onToggleApplyVicinityInMainView}
                className={cn(POPOVER_ROW_BTN, applyVicinityInMainView && POPOVER_ROW_BTN_ACTIVE)}
              >
                {applyVicinityInMainView ? "已开启" : "已关闭"}
              </button>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ThreeDGridAxisDisplayControl({
  pointcloud,
  onConfigChange,
  inPopover,
}: {
  pointcloud: WorkbenchPointcloudPreferences;
  onConfigChange: (patch: WorkbenchConfigPatch) => void;
  inPopover: boolean;
}) {
  const active = pointcloud.showGrid || pointcloud.showAxisGizmo;

  if (inPopover) {
    return (
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-pressed={pointcloud.showGrid}
          onClick={() => onConfigChange({ pointcloud: { showGrid: !pointcloud.showGrid } })}
          className={cn(POPOVER_ROW_BTN, pointcloud.showGrid && POPOVER_ROW_BTN_ACTIVE)}
        >
          网格
        </button>
        <button
          type="button"
          aria-pressed={pointcloud.showAxisGizmo}
          onClick={() =>
            onConfigChange({ pointcloud: { showAxisGizmo: !pointcloud.showAxisGizmo } })
          }
          className={cn(POPOVER_ROW_BTN, pointcloud.showAxisGizmo && POPOVER_ROW_BTN_ACTIVE)}
        >
          坐标轴
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="地面网格与 XYZ 坐标轴"
        aria-label="网格与坐标轴"
        data-testid="viewport-ctl-threed-grid-axis"
      >
        <Axis3d className="size-3.5" />
        <span>网格/轴</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-52 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs text-foreground">地面参考网格</span>
            <button
              type="button"
              aria-pressed={pointcloud.showGrid}
              onClick={() => onConfigChange({ pointcloud: { showGrid: !pointcloud.showGrid } })}
              className={cn(POPOVER_ROW_BTN, pointcloud.showGrid && POPOVER_ROW_BTN_ACTIVE)}
            >
              {pointcloud.showGrid ? "显示" : "隐藏"}
            </button>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-xs text-foreground">XYZ 坐标轴</span>
            <button
              type="button"
              aria-pressed={pointcloud.showAxisGizmo}
              onClick={() =>
                onConfigChange({ pointcloud: { showAxisGizmo: !pointcloud.showAxisGizmo } })
              }
              className={cn(POPOVER_ROW_BTN, pointcloud.showAxisGizmo && POPOVER_ROW_BTN_ACTIVE)}
            >
              {pointcloud.showAxisGizmo ? "显示" : "隐藏"}
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ThreeDCameraPanelsDisplayControl({
  cameraCount,
  cameraPresentation,
  cameraDisplayState,
  showDepthHint,
  layoutDisabled,
  onSetCameraPresentation,
  onHideCameras,
  onToggleDepthHint,
  inPopover,
}: {
  cameraCount: number;
  cameraPresentation: "floating" | "docked";
  cameraDisplayState?: CameraDisplayState;
  showDepthHint: boolean;
  layoutDisabled?: boolean;
  onSetCameraPresentation?: (mode: "floating" | "docked") => void;
  onHideCameras?: () => void;
  onToggleDepthHint: () => void;
  inPopover: boolean;
}) {
  if (cameraCount <= 0) return null;
  const effectiveState: CameraDisplayState = cameraDisplayState ?? cameraPresentation;

  if (inPopover) {
    const compactLabel =
      effectiveState === "docked"
        ? "停靠中"
        : effectiveState === "docked-collapsed"
          ? "展开停靠"
          : effectiveState === "floating"
            ? "悬浮中"
            : "显示相机";
    return (
      <div className="flex items-center gap-1">
        {onSetCameraPresentation && (
          <button
            type="button"
            disabled={layoutDisabled}
            aria-pressed={effectiveState === "docked"}
            onClick={() =>
              onSetCameraPresentation(effectiveState === "docked" ? "floating" : "docked")
            }
            className={cn(POPOVER_ROW_BTN, effectiveState === "docked" && POPOVER_ROW_BTN_ACTIVE)}
          >
            {compactLabel}
          </button>
        )}
        <button
          type="button"
          aria-pressed={showDepthHint}
          onClick={onToggleDepthHint}
          className={cn(POPOVER_ROW_BTN, showDepthHint && POPOVER_ROW_BTN_ACTIVE)}
        >
          深度提示
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, (effectiveState === "docked" || showDepthHint) && CTL_BTN_ACTIVE)}
        title={`多相机视图（${cameraCount} 路）与深度提示`}
        aria-label="多相机视图"
        data-testid="viewport-ctl-camera-panels"
      >
        <Camera className="size-3.5" />
        <span className="font-sans tabular-nums">相机 {cameraCount}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          {onSetCameraPresentation && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-foreground">相机窗格模式</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={layoutDisabled}
                    aria-pressed={effectiveState === "floating"}
                    onClick={() => onSetCameraPresentation("floating")}
                    className={cn(
                      POPOVER_ROW_BTN,
                      effectiveState === "floating" && POPOVER_ROW_BTN_ACTIVE,
                    )}
                  >
                    悬浮
                  </button>
                  <button
                    type="button"
                    disabled={layoutDisabled}
                    aria-pressed={effectiveState === "docked"}
                    onClick={() => onSetCameraPresentation("docked")}
                    className={cn(
                      POPOVER_ROW_BTN,
                      effectiveState === "docked" && POPOVER_ROW_BTN_ACTIVE,
                    )}
                  >
                    停靠
                  </button>
                  {onHideCameras && (
                    <button
                      type="button"
                      disabled={layoutDisabled}
                      aria-pressed={effectiveState === "hidden"}
                      onClick={onHideCameras}
                      className={cn(
                        POPOVER_ROW_BTN,
                        effectiveState === "hidden" && POPOVER_ROW_BTN_ACTIVE,
                      )}
                    >
                      隐藏
                    </button>
                  )}
                </div>
              </div>
              {effectiveState === "docked-collapsed" && (
                <p className="text-xs text-muted-foreground">
                  相机视图已停靠在收起的边栏中，点击「停靠」或展开对应边栏即可显示。
                </p>
              )}
            </div>
          )}
          <div className="flex items-center justify-between">
            <span className="text-xs text-foreground">相机深度提示</span>
            <button
              type="button"
              aria-pressed={showDepthHint}
              onClick={onToggleDepthHint}
              className={cn(POPOVER_ROW_BTN, showDepthHint && POPOVER_ROW_BTN_ACTIVE)}
            >
              {showDepthHint ? "已开启" : "已关闭"}
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ReviewDiffModeControl({
  diffMode,
  onSetDiffMode,
}: {
  diffMode: DiffMode;
  onSetDiffMode: (mode: DiffMode) => void;
}) {
  return (
    <SegmentedControl
      aria-label="审核图层"
      data-testid="viewport-review-diff-mode"
      value={diffMode}
      onValueChange={(next) => {
        if (next !== null) onSetDiffMode(next);
      }}
      className="h-(--sc-ctrl-h-xs) border-0 bg-muted p-0.5"
    >
      {(["final", "raw", "diff"] as const).map((m) => (
        <SegmentedControlItem key={m} value={m} className="h-5 px-2 text-xs leading-none">
          {m === "final" ? "仅最终" : m === "raw" ? "仅 AI" : "叠加"}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

export function ThreeDAoiBoxDisplayControl({
  aoi,
  hasSelection,
  onToggleAoi,
  onChangeAoi,
  onCenterOnSelection,
  onResetAoi,
  inPopover,
}: {
  aoi: AoiBoxState | null;
  hasSelection: boolean;
  onToggleAoi: () => void;
  onChangeAoi: (patch: Partial<AoiBoxState>) => void;
  onCenterOnSelection: () => void;
  onResetAoi: () => void;
  inPopover: boolean;
}) {
  const active = Boolean(aoi?.active);

  if (inPopover) {
    return (
      <button
        type="button"
        aria-pressed={active}
        onClick={onToggleAoi}
        className={cn(POPOVER_ROW_BTN, active && POPOVER_ROW_BTN_ACTIVE)}
      >
        {active ? "AOI 开启" : "开启 AOI"}
      </button>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="工作区裁剪框 AOI (Alt+A)"
        aria-label="工作区裁剪 AOI"
        data-testid="viewport-ctl-aoi-box"
      >
        <Scan className="size-3.5" />
        <span>AOI</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">工作区裁剪框 (Alt+A)</span>
            <button
              type="button"
              aria-pressed={active}
              onClick={onToggleAoi}
              className={cn(POPOVER_ROW_BTN, active && POPOVER_ROW_BTN_ACTIVE)}
            >
              {active ? "已开启" : "已关闭"}
            </button>
          </div>
          {aoi && active && (
            <>
              <div className="flex items-center justify-between border-t border-border pt-2">
                <span className="text-xs text-muted-foreground">隐藏区域外点云</span>
                <button
                  type="button"
                  aria-pressed={aoi.hideSurroundings}
                  onClick={() => onChangeAoi({ hideSurroundings: !aoi.hideSurroundings })}
                  className={cn(POPOVER_ROW_BTN, aoi.hideSurroundings && POPOVER_ROW_BTN_ACTIVE)}
                >
                  {aoi.hideSurroundings ? "隐藏" : "显示"}
                </button>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">其他工具保留边框</span>
                <button
                  type="button"
                  aria-pressed={aoi.keepOutline}
                  onClick={() => onChangeAoi({ keepOutline: !aoi.keepOutline })}
                  className={cn(POPOVER_ROW_BTN, aoi.keepOutline && POPOVER_ROW_BTN_ACTIVE)}
                >
                  {aoi.keepOutline ? "保留" : "隐藏"}
                </button>
              </div>
              <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                {(
                  [
                    { label: "X 范围", idx: 0, max: 80 },
                    { label: "Y 范围", idx: 1, max: 80 },
                    { label: "Z 高度", idx: 2, max: 30 },
                  ] as const
                ).map(({ label, idx, max }) => (
                  <div key={label} className="flex flex-col gap-0.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">{label}</span>
                      <span className="font-sans tabular-nums text-foreground">
                        {aoi.size[idx].toFixed(1)} m
                      </span>
                    </div>
                    <input
                      type="range"
                      min={2}
                      max={max}
                      step={0.5}
                      aria-label={`AOI ${label}`}
                      value={aoi.size[idx]}
                      onChange={(event) => {
                        const nextSize: [number, number, number] = [...aoi.size];
                        nextSize[idx] = Number.parseFloat(event.target.value);
                        onChangeAoi({ size: nextSize });
                      }}
                      className="w-full cursor-pointer accent-primary"
                    />
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between gap-1.5 border-t border-border pt-2">
                <button
                  type="button"
                  disabled={!hasSelection}
                  onClick={onCenterOnSelection}
                  className={POPOVER_ROW_BTN}
                >
                  居中到选中框
                </button>
                <button type="button" onClick={onResetAoi} className={POPOVER_ROW_BTN}>
                  重置
                </button>
              </div>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ThreeDFollowObjectDisplayControl({
  lockCameraOnObject,
  followObject,
  hasSelection,
  onToggleLockCamera,
  onToggleFollowObject,
  inPopover,
}: {
  lockCameraOnObject: boolean;
  followObject: boolean;
  hasSelection: boolean;
  onToggleLockCamera: () => void;
  onToggleFollowObject: () => void;
  inPopover: boolean;
}) {
  const active = lockCameraOnObject || followObject;
  const triggerLabel =
    lockCameraOnObject && followObject
      ? "锁+跟"
      : lockCameraOnObject
        ? "锁对象"
        : followObject
          ? "跟对象"
          : "跟随";

  if (inPopover) {
    return (
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-pressed={lockCameraOnObject}
          onClick={onToggleLockCamera}
          className={cn(POPOVER_ROW_BTN, lockCameraOnObject && POPOVER_ROW_BTN_ACTIVE)}
        >
          锁对象
        </button>
        <button
          type="button"
          aria-pressed={followObject}
          onClick={onToggleFollowObject}
          className={cn(POPOVER_ROW_BTN, followObject && POPOVER_ROW_BTN_ACTIVE)}
        >
          跨帧跟随
        </button>
      </div>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="围绕选中对象旋转与跨帧/播放跟随"
        aria-label="锁定与跟随对象"
        data-testid="viewport-ctl-follow-object"
      >
        <Crosshair className="size-3.5" />
        <span>{triggerLabel}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">锁定视角中心到对象</div>
              <div className="text-xs text-muted-foreground">
                {hasSelection ? "绕当前选中框旋转与缩放" : "选中 3D 框后自动生效"}
              </div>
            </div>
            <button
              type="button"
              aria-pressed={lockCameraOnObject}
              onClick={onToggleLockCamera}
              className={cn(POPOVER_ROW_BTN, lockCameraOnObject && POPOVER_ROW_BTN_ACTIVE)}
            >
              {lockCameraOnObject ? "已开启" : "已关闭"}
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">跨帧与播放跟随对象</div>
              <div className="text-xs text-muted-foreground">切帧或播放时随选中轨迹平移视角</div>
            </div>
            <button
              type="button"
              aria-pressed={followObject}
              onClick={onToggleFollowObject}
              className={cn(POPOVER_ROW_BTN, followObject && POPOVER_ROW_BTN_ACTIVE)}
            >
              {followObject ? "已开启" : "已关闭"}
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function ThreeDViewTrailingControls({
  viewMode,
  onBevView,
  onResetView,
}: {
  viewMode: "orbit" | "bev";
  onBevView: () => void;
  onResetView: () => void;
}) {
  return (
    <div
      className="flex shrink-0 items-center gap-0.5"
      role="group"
      aria-label="3D 视角控制"
      data-testid="viewport-threed-view-controls"
    >
      <button
        type="button"
        onClick={onBevView}
        aria-pressed={viewMode === "bev"}
        title={viewMode === "bev" ? "退出正交俯视，返回透视视角" : "切换正交俯视 (BEV · Numpad 7)"}
        className={cn(CTL_BTN, "px-2", viewMode === "bev" && CTL_BTN_ACTIVE)}
      >
        俯视
      </button>
      <button
        type="button"
        onClick={onResetView}
        title="重置视角"
        aria-label="重置视角"
        className={cn(CTL_BTN, "size-6 px-0")}
      >
        <RotateCcw className="size-3.5" />
      </button>
    </div>
  );
}
