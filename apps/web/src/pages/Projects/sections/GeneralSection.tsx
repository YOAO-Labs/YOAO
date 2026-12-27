import { useId, useMemo, useState } from "react";
import type { ProjectResponse } from "@/api/projects";
import { PageSection } from "@/components/layout/PageSection";
import { Input } from "@/components/shadcn/ui/input";
import { Switch as ShadcnSwitch } from "@/components/shadcn/ui/switch";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { useUpdateProject } from "@/hooks/useProjects";
import { usePermissions } from "@/hooks/usePermissions";
import { useUnsavedSettingsGuard } from "@/hooks/useUnsavedSettingsGuard";
import { useUnsavedWarning } from "@/hooks/useUnsavedWarning";
import { cn } from "@/lib/utils";
import { DangerSection } from "./DangerSection";
import { OwnerSection } from "./OwnerSection";
import {
  FORM_HINT_CLASS,
  FORM_LABEL_CLASS,
  SettingsSaveBar,
  type SaveBarStatus,
} from "./settingsPrimitives";

const STATUS_OPTIONS = [
  { value: "in_progress", label: "进行中" },
  { value: "pending_review", label: "待审核" },
  { value: "completed", label: "已完成" },
  { value: "archived", label: "已归档" },
] as const;

const PROGRESS_CHIP_CLASS =
  "rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground tabular-nums";

interface GeneralDraft {
  name: string;
  status: string;
  dueDate: string;
  nativeMask: boolean;
}

function toDraft(project: ProjectResponse): GeneralDraft {
  return {
    name: project.name,
    status: project.status,
    dueDate: project.due_date ?? "",
    nativeMask: project.raster_mask_native_editing_enabled ?? true,
  };
}

function ProgressOverview({
  project,
  isPersonal,
}: {
  project: ProjectResponse;
  isPersonal: boolean;
}) {
  const totalTasks = project.total_tasks ?? 0;
  const denom = totalTasks || 1;
  const inProgress = project.in_progress_tasks ?? 0;
  const review = project.review_tasks ?? 0;
  const aiCompleted = project.ai_completed_tasks ?? 0;

  const pct = Math.min(100, Math.round((project.completed_tasks / denom) * 100));
  const aiPct = project.ai_enabled ? Math.min(pct, Math.round((aiCompleted / denom) * 100)) : 0;
  const startedPct = Math.min(
    100,
    Math.round(((inProgress + review + project.completed_tasks) / denom) * 100),
  );

  const batch = project.batch_summary;

  return (
    <PageSection title="进度概览" className="border-t border-border pt-6">
      {totalTasks === 0 ? (
        <p className="text-sm text-muted-foreground">暂无任务</p>
      ) : (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
            <span className="tabular-nums text-muted-foreground">
              {project.completed_tasks.toLocaleString("zh-CN")} /{" "}
              {totalTasks.toLocaleString("zh-CN")} 已完成
            </span>
            <span className="font-semibold text-foreground tabular-nums">{pct}%</span>
          </div>
          <ProgressBar value={pct} aiValue={aiPct} inProgressValue={startedPct} />
          <div className="flex flex-wrap gap-1.5">
            <span className={PROGRESS_CHIP_CLASS}>{inProgress} 进行中</span>
            {(!isPersonal || review > 0) && (
              <span className={PROGRESS_CHIP_CLASS}>{review} 待审核</span>
            )}
            {project.ai_enabled && (
              <span className={cn(PROGRESS_CHIP_CLASS, "text-status-info")}>
                {aiCompleted} AI 完成
              </span>
            )}
            <span className={PROGRESS_CHIP_CLASS}>{batch?.total ?? 0} 个批次</span>
          </div>
        </div>
      )}
    </PageSection>
  );
}

export function GeneralSection({
  project,
  canChangeOwner = false,
}: {
  project: ProjectResponse;
  canChangeOwner?: boolean;
}) {
  const idPrefix = useId();
  const { isPersonal } = usePermissions();
  const update = useUpdateProject(project.id);
  const statusOptions = useMemo(
    () =>
      isPersonal && project.status !== "pending_review"
        ? STATUS_OPTIONS.filter((o) => o.value !== "pending_review")
        : STATUS_OPTIONS,
    [isPersonal, project.status],
  );
  const confirmed = useMemo(() => toDraft(project), [project]);
  const [draft, setDraft] = useState<GeneralDraft>(() => toDraft(project));
  const [localError, setLocalError] = useState("");
  const [didSave, setDidSave] = useState(false);

  const isImageProject = project.data_type === "image" || project.type_key.startsWith("image");
  const dirty =
    draft.name.trim() !== confirmed.name ||
    draft.status !== confirmed.status ||
    draft.dueDate !== confirmed.dueDate ||
    (isImageProject && draft.nativeMask !== confirmed.nativeMask);

  useUnsavedWarning(dirty);
  useUnsavedSettingsGuard(dirty, "基本信息有未保存修改，确定离开吗？");

  const patch = (changes: Partial<GeneralDraft>) => {
    setDraft((prev) => ({ ...prev, ...changes }));
    setLocalError("");
    setDidSave(false);
    if (update.isError) update.reset();
  };

  const handleSave = () => {
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      setLocalError("项目名称不能为空，请输入后再保存。");
      return;
    }
    const payload: Record<string, unknown> = {};
    if (trimmedName !== confirmed.name) payload.name = trimmedName;
    if (draft.status !== confirmed.status) payload.status = draft.status;
    if (draft.dueDate !== confirmed.dueDate) payload.due_date = draft.dueDate || null;
    if (isImageProject && draft.nativeMask !== confirmed.nativeMask) {
      payload.raster_mask_native_editing_enabled = draft.nativeMask;
    }
    if (Object.keys(payload).length === 0) return;

    setLocalError("");
    update.mutate(payload, {
      onSuccess: () => {
        setDraft((prev) => ({ ...prev, name: trimmedName }));
        setDidSave(true);
      },
    });
  };

  const handleDiscard = () => {
    setDraft(confirmed);
    setLocalError("");
    setDidSave(false);
    update.reset();
  };

  const errorMessage = localError || (update.isError ? update.error.message : undefined);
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
      <PageSection title="项目配置">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="min-w-0 sm:col-span-2">
            <label htmlFor={`${idPrefix}-name`} className={FORM_LABEL_CLASS}>
              项目名称
            </label>
            <Input
              id={`${idPrefix}-name`}
              aria-describedby={`${idPrefix}-name-hint`}
              aria-invalid={localError ? true : undefined}
              value={draft.name}
              onChange={(e) => patch({ name: e.target.value })}
              maxLength={60}
            />
            <p id={`${idPrefix}-name-hint`} className={FORM_HINT_CLASS}>
              用于项目列表、工作台导航与导出文件名显示。
            </p>
          </div>

          <div className="min-w-0">
            <label htmlFor={`${idPrefix}-status`} className={FORM_LABEL_CLASS}>
              项目状态
            </label>
            <NativeSelect
              id={`${idPrefix}-status`}
              wrapperClassName="w-full"
              value={draft.status}
              onChange={(e) => patch({ status: e.target.value })}
            >
              {statusOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </NativeSelect>
          </div>

          <div className="min-w-0">
            <label htmlFor={`${idPrefix}-due-date`} className={FORM_LABEL_CLASS}>
              截止日期
            </label>
            <Input
              id={`${idPrefix}-due-date`}
              type="date"
              value={draft.dueDate}
              onChange={(e) => patch({ dueDate: e.target.value })}
              className="tabular-nums"
            />
          </div>
        </div>

        <dl className="mt-5 grid grid-cols-1 gap-4 border-t border-border pt-5 sm:grid-cols-2">
          <div className="min-w-0">
            <dt className={FORM_LABEL_CLASS}>任务类型</dt>
            <dd className="text-sm text-foreground">
              {project.type_label}{" "}
              <span className="font-mono text-xs text-muted-foreground">{project.type_key}</span>
            </dd>
          </div>
          <div className="min-w-0">
            <dt className={FORM_LABEL_CLASS}>Scene 模式</dt>
            <dd className="text-sm text-foreground">
              {project.scene_mode ? "已开启" : "未开启"}
              {project.scene_mode && (
                <span className="ms-2 text-xs text-muted-foreground">
                  按 scene 保持连续帧任务与批次边界
                </span>
              )}
            </dd>
          </div>
        </dl>

        {isImageProject && (
          <div className="mt-5 flex items-start justify-between gap-4 border-t border-border pt-5">
            <div className="min-w-0">
              <label
                htmlFor={`${idPrefix}-native-mask`}
                className="block cursor-pointer text-sm font-medium text-foreground"
              >
                原生 Mask 编辑
              </label>
              <p id={`${idPrefix}-native-mask-hint`} className={FORM_HINT_CLASS}>
                允许使用区域工具编辑逐像素 Mask。若部署未启用写入，项目仍为只读。
              </p>
            </div>
            <ShadcnSwitch
              id={`${idPrefix}-native-mask`}
              aria-describedby={`${idPrefix}-native-mask-hint`}
              checked={draft.nativeMask}
              disabled={update.isPending}
              onCheckedChange={(nativeMask) => patch({ nativeMask })}
            />
          </div>
        )}
        <SettingsSaveBar
          status={saveStatus}
          errorMessage={errorMessage}
          onSave={handleSave}
          onRetry={handleSave}
          onDiscard={handleDiscard}
        />
      </PageSection>

      <ProgressOverview project={project} isPersonal={isPersonal} />

      {!isPersonal && (
        <OwnerSection
          project={project}
          canTransfer={canChangeOwner}
          className="border-t border-border pt-6"
        />
      )}

      <DangerSection project={project} className="border-t border-border pt-6" />
    </div>
  );
}
