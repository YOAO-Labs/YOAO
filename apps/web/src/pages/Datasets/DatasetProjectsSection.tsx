import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, FolderPlus, Link2, Snowflake, Unlink } from "lucide-react";
import { datasetsApi, type DatasetResponse, type DatasetWorkbenchProject } from "@/api/datasets";
import { projectsApi } from "@/api/projects";
import { LinkJobProgress } from "@/components/datasets/LinkJobProgress";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Modal } from "@/components/ui/Modal";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useLinkProject, useUnlinkProject } from "@/hooks/useDatasets";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { cn } from "@/lib/utils";
import { datasetDataManagerPath } from "../Projects/data-manager/datasetScope";
import { datasetTrainingPath } from "./datasetTrainingSelection";
import { datasetSectionPath } from "./datasetsUrlState";

export function DatasetProjectsSection({
  ds,
  projects,
  workbenchLoading,
  workbenchError,
  canManage,
  archived,
  onSuccess,
  onFailure,
  onRefresh,
}: {
  ds: DatasetResponse;
  projects: DatasetWorkbenchProject[];
  workbenchLoading: boolean;
  workbenchError: boolean;
  canManage: boolean;
  archived: boolean;
  onSuccess: (msg: string) => void;
  onFailure: (error: unknown) => void;
  onRefresh: () => void;
}) {
  const capture = useSessionGuard();
  const currentOwner = capture();
  const revision = useSessionRevision();
  const link = useLinkProject(ds.id);
  const unlink = useUnlinkProject();
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [unlinkProject, setUnlinkProject] = useState<DatasetWorkbenchProject | null>(null);
  const [linkJob, setLinkJob] = useState<{ jobId: string; projectId: string } | null>(null);

  const allProjects = useQuery({
    queryKey: ["dataset-link-project-options", ds.id, revision],
    queryFn: async ({ signal }) => {
      if (!currentOwner() || signal.aborted) throw new DOMException("请求已失效", "AbortError");
      const value = await projectsApi.list(undefined, { signal });
      if (!currentOwner() || signal.aborted) throw new DOMException("请求已失效", "AbortError");
      return value;
    },
    enabled: canManage,
  });

  const availableProjects = (allProjects.data ?? []).filter(
    (project) => !projects.some((linked) => linked.id === project.id),
  );
  const availableOptions: FilterComboboxOption[] = availableProjects.map((project) => ({
    value: project.id,
    label: project.name,
    description: project.display_id,
    keywords: [project.display_id],
  }));

  const handleLink = () => {
    if (!selectedProjectId || link.isPending) return;
    const id = selectedProjectId;
    link.mutate(id, {
      onSuccess: (value) => {
        if (!currentOwner()) return;
        setSelectedProjectId(null);
        if (value.async_job_id) setLinkJob({ jobId: value.async_job_id, projectId: id });
        onSuccess("项目已关联");
      },
      onError: onFailure,
    });
  };

  return (
    <section aria-label="项目关联" className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">已关联项目</h2>
          <Badge variant="outline" className="tabular-nums">
            {projects.length}
          </Badge>
        </div>
        {canManage && !workbenchError && availableProjects.length > 0 && (
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
            <div className="min-w-0 flex-1 sm:w-64 sm:flex-initial">
              <FilterCombobox
                label="选择关联项目"
                placeholder="选择要关联的项目…"
                options={availableOptions}
                value={selectedProjectId}
                emptyValue={null}
                disabled={link.isPending}
                onValueChange={(next) => setSelectedProjectId(next)}
                className="w-full"
              />
            </div>
            <Button
              size="sm"
              variant="primary"
              disabled={!selectedProjectId || link.isPending}
              onClick={handleLink}
            >
              <FolderPlus aria-hidden="true" className="size-3.5" />
              {link.isPending ? "正在关联…" : "关联到项目"}
            </Button>
          </div>
        )}
      </div>

      {allProjects.error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          <CopyableError
            message={
              allProjects.error instanceof Error ? allProjects.error.message : "可关联项目加载失败"
            }
          />
          <Button size="xs" onClick={() => void allProjects.refetch()}>
            重试
          </Button>
        </div>
      )}

      {linkJob && (
        <LinkJobProgress
          {...linkJob}
          onDone={() => {
            if (currentOwner()) {
              setLinkJob(null);
              onRefresh();
            }
          }}
        />
      )}

      {workbenchLoading ? (
        <p role="status" className={listStyles.empty}>
          正在加载关联项目…
        </p>
      ) : !workbenchError && projects.length === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center border-t border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Link2 aria-hidden="true" className="mb-2.5 size-6 text-muted-foreground" />
          <h3 className="text-sm font-medium text-foreground">未关联任何可见项目</h3>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">
            将数据集关联到项目后，可在项目中创建标注任务、查看标签分布统计，并冻结训练数据版本。
          </p>
        </div>
      ) : projects.length > 0 ? (
        <div
          role="region"
          aria-label="关联项目列表"
          tabIndex={0}
          className="border-t border-border"
        >
          <VirtualTableViewport
            items={projects}
            getItemKey={(project) => project.id}
            columnCount={6}
            estimateSize={60}
            tableAriaLabel="关联项目列表"
            className="max-h-[min(65dvh,40rem)] overflow-x-auto"
            tableClassName={cn(listStyles.table, "min-w-[760px]")}
            header={
              <tr>
                <th scope="col">项目</th>
                <th scope="col" className="text-end">
                  本数据集任务
                </th>
                <th scope="col" className="text-end">
                  有标注
                </th>
                <th scope="col" className="text-end">
                  已完成
                </th>
                <th scope="col" className="text-end">
                  待审核
                </th>
                <th scope="col" className="text-end">
                  操作
                </th>
              </tr>
            }
            renderRow={(project) => (
              <tr key={project.id}>
                <td className="min-w-0 max-w-xs">
                  <Link
                    title={project.name}
                    to={datasetDataManagerPath(project.id, ds.id)}
                    className="block truncate rounded-sm font-medium text-foreground underline-offset-4 hover:underline"
                  >
                    {project.name}
                  </Link>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    <span className="font-mono">{project.display_id}</span> · {project.type_label}
                  </p>
                </td>
                <td className={listStyles.numericCell}>{project.total_tasks.toLocaleString()}</td>
                <td className={listStyles.numericCell}>{project.labeled_tasks.toLocaleString()}</td>
                <td className={listStyles.numericCell}>
                  {project.completed_tasks.toLocaleString()}
                </td>
                <td className={listStyles.numericCell}>{project.review_tasks.toLocaleString()}</td>
                <td className="whitespace-nowrap text-end">
                  <div className="inline-flex items-center justify-end gap-1">
                    <Link
                      aria-label={`查看「${project.name}」的标签统计`}
                      to={datasetSectionPath(
                        ds.id,
                        "analytics",
                        `?stats_project=${encodeURIComponent(project.id)}`,
                      )}
                      className={buttonVariants({ variant: "ghost", size: "xs" })}
                    >
                      <BarChart3 aria-hidden="true" className="size-3" />
                      标签统计
                    </Link>
                    {!archived && project.can_manage && (
                      <Link
                        aria-label={`在「${project.name}」中为整份数据集创建训练版本`}
                        to={datasetTrainingPath(project.id, ds.id)}
                        className={buttonVariants({ variant: "ghost", size: "xs" })}
                      >
                        <Snowflake aria-hidden="true" className="size-3" />
                        创建版本
                      </Link>
                    )}
                    {canManage && project.can_manage && (
                      <Button
                        size="xs"
                        variant="ghost"
                        className="text-status-danger hover:bg-status-danger-soft hover:text-status-danger"
                        onClick={() => setUnlinkProject(project)}
                      >
                        <Unlink aria-hidden="true" className="size-3" />
                        取消关联
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            )}
          />
        </div>
      ) : null}

      {!archived && unlinkProject && (
        <UnlinkDatasetProjectModal
          key={unlinkProject.id}
          dataset={ds}
          project={unlinkProject}
          pending={unlink.isPending}
          onClose={() => setUnlinkProject(null)}
          onConfirm={() =>
            unlink.mutate(
              {
                datasetId: ds.id,
                projectId: unlinkProject.id,
                idempotencyKey: crypto.randomUUID(),
              },
              {
                onSuccess: (value) => {
                  if (!currentOwner()) return;
                  setUnlinkProject(null);
                  onSuccess(
                    `已取消关联 · 清理 ${value.deleted_tasks} 个任务、${value.deleted_annotations} 个标注`,
                  );
                },
                onError: onFailure,
              },
            )
          }
        />
      )}
    </section>
  );
}

function UnlinkDatasetProjectModal({
  dataset,
  project,
  pending,
  onClose,
  onConfirm,
}: {
  dataset: DatasetResponse;
  project: DatasetWorkbenchProject;
  pending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const inputId = useId();
  const revision = useSessionRevision();
  const capture = useSessionGuard();
  const current = capture();
  const [name, setName] = useState("");
  const preview = useQuery({
    queryKey: ["dataset-unlink-preview", dataset.id, project.id, revision],
    queryFn: async ({ signal }) => {
      if (!current() || signal.aborted) throw new DOMException("请求已失效", "AbortError");
      const value = await datasetsApi.previewUnlink(dataset.id, project.id, { signal });
      if (!current() || signal.aborted) throw new DOMException("请求已失效", "AbortError");
      return value;
    },
    retry: false,
  });
  const dangerous = (preview.data?.will_delete_tasks ?? 0) > 0;
  return (
    <Modal
      open
      onClose={onClose}
      title="确认取消项目关联"
      footer={
        <div className="flex justify-end gap-2">
          <Button size="sm" disabled={pending} onClick={onClose}>
            取消
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={
              !preview.isSuccess ||
              preview.isFetching ||
              pending ||
              (dangerous && name.trim() !== dataset.name)
            }
            onClick={() => {
              if (current()) onConfirm();
            }}
          >
            {pending ? "正在处理…" : "确认删除并取消关联"}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-sm">
        <p>
          取消数据集「{dataset.name}」与项目「{project.name}」的关联。
        </p>
        {preview.isLoading && (
          <p role="status" className="text-xs text-muted-foreground">
            正在统计影响范围…
          </p>
        )}
        {preview.error && (
          <div className="space-y-2">
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
            >
              <CopyableError
                message={
                  preview.error instanceof Error ? preview.error.message : "统计影响范围失败"
                }
              />
              <Button size="xs" onClick={() => void preview.refetch()}>
                重试
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">影响范围未确认，暂不能取消关联。</p>
          </div>
        )}
        {preview.data && (
          <p className="border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs leading-relaxed text-status-danger tabular-nums">
            将删除 {preview.data.will_delete_tasks} 个任务、{preview.data.will_delete_annotations}{" "}
            条标注，并清理 {preview.data.will_delete_batches} 个空批次。此操作不可恢复。
          </p>
        )}
        {dangerous && (
          <div className="space-y-1.5">
            <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground">
              请输入数据集名称「{dataset.name}」以确认删除
            </label>
            <input
              id={inputId}
              className="h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        )}
      </div>
    </Modal>
  );
}
