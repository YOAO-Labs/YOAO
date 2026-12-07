import { useState } from "react";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { useToastStore } from "@/components/ui/Toast";
import { useUpdateProject } from "@/hooks/useProjects";
import { useUnsavedWarning } from "@/hooks/useUnsavedWarning";
import type { ProjectResponse } from "@/api/projects";
import { LABEL_CLASS } from "./formClasses";

const STATUS_OPTIONS = [
  { value: "in_progress", label: "进行中" },
  { value: "pending_review", label: "待审核" },
  { value: "completed", label: "已完成" },
  { value: "archived", label: "已归档" },
];

const READONLY_VALUE_CLASS = "text-sm text-foreground";
const CONTROL_CLASS =
  "h-(--sc-ctrl-h-md) w-full min-w-0 rounded-md border border-input bg-background px-(--sc-ctrl-px-md-icon) text-sm leading-none";
const PROGRESS_CHIP_CLASS =
  "rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground";

function ProgressOverview({ project }: { project: ProjectResponse }) {
  const totalTasks = project.total_tasks ?? 0;
  const denom = totalTasks || 1;
  const inProgress = project.in_progress_tasks ?? 0;
  const review = project.review_tasks ?? 0;
  const aiCompleted = project.ai_completed_tasks ?? 0;

  const pct = Math.round((project.completed_tasks / denom) * 100);
  const aiPct = project.ai_enabled ? Math.round((aiCompleted / denom) * 100) : 0;
  const startedPct = Math.round(((inProgress + review + project.completed_tasks) / denom) * 100);

  const batch = project.batch_summary;

  return (
    <div className="border-t border-border pt-4">
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
        <p className="font-medium text-muted-foreground">进度概览</p>
        {totalTasks > 0 && <span className="font-semibold tabular-nums">{pct}%</span>}
      </div>
      {totalTasks === 0 ? (
        <div className={READONLY_VALUE_CLASS}>暂无任务</div>
      ) : (
        <div className="flex flex-col gap-2">
          <ProgressBar value={pct} aiValue={aiPct} inProgressValue={startedPct} />
          <div className="text-xs tabular-nums text-muted-foreground">
            {project.completed_tasks.toLocaleString()} / {totalTasks.toLocaleString()} 已完成
          </div>
          <div className="flex flex-wrap gap-1.5">
            <span className={PROGRESS_CHIP_CLASS}>{inProgress} 进行中</span>
            <span className={PROGRESS_CHIP_CLASS}>{review} 待审</span>
            {project.ai_enabled && (
              <span className={`${PROGRESS_CHIP_CLASS} text-status-info`}>
                {aiCompleted} AI 完成
              </span>
            )}
            <span className={PROGRESS_CHIP_CLASS}>{batch?.total ?? 0} 个批次</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function GeneralSection({ project }: { project: ProjectResponse }) {
  const pushToast = useToastStore((s) => s.push);
  const update = useUpdateProject(project.id);

  const [name, setName] = useState(project.name);

  useUnsavedWarning(name.trim() !== "" && name.trim() !== project.name);

  const commitName = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      pushToast({ msg: "项目名称不能为空" });
      setName(project.name);
      return;
    }
    if (trimmed === project.name) return;
    setName(trimmed);
    update.mutate({ name: trimmed });
  };

  return (
    <div className="max-w-4xl space-y-6 border-t border-border pt-5">
      <div className="grid max-w-lg grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="min-w-0 sm:col-span-2">
          <label htmlFor="project-general-name" className={LABEL_CLASS}>
            项目名称
          </label>
          <Input
            id="project-general-name"
            aria-describedby="project-general-name-hint"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={commitName}
            maxLength={60}
            className="bg-background"
          />
          <p id="project-general-name-hint" className="mt-1 text-xs text-muted-foreground">
            离开输入框后自动保存。
          </p>
        </div>
        <label className="min-w-0">
          <span className={LABEL_CLASS}>项目状态</span>
          <select
            value={project.status}
            onChange={(e) => update.mutate({ status: e.target.value })}
            className={CONTROL_CLASS}
          >
            {STATUS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0">
          <span className={LABEL_CLASS}>截止日期</span>
          <Input
            type="date"
            value={project.due_date ?? ""}
            onChange={(e) => update.mutate({ due_date: e.target.value || null })}
            className="bg-background tabular-nums"
          />
        </label>
      </div>
      <dl className="grid max-w-lg grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="min-w-0">
          <dt className={LABEL_CLASS}>任务类型</dt>
          <dd className={READONLY_VALUE_CLASS}>
            {project.type_label}{" "}
            <span className="font-mono text-xs text-muted-foreground">{project.type_key}</span>
          </dd>
        </div>
        <div>
          <dt className={LABEL_CLASS}>Scene 模式</dt>
          <dd className={READONLY_VALUE_CLASS}>
            {project.scene_mode ? "已开启" : "未开启"}
            {project.scene_mode && (
              <span className="ms-2 text-xs text-muted-foreground">
                按 scene 保持连续帧任务与批次边界
              </span>
            )}
          </dd>
        </div>
      </dl>
      {(project.data_type === "image" || project.type_key.startsWith("image")) && (
        <div className="flex max-w-lg items-start gap-2.5">
          <input
            id="project-general-native-mask"
            aria-describedby="project-general-native-mask-hint"
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            checked={project.raster_mask_native_editing_enabled ?? true}
            disabled={update.isPending}
            onChange={(event) =>
              update.mutate({
                raster_mask_native_editing_enabled: event.target.checked,
              })
            }
          />
          <div className="min-w-0">
            <label
              htmlFor="project-general-native-mask"
              className="cursor-pointer text-sm font-medium"
            >
              原生 Mask 编辑
            </label>
            <p id="project-general-native-mask-hint" className="mt-1 text-xs text-muted-foreground">
              允许使用区域工具编辑逐像素 Mask。若部署未启用写入，项目仍为只读。
            </p>
          </div>
        </div>
      )}
      <ProgressOverview project={project} />
      {update.isPending && (
        <div role="status" className="text-xs text-muted-foreground" data-testid="saving-hint">
          保存中…
        </div>
      )}
      {update.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-status-danger">
          <span>修改未保存。{update.error.message}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              update.variables.name !== undefined ? commitName() : update.mutate(update.variables)
            }
          >
            重试保存
          </Button>
        </div>
      )}
    </div>
  );
}
