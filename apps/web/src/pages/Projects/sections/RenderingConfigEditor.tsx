import { useId, type ReactNode } from "react";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";
import type { ProjectRenderingConfig } from "@/api/projects";
import { Input } from "@/components/shadcn/ui/input";
import { Switch as ShadcnSwitch } from "@/components/shadcn/ui/switch";
import { FORM_HINT_CLASS, FORM_LABEL_CLASS } from "./settingsPrimitives";

const DEFAULTS: Required<{
  [K in keyof ProjectRenderingConfig]: NonNullable<ProjectRenderingConfig[K]>;
}> = {
  smoothImage: true,
  cssImageFilter: "",
  controlPointsSize: 6,
  snapToGrid: false,
  box3dDefaultSize: [4.0, 1.8, 1.6],
  propagateOverwrite: false,
  trackerDefaultModel: "sam2_video",
};

export interface RenderingConfigEditorProps {
  value: ProjectRenderingConfig;
  onChange: (next: ProjectRenderingConfig) => void;
  disabled?: boolean;
}

function OverrideRow({
  id,
  title,
  description,
  overrideLabel = "覆盖用户偏好",
  fallbackHint = "跟随用户偏好",
  overridden,
  disabled,
  onToggle,
  children,
}: {
  id: string;
  title: string;
  description?: string;
  overrideLabel?: string;
  fallbackHint?: string;
  overridden: boolean;
  disabled?: boolean;
  onToggle: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2.5 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-foreground">{title}</div>
          {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
        </div>
        <label
          htmlFor={id}
          className="inline-flex h-(--sc-ctrl-h-sm) shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
        >
          <ShadcnSwitch
            id={id}
            size="sm"
            checked={overridden}
            disabled={disabled}
            onCheckedChange={onToggle}
          />
          <span>{overrideLabel}</span>
        </label>
      </div>
      {overridden ? (
        <div>{children}</div>
      ) : (
        <p className="text-xs text-muted-foreground">{fallbackHint}</p>
      )}
    </div>
  );
}

export function RenderingConfigEditor({ value, onChange, disabled }: RenderingConfigEditorProps) {
  const idPrefix = useId();

  const isOverridden = (key: keyof ProjectRenderingConfig) =>
    value[key] !== null && value[key] !== undefined;

  const toggleOverride = (key: keyof ProjectRenderingConfig, on: boolean) => {
    if (on) {
      onChange({ ...value, [key]: DEFAULTS[key] });
    } else {
      onChange({ ...value, [key]: null });
    }
  };

  const controlPoints = value.controlPointsSize ?? DEFAULTS.controlPointsSize;
  const boxSize = value.box3dDefaultSize ?? DEFAULTS.box3dDefaultSize;

  return (
    <fieldset className="max-w-2xl divide-y divide-border" disabled={disabled}>
      <legend className="sr-only">工作台渲染与交互覆盖项</legend>

      <OverrideRow
        id={`${idPrefix}-smooth-override`}
        title="图像平滑"
        description="关闭后以像素最近邻模式显示，便于检查边缘像素。"
        overridden={isOverridden("smoothImage")}
        disabled={disabled}
        onToggle={(on) => toggleOverride("smoothImage", on)}
      >
        <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={value.smoothImage ?? true}
            onChange={(e) => onChange({ ...value, smoothImage: e.target.checked })}
          />
          <span>{value.smoothImage ? "强制开启平滑" : "强制关闭平滑（像素最近邻）"}</span>
        </label>
      </OverrideRow>

      <OverrideRow
        id={`${idPrefix}-filter-override`}
        title="CSS 图像滤镜"
        description="对画布图像应用统一滤镜效果。"
        overridden={isOverridden("cssImageFilter")}
        disabled={disabled}
        onToggle={(on) => toggleOverride("cssImageFilter", on)}
      >
        <label htmlFor={`${idPrefix}-filter-input`} className={FORM_LABEL_CLASS}>
          滤镜表达式
        </label>
        <Input
          id={`${idPrefix}-filter-input`}
          aria-describedby={`${idPrefix}-filter-hint`}
          value={value.cssImageFilter ?? ""}
          onChange={(e) => onChange({ ...value, cssImageFilter: e.target.value.slice(0, 255) })}
          placeholder="例如：brightness(1.2) contrast(1.1)"
          className="font-mono"
        />
        <p id={`${idPrefix}-filter-hint`} className={FORM_HINT_CLASS}>
          支持标准 CSS filter 函数，如 brightness(1.2) invert(1)。
        </p>
      </OverrideRow>

      <OverrideRow
        id={`${idPrefix}-points-override`}
        title="控制点大小"
        description="调整多边形、折线等顶点拖拽手柄的像素半径。"
        overridden={isOverridden("controlPointsSize")}
        disabled={disabled}
        onToggle={(on) => toggleOverride("controlPointsSize", on)}
      >
        <div className="mb-1.5 flex items-center justify-between text-xs">
          <span className="text-muted-foreground">手柄半径（2–20 px）</span>
          <span className="font-medium text-foreground tabular-nums">{controlPoints} px</span>
        </div>
        <Slider
          min={2}
          max={20}
          step={1}
          value={controlPoints}
          disabled={disabled}
          onValueChange={(next) => onChange({ ...value, controlPointsSize: next })}
          className="w-full"
        >
          <SliderControl className="flex h-6 w-full cursor-pointer items-center touch-none">
            <SliderTrack className="relative h-1.5 w-full rounded-full bg-border">
              <SliderIndicator className="h-full rounded-full bg-primary" />
              <SliderThumb
                aria-label="控制点大小"
                className="size-4 rounded-full border-2 border-primary bg-card shadow-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring"
              />
            </SliderTrack>
          </SliderControl>
        </Slider>
      </OverrideRow>

      <OverrideRow
        id={`${idPrefix}-grid-override`}
        title="网格吸附"
        overridden={isOverridden("snapToGrid")}
        disabled={disabled}
        onToggle={(on) => toggleOverride("snapToGrid", on)}
      >
        <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={value.snapToGrid ?? false}
            onChange={(e) => onChange({ ...value, snapToGrid: e.target.checked })}
          />
          <span>{value.snapToGrid ? "强制开启吸附" : "强制关闭吸附"}</span>
        </label>
      </OverrideRow>

      <OverrideRow
        id={`${idPrefix}-box3d-override`}
        title="3D 新框默认尺寸"
        description="新建 3D 立方体标注时的默认长、宽、高（单位：米）。"
        overrideLabel="覆盖默认值"
        fallbackHint="使用平台默认 4.0 / 1.8 / 1.6 米"
        overridden={isOverridden("box3dDefaultSize")}
        disabled={disabled}
        onToggle={(on) => toggleOverride("box3dDefaultSize", on)}
      >
        <fieldset className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <legend className="sr-only">3D 新框默认长宽高（米）</legend>
          {(["长（米）", "宽（米）", "高（米）"] as const).map((label, idx) => {
            const fieldId = `${idPrefix}-box3d-${idx}`;
            return (
              <div key={label}>
                <label htmlFor={fieldId} className={FORM_LABEL_CLASS}>
                  {label}
                </label>
                <Input
                  id={fieldId}
                  type="number"
                  min={0.1}
                  step={0.1}
                  inputMode="decimal"
                  value={boxSize[idx]}
                  onChange={(e) => {
                    const next = [...boxSize] as [number, number, number];
                    next[idx] = Math.max(
                      0.1,
                      Number(e.target.value) || DEFAULTS.box3dDefaultSize[idx],
                    );
                    onChange({ ...value, box3dDefaultSize: next });
                  }}
                  className="tabular-nums"
                />
              </div>
            );
          })}
        </fieldset>
      </OverrideRow>

      <OverrideRow
        id={`${idPrefix}-propagate-override`}
        title="关键帧复制覆盖策略"
        overrideLabel="项目锁定"
        fallbackHint="由标注员在复制对话框中决定"
        overridden={isOverridden("propagateOverwrite")}
        disabled={disabled}
        onToggle={(on) => toggleOverride("propagateOverwrite", on)}
      >
        <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={value.propagateOverwrite ?? false}
            onChange={(e) => onChange({ ...value, propagateOverwrite: e.target.checked })}
          />
          <span>{value.propagateOverwrite ? "强制覆盖目标关键帧" : "强制保留目标关键帧"}</span>
        </label>
      </OverrideRow>

      <OverrideRow
        id={`${idPrefix}-tracker-override`}
        title="AI 追踪默认模型"
        overrideLabel="覆盖默认值"
        fallbackHint="跟随项目后端与用户记忆"
        overridden={isOverridden("trackerDefaultModel")}
        disabled={disabled}
        onToggle={(on) => toggleOverride("trackerDefaultModel", on)}
      >
        <label htmlFor={`${idPrefix}-tracker-input`} className={FORM_LABEL_CLASS}>
          模型标识
        </label>
        <Input
          id={`${idPrefix}-tracker-input`}
          value={value.trackerDefaultModel ?? ""}
          onChange={(e) =>
            onChange({ ...value, trackerDefaultModel: e.target.value.slice(0, 128) })
          }
          placeholder="例如：sam2_video"
          className="font-mono"
        />
      </OverrideRow>
    </fieldset>
  );
}
