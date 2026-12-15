import { Link, useLocation } from "react-router-dom";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Card } from "@/components/ui/Card";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import type { MyBatchItem } from "@/api/dashboard";
import type { ProjectResponse } from "@/api/projects";
import { useAuthStore } from "@/stores/authStore";
import {
  buildWorkbenchUrl,
  currentWorkbenchReturnTo,
  getRememberedWorkbenchTaskRecord,
} from "@/utils/workbenchNavigation";

function dueSoon(value: string | null | undefined): boolean {
  if (!value) return false;
  const due = new Date(`${value}T23:59:59`);
  if (Number.isNaN(due.getTime())) return false;
  const now = new Date();
  const end = new Date(now);
  end.setDate(now.getDate() + 7);
  return due >= now && due <= end;
}

export function WorkPriorityCard({
  projects,
  batches,
}: {
  projects: ProjectResponse[];
  batches: MyBatchItem[];
}) {
  const location = useLocation();
  const userId = useAuthStore((state) => state.user?.id);
  const activeBatches = batches.filter((batch) =>
    ["active", "annotating", "rejected", "reviewing"].includes(batch.status),
  );
  const rememberedBatches = activeBatches
    .map((batch) => ({
      batch,
      memory: getRememberedWorkbenchTaskRecord(
        batch.batch_id,
        undefined,
        userId ? `${userId}:annotate` : "annotate",
      ),
    }))
    .filter((entry) => entry.memory !== null)
    .sort((a, b) => (b.memory?.lastOpenedAt ?? 0) - (a.memory?.lastOpenedAt ?? 0));
  const continuation = rememberedBatches[0];
  const rejected = activeBatches.find((batch) => batch.rejected_tasks > 0);
  const dueProject = [...projects]
    .filter(
      (project) =>
        dueSoon(project.due_date) && (project.total_tasks ?? 0) > (project.completed_tasks ?? 0),
    )
    .sort((a, b) => {
      const aDue = a.due_date ? new Date(`${a.due_date}T00:00:00`).getTime() : Infinity;
      const bDue = b.due_date ? new Date(`${b.due_date}T00:00:00`).getTime() : Infinity;
      return aDue - bDue;
    })[0];

  if (!continuation && !rejected && !dueProject) return null;

  return (
    <Card>
      <div className="flex items-center gap-1.5 px-4 pb-2 pt-3.5">
        <h2 className="m-0 text-sm font-semibold">优先处理</h2>
        <InfoHint kind="help" label="查看优先排序规则" content="按任务状态与项目截止日期排序。" />
      </div>
      <div className="grid gap-4 px-4 pb-4 md:grid-cols-3">
        {continuation?.memory && (
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <Icon name="play" size={13} /> 继续上次工作
            </div>
            <div className="mt-1.5 break-words text-sm font-medium">
              {continuation.batch.batch_name}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">从上次打开的任务继续</div>
            <Link
              className={buttonVariants({ size: "sm", className: "mt-3" })}
              to={buildWorkbenchUrl(continuation.batch.project_id, {
                batchId: continuation.batch.batch_id,
                taskId: continuation.memory.taskId,
                returnTo: currentWorkbenchReturnTo(location),
              })}
            >
              继续标注
            </Link>
          </div>
        )}
        {rejected && (
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs font-semibold text-status-danger">
              <Icon name="warning" size={13} /> 退回待处理
            </div>
            <div className="mt-1.5 break-words text-sm font-medium">{rejected.batch_name}</div>
            <div className="mt-1 text-xs text-muted-foreground">
              {rejected.rejected_tasks} 个任务需要重做
            </div>
            <Link
              className={buttonVariants({ variant: "outline", size: "sm", className: "mt-3" })}
              to={`/annotate?batch=${encodeURIComponent(rejected.batch_id)}&status=rejected`}
            >
              查看该批次的退回任务
            </Link>
          </div>
        )}
        {dueProject && (
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs font-semibold text-status-caution">
              <Icon name="clock" size={13} /> 即将到期
            </div>
            <div className="mt-1.5 break-words text-sm font-medium">{dueProject.name}</div>
            <div className="mt-1 text-xs text-muted-foreground">
              截止 {dueProject.due_date} · 还剩{" "}
              {Math.max(0, (dueProject.total_tasks ?? 0) - (dueProject.completed_tasks ?? 0))}{" "}
              个任务
            </div>
            <Link
              className={buttonVariants({ variant: "outline", size: "sm", className: "mt-3" })}
              to={buildWorkbenchUrl(dueProject.id, {
                returnTo: currentWorkbenchReturnTo(location),
              })}
            >
              打开项目
            </Link>
          </div>
        )}
      </div>
    </Card>
  );
}
