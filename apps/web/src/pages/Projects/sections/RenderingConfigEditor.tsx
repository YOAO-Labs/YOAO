import { useEffect, useState } from "react";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";
import type { ProjectRenderingConfig } from "@/api/projects";
import { LABEL_CLASS } from "./formClasses";

const ROW_CLASS = "flex flex-col gap-1.5 py-2.5";
const OVERRIDE_TOGGLE_CLASS =
  "inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground";
const INLINE_CHOICE_CLASS = "inline-flex gap-2 text-sm";
const FOLLOWS_HINT_CLASS = "text-xs italic text-muted-foreground";
const CHECKBOX_CLASS = "cursor-pointer accent-primary";
const TEXT_INPUT_CLASS =
  "h-(--sc-ctrl-h-md) w-full appearance-none rounded-md border border-border bg-muted px-(--sc-ctrl-px-md-icon) py-0 text-sm leading-none text-foreground outline-none [font:inherit]";
const NUMBER_INPUT_CLASS =
  "h-(--sc-ctrl-h-md) w-full appearance-none rounded-md border border-border bg-muted px-2 py-0 text-sm leading-none text-foreground outline-none";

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

export function RenderingConfigEditor({ value, onChange, disabled }: RenderingConfigEditorProps) {
  const [filterInput, setFilterInput] = useState<string>(
    value.cssImageFilter ?? DEFAULTS.cssImageFilter,
  );
  const [trackerInput, setTrackerInput] = useState<string>(
    value.trackerDefaultModel ?? DEFAULTS.trackerDefaultModel,
  );
  const [controlPointsDraft, setControlPointsDraft] = useState<number>(
    value.controlPointsSize ?? DEFAULTS.controlPointsSize,
  );
  useEffect(() => {
    setControlPointsDraft(value.controlPointsSize ?? DEFAULTS.controlPointsSize);
  }, [value.controlPointsSize]);

  const isOverridden = (key: keyof ProjectRenderingConfig) =>
    value[key] !== null && value[key] !== undefined;

  const commit = (next: ProjectRenderingConfig) => {
    onChange(next);
  };

  const toggleOverride = (key: keyof ProjectRenderingConfig, on: boolean) => {
    if (on) {
      commit({ ...value, [key]: DEFAULTS[key] });
      if (key === "cssImageFilter") setFilterInput(DEFAULTS.cssImageFilter);
      if (key === "trackerDefaultModel") setTrackerInput(DEFAULTS.trackerDefaultModel);
    } else {
      const next = { ...value };
      next[key] = null;
      commit(next);
      if (key === "cssImageFilter") setFilterInput(DEFAULTS.cssImageFilter);
      if (key === "trackerDefaultModel") setTrackerInput(DEFAULTS.trackerDefaultModel);
    }
  };

  return (
    <fieldset className="p-4" disabled={disabled}>
      <div className={ROW_CLASS}>
        <span className={LABEL_CLASS}>图像平滑（关闭后像素清晰）</span>
        <label className={OVERRIDE_TOGGLE_CLASS}>
          <input
            type="checkbox"
            className={CHECKBOX_CLASS}
            checked={isOverridden("smoothImage")}
            onChange={(e) => toggleOverride("smoothImage", e.target.checked)}
          />
          <span>覆盖用户偏好</span>
        </label>
        {isOverridden("smoothImage") ? (
          <label className={INLINE_CHOICE_CLASS}>
            <input
              type="checkbox"
              className={CHECKBOX_CLASS}
              checked={value.smoothImage ?? true}
              onChange={(e) => commit({ ...value, smoothImage: e.target.checked })}
            />
            {value.smoothImage ? "强制开启平滑" : "强制关闭平滑（像素 nearest-neighbor）"}
          </label>
        ) : (
          <span className={FOLLOWS_HINT_CLASS}>跟随用户偏好</span>
        )}
      </div>

      <div className={ROW_CLASS}>
        <span className={LABEL_CLASS}>CSS 图像滤镜（例：brightness(1.2) invert(1)）</span>
        <label className={OVERRIDE_TOGGLE_CLASS}>
          <input
            type="checkbox"
            className={CHECKBOX_CLASS}
            checked={isOverridden("cssImageFilter")}
            onChange={(e) => toggleOverride("cssImageFilter", e.target.checked)}
          />
          <span>覆盖用户偏好</span>
        </label>
        {isOverridden("cssImageFilter") ? (
          <input
            value={filterInput}
            onChange={(e) => setFilterInput(e.target.value.slice(0, 255))}
            onBlur={() => {
              if (filterInput !== value.cssImageFilter)
                commit({ ...value, cssImageFilter: filterInput.trim() });
            }}
            placeholder="brightness(1.2) contrast(1.1)"
            className={TEXT_INPUT_CLASS}
          />
        ) : (
          <span className={FOLLOWS_HINT_CLASS}>跟随用户偏好</span>
        )}
      </div>

      <div className={ROW_CLASS}>
        <span className={LABEL_CLASS}>
          控制点大小（顶点拖拽手柄半径）
          {isOverridden("controlPointsSize") ? `：${controlPointsDraft}px` : ""}
        </span>
        <label className={OVERRIDE_TOGGLE_CLASS}>
          <input
            type="checkbox"
            className={CHECKBOX_CLASS}
            checked={isOverridden("controlPointsSize")}
            onChange={(e) => toggleOverride("controlPointsSize", e.target.checked)}
          />
          <span>覆盖用户偏好</span>
        </label>
        {isOverridden("controlPointsSize") ? (
          <Slider
            min={2}
            max={20}
            step={1}
            value={controlPointsDraft}
            disabled={disabled}
            onValueChange={(next) => setControlPointsDraft(next)}
            onValueCommit={(next) => commit({ ...value, controlPointsSize: next })}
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
        ) : (
          <span className={FOLLOWS_HINT_CLASS}>跟随用户偏好</span>
        )}
      </div>

      <div className={ROW_CLASS}>
        <span className={LABEL_CLASS}>网格吸附</span>
        <label className={OVERRIDE_TOGGLE_CLASS}>
          <input
            type="checkbox"
            className={CHECKBOX_CLASS}
            checked={isOverridden("snapToGrid")}
            onChange={(e) => toggleOverride("snapToGrid", e.target.checked)}
          />
          <span>覆盖用户偏好</span>
        </label>
        {isOverridden("snapToGrid") ? (
          <label className={INLINE_CHOICE_CLASS}>
            <input
              type="checkbox"
              className={CHECKBOX_CLASS}
              checked={value.snapToGrid ?? false}
              onChange={(e) => commit({ ...value, snapToGrid: e.target.checked })}
            />
            {value.snapToGrid ? "强制开启吸附" : "强制关闭吸附"}
          </label>
        ) : (
          <span className={FOLLOWS_HINT_CLASS}>跟随用户偏好</span>
        )}
      </div>

      <div className={ROW_CLASS}>
        <span className={LABEL_CLASS}>3D 新框默认尺寸（长 / 宽 / 高，米）</span>
        <label className={OVERRIDE_TOGGLE_CLASS}>
          <input
            type="checkbox"
            className={CHECKBOX_CLASS}
            checked={isOverridden("box3dDefaultSize")}
            onChange={(e) => toggleOverride("box3dDefaultSize", e.target.checked)}
          />
          <span>覆盖默认值</span>
        </label>
        {isOverridden("box3dDefaultSize") ? (
          <div className="grid grid-cols-3 gap-2">
            {(["长", "宽", "高"] as const).map((label, idx) => (
              <label key={label} className="flex flex-col gap-1 text-xs text-muted-foreground">
                <span>{label}</span>
                <input
                  type="number"
                  min={0.1}
                  step={0.1}
                  value={(value.box3dDefaultSize ?? DEFAULTS.box3dDefaultSize)[idx]}
                  onChange={(e) => {
                    const next = [...(value.box3dDefaultSize ?? DEFAULTS.box3dDefaultSize)] as [
                      number,
                      number,
                      number,
                    ];
                    next[idx] = Math.max(
                      0.1,
                      Number(e.target.value) || DEFAULTS.box3dDefaultSize[idx],
                    );
                    commit({ ...value, box3dDefaultSize: next });
                  }}
                  className={NUMBER_INPUT_CLASS}
                />
              </label>
            ))}
          </div>
        ) : (
          <span className={FOLLOWS_HINT_CLASS}>使用平台默认 4.0 / 1.8 / 1.6</span>
        )}
      </div>

      <div className={ROW_CLASS}>
        <span className={LABEL_CLASS}>关键帧复制覆盖策略</span>
        <label className={OVERRIDE_TOGGLE_CLASS}>
          <input
            type="checkbox"
            className={CHECKBOX_CLASS}
            checked={isOverridden("propagateOverwrite")}
            onChange={(e) => toggleOverride("propagateOverwrite", e.target.checked)}
          />
          <span>项目锁定</span>
        </label>
        {isOverridden("propagateOverwrite") ? (
          <label className={INLINE_CHOICE_CLASS}>
            <input
              type="checkbox"
              className={CHECKBOX_CLASS}
              checked={value.propagateOverwrite ?? false}
              onChange={(e) => commit({ ...value, propagateOverwrite: e.target.checked })}
            />
            {value.propagateOverwrite ? "强制覆盖目标关键帧" : "强制保留目标关键帧"}
          </label>
        ) : (
          <span className={FOLLOWS_HINT_CLASS}>由用户在复制对话框中决定</span>
        )}
      </div>

      <div className={ROW_CLASS}>
        <span className={LABEL_CLASS}>AI 追踪默认模型</span>
        <label className={OVERRIDE_TOGGLE_CLASS}>
          <input
            type="checkbox"
            className={CHECKBOX_CLASS}
            checked={isOverridden("trackerDefaultModel")}
            onChange={(e) => toggleOverride("trackerDefaultModel", e.target.checked)}
          />
          <span>覆盖默认值</span>
        </label>
        {isOverridden("trackerDefaultModel") ? (
          <input
            value={trackerInput}
            onChange={(e) => setTrackerInput(e.target.value.slice(0, 128))}
            onBlur={() => {
              const next = trackerInput.trim();
              if (next !== value.trackerDefaultModel) {
                commit({ ...value, trackerDefaultModel: next || DEFAULTS.trackerDefaultModel });
              }
            }}
            placeholder="sam2_video"
            className={TEXT_INPUT_CLASS}
          />
        ) : (
          <span className={FOLLOWS_HINT_CLASS}>跟随项目后端与用户记忆</span>
        )}
      </div>
    </fieldset>
  );
}
