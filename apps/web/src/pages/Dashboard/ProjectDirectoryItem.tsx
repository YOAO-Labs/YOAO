import { Link } from "react-router-dom";
import type { ProjectResponse } from "@/api/projects";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { Icon, type IconName } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { usePermissions } from "@/hooks/usePermissions";
import { projectDisplayType } from "@/utils/projectDisplay";
import { buildProjectEntryUrl } from "@/utils/workbenchNavigation";
import { ProjectActionsMenu } from "./ProjectActionsMenu";

const WORKBENCH_TYPE_ICONS: Partial<Record<string, IconName>> = {
  image: "image",
  video: "video",
  lidar: "cube",
};

const PROJECT_STATUS: Record<string, [string, "accent" | "warning" | "success" | "default"]> = {
  in_progress: ["进行中", "accent"],
  pending_review: ["待审核", "warning"],
  completed: ["已完成", "success"],
  archived: ["已归档", "default"],
};

function workbenchTypeIcon(type: string) {
  return Object.prototype.hasOwnProperty.call(WORKBENCH_TYPE_ICONS, type)
    ? WORKBENCH_TYPE_ICONS[type]
    : undefined;
}

interface ProjectIdentityProps {
  project: ProjectResponse;
  canManage: boolean;
}

interface ProjectDirectoryActionProps extends ProjectIdentityProps {
  returnTo: string;
  onSettings: (project: ProjectResponse) => void;
}

export function ProjectIdentity({ project, canManage }: ProjectIdentityProps) {
  const path = `/projects/${project.id}`;
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span
        aria-hidden="true"
        className="grid size-7 shrink-0 place-items-center rounded-md border border-border bg-muted text-muted-foreground"
      >
        <Icon name={workbenchTypeIcon(project.data_type ?? "image") ?? "folderKanban"} size={14} />
      </span>
      <div className="min-w-0 wrap-anywhere">
        <Link
          to={canManage ? `${path}/settings/general` : `${path}/data-manager/overview`}
          className="rounded-sm font-semibold text-foreground underline decoration-strong underline-offset-4 hover:decoration-current"
        >
          {project.name}
        </Link>
        <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
          <span className="font-mono">{project.display_id}</span>
          <span aria-hidden="true">·</span>
          <span>{projectDisplayType(project)}</span>
        </div>
      </div>
    </div>
  );
}

export function ProjectStatus({ status }: { status: string }) {
  if (!Object.prototype.hasOwnProperty.call(PROJECT_STATUS, status)) return <span>—</span>;
  const [label, variant] = PROJECT_STATUS[status];
  return (
    <Badge variant={variant} dot>
      {label}
    </Badge>
  );
}

export function ProjectProgress({ project, canManage }: ProjectIdentityProps) {
  const { isPersonal } = usePermissions();
  const total = project.total_tasks || 1;
  const completed = Math.round((project.completed_tasks / total) * 100);
  const inProgress = project.in_progress_tasks ?? 0;
  const started = Math.round(
    ((inProgress + project.review_tasks + project.completed_tasks) / total) * 100,
  );
  const ai = project.ai_enabled ? Math.round(((project.ai_completed_tasks ?? 0) / total) * 100) : 0;
  const batch = project.batch_summary;
  return (
    <div className="min-w-0 text-xs text-muted-foreground tabular-nums">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className="min-w-0 wrap-anywhere">
          {project.completed_tasks.toLocaleString()} / {project.total_tasks.toLocaleString()}
        </span>
        <span className="font-medium text-foreground">{completed}%</span>
      </div>
      <ProgressBar
        value={completed}
        aiValue={ai}
        inProgressValue={started}
        color="var(--sc-status-info-alt)"
      />
      {(inProgress > 0 || (!isPersonal && project.review_tasks > 0)) && (
        <div className="mt-1 flex flex-wrap gap-x-2">
          {inProgress > 0 && <span>{inProgress} 进行中</span>}
          {!isPersonal && project.review_tasks > 0 && <span>{project.review_tasks} 待审</span>}
        </div>
      )}
      {canManage && (
        <>
          {batch?.total ? (
            <div className="mt-1">
              {batch.total} 个批次
              {!isPersonal && batch.assigned ? <> · {batch.assigned} 已分派</> : null}
              {!isPersonal && batch.in_review ? <> · {batch.in_review} 审核中</> : null}
            </div>
          ) : null}
          <Link
            to={`/projects/${project.id}/settings/batches`}
            className="inline-flex min-h-6 items-center rounded-sm underline decoration-dotted underline-offset-2 hover:text-foreground"
          >
            {isPersonal ? "查看批次" : "查看批次分派"}
          </Link>
        </>
      )}
    </div>
  );
}

export function ProjectDirectoryActions({
  project,
  canManage,
  returnTo,
  onSettings,
}: ProjectDirectoryActionProps) {
  const canOpenWorkbench =
    workbenchTypeIcon(project.data_type ?? "") !== undefined &&
    project.my_project_role !== "viewer";
  return (
    <div className="flex items-center justify-end gap-1">
      {canOpenWorkbench && (
        <Link
          to={buildProjectEntryUrl(project.id, project.my_project_role, { returnTo })}
          className={buttonVariants({
            variant: "ghost",
            size: "sm",
            className: "text-xs",
          })}
          aria-label={`打开工作台：${project.name}`}
        >
          <Icon name="target" size={13} aria-hidden="true" />
          <span>打开工作台</span>
        </Link>
      )}
      <ProjectActionsMenu
        project={project}
        canManage={canManage}
        onSettings={canManage ? () => onSettings(project) : undefined}
        compact
      />
    </div>
  );
}

export function ProjectDirectoryRow({
  project,
  canManage,
  returnTo,
  onSettings,
}: ProjectDirectoryActionProps) {
  const { isPersonal } = usePermissions();
  return (
    <tr>
      <td>
        <ProjectIdentity project={project} canManage={canManage} />
      </td>
      {!isPersonal && (
        <td>
          <div className="flex items-center gap-2">
            <UserAvatar
              size="sm"
              user={{ name: project.owner_name, avatar_ref: project.owner_avatar_ref }}
            />
            <div className="min-w-0 wrap-anywhere">
              <div className="text-sm">{project.owner_name ?? "—"}</div>
              <div className="text-xs text-muted-foreground">
                {(project.member_count ?? 0) > 0 ? `${project.member_count} 名成员` : "暂无成员"}
              </div>
            </div>
          </div>
        </td>
      )}
      <td>
        <ProjectProgress project={project} canManage={canManage} />
      </td>
      <td className="text-xs text-muted-foreground">
        {project.ai_enabled ? (project.ml_backend_id ? "已接入模型" : "未接入模型") : "未启用"}
      </td>
      <td className="whitespace-nowrap">
        <ProjectStatus status={project.status} />
      </td>
      <td className={`${listStyles.numericCell} text-xs`}>
        <div>{project.due_date ?? "—"}</div>
        <div className="text-muted-foreground">
          更新 {project.updated_at ? new Date(project.updated_at).toLocaleDateString("zh-CN") : "—"}
        </div>
      </td>
      <td>
        <ProjectDirectoryActions
          project={project}
          canManage={canManage}
          returnTo={returnTo}
          onSettings={onSettings}
        />
      </td>
    </tr>
  );
}
