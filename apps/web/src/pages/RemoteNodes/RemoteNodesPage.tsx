import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  ADMIN_REMOTE_NODES_QUERY_KEY_PREFIX,
  adminRemoteNodesApi,
  adminRemoteNodesListQueryKey,
  type RemoteComputeNodeOut,
  type UnpairRemoteComputeNodeOut,
} from "@/api/adminRemoteNodes";
import { ApiError } from "@/api/client";
import { DesktopRemoteComputeSection } from "@/components/desktop/DesktopRemoteComputeSection";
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
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { Modal } from "@/components/ui/Modal";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { useInfraReturnAction } from "@/lib/infraReturnFlow";
import {
  formatExactTimestamp,
  formatRelativeTimestamp,
} from "@/pages/PluginMarket/deployerBootstrap";

import {
  REMOTE_NODE_STATUS_META,
  RemoteNodeDetailModal,
  remoteNodeNeedsCleanup,
} from "./RemoteNodeDetailModal";
import { RemoteNodePairModal, type RemoteNodePairModalMode } from "./RemoteNodePairModal";

type StatusFilter =
  | "all"
  | "paired"
  | "pending_pair"
  | "fingerprint_mismatch"
  | "cleanup"
  | "unpaired";

const REMOTE_STATUS_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部状态" },
  { value: "paired", label: "已配对" },
  { value: "pending_pair", label: "待确认配对" },
  { value: "fingerprint_mismatch", label: "指纹变化" },
  { value: "cleanup", label: "待远端清理" },
  { value: "unpaired", label: "已解绑" },
];

const REMOTE_STATUS_FILTER_LABELS: Record<Exclude<StatusFilter, "all">, string> = {
  paired: "已配对",
  pending_pair: "待确认配对",
  fingerprint_mismatch: "指纹变化",
  cleanup: "待远端清理",
  unpaired: "已解绑",
};

type UnpairReceipt = UnpairRemoteComputeNodeOut & {
  manualCleanup?: "submitting" | "confirmed" | "unknown";
};

export function RemoteNodesPage(): ReactNode {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const returnFlowAction = useInfraReturnAction();

  useEffect(() => {
    const prevTitle = document.title;
    document.title = "远端节点 · 智能与模型";
    return () => {
      document.title = prevTitle;
    };
  }, []);

  const urlNodeId = searchParams.get("node")?.trim() ?? "";
  const urlAction = searchParams.get("action")?.trim() ?? "";
  const urlRePairId = searchParams.get("rePair")?.trim() ?? "";

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [includeUnpaired, setIncludeUnpaired] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [pairModalMode, setPairModalMode] = useState<RemoteNodePairModalMode | null>(null);
  const [unpairTarget, setUnpairTarget] = useState<RemoteComputeNodeOut | null>(null);
  const [unpairing, setUnpairing] = useState(false);
  const [unpairReceipt, setUnpairReceipt] = useState<UnpairReceipt | null>(null);
  const markingReceiptCleaned = unpairReceipt?.manualCleanup === "submitting";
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

  const effectiveIncludeUnpaired = includeUnpaired || statusFilter === "unpaired";

  const nodesQ = useQuery({
    queryKey: adminRemoteNodesListQueryKey(effectiveIncludeUnpaired),
    queryFn: ({ signal }) => adminRemoteNodesApi.listNodes(effectiveIncludeUnpaired, signal),
    placeholderData: (prev) => prev,
    staleTime: 15_000,
  });

  const nodes = useMemo(() => nodesQ.data?.items ?? [], [nodesQ.data?.items]);

  const listReady = nodesQ.isSuccess && !nodesQ.isFetching && !nodesQ.isPlaceholderData;
  const invalidateNodes = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: [...ADMIN_REMOTE_NODES_QUERY_KEY_PREFIX, "list"],
    });
  }, [queryClient]);

  useEffect(() => {
    if (urlAction === "pair") setPairModalMode({ kind: "pair" });
  }, [urlAction]);

  const rePairDeepLinkTarget = useMemo(
    () => (urlRePairId ? (nodes.find((n) => n.id === urlRePairId) ?? null) : null),
    [nodes, urlRePairId],
  );

  useEffect(() => {
    if (listReady && rePairDeepLinkTarget) {
      setPairModalMode((mode) => mode ?? { kind: "re-pair", target: rePairDeepLinkTarget });
    }
  }, [listReady, rePairDeepLinkTarget]);

  const visibleNodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return nodes.filter((node) => {
      if (statusFilter === "paired" && node.status !== "paired") return false;
      if (statusFilter === "pending_pair" && node.status !== "pending_pair") return false;
      if (statusFilter === "fingerprint_mismatch" && node.status !== "fingerprint_mismatch") {
        return false;
      }
      if (statusFilter === "cleanup" && !remoteNodeNeedsCleanup(node)) return false;
      if (statusFilter === "unpaired" && node.status !== "unpaired") return false;
      if (q) {
        const hay = `${node.name} ${node.ssh_host} ${node.ssh_username}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [nodes, searchQuery, statusFilter]);

  const pairedCount = useMemo(() => nodes.filter((n) => n.status === "paired").length, [nodes]);
  const mismatchCount = useMemo(
    () => nodes.filter((n) => n.status === "fingerprint_mismatch").length,
    [nodes],
  );
  const pendingCleanupCount = useMemo(
    () => nodes.filter((n) => remoteNodeNeedsCleanup(n)).length,
    [nodes],
  );

  const handleClosePairModal = () => {
    setPairModalMode(null);
    if (urlAction === "pair" || urlRePairId) {
      patchParams({ action: null, rePair: null }, { replace: true });
    }
  };

  const reviewWrite = (nodeId: string | null, message: string) => {
    setPairModalMode(null);
    setUnpairTarget(null);
    patchParams({ action: null, rePair: null, node: nodeId }, { replace: true });
    invalidateNodes();
    pushToast({ msg: message, kind: "warning" });
  };

  const handleConfirmUnpair = async () => {
    if (!unpairTarget || unpairing) return;
    setUnpairing(true);
    try {
      const receipt = await adminRemoteNodesApi.unpairNode(unpairTarget.id);
      setUnpairTarget(null);
      setUnpairReceipt(receipt);
      setPoliteNotice(`已解绑远端节点 ${receipt.node.name}。`);
      invalidateNodes();
    } catch (err) {
      reviewWrite(
        unpairTarget.id,
        err instanceof ApiError
          ? err.message
          : "未能确认解绑结果，请先核对节点状态，不要重复解绑。",
      );
    } finally {
      setUnpairing(false);
    }
  };

  const handleMarkReceiptCleaned = async () => {
    if (!unpairReceipt || unpairReceipt.manualCleanup) return;
    setUnpairReceipt({ ...unpairReceipt, manualCleanup: "submitting" });
    try {
      await adminRemoteNodesApi.markCleaned(unpairReceipt.node.id);
      setUnpairReceipt({ ...unpairReceipt, manualCleanup: "confirmed" });
    } catch {
      setUnpairReceipt({ ...unpairReceipt, manualCleanup: "unknown" });
    } finally {
      invalidateNodes();
    }
  };

  const hasFilters = searchQuery.trim().length > 0 || statusFilter !== "all" || includeUnpaired;
  const panelFilterCount = Number(statusFilter !== "all") + Number(includeUnpaired);
  const clearFilters = () => {
    setSearchQuery("");
    setStatusFilter("all");
    setIncludeUnpaired(false);
  };

  return (
    <Page>
      <div role="status" aria-live="polite" className="sr-only">
        {politeNotice}
      </div>

      <PageHeader
        title="远端节点"
        headingRef={headingRef}
        hints={[
          {
            kind: "help",
            label: "查看远端节点说明",
            content: "管理通过 SSH 配对的远端 GPU 算力主机，供在线训练与 SSH 推理部署复用。",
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
              variant="default"
              disabled={nodesQ.isFetching}
              onClick={invalidateNodes}
            >
              <Icon name="refresh" size={14} />
              刷新状态
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={!listReady}
              onClick={() => setPairModalMode({ kind: "pair" })}
            >
              <Icon name="plus" size={14} />
              配对远端节点
            </Button>
          </>
        }
      />

      {nodes.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3 text-xs">
          <dl className="m-0 flex flex-wrap items-center gap-x-6 gap-y-1.5">
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">已配对</dt>
              <dd className="m-0 font-sans font-medium tabular-nums text-foreground">
                {pairedCount}
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">指纹异常待处理</dt>
              <dd
                className={`m-0 font-sans font-medium tabular-nums ${
                  mismatchCount > 0 ? "text-status-danger" : "text-foreground"
                }`}
              >
                {mismatchCount}
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt className="text-muted-foreground">待远端清理</dt>
              <dd
                className={`m-0 font-sans font-medium tabular-nums ${
                  pendingCleanupCount > 0 ? "text-status-caution" : "text-foreground"
                }`}
              >
                {pendingCleanupCount}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              to="/plugins/deployers"
              className="text-xs text-muted-foreground hover:text-foreground hover:underline"
            >
              容器部署器
            </Link>
            <Link
              to="/admin/health?tab=performance"
              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            >
              <span>性能监控</span>
              <Icon name="externalLink" size={12} />
            </Link>
          </div>
        </div>
      )}

      <DesktopRemoteComputeSection scope="all" />

      {nodesQ.isError && (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          <span>
            {nodesQ.data
              ? "远端节点列表刷新失败，当前保留上次结果。"
              : "读取远端节点列表失败，请重试。"}
          </span>
          <Button type="button" size="xs" variant="default" onClick={() => void nodesQ.refetch()}>
            重试
          </Button>
        </div>
      )}

      {urlRePairId && !rePairDeepLinkTarget && listReady && (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground"
        >
          <span>未找到要重新配对的远端节点记录，请从列表中选择对应节点。</span>
          <Button
            type="button"
            size="xs"
            variant="default"
            onClick={() => patchParams({ rePair: null }, { replace: true })}
          >
            返回列表
          </Button>
        </div>
      )}

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              ariaLabel="搜索 SSH 远端节点"
              placeholder="搜索名称、主机或用户名"
              value={searchQuery}
              onChange={setSearchQuery}
              width={240}
            />
            <FilterPanel
              open={filterOpen}
              onOpenChange={setFilterOpen}
              trigger={<FilterTrigger count={panelFilterCount} />}
              title="筛选远端节点"
              className="w-72"
              footer={
                hasFilters ? (
                  <div className="flex justify-end">
                    <Button type="button" size="sm" variant="ghost" onClick={clearFilters}>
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
                  options={REMOTE_STATUS_FILTER_OPTIONS}
                  value={statusFilter}
                  emptyValue="all"
                  onValueChange={(next) => setStatusFilter((next ?? "all") as StatusFilter)}
                  className="w-full"
                />
                <div className="flex items-center justify-between gap-2 pt-1">
                  <label
                    htmlFor="remote-nodes-show-unpaired"
                    className="cursor-pointer text-xs font-medium text-foreground"
                  >
                    显示已解绑节点
                  </label>
                  <Switch
                    id="remote-nodes-show-unpaired"
                    size="sm"
                    checked={includeUnpaired}
                    onCheckedChange={setIncludeUnpaired}
                  />
                </div>
              </div>
            </FilterPanel>
          </div>
          {nodesQ.data && nodes.length > 0 && (
            <span className="font-sans text-xs tabular-nums text-muted-foreground">
              显示 {visibleNodes.length} 个节点
            </span>
          )}
        </div>

        {hasFilters && (
          <div className="flex flex-wrap items-center gap-1.5">
            {statusFilter !== "all" && (
              <ActiveFilterChip
                label="状态"
                value={REMOTE_STATUS_FILTER_LABELS[statusFilter]}
                onClick={() => setFilterOpen(true)}
                onRemove={() => setStatusFilter("all")}
              />
            )}
            {includeUnpaired && (
              <ActiveFilterChip
                label="历史"
                value="包含已解绑"
                onRemove={() => setIncludeUnpaired(false)}
              />
            )}
            {searchQuery.trim() && (
              <ActiveFilterChip
                label="关键词"
                value={searchQuery.trim()}
                onRemove={() => setSearchQuery("")}
              />
            )}
            <Button type="button" size="xs" variant="ghost" onClick={clearFilters}>
              清除筛选
            </Button>
          </div>
        )}

        {nodesQ.isPending && nodes.length === 0 ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
          >
            <Spinner className="size-4" />
            正在加载 SSH 远端算力节点…
          </div>
        ) : !nodesQ.data || (nodesQ.isError && !nodes.length) ? null : visibleNodes.length === 0 ? (
          <div className="sc-empty-enter flex flex-col items-center gap-2.5 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
            <Icon
              name={nodes.length === 0 ? "server" : "search"}
              size={22}
              className="text-muted-foreground"
            />
            <p className="m-0 text-sm font-medium text-foreground">
              {nodes.length === 0
                ? "尚未配对 SSH 远端算力节点"
                : "当前筛选条件下没有匹配的远端节点"}
            </p>
            <p className="m-0 max-w-md text-xs text-muted-foreground">
              {nodes.length === 0
                ? "配对远端主机后，即可在在线训练与 SSH 推理部署中直接免密复用。"
                : "调整筛选条件或开启「显示已解绑节点」查看历史记录。"}
            </p>
            {nodes.length === 0 ? (
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={!listReady}
                onClick={() => setPairModalMode({ kind: "pair" })}
              >
                <Icon name="plus" size={14} />
                配对远端节点
              </Button>
            ) : (
              <Button type="button" size="sm" variant="default" onClick={clearFilters}>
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
                <TableHead>指纹与最近校验</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleNodes.map((node) => {
                const statusMeta = REMOTE_NODE_STATUS_META[node.status];
                const needsCleanup = remoteNodeNeedsCleanup(node);
                return (
                  <TableRow key={node.id}>
                    <TableCell className="min-w-0">
                      <div className="flex flex-col gap-0.5">
                        <button
                          type="button"
                          className="self-start text-left text-sm font-medium text-foreground hover:underline"
                          onClick={() => patchParams({ node: node.id })}
                        >
                          {node.name}
                        </button>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          {node.ssh_username}@{node.ssh_host}:{node.ssh_port}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col gap-0.5">
                        <div>
                          <Badge variant={statusMeta.variant} dot>
                            {statusMeta.label}
                          </Badge>
                        </div>
                        {node.status === "fingerprint_mismatch" && (
                          <span className="text-xs text-status-danger">
                            主机指纹已变化，部署已暂停。请核对新指纹。
                          </span>
                        )}
                        {node.status === "pending_pair" && (
                          <span className="text-xs text-muted-foreground">
                            等待在远端执行单行配对命令并验证连接。
                          </span>
                        )}
                        {needsCleanup && (
                          <span className="text-xs text-muted-foreground">
                            本地凭据已撤销，待确认远端公钥已移除。
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-xs text-xs">
                      <div className="flex flex-col gap-0.5">
                        <span
                          className="truncate font-mono text-foreground"
                          title={node.host_key_fingerprint}
                        >
                          {node.host_key_fingerprint}
                        </span>
                        <span
                          className="font-sans tabular-nums text-muted-foreground"
                          title={formatExactTimestamp(node.last_verified_at)}
                        >
                          代次 g{node.key_generation} · 最近校验{" "}
                          {formatRelativeTimestamp(node.last_verified_at)}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center justify-end gap-1">
                        {node.status === "fingerprint_mismatch" ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="primary"
                            disabled={!listReady}
                            onClick={() => setPairModalMode({ kind: "re-pair", target: node })}
                          >
                            <Icon name="shieldAlert" size={12} />
                            核对并重新配对
                          </Button>
                        ) : node.status === "pending_pair" ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="primary"
                            onClick={() => patchParams({ node: node.id })}
                          >
                            查看命令并验证
                          </Button>
                        ) : needsCleanup ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="primary"
                            onClick={() => patchParams({ node: node.id })}
                          >
                            处理远端清理
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => patchParams({ node: node.id })}
                          >
                            详情
                          </Button>
                        )}

                        <DropdownMenu>
                          <DropdownMenuTrigger
                            aria-label={`更多操作 ${node.name}`}
                            className="inline-flex size-6 items-center justify-center rounded-md border border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <Icon name="more" size={14} />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onSelect={() => patchParams({ node: node.id })}>
                              查看详情
                            </DropdownMenuItem>
                            {node.status !== "unpaired" && (
                              <DropdownMenuItem
                                disabled={!listReady}
                                onSelect={() => setPairModalMode({ kind: "re-pair", target: node })}
                              >
                                重新配对
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem
                              onSelect={() => navigate("/admin/health?tab=performance")}
                            >
                              查看性能监控
                            </DropdownMenuItem>
                            {(node.status === "paired" ||
                              node.status === "pending_pair" ||
                              node.status === "fingerprint_mismatch") && (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  disabled={!listReady}
                                  className="text-status-danger focus:text-status-danger"
                                  onSelect={() => setUnpairTarget(node)}
                                >
                                  解绑节点
                                </DropdownMenuItem>
                              </>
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

      {urlNodeId && (
        <RemoteNodeDetailModal
          key={urlNodeId}
          nodeId={urlNodeId}
          onClose={() => patchParams({ node: null }, { replace: true })}
          onChanged={invalidateNodes}
          onRequestRePair={(target) => setPairModalMode({ kind: "re-pair", target })}
          onRequestUnpair={(target) => setUnpairTarget(target)}
        />
      )}

      {pairModalMode && (
        <RemoteNodePairModal
          key={pairModalMode.kind === "re-pair" ? pairModalMode.target.id : "pair"}
          mode={pairModalMode}
          onClose={handleClosePairModal}
          onChanged={invalidateNodes}
          onReview={reviewWrite}
          returnFlowAction={returnFlowAction}
        />
      )}

      <Modal
        open={Boolean(unpairTarget)}
        onClose={() => {
          if (!unpairing) setUnpairTarget(null);
        }}
        title={`解绑远端节点 · ${unpairTarget?.name ?? ""}`}
        width={520}
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={unpairing}
              onClick={() => setUnpairTarget(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="danger"
              disabled={unpairing}
              onClick={() => void handleConfirmUnpair()}
            >
              {unpairing ? "解绑中…" : "确认解绑节点"}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3 text-sm">
          <p className="m-0 text-muted-foreground">
            解绑{" "}
            <span className="font-mono text-foreground">
              {unpairTarget?.ssh_username}@{unpairTarget?.ssh_host}:{unpairTarget?.ssh_port}
            </span>{" "}
            将立即执行以下操作，可能影响该主机上正在进行的任务：
          </p>
          <ul className="m-0 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            <li>立即销毁平台侧保存的节点专用私钥。</li>
            <li>关闭匹配的推理与训练数据通道。</li>
            <li>撤销关联的远端训练节点注册。</li>
            <li>尝试自动从目标主机移除平台专用公钥；若远端不可达将生成手动清理命令。</li>
          </ul>
        </div>
      </Modal>

      <Modal
        open={Boolean(unpairReceipt)}
        onClose={() => {
          if (!markingReceiptCleaned) setUnpairReceipt(null);
        }}
        title={`解绑结果 · ${unpairReceipt?.node.name ?? ""}`}
        width={600}
        footer={
          unpairReceipt ? (
            <div className="flex justify-end gap-2">
              {unpairReceipt.node.remote_cleanup_status !== "verified" &&
                (!unpairReceipt.manualCleanup || markingReceiptCleaned) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={markingReceiptCleaned}
                    onClick={() => void handleMarkReceiptCleaned()}
                  >
                    {markingReceiptCleaned ? "提交中…" : "已完成远端清理"}
                  </Button>
                )}
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={markingReceiptCleaned}
                onClick={() => setUnpairReceipt(null)}
              >
                完成
              </Button>
            </div>
          ) : undefined
        }
      >
        {unpairReceipt && (
          <div className="flex flex-col gap-4 text-sm">
            {unpairReceipt.manualCleanup === "confirmed" ? (
              <p role="status" className="m-0 text-xs text-status-positive">
                自动清理未完成
                {unpairReceipt.node.remote_cleanup_error
                  ? `（${unpairReceipt.node.remote_cleanup_error}）`
                  : ""}
                ，已确认手动清理远端公钥。
              </p>
            ) : unpairReceipt.manualCleanup === "unknown" ? (
              <div
                role="alert"
                className="flex flex-wrap items-center gap-2 text-xs text-status-caution"
              >
                未能确认清理结果，请先查看节点当前状态。
                <Button
                  type="button"
                  size="xs"
                  onClick={() => {
                    setUnpairReceipt(null);
                    patchParams({ node: unpairReceipt.node.id });
                  }}
                >
                  查看节点状态
                </Button>
              </div>
            ) : unpairReceipt.node.remote_cleanup_status === "verified" ? (
              <div className="flex items-center gap-2 rounded-lg bg-status-positive-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-positive">
                <Icon name="check" size={14} className="shrink-0" />
                <span>已解绑本地凭据，并已自动从远端主机清除平台专用公钥。</span>
              </div>
            ) : (
              <div className="flex flex-col gap-2 text-xs">
                <div className="flex flex-col gap-1 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
                  <span className="font-medium text-status-caution">
                    本地凭据已撤销，但远端公钥自动清理未完成
                    {unpairReceipt.node.remote_cleanup_error
                      ? `（${unpairReceipt.node.remote_cleanup_error}）`
                      : ""}
                  </span>
                  <p className="m-0 text-foreground">
                    请在远端主机执行下方清理命令后点击「已完成远端清理」。稍后也可在节点详情中重新获取此命令。
                  </p>
                </div>
                <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
                  <code className="min-w-0 flex-1 break-all font-mono text-foreground">
                    {unpairReceipt.cleanup_command}
                  </code>
                  <CopyValueButton value={unpairReceipt.cleanup_command} label="复制远端清理命令" />
                </div>
              </div>
            )}

            <dl className="m-0 grid grid-cols-1 gap-2 border-t border-border pt-3 text-xs sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">已关闭推理数据通道</dt>
                <dd
                  className={`m-0 mt-0.5 text-foreground ${
                    unpairReceipt.disconnected_inference_channels.length > 0
                      ? "font-mono"
                      : "font-sans text-muted-foreground"
                  }`}
                >
                  {unpairReceipt.disconnected_inference_channels.length > 0
                    ? unpairReceipt.disconnected_inference_channels.join(", ")
                    : "无"}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">已撤销训练节点</dt>
                <dd
                  className={`m-0 mt-0.5 text-foreground ${
                    unpairReceipt.disconnected_training_nodes.length > 0
                      ? "font-mono"
                      : "font-sans text-muted-foreground"
                  }`}
                >
                  {unpairReceipt.disconnected_training_nodes.length > 0
                    ? unpairReceipt.disconnected_training_nodes.join(", ")
                    : "无"}
                </dd>
              </div>
            </dl>
          </div>
        )}
      </Modal>
    </Page>
  );
}
