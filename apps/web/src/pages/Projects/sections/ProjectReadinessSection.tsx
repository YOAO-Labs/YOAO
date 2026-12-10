import { useState } from "react";
import { Link } from "react-router-dom";
import { Check, ChevronRight, Clock, Pause, Play, RefreshCw } from "lucide-react";
import type { ProjectReadinessSummary, ProjectResponse } from "@/api/projects";
import { PageSection } from "@/components/layout/PageSection";
import { Button } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { listStyles } from "@/components/ui/listStyles";
import { useProjectReadiness } from "@/hooks/useProjects";
import { PanelQueryState } from "./settingsPrimitives";

type ReadinessItem = {
  id: string;
  label: string;
  detail: string;
  ready: boolean;
  href: string;
};

function StateBadge({ ready }: { ready: boolean }) {
  return ready ? (
    <Badge variant="success" dot>
      已就绪
    </Badge>
  ) : (
    <Badge variant="warning" dot>
      待处理
    </Badge>
  );
}

export function ProjectReadinessSection({ project }: { project: ProjectResponse }) {
  const [paused, setPaused] = useState(false);
  const readinessQuery = useProjectReadiness(project.id, { paused });

  if (readinessQuery.isLoading && !readinessQuery.data) {
    return <PanelQueryState state="loading" loadingText="正在读取开工准备…" />;
  }

  if (readinessQuery.isError && !readinessQuery.data) {
    return (
      <PanelQueryState
        state="error"
        errorTitle="无法读取开工准备"
        errorDetail="项目数据、建任务作业或成员状态暂时不可用，未就绪项不会被误标为完成。"
        onRetry={() => void readinessQuery.refetch()}
      />
    );
  }

  const summary = readinessQuery.data;
  if (!summary) return null;

  const readiness = buildReadinessItems(summary);
  const readyCount = readiness.filter((item) => item.ready).length;

  return (
    <div className="w-full min-w-0 space-y-4">
      {readinessQuery.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-caution/40 bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground"
        >
          <span>开工准备刷新失败，当前内容已保留。</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void readinessQuery.refetch()}
          >
            <RefreshCw aria-hidden="true" />
            重试刷新
          </Button>
        </div>
      )}

      <PageSection
        title="准备清单"
        badge={
          <Badge variant={readyCount === readiness.length ? "success" : "warning"}>
            {readyCount === readiness.length ? "可以开工" : "继续配置"}
          </Badge>
        }
        description={
          <span className="tabular-nums">
            {readyCount} / {readiness.length} 项已就绪，状态来自当前项目数据
            {paused ? " · 已暂停自动刷新" : " · 自动刷新中"}
          </span>
        }
        actions={
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setPaused((prev) => !prev)}
            >
              {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
              {paused ? "恢复自动刷新" : "暂停自动刷新"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={readinessQuery.isFetching}
              onClick={() => void readinessQuery.refetch()}
            >
              <RefreshCw aria-hidden="true" />
              {readinessQuery.isFetching ? "刷新中…" : "立即刷新"}
            </Button>
          </>
        }
      >
        <div className={listStyles.surface}>
          <ul className="divide-y divide-border" aria-label="开工准备检查项">
            {readiness.map((item) => (
              <li key={item.id}>
                <Link
                  to={`/projects/${project.id}/settings?section=${item.href}`}
                  data-testid={`readiness-item-${item.id}`}
                  className="flex w-full items-center gap-3 px-4 py-3 text-start text-inherit no-underline transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                >
                  <span
                    aria-hidden="true"
                    className={`flex size-7 shrink-0 items-center justify-center rounded-full ${
                      item.ready
                        ? "bg-status-positive-soft text-status-positive"
                        : "bg-status-caution-soft text-status-caution"
                    }`}
                  >
                    {item.ready ? <Check className="size-3.5" /> : <Clock className="size-3.5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                      <span>{item.label}</span>
                      <StateBadge ready={item.ready} />
                    </span>
                    <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums wrap-anywhere">
                      {item.detail}
                    </span>
                  </span>
                  <ChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </PageSection>
    </div>
  );
}

function buildReadinessItems(summary: ProjectReadinessSummary): ReadinessItem[] {
  const hasValidData = summary.dataset_item_count > 0 || summary.task_count > 0;
  const taskTarget =
    summary.dataset_item_count > 0 ? summary.dataset_item_count : summary.task_count;
  const taskCreated =
    summary.dataset_item_count > 0 ? summary.linked_task_count : summary.task_count;
  const taskProgress = taskTarget > 0 ? Math.min(100, (taskCreated / taskTarget) * 100) : 0;
  const activeTaskCreation = summary.task_creation_active_jobs > 0;
  const latestTaskCreationFailed = summary.latest_task_creation_status === "failed";
  const taskCreationReady =
    hasValidData && !activeTaskCreation && !latestTaskCreationFailed && taskProgress >= 100;
  const classesReady = summary.classes_ready;
  const rolesReady = summary.active_annotator_count > 0 && summary.active_reviewer_count > 0;
  const batchesReady = summary.nonempty_batch_count > 0;
  const activationReady =
    summary.activated_batch_count > 0 && summary.assigned_batch_count > 0 && rolesReady;

  return [
    {
      id: "classes",
      label: "类别规范",
      detail: classesReady ? "已配置至少一个可用类别" : "还没有配置可用类别",
      ready: classesReady,
      href: "classes",
    },
    {
      id: "guide",
      label: "标注指引",
      detail: summary.guide_ready ? "项目指南已发布，成员可在工作台阅读" : "还没有发布项目标注指引",
      ready: summary.guide_ready,
      href: "annotation-guide",
    },
    {
      id: "data",
      label: "有效数据",
      detail: hasValidData
        ? `${summary.linked_dataset_count} 个数据集 · ${summary.dataset_item_count.toLocaleString("zh-CN")} 条数据 · ${summary.task_count.toLocaleString("zh-CN")} 个任务`
        : "尚未关联有效数据，也没有可用的直接上传任务",
      ready: hasValidData,
      href: "datasets",
    },
    {
      id: "tasks",
      label: "任务创建进度",
      detail: activeTaskCreation
        ? `后台正在建任务（${summary.task_creation_active_jobs} 个作业）`
        : latestTaskCreationFailed
          ? "最近一次后台建任务失败，请检查作业后重试"
          : taskTarget > 0
            ? `${taskCreated.toLocaleString("zh-CN")} / ${taskTarget.toLocaleString("zh-CN")} 条任务 · ${Math.round(taskProgress)}%`
            : "有数据后开始创建任务",
      ready: taskCreationReady,
      href: "batches",
    },
    {
      id: "batches",
      label: "批次已建立",
      detail: batchesReady
        ? `${summary.nonempty_batch_count} 个非空批次已建立`
        : summary.batch_count > 0
          ? "批次还没有任务"
          : "还没有建立批次",
      ready: batchesReady,
      href: "batches",
    },
    {
      id: "roles",
      label: "标注员与审核员",
      detail: `${summary.active_annotator_count > 0 ? `已配置 ${summary.active_annotator_count} 名有效标注员` : "缺少有效标注员"} · ${summary.active_reviewer_count > 0 ? `已配置 ${summary.active_reviewer_count} 名有效审核员` : "缺少有效审核员"}`,
      ready: rolesReady,
      href: "members",
    },
    {
      id: "activation",
      label: "批次已激活并分派",
      detail: activationReady
        ? `${summary.assigned_batch_count} 个可执行批次已同时分派标注员和审核员`
        : "至少一个有任务的批次需要激活，并分派有效标注员和审核员",
      ready: activationReady,
      href: "batches",
    },
  ];
}
