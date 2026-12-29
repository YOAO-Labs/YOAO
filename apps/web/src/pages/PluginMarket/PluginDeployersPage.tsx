import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOY_JOBS_QUERY_KEY,
  PLUGIN_DEPLOYER_NODES_QUERY_KEY,
  PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
  type PluginDeployJobOut,
} from "@/api/adminPluginDeployments";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { Page, PageHeader } from "@/components/layout/Page";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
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
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { Modal } from "@/components/ui/Modal";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { useInfraReturnAction } from "@/lib/infraReturnFlow";

import {
  buildNodeBootstrapCommand,
  formatExactTimestamp,
  formatRelativeTimestamp,
  invalidBootstrapMessage,
} from "./deployerBootstrap";
import {
  describeDeployerNodeIssue,
  formatDeployerInProgressCount,
  mergeDeployerNodes,
  type MergedDeployerNode,
} from "./deployerDomain";
import { inferenceInstallationUrl } from "./deployJobActions";
import { DeployerJobsSection } from "./DeployerJobsSection";
import { DeployerNodeDetailModal } from "./DeployerNodeDetailModal";
import { DeployerNodePairModal, type DeployerPairModalMode } from "./DeployerNodePairModal";
import { PluginDeployJobProgressModal } from "./PluginDeployJobViews";
import { usePluginMarketActor } from "./pluginMarketTypes";

type NodeStatusFilter = "all" | "online" | "attention" | "offline" | "revoked";

const NODE_STATUS_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部状态" },
  { value: "online", label: "在线" },
  { value: "attention", label: "异常 / 待核查" },
  { value: "offline", label: "离线 / 等待接入" },
  { value: "revoked", label: "已吊销" },
];

const NODE_STATUS_FILTER_LABELS: Record<Exclude<NodeStatusFilter, "all">, string> = {
  online: "在线",
  attention: "异常 / 待核查",
  offline: "离线 / 等待接入",
  revoked: "已吊销",
};

function statusBadgeForNode(node: MergedDeployerNode): {
  label: string;
  variant: "success" | "warning" | "danger" | "default";
} {
  if (node.credentialState === "revoked") {
    return { label: "凭据已吊销", variant: "danger" };
  }
  if (node.hasIdentityConflict) {
    return { label: "身份冲突", variant: "danger" };
  }
  if (node.requiresInspection) {
    return {
      label: node.connectivity === "online" ? "在线 · 待核查" : "离线 · 待核查",
      variant: "danger",
    };
  }
  if (node.connectivity === "online") {
    if (!node.hasRuntimeEnvironment) {
      return { label: "缺少运行环境", variant: "warning" };
    }
    return { label: node.activeJobId ? "在线 · 有任务" : "在线可用", variant: "success" };
  }
  if (node.connectivity === "waiting_for_first_heartbeat") {
    return { label: "等待接入", variant: "default" };
  }
  return { label: "离线", variant: "warning" };
}

function PluginDeployersContent(): ReactNode {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const returnFlowAction = useInfraReturnAction();

  const rawTab = searchParams.get("tab");
  const activeTab: "nodes" | "jobs" = rawTab === "jobs" ? "jobs" : "nodes";
  const prevTabRef = useRef(activeTab);

  useEffect(() => {
    const prevTitle = document.title;
    document.title = "部署器 · 插件市场";
    return () => {
      document.title = prevTitle;
    };
  }, []);

  useEffect(() => {
    if (prevTabRef.current === activeTab) return;
    prevTabRef.current = activeTab;
    headingRef.current?.focus();
  }, [activeTab]);
  const urlNodeDep = searchParams.get("node")?.trim() ?? "";
  const urlNodeId = searchParams.get("node_id");
  const urlRunnerId = searchParams.get("runner_id");
  const urlAction = searchParams.get("action")?.trim() ?? "";
  const urlJobId = searchParams.get("job")?.trim() ?? "";
  const urlDeploymentFilter = searchParams.get("deployment")?.trim() ?? "";
  const urlStatusFilter = (searchParams.get("status")?.trim() ?? "") as
    | PluginDeployJobOut["status"]
    | "";
  const urlRequiresInspection = searchParams.get("requires_inspection") === "true";
  const urlCatalogId = searchParams.get("catalog_id")?.trim() ?? "";

  const [autoRefresh, setAutoRefresh] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [nodeStatusFilter, setNodeStatusFilter] = useState<NodeStatusFilter>("all");
  const [showRevoked, setShowRevoked] = useState(false);
  const [nodeFilterOpen, setNodeFilterOpen] = useState(false);

  const [pairMode, setPairModalMode] = useState<DeployerPairModalMode | null>(null);
  const pairModalMode: DeployerPairModalMode | null =
    pairMode ?? (urlAction === "pair" ? { kind: "create" } : null);
  const [detailAutoCheckKey, setDetailAutoCheckKey] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<MergedDeployerNode | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [openJobTitle, setOpenJobTitle] = useState<string | undefined>(undefined);
  const [politeNotice, setPoliteNotice] = useState("");

  const patchParams = useCallback(
    (updates: Record<string, string | null>, options?: { replace?: boolean }) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [key, val] of Object.entries(updates)) {
            if (val === null || val === "") next.delete(key);
            else next.set(key, val);
          }
          return next;
        },
        { replace: options?.replace ?? false },
      );
    },
    [setSearchParams],
  );

  const statusQ = useQuery({
    queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
    queryFn: ({ signal }) => adminPluginDeploymentsApi.getStatus({ signal }),
    placeholderData: (prev) => prev,
    refetchInterval: autoRefresh && !revokeTarget ? 10_000 : false,
  });

  const nodesLedgerQ = useQuery({
    queryKey: PLUGIN_DEPLOYER_NODES_QUERY_KEY,
    queryFn: ({ signal }) => adminPluginDeploymentsApi.listNodes(signal),
    placeholderData: (prev) => prev,
    refetchInterval: autoRefresh && !revokeTarget ? 15_000 : false,
  });

  const refreshAll = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: PLUGIN_DEPLOYER_NODES_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: PLUGIN_DEPLOY_JOBS_QUERY_KEY });
  }, [queryClient]);

  const mergedNodes = useMemo(
    () =>
      mergeDeployerNodes(statusQ.data, nodesLedgerQ.data, {
        ledgerFailed: nodesLedgerQ.isError && !nodesLedgerQ.data,
      }),
    [statusQ.data, nodesLedgerQ.data, nodesLedgerQ.isError],
  );

  const visibleNodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return mergedNodes.filter((node) => {
      if (node.credentialState === "revoked" && !showRevoked && nodeStatusFilter !== "revoked") {
        return false;
      }
      if (nodeStatusFilter === "online" && node.connectivity !== "online") return false;
      if (
        nodeStatusFilter === "attention" &&
        !node.requiresInspection &&
        !node.hasIdentityConflict &&
        !(node.connectivity === "online" && !node.hasRuntimeEnvironment)
      ) {
        return false;
      }
      if (
        nodeStatusFilter === "offline" &&
        node.connectivity !== "offline" &&
        node.connectivity !== "waiting_for_first_heartbeat"
      ) {
        return false;
      }
      if (nodeStatusFilter === "revoked" && node.credentialState !== "revoked") return false;
      if (q) {
        const hay =
          `${node.deployment} ${node.hostname ?? ""} ${node.endpointHost ?? ""} ${node.nodeId ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [mergedNodes, searchQuery, nodeStatusFilter, showRevoked]);

  const activeNonRevokedNodes = useMemo(
    () => mergedNodes.filter((n) => n.credentialState !== "revoked"),
    [mergedNodes],
  );
  const onlineCount = useMemo(
    () => activeNonRevokedNodes.filter((n) => n.connectivity === "online").length,
    [activeNonRevokedNodes],
  );
  const inspectionCount = useMemo(
    () =>
      typeof statusQ.data?.requires_inspection_jobs_count === "number"
        ? statusQ.data.requires_inspection_jobs_count
        : activeNonRevokedNodes.filter((n) => n.requiresInspection).length,
    [statusQ.data?.requires_inspection_jobs_count, activeNonRevokedNodes],
  );
  const availableReportedGpuCount = useMemo(
    () =>
      activeNonRevokedNodes
        .filter((n) => n.connectivity === "online" && Boolean(n.heartbeat?.available))
        .reduce((sum, n) => sum + (n.gpuCount ?? 0), 0),
    [activeNonRevokedNodes],
  );
  const inProgressJobsCount = formatDeployerInProgressCount(statusQ.data);

  const credentialsReady = nodesLedgerQ.isSuccess && statusQ.isSuccess;
  const selectedDetailNode = useMemo(() => {
    if (!urlNodeDep) return null;
    const matches = mergedNodes.filter((node) => {
      if (node.deployment !== urlNodeDep) return false;
      if (urlNodeId) return node.nodeId === urlNodeId;
      if (urlRunnerId) return node.heartbeat?.runner_id === urlRunnerId;
      return !node.hasIdentityConflict && !nodesLedgerQ.isPending && !statusQ.isPending;
    });
    return matches.length === 1 ? matches[0] : null;
  }, [mergedNodes, urlNodeDep, urlNodeId, urlRunnerId, nodesLedgerQ.isPending, statusQ.isPending]);
  const canRevoke =
    credentialsReady &&
    revokeTarget !== null &&
    mergedNodes.some((node) => node.key === revokeTarget.key && node.canRevokeCredential);

  const availableDeploymentNames = useMemo(
    () => Array.from(new Set(mergedNodes.map((n) => n.deployment))),
    [mergedNodes],
  );

  const handleCloseDetail = () => {
    setDetailAutoCheckKey(null);
    patchParams({ node: null, node_id: null, runner_id: null }, { replace: true });
  };

  const handleOpenDetail = (node: MergedDeployerNode, autoCheck = false) => {
    setPairModalMode(null);
    setDetailAutoCheckKey(autoCheck ? node.key : null);
    patchParams(
      {
        tab: "nodes",
        action: null,
        node: node.deployment,
        node_id: node.nodeId,
        runner_id: node.nodeId ? null : (node.heartbeat?.runner_id ?? null),
      },
      { replace: urlAction === "pair" },
    );
  };

  const handleClosePairModal = () => {
    setPairModalMode(null);
    if (urlAction === "pair") {
      patchParams({ action: null }, { replace: true });
    }
  };

  const handleCopyBootstrapCmd = async (node: MergedDeployerNode) => {
    const cmd = buildNodeBootstrapCommand(node, "script");
    if (!cmd) {
      pushToast({ msg: invalidBootstrapMessage, kind: "error" });
      return;
    }
    try {
      await navigator.clipboard.writeText(cmd);
      pushToast({
        msg: `已复制 ${node.deployment} 的宿主机接入命令（未重新发证）。`,
        kind: "success",
      });
    } catch {
      handleOpenDetail(node);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget?.record || !canRevoke || revoking) return;
    setRevoking(true);
    try {
      await adminPluginDeploymentsApi.revokeNode(revokeTarget.record.node_id);
      pushToast({
        msg: `已吊销部署器 ${revokeTarget.deployment} 的独立凭据。`,
        kind: "success",
      });
      setPoliteNotice(`已吊销部署器 ${revokeTarget.deployment} 的独立凭据。`);
      setRevokeTarget(null);
      refreshAll();
    } catch (err) {
      const ledger = await nodesLedgerQ.refetch();
      const revoked =
        ledger.isSuccess &&
        ledger.data.some((row) => row.node_id === revokeTarget.nodeId && row.status === "revoked");
      setRevokeTarget(null);
      pushToast({
        msg: revoked
          ? `台账已确认 ${revokeTarget.deployment} 的独立凭据已吊销。`
          : `${err instanceof Error ? err.message : "未收到吊销结果"}。请核对 ${revokeTarget.deployment} 的台账状态。`,
        kind: revoked ? "success" : "error",
      });
    } finally {
      setRevoking(false);
    }
  };

  const handleViewNodeJobs = (deployment: string, onlyInspection = false) => {
    setDetailAutoCheckKey(null);
    patchParams({
      tab: "jobs",
      node: null,
      node_id: null,
      runner_id: null,
      deployment,
      requires_inspection: onlyInspection ? "true" : null,
    });
  };

  const hasNodeFilter = searchQuery.trim().length > 0 || nodeStatusFilter !== "all" || showRevoked;
  const nodePanelFilterCount = Number(nodeStatusFilter !== "all") + Number(showRevoked);
  const showSummaryStrip = mergedNodes.length > 0 || inspectionCount > 0 || inProgressJobsCount > 0;

  const clearNodeFilters = () => {
    setSearchQuery("");
    setNodeStatusFilter("all");
    setShowRevoked(false);
  };

  const viewSwitcher = (
    <SegmentedControl
      aria-label="部署器管理视角"
      value={activeTab}
      onValueChange={(next) => {
        if (next === "nodes" || next === "jobs") {
          patchParams({ tab: next === "nodes" ? null : "jobs" });
        }
      }}
    >
      <SegmentedControlItem value="nodes">部署节点</SegmentedControlItem>
      <SegmentedControlItem value="jobs">部署任务</SegmentedControlItem>
    </SegmentedControl>
  );

  return (
    <Page>
      <div role="status" aria-live="polite" className="sr-only">
        {politeNotice}
      </div>

      <PageHeader
        title="部署器"
        headingRef={headingRef}
        hints={[
          {
            kind: "help",
            label: "查看部署器说明",
            content: "管理宿主机容器插件 Runner、独立凭据、连通性自检与全局部署任务。",
          },
        ]}
        actions={
          <>
            {returnFlowAction && (
              <Button type="button" size="sm" variant="default" onClick={returnFlowAction.onReturn}>
                <Icon name="arrowLeft" size={14} />
                {returnFlowAction.label}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={!autoRefresh}
              className="toggle-on:bg-selected toggle-on:text-foreground"
              onClick={() => {
                setAutoRefresh((prev) => {
                  const next = !prev;
                  setPoliteNotice(next ? "已恢复自动刷新" : "已暂停自动刷新");
                  return next;
                });
              }}
            >
              <Icon name={autoRefresh ? "pause" : "play"} size={14} />
              {autoRefresh ? "暂停自动刷新" : "恢复自动刷新"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={statusQ.isFetching || nodesLedgerQ.isFetching}
              onClick={refreshAll}
            >
              <Icon name="refresh" size={14} />
              刷新状态
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={() => setPairModalMode({ kind: "create" })}
            >
              <Icon name="plus" size={14} />
              配对部署器
            </Button>
          </>
        }
      />

      {showSummaryStrip && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3 text-xs">
          <dl className="m-0 flex flex-wrap items-center gap-x-6 gap-y-1.5">
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">在线部署器（不含已吊销）</dt>
              <dd className="m-0 font-sans font-medium tabular-nums text-foreground">
                {onlineCount} / {activeNonRevokedNodes.length}
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">待核查阻塞</dt>
              <dd
                className={`m-0 font-sans font-medium tabular-nums ${
                  inspectionCount > 0 ? "text-status-danger" : "text-foreground"
                }`}
              >
                {inspectionCount}
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">可用节点上报 GPU</dt>
              <dd className="m-0 font-sans font-medium tabular-nums text-foreground">
                {availableReportedGpuCount} 张
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">全局进行中任务</dt>
              <dd className="m-0 font-sans font-medium tabular-nums text-foreground">
                {inProgressJobsCount}
              </dd>
            </div>
          </dl>
          <Link
            to="/admin/health?tab=performance"
            className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
          >
            <span>性能监控</span>
            <Icon name="externalLink" size={12} />
          </Link>
        </div>
      )}

      {(statusQ.isError || nodesLedgerQ.isError) && (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          <span>
            {statusQ.isError && nodesLedgerQ.isError
              ? "部署器状态与节点台账刷新失败，当前保留上次结果。"
              : statusQ.isError
                ? "部署器心跳状态刷新失败，当前保留上次结果。"
                : "节点台账加载失败，暂无法确认未配对节点的凭据归属。"}
          </span>
          <Button type="button" size="xs" variant="default" onClick={refreshAll}>
            重试
          </Button>
        </div>
      )}

      {statusQ.data?.reason &&
        statusQ.data.requires_inspection &&
        (statusQ.data.nodes?.length ?? 0) === 0 && (
          <div
            role="alert"
            className="mb-4 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
          >
            {statusQ.data.reason}
          </div>
        )}

      {activeTab === "nodes" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="max-w-full overflow-x-auto">{viewSwitcher}</div>

            <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
              <SearchInput
                ariaLabel="搜索部署器节点"
                placeholder="搜索标识、主机名或 IP"
                value={searchQuery}
                onChange={setSearchQuery}
                width={240}
              />
              <FilterPanel
                open={nodeFilterOpen}
                onOpenChange={setNodeFilterOpen}
                trigger={<FilterTrigger count={nodePanelFilterCount} />}
                title="筛选部署器节点"
                className="w-72"
                footer={
                  hasNodeFilter ? (
                    <div className="flex justify-end">
                      <Button type="button" size="sm" variant="ghost" onClick={clearNodeFilters}>
                        清除筛选
                      </Button>
                    </div>
                  ) : undefined
                }
              >
                <div className="flex flex-col gap-3">
                  <FilterCombobox
                    label="节点状态"
                    placeholder="全部状态"
                    options={NODE_STATUS_FILTER_OPTIONS}
                    value={nodeStatusFilter}
                    emptyValue="all"
                    onValueChange={(next) =>
                      setNodeStatusFilter((next ?? "all") as NodeStatusFilter)
                    }
                    className="w-full"
                  />
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <label
                      htmlFor="deployers-show-revoked"
                      className="cursor-pointer text-xs font-medium text-foreground"
                    >
                      显示已吊销记录
                    </label>
                    <Switch
                      id="deployers-show-revoked"
                      size="sm"
                      checked={showRevoked}
                      onCheckedChange={setShowRevoked}
                    />
                  </div>
                </div>
              </FilterPanel>
              {mergedNodes.length > 0 && (
                <span className="font-sans text-xs tabular-nums text-muted-foreground">
                  显示 {visibleNodes.length} 个节点
                </span>
              )}
            </div>
          </div>

          {hasNodeFilter && (
            <div className="flex flex-wrap items-center gap-1.5">
              {nodeStatusFilter !== "all" && (
                <ActiveFilterChip
                  label="状态"
                  value={NODE_STATUS_FILTER_LABELS[nodeStatusFilter]}
                  onClick={() => setNodeFilterOpen(true)}
                  onRemove={() => setNodeStatusFilter("all")}
                />
              )}
              {showRevoked && (
                <ActiveFilterChip
                  label="历史"
                  value="包含已吊销"
                  onRemove={() => setShowRevoked(false)}
                />
              )}
              {searchQuery.trim() && (
                <ActiveFilterChip
                  label="关键词"
                  value={searchQuery.trim()}
                  onRemove={() => setSearchQuery("")}
                />
              )}
              <Button type="button" size="xs" variant="ghost" onClick={clearNodeFilters}>
                清除筛选
              </Button>
            </div>
          )}

          {urlNodeDep && !selectedDetailNode && !statusQ.isPending && !nodesLedgerQ.isPending && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground"
            >
              <span>
                无法唯一确定部署器 <span className="font-mono">{urlNodeDep}</span>
                ，请在列表中核对节点身份。
              </span>
              <Button type="button" size="xs" variant="default" onClick={handleCloseDetail}>
                返回列表
              </Button>
            </div>
          )}

          {statusQ.isPending && nodesLedgerQ.isPending && mergedNodes.length === 0 ? (
            <div
              role="status"
              className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
            >
              <Spinner className="size-4" />
              正在加载部署器状态…
            </div>
          ) : visibleNodes.length === 0 ? (
            <div className="sc-empty-enter flex flex-col items-center gap-2.5 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
              <Icon
                name={mergedNodes.length === 0 ? "cpu" : "search"}
                size={22}
                className="text-muted-foreground"
              />
              <p className="m-0 text-sm font-medium text-foreground">
                {mergedNodes.length === 0
                  ? "尚未接入容器插件部署器"
                  : "当前筛选条件下没有匹配的部署器"}
              </p>
              <p className="m-0 max-w-md text-xs text-muted-foreground">
                {mergedNodes.length === 0
                  ? "在宿主机运行 plugin-deployer-runner 后，即可通过平台安全部署推理容器、uv 服务与构建镜像。"
                  : "调整筛选条件或开启「显示已吊销记录」查看历史台账。"}
              </p>
              {mergedNodes.length === 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => setPairModalMode({ kind: "create" })}
                >
                  <Icon name="plus" size={14} />
                  配对部署器
                </Button>
              ) : (
                <Button type="button" size="sm" variant="default" onClick={clearNodeFilters}>
                  清除筛选
                </Button>
              )}
            </div>
          ) : (
            <Table containerClassName={listStyles.surface}>
              <TableHeader>
                <TableRow>
                  <TableHead>节点</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>能力与资源</TableHead>
                  <TableHead>纳管与心跳</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleNodes.map((node) => {
                  const statusBadge = statusBadgeForNode(node);
                  const issue = describeDeployerNodeIssue(node, "any_online");
                  return (
                    <TableRow key={node.key}>
                      <TableCell className="min-w-0">
                        <div className="flex flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              className="font-mono text-sm font-medium text-foreground hover:underline"
                              onClick={() => handleOpenDetail(node)}
                            >
                              {node.deployment}
                            </button>
                            {node.transport && (
                              <Badge variant="outline">
                                {node.transport === "http" ? "HTTP" : "本机"}
                              </Badge>
                            )}
                            {node.credentialState === "unpaired" && (
                              <Badge variant="outline">未配对</Badge>
                            )}
                          </div>
                          <span
                            className={`truncate text-xs text-muted-foreground ${
                              node.endpointHost || node.hostname || node.nodeId
                                ? "font-mono"
                                : "font-sans"
                            }`}
                          >
                            {node.endpointHost ||
                              node.hostname ||
                              (!node.hasIdentityConflict && node.nodeId) ||
                              "未上报地址"}
                          </span>
                          {node.hasIdentityConflict && (
                            <span className="break-all font-mono text-xs text-status-caution">
                              {node.nodeId ?? node.heartbeat?.runner_id}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="max-w-xs">
                        <div className="flex flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={statusBadge.variant} dot>
                              {statusBadge.label}
                            </Badge>
                          </div>
                          {issue && <span className="text-xs text-muted-foreground">{issue}</span>}
                        </div>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {node.heartbeat ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="text-foreground">
                              {[
                                node.heartbeat.execution_modes?.includes("container")
                                  ? "容器"
                                  : null,
                                node.heartbeat.execution_modes?.includes("uv_venv") ? "uv" : null,
                                node.heartbeat.build_enabled ? "构建" : null,
                              ]
                                .filter(Boolean)
                                .join(" · ") || "无运行环境"}
                            </span>
                            <span className="font-sans tabular-nums text-muted-foreground">
                              GPU {node.gpuCount ?? 0} · 端口 {node.freePortCount ?? 0}/
                              {node.allowedPortCount ?? 0}
                            </span>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">暂无心跳观测</span>
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-sans text-xs tabular-nums">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-foreground">
                            实例{" "}
                            {node.ownedInstallationsCount === null
                              ? "未知"
                              : `${node.ownedInstallationsCount} 个`}
                          </span>
                          <span
                            className="text-muted-foreground"
                            title={formatExactTimestamp(node.lastSeenAt)}
                          >
                            {formatRelativeTimestamp(node.lastSeenAt)}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          {node.requiresInspection ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="primary"
                              onClick={() => handleViewNodeJobs(node.deployment, true)}
                            >
                              <Icon name="shieldAlert" size={12} />
                              处理待核查
                            </Button>
                          ) : node.connectivity === "online" ? (
                            <>
                              {node.canRunCheck && !node.hasIdentityConflict && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  onClick={() => handleOpenDetail(node, true)}
                                >
                                  <Icon name="shieldCheck" size={12} />
                                  运行自检
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => handleOpenDetail(node)}
                              >
                                详情
                              </Button>
                            </>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() => handleOpenDetail(node)}
                            >
                              {node.connectivity === "waiting_for_first_heartbeat"
                                ? "查看接入"
                                : "检查连接"}
                            </Button>
                          )}

                          <DropdownMenu>
                            <DropdownMenuTrigger
                              aria-label={`更多操作 ${node.deployment}`}
                              className="inline-flex size-6 items-center justify-center rounded-md border border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              <Icon name="more" size={14} />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onSelect={() => handleOpenDetail(node)}>
                                查看详情
                              </DropdownMenuItem>
                              {node.canRunCheck && !node.hasIdentityConflict && (
                                <DropdownMenuItem onSelect={() => handleOpenDetail(node, true)}>
                                  运行自检
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuItem onSelect={() => void handleCopyBootstrapCmd(node)}>
                                复制接入命令
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onSelect={() => handleViewNodeJobs(node.deployment)}
                              >
                                查看该节点任务
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onSelect={() => navigate("/admin/health?tab=performance")}
                              >
                                查看性能监控
                              </DropdownMenuItem>
                              {credentialsReady &&
                                (node.canRotateCredential || node.canRevokeCredential) && (
                                  <DropdownMenuSeparator />
                                )}
                              {credentialsReady && node.canRotateCredential && (
                                <DropdownMenuItem
                                  onSelect={() =>
                                    setPairModalMode({ kind: "rotate", target: node })
                                  }
                                >
                                  轮换凭据
                                </DropdownMenuItem>
                              )}
                              {credentialsReady && node.canRevokeCredential && (
                                <DropdownMenuItem
                                  className="text-status-danger focus:text-status-danger"
                                  onSelect={() => setRevokeTarget(node)}
                                >
                                  吊销凭据
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>
      ) : (
        <DeployerJobsSection
          toolbarStart={viewSwitcher}
          deploymentFilter={urlDeploymentFilter}
          statusFilter={urlStatusFilter}
          requiresInspectionOnly={urlRequiresInspection}
          catalogIdFilter={urlCatalogId}
          availableDeployments={availableDeploymentNames}
          autoRefreshEnabled={autoRefresh}
          onChangeFilters={(patch) => {
            const updates: Record<string, string | null> = {};
            if (patch.deployment !== undefined) updates.deployment = patch.deployment || null;
            if (patch.status !== undefined) updates.status = patch.status || null;
            if (patch.requiresInspection !== undefined) {
              updates.requires_inspection = patch.requiresInspection ? "true" : null;
            }
            if (patch.catalogId !== undefined) updates.catalog_id = patch.catalogId || null;
            patchParams(updates);
          }}
          onOpenJob={(jobId, title) => {
            setOpenJobTitle(title);
            patchParams({ job: jobId });
          }}
        />
      )}

      {selectedDetailNode && !pairModalMode && (
        <DeployerNodeDetailModal
          key={selectedDetailNode.key}
          node={selectedDetailNode}
          credentialsReady={credentialsReady}
          autoRunCheck={detailAutoCheckKey === selectedDetailNode.key}
          onClose={handleCloseDetail}
          onRotate={(target) => setPairModalMode({ kind: "rotate", target })}
          onRevoke={setRevokeTarget}
          onViewNodeJobs={handleViewNodeJobs}
        />
      )}

      {pairModalMode && (
        <DeployerNodePairModal
          key={pairModalMode.kind === "rotate" ? pairModalMode.target.key : "create"}
          mode={pairModalMode}
          existingNodes={mergedNodes}
          credentialsReady={credentialsReady}
          onClose={handleClosePairModal}
          onRefresh={refreshAll}
          onRefreshLedger={async () => {
            await nodesLedgerQ.refetch();
          }}
          onOpenDetail={handleOpenDetail}
          onSwitchToRotate={(target) => setPairModalMode({ kind: "rotate", target })}
          returnFlowAction={returnFlowAction}
        />
      )}

      <Modal
        open={Boolean(revokeTarget)}
        onClose={() => {
          if (!revoking) setRevokeTarget(null);
        }}
        title={`吊销部署器凭据 · ${revokeTarget?.deployment ?? ""}`}
        width={500}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={revoking}
              onClick={() => setRevokeTarget(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="danger"
              disabled={revoking || !canRevoke}
              onClick={() => void handleConfirmRevoke()}
            >
              {revoking ? "吊销中…" : "吊销凭据"}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3 text-sm">
          <p className="m-0 text-muted-foreground">
            吊销后，部署器{" "}
            <span className="font-mono text-foreground">{revokeTarget?.deployment}</span>{" "}
            的独立凭据将立即失效，无法再通过 HTTP 上报心跳或领取新任务。
          </p>
          <ul className="m-0 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            <li>
              受影响纳管实例数：
              <strong className="font-sans tabular-nums text-foreground">
                {revokeTarget?.ownedInstallationsCount === null ||
                revokeTarget?.ownedInstallationsCount === undefined
                  ? "未知（暂无心跳观测）"
                  : `${revokeTarget.ownedInstallationsCount} 个`}
              </strong>
            </li>
            <li>吊销不会删除目标宿主机上正在运行的容器，也不会自动停止宿主机进程。</li>
            <li>若该节点采用本地文件队列模式运行，仍需直接在宿主机停止 Runner 进程。</li>
            <li>此操作不可撤销；如需重新接入请为该节点执行「轮换凭据」。</li>
          </ul>
          {revokeTarget && !canRevoke && !revoking && (
            <p role="alert" className="m-0 text-xs text-status-danger">
              无法确认节点身份或凭据已失效，请返回列表核对。
            </p>
          )}
        </div>
      </Modal>

      <PluginDeployJobProgressModal
        open={Boolean(urlJobId)}
        jobId={urlJobId || null}
        title={openJobTitle}
        onClose={() => {
          setOpenJobTitle(undefined);
          patchParams({ job: null }, { replace: true });
        }}
        onJobCompleted={() => refreshAll()}
        onOpenInstallationDetail={(id) => navigate(inferenceInstallationUrl(id))}
      />
    </Page>
  );
}

export function PluginDeployersPage(): ReactNode {
  const actor = usePluginMarketActor();
  if (actor.role !== "super_admin") {
    return <Navigate to="/plugins" replace />;
  }
  return <PluginDeployersContent />;
}
