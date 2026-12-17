import { useId, useMemo, useRef } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, ExternalLink, Link2 } from "lucide-react";
import type { DatasetWorkbenchProject } from "@/api/datasets";
import { taskViewsApi, type DataManagerSummary } from "@/api/taskViews";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useDatasetOwner } from "@/hooks/useDatasets";
import { cn } from "@/lib/utils";
import { datasetDataManagerPath, datasetTaskFilter } from "../Projects/data-manager/datasetScope";
import { datasetSectionPath } from "./datasetsUrlState";

export function DatasetProjectStatistics({
  datasetId,
  projects,
  selectedProjectId,
  onProjectChange,
}: {
  datasetId: string;
  projects: DatasetWorkbenchProject[];
  selectedProjectId: string | undefined;
  onProjectChange: (id: string) => void;
}) {
  const owner = useDatasetOwner();
  const selectId = useId();
  const project =
    selectedProjectId === undefined
      ? projects[0]
      : projects.find((value) => value.id === selectedProjectId);
  const invalidSelection = selectedProjectId !== undefined && !project;
  const projectOptions = useMemo<FilterComboboxOption[]>(
    () =>
      projects.map((value) => ({
        value: value.id,
        label: value.name,
        description: value.display_id,
      })),
    [projects],
  );
  const scope = JSON.stringify([datasetId, project?.id, ...owner.key]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const summary = useQuery({
    queryKey: ["dataset-project-statistics", datasetId, project?.id, ...owner.key],
    queryFn: async ({ signal }) => {
      const currentOwner = owner.capture();
      const assertCurrent = () => {
        owner.assert(signal);
        if (!currentOwner() || currentScope.current !== scope)
          throw new DOMException("项目统计请求已失效", "AbortError");
      };
      assertCurrent();
      const value = await taskViewsApi.summary(project!.id, datasetTaskFilter(datasetId), {
        signal,
      });
      assertCurrent();
      return value;
    },
    enabled: owner.enabled && !!project,
    staleTime: 0,
    retry: false,
  });

  return (
    <section aria-label="项目标签统计" className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">项目标签统计</h2>
          <InfoHint
            kind="help"
            label="查看标签统计口径"
            items={[
              "仅统计本数据集在所选项目中你可见的任务；切换项目后重新统计。",
              "标签数量按已保存、活跃且未取消的标注对象计数，包含相机标注；不代表样本数、视频帧数或预测数量。",
            ]}
          />
          {(projects.length > 0 || invalidSelection) && (
            <div className="w-60 max-w-full min-w-0">
              <FilterCombobox
                id={selectId}
                label="统计项目"
                placeholder={invalidSelection ? "不可用项目" : "选择统计项目"}
                options={projectOptions}
                value={project?.id ?? (selectedProjectId || null)}
                clearable={false}
                selectedFallbackLabel={invalidSelection ? "不可用项目" : undefined}
                onValueChange={(next) => {
                  if (next) onProjectChange(next);
                }}
                className="w-full"
              />
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={datasetSectionPath(datasetId, "projects")}
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            <Link2 aria-hidden="true" className="size-3.5" />
            管理项目关联
          </Link>
          {project && (
            <Link
              to={datasetDataManagerPath(project.id, datasetId)}
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              <ExternalLink aria-hidden="true" className="size-3.5" />在 Data Manager 查看
            </Link>
          )}
        </div>
      </div>

      {invalidSelection ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
        >
          <span>所选项目不可用，可能已取消关联或没有访问权限。请选择其他关联项目。</span>
          {projects[0] && (
            <Button size="xs" onClick={() => onProjectChange(projects[0].id)}>
              切换到「{projects[0].name}」
            </Button>
          )}
        </div>
      ) : !project ? (
        <div className="sc-empty-enter flex flex-col items-center border-t border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <BarChart3 aria-hidden="true" className="mb-2.5 size-6 text-muted-foreground" />
          <h3 className="text-sm font-medium text-foreground">暂无可统计的关联项目</h3>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">
            先将数据集关联到标注项目，即可查看各类别的标注对象数量并跳转对应任务。
          </p>
          <Link
            to={datasetSectionPath(datasetId, "projects")}
            className={cn(buttonVariants({ variant: "default", size: "sm" }), "mt-3")}
          >
            前往关联项目
          </Link>
        </div>
      ) : summary.isError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          <CopyableError
            message={summary.error instanceof Error ? summary.error.message : "标签统计加载失败"}
          />
          <Button size="xs" onClick={() => void summary.refetch()}>
            重试
          </Button>
        </div>
      ) : summary.isFetching || !summary.data ? (
        <p role="status" className={listStyles.empty}>
          正在加载标签统计…
        </p>
      ) : (
        <StatisticsResult
          key={scope}
          datasetId={datasetId}
          projectId={project.id}
          summary={summary.data}
        />
      )}
    </section>
  );
}

function StatisticsResult({
  datasetId,
  projectId,
  summary,
}: {
  datasetId: string;
  projectId: string;
  summary: DataManagerSummary;
}) {
  const labels = Object.entries(summary.annotations.by_class).sort(
    ([a, left], [b, right]) => right - left || a.localeCompare(b),
  );
  const totalAnnotations = summary.annotations.total;

  return (
    <div className="space-y-4">
      <StatStrip className="mb-0 lg:grid-cols-3">
        <StatCard label="本数据集可见任务" value={summary.scope.matched_task_total} />
        <StatCard label="已保存标注对象" value={totalAnnotations} />
        <StatCard label="标签类别数" value={labels.length} />
      </StatStrip>

      {labels.length === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center border-t border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <h3 className="text-sm font-medium text-foreground">暂无已保存的标签标注</h3>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">
            当前范围下尚未提交标注对象，可在项目 Data Manager 中进入工作台开始标注。
          </p>
          <Link
            to={datasetDataManagerPath(projectId, datasetId)}
            className={cn(buttonVariants({ variant: "outline", size: "sm" }), "mt-3")}
          >
            打开 Data Manager
          </Link>
        </div>
      ) : (
        <div
          role="region"
          aria-label="项目标签数量"
          tabIndex={0}
          className="border-t border-border"
        >
          <VirtualTableViewport
            items={labels}
            getItemKey={([name]) => name}
            columnCount={4}
            estimateSize={44}
            tableAriaLabel="项目标签数量"
            className="max-h-[min(60dvh,36rem)] overflow-x-auto"
            tableClassName={cn(listStyles.table, "min-w-[540px]")}
            header={
              <tr>
                <th scope="col">标签</th>
                <th scope="col" className="text-end">
                  标注对象数
                </th>
                <th scope="col" className="text-end">
                  占比
                </th>
                <th scope="col" className="text-end">
                  任务入口
                </th>
              </tr>
            }
            renderRow={([name, count]) => {
              const displayName = name || "（空标签）";
              const share =
                totalAnnotations > 0 ? `${((count / totalAnnotations) * 100).toFixed(1)}%` : "—";
              return (
                <tr key={name}>
                  <td className="max-w-xs break-words font-medium text-foreground">
                    {displayName}
                  </td>
                  <td className={listStyles.numericCell}>{count.toLocaleString()}</td>
                  <td className={cn(listStyles.numericCell, "text-muted-foreground")}>{share}</td>
                  <td className="whitespace-nowrap text-end">
                    <Link
                      aria-label={`查看含「${displayName}」标签的任务`}
                      className={buttonVariants({ variant: "ghost", size: "xs" })}
                      to={datasetDataManagerPath(projectId, datasetId, {
                        field: "annotation.class_name",
                        op: "eq",
                        value: name,
                      })}
                    >
                      查看任务
                      <ExternalLink aria-hidden="true" className="size-3" />
                    </Link>
                  </td>
                </tr>
              );
            }}
          />
        </div>
      )}
    </div>
  );
}
