import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";

import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOY_JOBS_QUERY_KEY,
  type PluginDeployAction,
  type PluginDeployJobOut,
  type PluginDeployJobSummaryOut,
} from "@/api/adminPluginDeployments";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/shadcn/ui/table";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";

import { formatExactTimestamp, formatRelativeTimestamp } from "./deployerBootstrap";
import {
  canDeleteDeployJob,
  deployJobInspection,
  useAcknowledgeDeployJob,
  useCachedDeployerStatus,
} from "./deployJobActions";
import { DeployJobDeleteDialog, type DeployJobDeleteTarget } from "./DeployJobDeleteDialog";

const PAGE_LIMIT = 50;

const ACTION_LABELS: Record<PluginDeployAction, string> = {
  open_inference_data_channel: "开启推理数据通道",
  close_inference_data_channel: "关闭推理数据通道",
  open_training_data_channel: "开启训练数据通道",
  close_training_data_channel: "关闭训练数据通道",
  deploy_inference_container: "部署推理容器",
  deploy_inference_uv: "部署 uv 推理服务",
  inspect_inference_source: "核验插件源码",
  deploy_inference_ssh: "部署 SSH 推理服务",
  manage_inference_ssh: "管理 SSH 推理服务",
  prepare_inference_weights: "准备模型权重",
  update_inference_plugin: "升级推理插件",
  start_inference_container: "启动推理实例",
  stop_inference_container: "停止推理实例",
  retire_inference_container: "退役推理实例",
  recover_inference_container: "恢复推理实例",
  logs_inference_container: "读取容器日志",
  build_plugin_image: "构建插件镜像",
};

const STATUS_BADGE: Record<
  PluginDeployJobSummaryOut["status"],
  { label: string; variant: "default" | "success" | "warning" | "danger" | "ai" }
> = {
  queued: { label: "排队中", variant: "ai" },
  running: { label: "执行中", variant: "ai" },
  succeeded: { label: "成功", variant: "success" },
  failed: { label: "失败", variant: "danger" },
  interrupted: { label: "中断", variant: "warning" },
};

const JOB_STATUS_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "__all__", label: "全部状态" },
  { value: "queued", label: "排队中" },
  { value: "running", label: "执行中" },
  { value: "succeeded", label: "成功" },
  { value: "failed", label: "失败" },
  { value: "interrupted", label: "中断" },
];

export interface DeployerJobsSectionProps {
  toolbarStart?: ReactNode;
  deploymentFilter: string;
  statusFilter: PluginDeployJobOut["status"] | "";
  requiresInspectionOnly: boolean;
  catalogIdFilter: string;
  availableDeployments: readonly string[];
  autoRefreshEnabled: boolean;
  onChangeFilters: (patch: {
    deployment?: string;
    status?: PluginDeployJobOut["status"] | "";
    requiresInspection?: boolean;
    catalogId?: string;
  }) => void;
  onOpenJob: (jobId: string, title: string) => void;
}

export function DeployerJobsSection(props: DeployerJobsSectionProps): ReactNode {
  const key = JSON.stringify([
    props.deploymentFilter,
    props.statusFilter,
    props.requiresInspectionOnly,
    props.catalogIdFilter,
  ]);
  return <FilteredDeployJobs key={key} {...props} />;
}

function FilteredDeployJobs({
  toolbarStart,
  deploymentFilter,
  statusFilter,
  requiresInspectionOnly,
  catalogIdFilter,
  availableDeployments,
  autoRefreshEnabled,
  onChangeFilters,
  onOpenJob,
}: DeployerJobsSectionProps): ReactNode {
  const deployerStatus = useCachedDeployerStatus();
  const acknowledge = useAcknowledgeDeployJob();
  const [cursors, setCursors] = useState<string[]>([]);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [deleteTarget, setDeleteTarget] = useState<DeployJobDeleteTarget | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);

  const params = {
    deployment: deploymentFilter || undefined,
    status: statusFilter || undefined,
    requires_inspection: requiresInspectionOnly || undefined,
    catalog_id: catalogIdFilter || undefined,
    limit: PAGE_LIMIT,
    cursor: cursors[cursors.length - 1],
    include_total: true,
  };
  const jobsQ = useQuery({
    queryKey: [...PLUGIN_DEPLOY_JOBS_QUERY_KEY, params],
    queryFn: ({ signal }) => adminPluginDeploymentsApi.listJobs(params, signal),
    refetchInterval: autoRefreshEnabled && !deleteTarget ? 10_000 : false,
  });

  const items = jobsQ.data?.items ?? [];
  const total = jobsQ.data?.total;
  const deletableOnPage = items.filter(canDeleteDeployJob);
  const selectedDeletableItems = deletableOnPage.filter((job) => selectedIds.has(job.id));
  const allPageDeletableSelected =
    deletableOnPage.length > 0 && selectedDeletableItems.length === deletableOnPage.length;

  const hasFilters = Boolean(
    deploymentFilter || statusFilter || requiresInspectionOnly || catalogIdFilter,
  );

  const toggleSelectAllOnPage = (checked: boolean) => {
    if (!checked) {
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds(new Set(deletableOnPage.map((job) => job.id)));
  };

  const toggleSelectOne = (jobId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(jobId);
      else next.delete(jobId);
      return next;
    });
  };

  const confirmPrune = () => {
    const [first, ...rest] = selectedDeletableItems;
    if (!first) return;
    setDeleteTarget({
      job_ids: [first.id, ...rest.map((job) => job.id)],
      statuses: Array.from(new Set(selectedDeletableItems.map((job) => job.status))),
    });
  };

  const deploymentOptions = useMemo<FilterComboboxOption[]>(() => {
    const set = new Set<string>(availableDeployments);
    if (deploymentFilter) set.add(deploymentFilter);
    return [
      { value: "__all__", label: "全部部署节点" },
      ...Array.from(set)
        .sort()
        .map((dep) => ({ value: dep, label: dep })),
    ];
  }, [availableDeployments, deploymentFilter]);

  const activeFilterCount =
    Number(Boolean(deploymentFilter)) +
    Number(Boolean(statusFilter)) +
    Number(requiresInspectionOnly);

  const clearAllFilters = () =>
    onChangeFilters({
      deployment: "",
      status: "",
      requiresInspection: false,
      catalogId: "",
    });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {toolbarStart ? <div className="max-w-full overflow-x-auto">{toolbarStart}</div> : <div />}

        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
          {total != null && (
            <span className="font-sans text-xs tabular-nums text-muted-foreground">
              共 {total} 条
            </span>
          )}
          <FilterPanel
            open={filterOpen}
            onOpenChange={setFilterOpen}
            trigger={<FilterTrigger count={activeFilterCount} />}
            title="筛选部署任务"
            className="w-72"
            footer={
              hasFilters ? (
                <div className="flex justify-end">
                  <Button type="button" size="sm" variant="ghost" onClick={clearAllFilters}>
                    清除筛选
                  </Button>
                </div>
              ) : undefined
            }
          >
            <div className="flex flex-col gap-3">
              <FilterCombobox
                label="部署节点"
                placeholder="全部部署节点"
                options={deploymentOptions}
                value={deploymentFilter || "__all__"}
                emptyValue="__all__"
                onValueChange={(next) =>
                  onChangeFilters({ deployment: !next || next === "__all__" ? "" : next })
                }
                className="w-full"
              />
              <FilterCombobox
                label="任务状态"
                placeholder="全部状态"
                options={JOB_STATUS_FILTER_OPTIONS}
                value={statusFilter || "__all__"}
                emptyValue="__all__"
                onValueChange={(next) =>
                  onChangeFilters({
                    status:
                      !next || next === "__all__" ? "" : (next as PluginDeployJobOut["status"]),
                  })
                }
                className="w-full"
              />
              <div className="flex items-center justify-between gap-2 pt-1">
                <label
                  htmlFor="deployer-jobs-inspection-only"
                  className="cursor-pointer text-xs font-medium text-foreground"
                >
                  仅看待核查
                </label>
                <Switch
                  id="deployer-jobs-inspection-only"
                  size="sm"
                  checked={requiresInspectionOnly}
                  onCheckedChange={(checked) =>
                    onChangeFilters({ requiresInspection: Boolean(checked) })
                  }
                />
              </div>
            </div>
          </FilterPanel>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={selectedDeletableItems.length === 0 || jobsQ.isError}
            onClick={confirmPrune}
          >
            <Icon name="trash" size={14} />
            清理已选记录
            {selectedDeletableItems.length > 0 ? ` (${selectedDeletableItems.length})` : ""}
          </Button>
        </div>
      </div>

      {hasFilters && (
        <div className="flex flex-wrap items-center gap-1.5">
          {deploymentFilter && (
            <ActiveFilterChip
              label="部署节点"
              value={deploymentFilter}
              onClick={() => setFilterOpen(true)}
              onRemove={() => onChangeFilters({ deployment: "" })}
            />
          )}
          {statusFilter && (
            <ActiveFilterChip
              label="状态"
              value={STATUS_BADGE[statusFilter].label}
              onClick={() => setFilterOpen(true)}
              onRemove={() => onChangeFilters({ status: "" })}
            />
          )}
          {requiresInspectionOnly && (
            <ActiveFilterChip
              label="核查"
              value="仅看待核查"
              onRemove={() => onChangeFilters({ requiresInspection: false })}
            />
          )}
          {catalogIdFilter && (
            <ActiveFilterChip
              label="插件"
              value={catalogIdFilter}
              onRemove={() => onChangeFilters({ catalogId: "" })}
            />
          )}
          <Button type="button" size="xs" variant="ghost" onClick={clearAllFilters}>
            清除筛选
          </Button>
        </div>
      )}

      {jobsQ.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          <span>
            {jobsQ.data ? "任务列表刷新失败（保留上次结果）：" : "任务列表加载失败："}
            {jobsQ.error instanceof Error ? jobsQ.error.message : "请检查网络或队列状态"}
          </span>
          <Button type="button" size="xs" variant="default" onClick={() => void jobsQ.refetch()}>
            重试
          </Button>
        </div>
      )}

      {jobsQ.isPending && items.length === 0 ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
        >
          <Spinner className="size-4" />
          正在加载部署任务…
        </div>
      ) : !jobsQ.data ? null : items.length === 0 && cursors.length > 0 ? (
        <p className="m-0 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
          本页已无任务记录，请返回上一页。
        </p>
      ) : items.length === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon
            name={hasFilters ? "search" : "history"}
            size={22}
            className="text-muted-foreground"
          />
          <p className="m-0 text-sm font-medium text-foreground">
            {hasFilters ? "当前筛选条件下没有匹配的部署任务" : "暂无部署任务记录"}
          </p>
          <p className="m-0 text-xs text-muted-foreground">
            {hasFilters
              ? "可清除筛选条件查看全部节点的部署、构建与运维记录。"
              : "容器部署、镜像构建、升级和宿主机运维任务会集中记录在此处。"}
          </p>
          {hasFilters && (
            <Button type="button" size="sm" variant="default" onClick={clearAllFilters}>
              清除筛选
            </Button>
          )}
        </div>
      ) : (
        <Table containerClassName={listStyles.surface}>
          <TableHeader>
            <TableRow>
              <TableHead className="w-9">
                <Checkbox
                  aria-label="全选本页可清理记录"
                  checked={allPageDeletableSelected}
                  disabled={deletableOnPage.length === 0 || jobsQ.isError}
                  onCheckedChange={(checked) => toggleSelectAllOnPage(Boolean(checked))}
                />
              </TableHead>
              <TableHead>任务与目标</TableHead>
              <TableHead>所属节点</TableHead>
              <TableHead>状态与阶段</TableHead>
              <TableHead>更新时间</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((job) => {
              const statusMeta = STATUS_BADGE[job.status];
              const inspection = deployJobInspection(job, deployerStatus);
              const canDelete = canDeleteDeployJob(job);
              const targetName =
                typeof job.request_summary?.name === "string" && job.request_summary.name
                  ? job.request_summary.name
                  : job.catalog_id || job.plugin_id || job.id.slice(0, 8);
              return (
                <TableRow key={job.id}>
                  <TableCell>
                    <Checkbox
                      aria-label={`选择任务 ${job.id.slice(0, 8)}`}
                      checked={canDelete && selectedIds.has(job.id)}
                      disabled={!canDelete || jobsQ.isError}
                      onCheckedChange={(checked) => toggleSelectOne(job.id, Boolean(checked))}
                    />
                  </TableCell>
                  <TableCell className="min-w-0 max-w-xs">
                    <div className="flex flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">
                          {ACTION_LABELS[job.action] ?? job.action}
                        </span>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          {targetName}
                        </span>
                      </div>
                      {inspection ? (
                        <span className="text-xs text-status-danger">{inspection.description}</span>
                      ) : job.error ? (
                        <span className="truncate text-xs text-status-danger" title={job.error}>
                          {job.error}
                        </span>
                      ) : (
                        <span className="font-mono text-xs text-muted-foreground">
                          {job.id.slice(0, 8)}
                          {job.catalog_id ? ` · ${job.catalog_id}` : ""}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <span className="font-mono text-xs text-foreground">{job.deployment}</span>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={statusMeta.variant} dot>
                        {statusMeta.label}
                      </Badge>
                      <span className="font-mono text-xs text-muted-foreground">{job.phase}</span>
                      {inspection && <Badge variant="danger">{inspection.label}</Badge>}
                    </div>
                  </TableCell>
                  <TableCell
                    className="whitespace-nowrap font-sans text-xs tabular-nums text-muted-foreground"
                    title={formatExactTimestamp(job.updated_at)}
                  >
                    {formatRelativeTimestamp(job.updated_at)}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      {inspection?.actionType === "acknowledge" && inspection.canAcknowledge && (
                        <Button
                          type="button"
                          size="xs"
                          variant="primary"
                          disabled={acknowledge.isPending || jobsQ.isError}
                          onClick={() => acknowledge.mutate(job.id)}
                        >
                          {acknowledge.isPending && acknowledge.variables === job.id
                            ? "提交中…"
                            : "已核实，解除锁定"}
                        </Button>
                      )}
                      {inspection?.installationUrl && (
                        <Link
                          to={inspection.installationUrl}
                          className="inline-flex h-(--sc-ctrl-h-xs) items-center rounded-md px-2 text-xs font-medium text-primary hover:underline"
                        >
                          前往实例治理
                        </Link>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          onOpenJob(
                            job.id,
                            `${ACTION_LABELS[job.action] ?? job.action} · ${job.deployment}`,
                          )
                        }
                      >
                        查看日志
                      </Button>
                      {canDelete && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          aria-label={`删除任务 ${job.id.slice(0, 8)}`}
                          disabled={jobsQ.isError}
                          onClick={() => setDeleteTarget(job)}
                        >
                          删除
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {(cursors.length > 0 || items.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-sans tabular-nums">
            第 {cursors.length + 1} 页{jobsQ.data ? ` · 本页 ${items.length} 条` : ""}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={cursors.length === 0}
              onClick={() => {
                setSelectedIds(new Set());
                setCursors(cursors.slice(0, -1));
              }}
            >
              <Icon name="chevLeft" size={14} />
              上一页
            </Button>
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={jobsQ.isError || !jobsQ.data?.has_more || !jobsQ.data.next_cursor}
              onClick={() => {
                const next = jobsQ.data?.next_cursor;
                if (!next) return;
                setSelectedIds(new Set());
                setCursors([...cursors, next]);
              }}
            >
              下一页
              <Icon name="chevRight" size={14} />
            </Button>
          </div>
        </div>
      )}

      {deleteTarget && (
        <DeployJobDeleteDialog
          target={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={() => {
            if ("id" in deleteTarget) toggleSelectOne(deleteTarget.id, false);
            else setSelectedIds(new Set());
          }}
        />
      )}
    </div>
  );
}
