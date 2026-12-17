import { useId, useMemo, useState } from "react";
import { Radio, RadioGroup } from "@ui-sdk/react/radio";
import type { VideoCollaborationConfig } from "@/api/generated/types.gen";
import type { ProjectResponse, VideoSamplingConfig } from "@/api/projects";
import { PageSection } from "@/components/layout/PageSection";
import { Input } from "@/components/shadcn/ui/input";
import { Switch as ShadcnSwitch } from "@/components/shadcn/ui/switch";
import { useUpdateProject } from "@/hooks/useProjects";
import { useUnsavedSettingsGuard } from "@/hooks/useUnsavedSettingsGuard";
import { useUnsavedWarning } from "@/hooks/useUnsavedWarning";
import { cn } from "@/lib/utils";
import {
  FORM_HINT_CLASS,
  FORM_LABEL_CLASS,
  SettingsSaveBar,
  type SaveBarStatus,
} from "./settingsPrimitives";

type SamplingMode = "none" | "fps" | "step";

const SAMPLING_MODE_CARDS: ReadonlyArray<{
  value: SamplingMode;
  title: string;
  description: string;
}> = [
  {
    value: "none",
    title: "不采样（保留全部源帧）",
    description: "逐帧访问与打点沿用原视频全部源帧，不跳帧。",
  },
  {
    value: "fps",
    title: "按目标帧率（fps）",
    description: "按统一目标帧率换算抽帧步长，适合混合帧率素材。",
  },
  {
    value: "step",
    title: "按固定帧间隔",
    description: "每 N 帧保留 1 个逻辑标注帧，步长精确可控。",
  },
];

interface SamplingDraft {
  mode: SamplingMode;
  targetFps: string;
  frameStep: string;
  collabEnabled: boolean;
  overlapFrames: string;
}

function initDraft(project: ProjectResponse): SamplingDraft {
  const cfg = project.video_sampling;
  const collab = project.video_collaboration;
  const mode = (cfg?.mode ?? "none") as SamplingMode;
  return {
    mode,
    targetFps: cfg?.target_fps != null ? String(cfg.target_fps) : "10",
    frameStep: cfg?.frame_step != null ? String(cfg.frame_step) : "1",
    collabEnabled: Boolean(collab?.enabled),
    overlapFrames:
      collab?.overlap_frames != null && collab.overlap_frames > 0
        ? String(collab.overlap_frames)
        : "10",
  };
}

function buildSamplingConfig(draft: SamplingDraft): VideoSamplingConfig | null {
  if (draft.mode === "none") return { mode: "none" };
  if (draft.mode === "fps") {
    const fps = Number(draft.targetFps);
    if (!Number.isFinite(fps) || fps <= 0) return null;
    return { mode: "fps", target_fps: fps };
  }
  const step = Number(draft.frameStep);
  if (!Number.isInteger(step) || step < 1) return null;
  return { mode: "step", frame_step: step };
}

function buildCollabConfig(draft: SamplingDraft): VideoCollaborationConfig | null {
  if (!draft.collabEnabled) return { enabled: false, overlap_frames: 0 };
  const overlap = Number(draft.overlapFrames);
  if (!Number.isInteger(overlap) || overlap < 1) return null;
  return { enabled: true, overlap_frames: overlap };
}

function previewText(draft: SamplingDraft): string {
  if (draft.mode === "none") {
    return "不采样：所有源帧都是导航网格点（每 1 帧打点）。";
  }
  if (draft.mode === "fps") {
    const fps = Number(draft.targetFps);
    if (!Number.isFinite(fps) || fps <= 0) return "请填写大于 0 的目标帧率（fps）。";
    return `按视频实际帧率映射至 ${fps} fps（每隔约 round(源fps / ${fps}) 帧打点）。`;
  }
  const step = Number(draft.frameStep);
  if (!Number.isInteger(step) || step < 1) return "请填写不小于 1 的整数帧间隔。";
  return `按固定间隔采样：每 ${step} 帧打点（step=${step}）。`;
}

export function VideoSamplingSection({ project }: { project: ProjectResponse }) {
  const idPrefix = useId();
  const update = useUpdateProject(project.id);
  const confirmed = useMemo(() => initDraft(project), [project]);
  const [draft, setDraft] = useState<SamplingDraft>(() => initDraft(project));
  const [validationError, setValidationError] = useState("");
  const [didSave, setDidSave] = useState(false);

  const dirty =
    draft.mode !== confirmed.mode ||
    (draft.mode === "fps" && draft.targetFps !== confirmed.targetFps) ||
    (draft.mode === "step" && draft.frameStep !== confirmed.frameStep) ||
    draft.collabEnabled !== confirmed.collabEnabled ||
    (draft.collabEnabled && draft.overlapFrames !== confirmed.overlapFrames);

  useUnsavedWarning(dirty);
  useUnsavedSettingsGuard(dirty, "视频采样配置有未保存修改，确定离开吗？");

  const patch = (changes: Partial<SamplingDraft>) => {
    setDraft((prev) => ({ ...prev, ...changes }));
    setValidationError("");
    setDidSave(false);
    if (update.isError) update.reset();
  };

  const handleSave = () => {
    const samplingCfg = buildSamplingConfig(draft);
    if (!samplingCfg) {
      setValidationError(
        draft.mode === "fps"
          ? "目标帧率必须为大于 0 的数值，请修改后再保存。"
          : "帧间隔必须为不小于 1 的整数，请修改后再保存。",
      );
      return;
    }
    const collabCfg = buildCollabConfig(draft);
    if (!collabCfg) {
      setValidationError("相邻重叠帧数必须为不小于 1 的整数，请修改后再保存。");
      return;
    }
    setValidationError("");
    update.mutate(
      {
        video_sampling: samplingCfg,
        video_collaboration: collabCfg,
      },
      {
        onSuccess: () => setDidSave(true),
      },
    );
  };

  const handleDiscard = () => {
    setDraft(confirmed);
    setValidationError("");
    setDidSave(false);
    update.reset();
  };

  const errorMessage = validationError || (update.isError ? update.error.message : undefined);
  const saveStatus: SaveBarStatus = update.isPending
    ? "saving"
    : errorMessage
      ? "error"
      : dirty
        ? "dirty"
        : didSave
          ? "saved"
          : "idle";

  return (
    <div className="w-full min-w-0 space-y-6">
      <PageSection
        title="视频帧采样（逻辑采样）"
        description="配置逐帧导航与打点的采样网格。"
        hints={[
          {
            kind: "help",
            label: "查看逻辑采样说明",
            content:
              "采样仅约束逐帧导航与打点网格，不会物理重采样或替换原视频；连续播放仍按原始帧率播放所有帧。",
          },
        ]}
      >
        <div className="space-y-4">
          <div className="space-y-2">
            <span id={`${idPrefix}-sampling-label`} className={FORM_LABEL_CLASS}>
              采样方式
            </span>
            <RadioGroup
              aria-labelledby={`${idPrefix}-sampling-label`}
              value={draft.mode}
              disabled={update.isPending}
              onValueChange={(next) => {
                if (next === "none" || next === "fps" || next === "step") {
                  patch({ mode: next });
                }
              }}
              className="grid grid-cols-1 gap-3 sm:grid-cols-3"
            >
              {SAMPLING_MODE_CARDS.map((card) => {
                const checked = draft.mode === card.value;
                return (
                  <Radio
                    key={card.value}
                    value={card.value}
                    disabled={update.isPending}
                    className={cn(
                      "flex cursor-pointer flex-col gap-1.5 rounded-lg border border-border bg-card px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-start transition-colors hover:border-border-strong hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-disabled:cursor-not-allowed data-disabled:opacity-50",
                      checked && "border-foreground bg-selected",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "flex size-4 shrink-0 items-center justify-center rounded-full border",
                          checked
                            ? "border-foreground bg-foreground text-background"
                            : "border-input bg-card",
                        )}
                      >
                        {checked && <span className="size-1.5 rounded-full bg-current" />}
                      </span>
                      <span className="text-sm font-medium text-foreground">{card.title}</span>
                    </div>
                    <span className="text-xs leading-relaxed text-muted-foreground">
                      {card.description}
                    </span>
                  </Radio>
                );
              })}
            </RadioGroup>
          </div>

          {draft.mode === "fps" && (
            <div className="max-w-xs">
              <label className={FORM_LABEL_CLASS} htmlFor={`${idPrefix}-target-fps`}>
                目标帧率（fps）
              </label>
              <Input
                id={`${idPrefix}-target-fps`}
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={draft.targetFps}
                disabled={update.isPending}
                onChange={(e) => patch({ targetFps: e.target.value })}
                placeholder="例如：10"
                className="tabular-nums"
              />
            </div>
          )}

          {draft.mode === "step" && (
            <div className="max-w-xs">
              <label className={FORM_LABEL_CLASS} htmlFor={`${idPrefix}-frame-step`}>
                帧间隔（整数，≥ 1）
              </label>
              <Input
                id={`${idPrefix}-frame-step`}
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={draft.frameStep}
                disabled={update.isPending}
                onChange={(e) => patch({ frameStep: e.target.value })}
                placeholder="例如：5"
                className="tabular-nums"
              />
            </div>
          )}

          <p
            data-testid="video-sampling-preview"
            className="rounded-md border border-border bg-muted/40 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-muted-foreground tabular-nums"
          >
            {previewText(draft)}
          </p>
        </div>
      </PageSection>

      <PageSection
        title="长视频分段协同"
        description="支持标注员按分段并行认领与标注。"
        hints={[
          {
            kind: "caution",
            label: "查看分段协同冻结规则",
            content: "开启后标注员在相邻重叠帧独立标注；项目产生已有标注后，此配置会自动冻结。",
          },
        ]}
        className="border-t border-border pt-6"
      >
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <label
                htmlFor={`${idPrefix}-collab-enabled`}
                className="block cursor-pointer text-sm font-medium text-foreground"
              >
                启用分段重叠协同
              </label>
              <p id={`${idPrefix}-collab-hint`} className={FORM_HINT_CLASS}>
                先调整重叠帧数再点击底部「保存更改」统一生效，避免中途误提交。
              </p>
            </div>
            <ShadcnSwitch
              id={`${idPrefix}-collab-enabled`}
              aria-describedby={`${idPrefix}-collab-hint`}
              checked={draft.collabEnabled}
              disabled={update.isPending}
              onCheckedChange={(collabEnabled) => patch({ collabEnabled })}
            />
          </div>

          {draft.collabEnabled && (
            <div className="max-w-xs">
              <label className={FORM_LABEL_CLASS} htmlFor={`${idPrefix}-overlap-frames`}>
                相邻重叠帧数
              </label>
              <Input
                id={`${idPrefix}-overlap-frames`}
                aria-describedby={`${idPrefix}-overlap-hint`}
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={draft.overlapFrames}
                disabled={update.isPending}
                onChange={(e) => patch({ overlapFrames: e.target.value })}
                className="tabular-nums"
              />
              <p id={`${idPrefix}-overlap-hint`} className={FORM_HINT_CLASS}>
                重叠区必须包含至少一个当前采样网格帧，且小于服务端分段大小。
              </p>
            </div>
          )}
        </div>
      </PageSection>

      <SettingsSaveBar
        status={saveStatus}
        errorMessage={errorMessage}
        onSave={handleSave}
        onRetry={handleSave}
        onDiscard={handleDiscard}
      />
    </div>
  );
}
