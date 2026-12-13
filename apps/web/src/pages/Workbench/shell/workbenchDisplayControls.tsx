import {
  Axis3d,
  Camera,
  CircleDot,
  Contrast,
  Crop,
  Crosshair,
  Droplets,
  Grid3x3,
  Layers,
  LocateFixed,
  Magnet,
  Map as MapIcon,
  Mountain,
  Palette,
  PenLine,
  RotateCcw,
  Route,
  Ruler,
  Shuffle,
  SwatchBook,
  Tag,
} from "lucide-react";

import type {
  WorkbenchCommonPreferences,
  WorkbenchImagePreferences,
  WorkbenchPointcloudPreferences,
} from "@/api/auth";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/shadcn/ui/popover";
import { Switch } from "@/components/shadcn/ui/switch";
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
import {
  DisplaySegmentedChoice,
  DisplaySwitchRow,
  ViewportHeaderScrubControl,
  ViewportHeaderToggle,
} from "./ViewportDisplayHeader";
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

const CTL_BTN_ACTIVE = "bg-accent text-foreground";

export const POPOVER_ACTION_BTN =
  "inline-flex h-(--sc-ctrl-h-xs) items-center justify-center gap-1 rounded-sm border border-border bg-background px-2 text-xs leading-none font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45";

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

const MANUAL_BUDGET_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "25万", value: 250_000 },
  { label: "50万", value: 500_000 },
  { label: "100万", value: 1_000_000 },
  { label: "300万", value: 3_000_000 },
];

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

export function FillOpacityDisplayControl({
  value,
  onChange,
  inPopover,
  controlId,
}: {
  value: number;
  onChange: (next: number) => void;
  inPopover: boolean;
  controlId?: string;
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
      icon={<Droplets className="size-3.5" aria-hidden="true" />}
      inPopover={inPopover}
      controlId={controlId}
    />
  );
}

export function StrokeWidthDisplayControl({
  value,
  onChange,
  inPopover,
  controlId,
}: {
  value: number;
  onChange: (next: number) => void;
  inPopover: boolean;
  controlId?: string;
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
      icon={<PenLine className="size-3.5" aria-hidden="true" />}
      inPopover={inPopover}
      controlId={controlId}
    />
  );
}

export function PointSizeDisplayControl({
  value,
  onChange,
  pointBudget,
  onChangePointBudget,
  inPopover,
  controlId,
}: {
  value: number;
  onChange: (next: number) => void;
  pointBudget?: PointBudgetConfig;
  onChangePointBudget?: (patch: Partial<PointBudgetConfig>) => void;
  inPopover: boolean;
  controlId?: string;
}) {
  const budgetFooter =
    pointBudget && onChangePointBudget ? (
      <div className="flex flex-col gap-2 border-t border-border pt-2">
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted-foreground">渲染点预算</span>
          <span className="font-sans tabular-nums text-foreground">
            {pointBudget.mode === "auto"
              ? "自动"
              : `${Math.round(pointBudget.manualBudget / 10_000)}万`}
          </span>
        </div>
        <DisplaySegmentedChoice
          ariaLabel="点预算模式"
          value={pointBudget.mode}
          columns={2}
          options={[
            { value: "auto", label: "自动自适应" },
            { value: "manual", label: "手动上限" },
          ]}
          onChange={(mode) => onChangePointBudget({ mode })}
        />
        {pointBudget.mode === "manual" && (
          <DisplaySegmentedChoice
            ariaLabel="手动渲染点上限"
            value={pointBudget.manualBudget}
            columns={4}
            options={MANUAL_BUDGET_PRESETS}
            onChange={(manualBudget) => onChangePointBudget({ mode: "manual", manualBudget })}
          />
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
      icon={<CircleDot className="size-3.5" aria-hidden="true" />}
      inPopover={inPopover}
      controlId={controlId}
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

  const body = (
    <div className="flex flex-col gap-2">
      <DisplaySegmentedChoice
        ariaLabel="标注标签可见性"
        value={common.labelVisibility}
        columns={3}
        options={LABEL_VISIBILITY_OPTIONS.map((opt) => ({
          value: opt.value,
          label: opt.label,
        }))}
        onChange={(labelVisibility) => onConfigChange({ common: { labelVisibility } })}
      />
      <DisplaySwitchRow
        label="显示评论徽标"
        checked={common.showAnnotationComments}
        onCheckedChange={(showAnnotationComments) =>
          onConfigChange({ common: { showAnnotationComments } })
        }
      />
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, isActive && CTL_BTN_ACTIVE)}
        title={`标签与浮标：${current.label}`}
        aria-label="标签与浮标"
        data-testid="viewport-ctl-label-overlay"
      >
        <Tag className="size-3.5" aria-hidden="true" />
        <span>{current.shortLabel}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">标注标签与浮标</span>
          {body}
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

  const activePresetId =
    !advanced.clahe.enabled && Math.abs(advanced.gamma - 1) < 0.01
      ? (MEDIA_ENHANCE_PRESETS.find((p) => p.filter === image.cssImageFilter.trim())?.id ?? "")
      : "";

  const body = (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <DisplaySegmentedChoice
            ariaLabel="画面滤镜预设"
            value={activePresetId}
            columns={4}
            options={MEDIA_ENHANCE_PRESETS.map((preset) => ({
              value: preset.id,
              label: preset.label,
              disabled: locked,
            }))}
            onChange={(presetId) => {
              const preset = MEDIA_ENHANCE_PRESETS.find((item) => item.id === presetId);
              if (!preset) return;
              onConfigChange({ image: { cssImageFilter: preset.filter } });
              if (preset.id === "default") resetMediaEnhanceAdvanced();
            }}
          />
        </div>
        {active && (
          <button
            type="button"
            disabled={locked}
            onClick={resetAll}
            title="重置画面滤镜"
            aria-label="重置画面滤镜"
            className={cn(CTL_BTN, "size-6 px-0")}
          >
            <RotateCcw className="size-3" aria-hidden="true" />
          </button>
        )}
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
          disabled={locked}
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
          disabled={locked}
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
          disabled={locked}
          value={advanced.gamma}
          onChange={(e) => setMediaEnhanceGamma(Number(e.target.value))}
          className="h-1.5 w-full accent-foreground"
        />
      </label>

      <div className="flex flex-col gap-2 border-t border-border pt-2">
        <DisplaySwitchRow
          label="CLAHE 局部对比度"
          checked={advanced.clahe.enabled}
          disabled={locked}
          title={locked ? "由项目渲染配置锁定" : undefined}
          onCheckedChange={(enabled) => updateMediaEnhanceClahe({ enabled })}
        />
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
                disabled={locked}
                value={advanced.clahe.clipLimit}
                onChange={(e) => updateMediaEnhanceClahe({ clipLimit: Number(e.target.value) })}
                className="h-1.5 w-full accent-foreground"
              />
            </label>
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">网格分块</span>
              <DisplaySegmentedChoice
                ariaLabel="CLAHE 网格分块"
                value={advanced.clahe.tilesX}
                fullWidth={false}
                options={([4, 8, 12] as const).map((grid) => ({
                  value: grid,
                  label: `${grid}×${grid}`,
                  disabled: locked,
                }))}
                onChange={(grid) => updateMediaEnhanceClahe({ tilesX: grid, tilesY: grid })}
              />
            </div>
          </>
        )}
        <DisplaySwitchRow
          label="反色显示"
          checked={parsed.invert}
          disabled={locked}
          title={locked ? "由项目渲染配置锁定" : undefined}
          onCheckedChange={(invert) => applyParams({ invert })}
        />
      </div>
    </div>
  );

  if (inPopover) return body;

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
        <Contrast className="size-3.5" aria-hidden="true" />
        <span>{advanced.clahe.enabled ? "CLAHE" : "滤镜"}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">画面增强（隔离图层）</span>
          {body}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function PixelSamplingDisplayControl({
  smoothImage,
  lockedFields,
  onToggle,
  inPopover = false,
  controlId,
}: {
  smoothImage: boolean;
  lockedFields: readonly LockableField[];
  onToggle: () => void;
  inPopover?: boolean;
  controlId?: string;
}) {
  const locked = lockedFields.includes("smoothImage");
  if (inPopover) {
    return (
      <Switch
        id={controlId}
        size="sm"
        checked={smoothImage}
        disabled={locked}
        aria-label={controlId ? undefined : "像素平滑"}
        title={
          locked
            ? "像素采样方式由项目渲染配置锁定"
            : smoothImage
              ? "当前：像素平滑（关闭切换为锐利像素）"
              : "当前：锐利像素（开启像素平滑）"
        }
        onCheckedChange={() => onToggle()}
        data-testid="viewport-ctl-pixel-sampling-switch"
      />
    );
  }
  return (
    <ViewportHeaderToggle
      active={smoothImage}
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
      <Grid3x3 className="size-3.5" aria-hidden="true" />
      <span>{smoothImage ? "平滑" : "锐利"}</span>
    </ViewportHeaderToggle>
  );
}

export function ObjectColorModeDisplayControl({ inPopover }: { inPopover: boolean }) {
  const { mode, seed } = useObjectColorMode();
  const isRandom = mode === "random";

  const body = (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <DisplaySegmentedChoice
            ariaLabel="对象着色模式"
            value={mode}
            columns={2}
            options={[
              { value: "class", label: "按类别配色" },
              { value: "random", label: "按对象随机" },
            ]}
            onChange={(next) => {
              if (next === "random" && isRandom) {
                reshuffleObjectColorSeed();
                return;
              }
              setObjectColorMode(next);
            }}
          />
        </div>
        {isRandom && (
          <button
            type="button"
            title={`重排随机色（当前种子 #${seed}）`}
            aria-label="重排随机色"
            onClick={reshuffleObjectColorSeed}
            className={cn(POPOVER_ACTION_BTN, "size-6 shrink-0 px-0")}
          >
            <Shuffle className="size-3" aria-hidden="true" />
          </button>
        )}
      </div>
      <p className="text-xs leading-normal text-muted-foreground">
        {isRandom
          ? `种子 #${seed} · 同一轨迹跨帧保持一致随机色 (Shift+H)`
          : "按对象随机可区分同类邻近目标，快捷键 Shift+H。"}
      </p>
    </div>
  );

  if (inPopover) return body;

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
        {isRandom ? (
          <Shuffle className="size-3.5" aria-hidden="true" />
        ) : (
          <SwatchBook className="size-3.5" aria-hidden="true" />
        )}
        <span>{isRandom ? "随机色" : "类别色"}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">对象着色</span>
            {isRandom && (
              <button type="button" onClick={toggleOrReshuffleObjectColorMode} className={CTL_BTN}>
                <Shuffle className="size-3" aria-hidden="true" />
                <span>重排</span>
              </button>
            )}
          </div>
          {body}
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

  const body = (
    <div className="flex flex-col gap-1.5">
      <DisplaySegmentedChoice
        ariaLabel="选中对象视口行为"
        value={effective}
        columns={3}
        options={FOCUS_MODE_OPTIONS.map((opt) => ({
          value: opt.value,
          label: opt.label,
        }))}
        onChange={applyMode}
      />
      <p className="text-xs leading-normal text-muted-foreground">
        居中仅平移视口保持缩放；缩放聚焦会对极小目标自动放大。
      </p>
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, effective !== "off" && CTL_BTN_ACTIVE)}
        aria-label="选中自动聚焦"
        title={`选中对象视口行为：${activeOption.label}`}
        data-testid="viewport-ctl-focus-selection"
      >
        <LocateFixed className="size-3.5" aria-hidden="true" />
        <span>{activeOption.shortLabel}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">选中对象视口行为</span>
          {body}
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

  const body = (
    <div className="flex flex-col gap-2">
      <DisplaySwitchRow
        label="显示轨迹运动路径"
        checked={showTrajectory}
        onCheckedChange={() => onToggleTrajectory()}
      />
      <div className="flex flex-col gap-1.5 border-t border-border pt-2">
        <span className="text-xs text-muted-foreground">参考预测模型</span>
        <DisplaySegmentedChoice
          ariaLabel="参考预测模型"
          value={refSetting}
          columns={2}
          options={VIDEO_REFERENCE_OPTIONS}
          onChange={(next) => writeVideoReferenceSetting(next)}
        />
      </div>
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        aria-label="参考预测与轨迹"
        title="切换轨迹路径显示与运动参考预测"
        data-testid="viewport-ctl-video-trajectory"
      >
        <Route className="size-3.5" aria-hidden="true" />
        <span>轨迹</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-60 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">参考预测与轨迹</span>
          {body}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function MinimapDisplayControl({
  visible,
  onToggle,
  inPopover = false,
  controlId,
}: {
  visible: boolean;
  onToggle: () => void;
  inPopover?: boolean;
  controlId?: string;
}) {
  if (inPopover) {
    return (
      <Switch
        id={controlId}
        size="sm"
        checked={visible}
        aria-label={controlId ? undefined : "缩略导航图"}
        onCheckedChange={() => onToggle()}
        data-testid="viewport-ctl-minimap-switch"
      />
    );
  }
  return (
    <ViewportHeaderToggle
      active={visible}
      onClick={onToggle}
      ariaLabel="缩略导航图"
      title={visible ? "隐藏缩略导航图" : "显示缩略导航图"}
      testId="viewport-ctl-minimap"
    >
      <MapIcon className="size-3.5" aria-hidden="true" />
      <span>导航图</span>
    </ViewportHeaderToggle>
  );
}

export function SnapGridDisplayControl({
  enabled,
  lockedFields,
  onToggle,
  inPopover = false,
  controlId,
}: {
  enabled: boolean;
  lockedFields: readonly LockableField[];
  onToggle: () => void;
  inPopover?: boolean;
  controlId?: string;
}) {
  const locked = lockedFields.includes("snapToGrid");
  if (inPopover) {
    return (
      <Switch
        id={controlId}
        size="sm"
        checked={enabled}
        disabled={locked}
        aria-label={controlId ? undefined : "像素网格吸附"}
        title={locked ? "网格吸附由项目渲染配置锁定" : undefined}
        onCheckedChange={() => onToggle()}
        data-testid="viewport-ctl-grid-overlay-switch"
      />
    );
  }
  return (
    <ViewportHeaderToggle
      active={enabled}
      disabled={locked}
      onClick={onToggle}
      ariaLabel="像素网格吸附"
      title={locked ? "网格吸附由项目渲染配置锁定" : "切换像素网格吸附"}
      testId="viewport-ctl-grid-overlay"
    >
      <Magnet className="size-3.5" aria-hidden="true" />
      <span>吸附</span>
    </ViewportHeaderToggle>
  );
}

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

  const body = (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <DisplaySegmentedChoice
          ariaLabel="点云基础着色模式"
          value={effectiveMode}
          columns={3}
          options={POINT_COLOR_MODE_OPTIONS.slice(0, 3).map((opt) => {
            const disabled = isModeDisabled(opt.value);
            return {
              value: opt.value,
              label: opt.shortLabel,
              disabled,
              title: disabled ? `当前点云不含 ${opt.shortLabel} 通道` : opt.label,
            };
          })}
          onChange={selectMode}
        />
        <DisplaySegmentedChoice
          ariaLabel="点云色彩通道模式"
          value={effectiveMode}
          columns={2}
          options={POINT_COLOR_MODE_OPTIONS.slice(3).map((opt) => {
            const disabled = isModeDisabled(opt.value);
            return {
              value: opt.value,
              label: opt.label,
              disabled,
              title: disabled
                ? opt.value === "camera_rgb"
                  ? "当前帧无可用标定相机"
                  : `当前点云不含 ${opt.shortLabel} 通道`
                : opt.label,
            };
          })}
          onChange={selectMode}
        />
      </div>
      {!onSelectColorMode && (
        <div className="border-t border-border pt-2">
          <DisplaySwitchRow
            label="相机 RGB 上色"
            checked={pointcloud.colorizeWithCamera && hasCameras}
            disabled={!hasCameras}
            title={!hasCameras ? "当前帧无可用标定相机" : undefined}
            onCheckedChange={(colorizeWithCamera) =>
              onConfigChange({ pointcloud: { colorizeWithCamera } })
            }
          />
        </div>
      )}
      {cameraActive && (
        <div className="flex flex-col gap-2 border-t border-border pt-2">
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
        </div>
      )}
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, effectiveMode !== "height" && CTL_BTN_ACTIVE)}
        title={`点云着色模式：${activeOption.label}`}
        aria-label="点云着色"
        data-testid="viewport-ctl-point-color"
      >
        <Palette className="size-3.5" aria-hidden="true" />
        <span>{activeOption.shortLabel}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">点云着色模式</span>
          {body}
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

  const body = (
    <div className="flex flex-col gap-2">
      <DisplaySwitchRow
        label="滤除地面点"
        checked={filter.hideGround}
        onCheckedChange={(hideGround) => onChange({ hideGround })}
      />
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
        <DisplaySwitchRow
          label="Z 轴高程切片"
          checked={filter.zSliceEnabled}
          onCheckedChange={(zSliceEnabled) => onChange({ zSliceEnabled })}
          trailing={
            active ? (
              <button
                type="button"
                onClick={onReset}
                className={cn(CTL_BTN, "size-6 px-0")}
                title="重置高程与去地面过滤"
                aria-label="重置高程与去地面过滤"
              >
                <RotateCcw className="size-3" aria-hidden="true" />
              </button>
            ) : undefined
          }
        />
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
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="高程切片与滤除地面点"
        aria-label="高程与去地面"
        data-testid="viewport-ctl-z-slice-ground"
      >
        <Mountain className="size-3.5" aria-hidden="true" />
        <span>
          {filter.hideGround && filter.zSliceEnabled
            ? "去地+切片"
            : filter.hideGround
              ? "去地面"
              : filter.zSliceEnabled
                ? "Z 切片"
                : "高程"}
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">高程与去地面</span>
          {body}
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
  controlId,
}: {
  common: WorkbenchCommonPreferences;
  pointcloud?: WorkbenchPointcloudPreferences;
  onConfigChange: (patch: WorkbenchConfigPatch) => void;
  inPopover: boolean;
  controlId?: string;
}) {
  const active = common.crossFrameOverlayEnabled || Boolean(pointcloud?.neighborPointOverlay);

  if (!pointcloud) {
    if (inPopover) {
      return (
        <Switch
          id={controlId}
          size="sm"
          checked={common.crossFrameOverlayEnabled}
          aria-label={controlId ? undefined : "邻帧参考"}
          onCheckedChange={(crossFrameOverlayEnabled) =>
            onConfigChange({ common: { crossFrameOverlayEnabled } })
          }
          data-testid="viewport-ctl-neighbor-overlay-switch"
        />
      );
    }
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
        <Layers className="size-3.5" aria-hidden="true" />
        <span>邻帧</span>
      </ViewportHeaderToggle>
    );
  }

  const body = (
    <div className="flex flex-col gap-2">
      <DisplaySwitchRow
        label="跨帧标注框参考"
        checked={common.crossFrameOverlayEnabled}
        onCheckedChange={(crossFrameOverlayEnabled) =>
          onConfigChange({ common: { crossFrameOverlayEnabled } })
        }
      />
      <DisplaySwitchRow
        label="邻帧点云叠加"
        checked={pointcloud.neighborPointOverlay}
        onCheckedChange={(neighborPointOverlay) =>
          onConfigChange({ pointcloud: { neighborPointOverlay } })
        }
      />
      {pointcloud.neighborPointOverlay && (
        <div className="flex flex-col gap-2 border-t border-border pt-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">叠加帧数</span>
            <DisplaySegmentedChoice
              ariaLabel="叠加帧数"
              value={pointcloud.neighborPointOverlayK}
              fullWidth={false}
              options={([1, 2, 3] as const).map((k) => ({ value: k, label: `±${k}` }))}
              onChange={(neighborPointOverlayK) =>
                onConfigChange({ pointcloud: { neighborPointOverlayK } })
              }
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">动态点处理</span>
            <DisplaySegmentedChoice
              ariaLabel="动态点处理"
              value={pointcloud.neighborPointCull}
              fullWidth={false}
              options={CULL_MODE_OPTIONS}
              onChange={(neighborPointCull) =>
                onConfigChange({ pointcloud: { neighborPointCull } })
              }
            />
          </div>
        </div>
      )}
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="跨帧框参考与邻帧点云叠加"
        aria-label="邻帧参考"
        data-testid="viewport-ctl-neighbor-overlay"
      >
        <Layers className="size-3.5" aria-hidden="true" />
        <span>邻帧</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">邻帧参考</span>
          {body}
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

  const body = (
    <div className="flex flex-col gap-2">
      <DisplaySwitchRow
        label="显示朝向指示 (+X)"
        checked={showHeadingIndicator}
        onCheckedChange={() => onToggleHeading()}
      />
      <DisplaySwitchRow
        label="显示实时边长 (L/W/H)"
        checked={showEdgeDimensions}
        onCheckedChange={() => onToggleEdgeDimensions()}
      />
      <div className="flex flex-col gap-2 border-t border-border pt-2">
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
        <DisplaySwitchRow
          label="同步裁切 3D 主视口"
          checked={applyVicinityInMainView}
          onCheckedChange={() => onToggleApplyVicinityInMainView()}
        />
      </div>
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title={`框体辅助：朝向 / 尺寸 / 周边裁切 (${vicinityMargin.toFixed(1)}m)`}
        aria-label="框体辅助与裁切"
        data-testid="viewport-ctl-cuboid-helpers"
      >
        <Ruler className="size-3.5" aria-hidden="true" />
        <span className="font-sans tabular-nums">
          {applyVicinityInMainView ? `裁切 ${vicinityMargin.toFixed(1)}m` : "框体"}
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">框体辅助与裁切</span>
          {body}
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

  const body = (
    <div className="flex flex-col gap-2">
      <DisplaySwitchRow
        label="地面参考网格"
        checked={pointcloud.showGrid}
        onCheckedChange={(showGrid) => onConfigChange({ pointcloud: { showGrid } })}
      />
      <DisplaySwitchRow
        label="XYZ 坐标轴"
        checked={pointcloud.showAxisGizmo}
        onCheckedChange={(showAxisGizmo) => onConfigChange({ pointcloud: { showAxisGizmo } })}
      />
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="地面网格与 XYZ 坐标轴"
        aria-label="网格与坐标轴"
        data-testid="viewport-ctl-threed-grid-axis"
      >
        <Axis3d className="size-3.5" aria-hidden="true" />
        <span>网格/轴</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">网格与坐标轴</span>
          {body}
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

  const presentationOptions: Array<{
    value: "floating" | "docked" | "hidden";
    label: string;
    disabled?: boolean;
  }> = [
    { value: "floating", label: "悬浮", disabled: layoutDisabled },
    { value: "docked", label: "停靠", disabled: layoutDisabled },
    ...(onHideCameras
      ? [{ value: "hidden" as const, label: "隐藏", disabled: layoutDisabled }]
      : []),
  ];

  const body = (
    <div className="flex flex-col gap-2">
      {onSetCameraPresentation && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">相机窗格模式</span>
            <DisplaySegmentedChoice
              ariaLabel="相机窗格模式"
              value={effectiveState === "docked-collapsed" ? "docked" : effectiveState}
              fullWidth={false}
              options={presentationOptions}
              onChange={(next) => {
                if (next === "hidden") onHideCameras?.();
                else onSetCameraPresentation(next);
              }}
            />
          </div>
          {effectiveState === "docked-collapsed" && (
            <p className="text-xs leading-normal text-muted-foreground">
              相机视图已停靠在收起的边栏中，点击「停靠」或展开对应边栏即可显示。
            </p>
          )}
        </div>
      )}
      <DisplaySwitchRow
        label="相机深度提示"
        checked={showDepthHint}
        onCheckedChange={() => onToggleDepthHint()}
      />
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, (effectiveState === "docked" || showDepthHint) && CTL_BTN_ACTIVE)}
        title={`多相机视图（${cameraCount} 路）与深度提示`}
        aria-label="多相机视图"
        data-testid="viewport-ctl-camera-panels"
      >
        <Camera className="size-3.5" aria-hidden="true" />
        <span className="font-sans tabular-nums">相机 {cameraCount}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">
            多相机视图（{cameraCount} 路）
          </span>
          {body}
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

  const body = (
    <div className="flex flex-col gap-2">
      <DisplaySwitchRow
        label="启用裁剪框 (Alt+A)"
        checked={active}
        onCheckedChange={() => onToggleAoi()}
      />
      {aoi && active && (
        <>
          <div className="flex flex-col gap-2 border-t border-border pt-2">
            <DisplaySwitchRow
              label="仅显示区域内点云"
              checked={aoi.hideSurroundings}
              onCheckedChange={(hideSurroundings) => onChangeAoi({ hideSurroundings })}
            />
            <DisplaySwitchRow
              label="其他工具保留边框"
              checked={aoi.keepOutline}
              onCheckedChange={(keepOutline) => onChangeAoi({ keepOutline })}
            />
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
                  className="h-1.5 w-full accent-foreground"
                />
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between gap-1.5 border-t border-border pt-2">
            <button
              type="button"
              disabled={!hasSelection}
              onClick={onCenterOnSelection}
              className={POPOVER_ACTION_BTN}
            >
              居中到选中框
            </button>
            <button type="button" onClick={onResetAoi} className={POPOVER_ACTION_BTN}>
              重置
            </button>
          </div>
        </>
      )}
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="工作区裁剪框 AOI (Alt+A)"
        aria-label="工作区裁剪 AOI"
        data-testid="viewport-ctl-aoi-box"
      >
        <Crop className="size-3.5" aria-hidden="true" />
        <span>AOI</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">工作区裁剪框 (AOI)</span>
          {body}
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

  const body = (
    <div className="flex flex-col gap-2">
      <DisplaySwitchRow
        label="锁定视角中心到对象"
        description={hasSelection ? "绕当前选中框旋转与缩放" : "选中 3D 框后自动生效"}
        checked={lockCameraOnObject}
        onCheckedChange={() => onToggleLockCamera()}
      />
      <div className="border-t border-border pt-2">
        <DisplaySwitchRow
          label="跨帧与播放跟随对象"
          description="切帧或播放时随选中轨迹平移视角"
          checked={followObject}
          onCheckedChange={() => onToggleFollowObject()}
        />
      </div>
    </div>
  );

  if (inPopover) return body;

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className={cn(CTL_BTN, active && CTL_BTN_ACTIVE)}
        title="围绕选中对象旋转与跨帧/播放跟随"
        aria-label="锁定与跟随对象"
        data-testid="viewport-ctl-follow-object"
      >
        <Crosshair className="size-3.5" aria-hidden="true" />
        <span>{triggerLabel}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-foreground">锁定与跟随对象</span>
          {body}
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
        <RotateCcw className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
