import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { listStyles } from "@/components/ui/listStyles";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import type { VirtualListHandle } from "@/components/ui/VirtualListViewport";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon, type IconName } from "@/components/ui/Icon";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { TableCell, TableHead, TableRow } from "@/components/shadcn/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/shadcn/ui/tooltip";
import { Input } from "@/components/shadcn/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/shadcn/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import { Select } from "@/components/shadcn/ui/select";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import type { GlobalBackendItem } from "@/api/adminMlIntegrations";

import {
  duplicateNameOrdinals,
  formatDateTime,
  formatTime,
  registryStateToHealthAxis,
  type DuplicateNameOrdinal,
} from "./registryShared";
import {
  formatTrafficState,
  pluginDetailHref,
  type ConsolidatedMemberItem,
  type ConsolidatedPoolItem,
  type ConsolidatedRegistryModel,
  type PoolGpuSummary,
} from "./registryModel";
import {
  InstanceActionsMenu,
  InstanceConfirmDialog,
  InstanceDetailSheet,
  type InstanceConfirmState,
  type InstanceDetailState,
} from "./BackendInstancesSection";
import { CapabilityDriftReviewDialog } from "./CapabilityDriftReviewDialog";
import { AffectedCountChip, EmptyState, NullCell, UrlIssueChips } from "./registryUi";
import type { RegistryScope, RegistrySectionProps } from "./registryTypes";
import type { PoolViewModel } from "../runtimeTopology";
import { derivePoolEffectiveRouting, sortPoolsBySeverity } from "../runtimeTopology";
import { urlIssuesForView, type RegistryHealthFilter } from "../marketUrlState";
import { RuntimeStatusBadge } from "../runtime/RuntimeStatusBadge";
import {
  ConnectInferenceServiceModal,
  registryEditTarget,
  type GlobalRegistryEditTarget,
} from "@/pages/PluginMarket/ConnectInferenceServiceModal";
import {
  useDrainPoolMember,
  useCreateServicePool,
  useDeleteServicePool,
  usePatchServicePool,
  usePutPoolMember,
  useRemovePoolMember,
  useResumePoolMember,
} from "../useGlobalRegistry";

function policyLabel(policy: string): string {
  switch (policy) {
    case "smooth_weighted_round_robin":
      return "平滑加权轮询";
    case "weighted_round_robin":
      return "加权轮询";
    case "round_robin":
      return "轮询";
    case "unknown":
      return "未知";
    case "":
      return "未配置";
    default:
      return policy;
  }
}

type GpuSeverity = PoolGpuSummary["status"];

const GPU_SEVERITY_RANK: Record<GpuSeverity, number> = {
  ok: 0,
  info: 1,
  warning: 2,
  critical: 3,
  blocker: 4,
};

function identityName(name: string, noun: string, ordinal?: DuplicateNameOrdinal): string {
  return ordinal ? `${name}（同名${noun} ${ordinal.index}/${ordinal.total}）` : name;
}

function maxGpuSummarySeverity(summaries: readonly PoolGpuSummary[]): GpuSeverity | null {
  let max: GpuSeverity | null = null;
  for (const item of summaries) {
    if (max === null || GPU_SEVERITY_RANK[item.status] > GPU_SEVERITY_RANK[max]) {
      max = item.status;
    }
  }
  return max;
}

function gpuAlertBadge(sev: GpuSeverity): ReactNode {
  if (sev === "ok" || sev === "info") return null;
  const variant = sev === "blocker" || sev === "critical" ? "danger" : "warning";
  const label = sev === "blocker" ? "阻断" : sev === "critical" ? "严重" : "告警";
  return (
    <Badge variant={variant}>
      <Icon name="alert-triangle" size={11} />
      <span>{label}</span>
    </Badge>
  );
}

function trafficBadgeVariant(state: string): "outline" | "warning" | "danger" {
  if (state === "draining") return "warning";
  if (state === "disabled") return "danger";
  return "outline";
}

function toHealthFilter(value: string | null): RegistryHealthFilter {
  switch (value) {
    case "healthy":
    case "degraded":
    case "offline":
    case "unknown":
      return value;
    default:
      return "all";
  }
}

const POOL_HEALTH_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部" },
  { value: "healthy", label: "健康" },
  { value: "degraded", label: "降级" },
  { value: "offline", label: "离线" },
  { value: "unknown", label: "未知" },
];

export interface ServicePoolsSectionProps extends RegistrySectionProps {
  consolidatedModel: ConsolidatedRegistryModel;
  primaryPoolProjectCountsLoading: boolean;
}

export function ServicePoolsSection({
  scope,
  consolidatedModel,
  primaryPoolProjectCountsLoading,
  url,
  patchUrl,
  urlIssues,
}: ServicePoolsSectionProps): ReactNode {
  const { isSuperAdmin, vm } = scope;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [createOpen, setCreateOpen] = useState(false);
  const [poolName, setPoolName] = useState("");
  const [confirm, setConfirm] = useState<InstanceConfirmState | null>(null);
  const [editTarget, setEditTarget] = useState<GlobalRegistryEditTarget | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const createPool = useCreateServicePool();
  const pushToast = useToastStore((s) => s.push);

  const poolItemById = useMemo(() => {
    const map = new Map<string, ConsolidatedPoolItem>();
    for (const item of consolidatedModel.pools) {
      map.set(item.pool.id, item);
    }
    return map;
  }, [consolidatedModel.pools]);

  const poolOrdinals = useMemo(
    () =>
      duplicateNameOrdinals(
        vm.pools,
        (pool) => pool.id,
        (pool) => pool.name,
      ),
    [vm.pools],
  );
  const memberOrdinals = useMemo(
    () =>
      duplicateNameOrdinals(
        vm.pools.flatMap((pool) => pool.members),
        (member) => member.registry_id,
        (member) => member.name,
      ),
    [vm.pools],
  );

  const searchQuery = url.poolQ || url.instanceQ;
  const healthFilter = url.poolHealth !== "all" ? url.poolHealth : url.instanceHealth;

  const focusPoolId = url.poolId;
  const focusPoolExists = poolItemById.has(focusPoolId);

  const focusInstancePool = url.instancePool ? (poolItemById.get(url.instancePool) ?? null) : null;
  const focusInstancePoolUnknown =
    Boolean(url.instancePool) && !scope.loading.backends && !focusInstancePool;

  const focusInstanceId = url.instanceId;
  const detailBackend = focusInstanceId
    ? (scope.backends.find((backend) => backend.id === focusInstanceId) ?? null)
    : null;
  const detail: InstanceDetailState | null = detailBackend ? { backend: detailBackend } : null;
  const focusInstancePoolOwnerId = useMemo(() => {
    if (!focusInstanceId) return null;
    const owner = consolidatedModel.pools.find((item) =>
      item.members.some((member) => member.registryId === focusInstanceId),
    );
    return owner?.pool.id ?? null;
  }, [consolidatedModel.pools, focusInstanceId]);

  const closeDetail = () => {
    if (url.instanceId) patchUrl({ instanceId: "" });
  };

  const openDetail = (backend: GlobalBackendItem) => {
    patchUrl({ instanceId: backend.id }, { replace: false });
  };

  const openEdit = (target: GlobalRegistryEditTarget) => {
    setEditTarget(target);
    setEditOpen(true);
  };

  const submitCreate = () => {
    const name = poolName.trim();
    if (!name) return;
    createPool.mutate(
      { name },
      {
        onSuccess: () => {
          pushToast({ msg: `已创建服务池「${name}」`, kind: "success" });
          setPoolName("");
          setCreateOpen(false);
        },
        onError: (error) =>
          pushToast({ msg: "创建服务池失败", sub: (error as Error).message, kind: "warning" }),
      },
    );
  };

  const togglePool = (poolId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(poolId)) next.delete(poolId);
      else next.add(poolId);
      return next;
    });
  };

  const rows = useMemo<ConsolidatedPoolItem[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const filteredPools = consolidatedModel.pools
      .filter((item) => {
        if (url.instancePool && item.pool.id !== url.instancePool) return false;
        if (q) {
          const memberHay = item.members
            .map((m) => `${m.name} ${m.registryId} ${m.url ?? ""}`)
            .join(" ");
          const hay =
            `${item.pool.name} ${item.pool.id} ${item.pool.routing_policy} ${memberHay}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (healthFilter !== "all" && item.pool.status !== healthFilter) return false;
        return true;
      })
      .map((item) => item.pool);

    const sortedPools = sortPoolsBySeverity(filteredPools);
    return sortedPools
      .map((pool) => poolItemById.get(pool.id))
      .filter((item): item is ConsolidatedPoolItem => item !== undefined);
  }, [consolidatedModel.pools, poolItemById, searchQuery, healthFilter, url.instancePool]);

  const filteredUnassigned = useMemo<ConsolidatedMemberItem[]>(() => {
    if (url.instancePool) return [];
    const q = searchQuery.trim().toLowerCase();
    return consolidatedModel.unassignedInstances.filter((item) => {
      if (q) {
        const hay =
          `${item.name} ${item.registryId} ${item.url ?? ""} ${item.backend?.source_project_name ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (healthFilter !== "all") {
        const axis = registryStateToHealthAxis(item.backend?.state);
        if (axis !== healthFilter) return false;
      }
      return true;
    });
  }, [consolidatedModel.unassignedInstances, searchQuery, healthFilter, url.instancePool]);

  const combinedUrlIssues = useMemo(
    () => [...urlIssuesForView(urlIssues, "pools"), ...urlIssuesForView(urlIssues, "instances")],
    [urlIssues],
  );

  const ledgerFresh =
    scope.vm.sources.find((source) => source.name === "router_ledger")?.stale === false;

  const activeFilterCount = Number(healthFilter !== "all") + Number(Boolean(url.instancePool));

  const handleSearchChange = (value: string) => {
    patchUrl({
      poolQ: value,
      ...(url.instanceQ ? { instanceQ: "" } : {}),
    });
  };

  const handleHealthChange = (next: string | null) => {
    patchUrl({
      poolHealth: toHealthFilter(next),
      ...(url.instanceHealth !== "all" ? { instanceHealth: "all" } : {}),
    });
  };

  const clearFilters = () => {
    patchUrl({
      poolHealth: "all",
      instanceHealth: "all",
      instancePool: "",
    });
  };

  const toolbar = (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <SearchInput
          ariaLabel="搜索服务池或实例"
          placeholder="搜索服务池 / 实例 / URL"
          value={searchQuery}
          onChange={handleSearchChange}
          width={240}
        />
        <FilterPanel
          open={filterOpen}
          onOpenChange={setFilterOpen}
          trigger={<FilterTrigger count={activeFilterCount} />}
          title="筛选服务池与实例"
          className="w-72"
          footer={
            activeFilterCount > 0 ? (
              <div className="flex justify-end">
                <Button size="sm" variant="ghost" onClick={clearFilters}>
                  清除条件
                </Button>
              </div>
            ) : undefined
          }
        >
          <FilterCombobox
            label="按健康状态筛选"
            placeholder="筛选健康状态"
            options={POOL_HEALTH_OPTIONS}
            value={healthFilter}
            emptyValue="all"
            onValueChange={handleHealthChange}
            className="w-full"
          />
        </FilterPanel>
        {isSuperAdmin && (
          <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
            <Icon name="plus" size={11} />
            新建服务池
          </Button>
        )}
      </div>
      {(healthFilter !== "all" || focusInstancePool) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {healthFilter !== "all" && (
            <ActiveFilterChip
              label="健康状态"
              value={
                POOL_HEALTH_OPTIONS.find((opt) => opt.value === healthFilter)?.label ?? healthFilter
              }
              onClick={() => setFilterOpen(true)}
              onRemove={() => handleHealthChange("all")}
            />
          )}
          {focusInstancePool && (
            <ActiveFilterChip
              label={`仅显示服务池「${focusInstancePool.pool.name}」的实例`}
              onRemove={() => patchUrl({ instancePool: "" })}
            />
          )}
        </div>
      )}
      <UrlIssueChips
        issues={combinedUrlIssues}
        onDismiss={(key) => {
          if (key === "pool_health") patchUrl({ poolHealth: "all" });
          if (key === "instance_health") patchUrl({ instanceHealth: "all" });
        }}
      />
    </div>
  );

  const tableHandleRef = useRef<VirtualListHandle>(null);

  useEffect(() => {
    const targetPoolId =
      (focusPoolId && focusPoolExists ? focusPoolId : null) ??
      (focusInstancePool ? focusInstancePool.pool.id : null) ??
      focusInstancePoolOwnerId;
    if (!targetPoolId) return;
    setExpanded((prev) => {
      if (prev.has(targetPoolId)) return prev;
      const next = new Set(prev);
      next.add(targetPoolId);
      return next;
    });
    const index = rows.findIndex((item) => item.pool.id === targetPoolId);
    if (index >= 0) tableHandleRef.current?.scrollToIndex(index, "center");
    const row = document.querySelector<HTMLElement>(`[data-pool-row="${targetPoolId}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [focusPoolId, focusPoolExists, focusInstancePool, focusInstancePoolOwnerId, rows]);

  const columnCount = isSuperAdmin ? 6 : 5;
  const hasAnyPools = consolidatedModel.pools.length > 0;
  const hasAnyUnassigned = consolidatedModel.unassignedInstances.length > 0;

  if (!hasAnyPools && !hasAnyUnassigned) {
    return (
      <div className="flex flex-col gap-3">
        {toolbar}
        <EmptyState
          icon="layers"
          message="尚无服务池或已登记实例"
          hint={
            isSuperAdmin
              ? "请前往「插件市场」安装或连接推理服务，或点击「新建服务池」编排既有实例。"
              : undefined
          }
        />
        <CreatePoolDialog
          open={createOpen}
          name={poolName}
          pending={createPool.isPending}
          onNameChange={setPoolName}
          onOpenChange={setCreateOpen}
          onSubmit={submitCreate}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {toolbar}
      {focusPoolId && !focusPoolExists && (
        <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <span>对象不存在或当前不可访问（pool_id={focusPoolId}）</span>
          <Button size="sm" variant="ghost" onClick={() => patchUrl({ poolId: "" })}>
            移除定位
          </Button>
        </div>
      )}
      {focusInstancePoolUnknown && (
        <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <span>对象不存在或当前不可访问（instance_pool={url.instancePool}）</span>
          <Button size="sm" variant="ghost" onClick={() => patchUrl({ instancePool: "" })}>
            移除定位
          </Button>
        </div>
      )}
      {focusInstanceId && !scope.loading.backends && !detailBackend && (
        <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <span>对象不存在或当前不可访问（instance_id={focusInstanceId}）</span>
          <Button size="sm" variant="ghost" onClick={() => patchUrl({ instanceId: "" })}>
            移除定位
          </Button>
        </div>
      )}

      {hasAnyPools && (
        <VirtualTableViewport
          items={rows}
          getItemKey={(item) => item.pool.id}
          columnCount={columnCount}
          estimateSize={68}
          pinnedKey={focusPoolId || focusInstancePoolOwnerId || undefined}
          handleRef={tableHandleRef}
          tableAriaLabel="服务池与实例"
          className={`${listStyles.surface} max-h-[min(60dvh,36rem)]`}
          tableClassName={listStyles.table}
          header={
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>服务池</TableHead>
              <TableHead>运行状态</TableHead>
              {isSuperAdmin && <TableHead>GPU</TableHead>}
              <TableHead>绑定项目</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          }
          empty={
            <TableRow>
              <TableCell colSpan={columnCount}>
                <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
                  没有匹配的服务池
                </div>
              </TableCell>
            </TableRow>
          }
          renderRow={(item) => (
            <PoolRow
              key={item.pool.id}
              item={item}
              primaryPoolProjectCountsLoading={primaryPoolProjectCountsLoading}
              scope={scope}
              patchUrl={patchUrl}
              poolOrdinal={poolOrdinals.get(item.pool.id)}
              memberOrdinals={memberOrdinals}
              ledgerFresh={ledgerFresh}
              expanded={expanded.has(item.pool.id)}
              focused={item.pool.id === focusPoolId || item.pool.id === focusInstancePoolOwnerId}
              onToggle={() => togglePool(item.pool.id)}
              onOpenDetail={openDetail}
              onConfirm={setConfirm}
              onEdit={openEdit}
            />
          )}
        />
      )}

      {filteredUnassigned.length > 0 && (
        <UnassignedInstancesBlock
          items={filteredUnassigned}
          scope={scope}
          ledgerFresh={ledgerFresh}
          showDivider={hasAnyPools}
          onOpenDetail={openDetail}
          onConfirm={setConfirm}
          onEdit={openEdit}
        />
      )}

      <CreatePoolDialog
        open={createOpen}
        name={poolName}
        pending={createPool.isPending}
        onNameChange={setPoolName}
        onOpenChange={setCreateOpen}
        onSubmit={submitCreate}
      />

      <InstanceDetailSheet detail={detail} scope={scope} onClose={closeDetail} />

      <InstanceConfirmDialog confirm={confirm} scope={scope} onClose={() => setConfirm(null)} />

      <ConnectInferenceServiceModal
        key={editOpen ? editTarget?.id : undefined}
        open={editOpen}
        backend={editTarget}
        onClose={() => setEditOpen(false)}
      />
    </div>
  );
}

function CreatePoolDialog({
  open,
  name,
  pending,
  onNameChange,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  name: string;
  pending: boolean;
  onNameChange: (value: string) => void;
  onOpenChange: (open: boolean) => void;
  onSubmit: () => void;
}): ReactNode {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>新建服务池</DialogTitle>
          <DialogDescription>创建后默认停用，加入能力等价的成员后再启用。</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <label htmlFor="service-pool-name" className="text-sm font-medium">
            名称
          </label>
          <Input
            id="service-pool-name"
            value={name}
            onChange={(event) => onNameChange(event.target.value)}
            autoFocus
          />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={pending}>
            取消
          </Button>
          <Button onClick={onSubmit} disabled={pending || !name.trim()}>
            {pending ? "创建中…" : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PoolRow({
  item,
  primaryPoolProjectCountsLoading,
  scope,
  patchUrl,
  poolOrdinal,
  memberOrdinals,
  ledgerFresh,
  expanded,
  focused,
  onToggle,
  onOpenDetail,
  onConfirm,
  onEdit,
}: {
  item: ConsolidatedPoolItem;
  primaryPoolProjectCountsLoading: boolean;
  scope: RegistryScope;
  patchUrl: RegistrySectionProps["patchUrl"];
  poolOrdinal?: DuplicateNameOrdinal;
  memberOrdinals: ReadonlyMap<string, DuplicateNameOrdinal>;
  ledgerFresh: boolean;
  expanded: boolean;
  focused: boolean;
  onToggle: () => void;
  onOpenDetail: (backend: GlobalBackendItem) => void;
  onConfirm: (state: InstanceConfirmState) => void;
  onEdit: (target: GlobalRegistryEditTarget) => void;
}): ReactNode {
  const { isSuperAdmin } = scope;
  const { pool } = item;
  const poolIdentity = identityName(pool.name, "服务池", poolOrdinal);
  const effectiveRouting = derivePoolEffectiveRouting(pool);
  const showRoutingBadge = effectiveRouting !== "routable" || pool.status !== "healthy";
  const singleMember = item.members.length === 1 ? item.members[0] : null;
  const hasNonDefaultPolicy =
    Boolean(pool.routing_policy) && pool.routing_policy !== "smooth_weighted_round_robin";

  return (
    <>
      <TableRow data-pool-row={pool.id} className={expanded || focused ? "bg-muted/40" : undefined}>
        <TableCell className="align-middle">
          <button
            type="button"
            onClick={onToggle}
            aria-label={expanded ? "折叠成员" : "展开成员"}
            aria-expanded={expanded}
            className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent"
          >
            <Icon name={expanded ? "chevDown" : "chevRight"} size={12} />
          </button>
        </TableCell>
        <TableCell>
          <div className="flex flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-foreground">{pool.name}</span>
              {poolOrdinal && (
                <Badge variant="outline">
                  同名服务池 {poolOrdinal.index}/{poolOrdinal.total}
                </Badge>
              )}
              <CopyValueButton
                value={pool.id}
                kind="id"
                label={poolOrdinal ? `复制服务池「${poolIdentity}」ID` : "复制服务池 ID"}
              />
              {!pool.enabled && <Badge variant="outline">已停用</Badge>}
              {item.diagnosticsCount > 0 &&
                (isSuperAdmin ? (
                  <button
                    type="button"
                    onClick={() =>
                      patchUrl({ registryView: "issues", issuePool: pool.id }, { replace: false })
                    }
                    className="cursor-pointer rounded focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    title="在问题中心查看该服务池的诊断"
                  >
                    <AffectedCountChip count={item.diagnosticsCount} />
                  </button>
                ) : (
                  <AffectedCountChip count={item.diagnosticsCount} />
                ))}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {singleMember ? (
                <>
                  {singleMember.url && (
                    <span className="font-mono max-w-[260px] truncate" title={singleMember.url}>
                      {singleMember.url}
                    </span>
                  )}
                  {isSuperAdmin && hasNonDefaultPolicy && (
                    <span>{policyLabel(pool.routing_policy)}</span>
                  )}
                </>
              ) : item.members.length > 1 ? (
                <>
                  {isSuperAdmin && <span>{policyLabel(pool.routing_policy)}</span>}
                  <span className="font-sans tabular-nums">{pool.member_count} 个实例</span>
                </>
              ) : (
                <>
                  <span>暂无成员</span>
                  {isSuperAdmin && hasNonDefaultPolicy && (
                    <span>{policyLabel(pool.routing_policy)}</span>
                  )}
                </>
              )}
            </div>
          </div>
        </TableCell>
        <TableCell>
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-sans text-sm tabular-nums">
                <span
                  className={
                    pool.availability.routable > 0
                      ? "text-status-positive"
                      : "text-muted-foreground"
                  }
                >
                  {pool.availability.routable}
                </span>
                <span className="text-muted-foreground"> / {pool.availability.total}</span>
              </span>
              <RuntimeStatusBadge axis="health" value={pool.status} />
              {showRoutingBadge && <RuntimeStatusBadge axis="routing" value={effectiveRouting} />}
              {pool.availability.draining > 0 && (
                <Badge variant="warning">{pool.availability.draining} 停流</Badge>
              )}
              {pool.availability.offline > 0 && (
                <Badge variant="danger">{pool.availability.offline} 离线</Badge>
              )}
              {pool.capacity.saturated && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Badge tabIndex={0} variant="danger">
                        <Icon name="alert-triangle" size={11} />
                        <span>饱和</span>
                      </Badge>
                    }
                  />
                  <TooltipContent>存在成员被动熔断（circuit_open）</TooltipContent>
                </Tooltip>
              )}
              {pool.capacity.inflight != null && pool.capacity.inflight > 0 && (
                <span className="font-sans text-xs tabular-nums text-muted-foreground">
                  执行中 {pool.capacity.inflight}
                </span>
              )}
            </div>
            {pool.status_reason_codes.length > 0 && (
              <div className="text-xs text-muted-foreground">
                {pool.status_reason_codes.join(", ")}
              </div>
            )}
          </div>
        </TableCell>
        {isSuperAdmin && (
          <TableCell>
            <PoolGpuCell item={item} />
          </TableCell>
        )}
        <TableCell>
          <PoolBoundProjectsCell
            item={item}
            scope={scope}
            primaryPoolProjectCountsLoading={primaryPoolProjectCountsLoading}
            patchUrl={patchUrl}
          />
        </TableCell>
        <TableCell className="text-right">
          <div className="flex items-center justify-end gap-1.5">
            {item.primaryPluginCatalogId && (
              <Link
                to={pluginDetailHref(item.primaryPluginCatalogId)}
                className="inline-flex h-(--sc-ctrl-h-sm) items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap text-foreground no-underline hover:bg-accent"
              >
                插件详情
              </Link>
            )}
            {isSuperAdmin ? (
              <PoolActionsMenu
                pool={pool}
                poolIdentity={poolIdentity}
                scope={scope}
                expanded={expanded}
                onToggle={onToggle}
              />
            ) : !item.primaryPluginCatalogId ? (
              <NullCell>—</NullCell>
            ) : null}
          </div>
        </TableCell>
      </TableRow>
      {expanded && (
        <PoolMembersSubRows
          item={item}
          poolIdentity={poolIdentity}
          memberOrdinals={memberOrdinals}
          scope={scope}
          ledgerFresh={ledgerFresh}
          onOpenDetail={onOpenDetail}
          onConfirm={onConfirm}
          onEdit={onEdit}
        />
      )}
    </>
  );
}

function PoolGpuCell({ item }: { item: ConsolidatedPoolItem }): ReactNode {
  if (item.gpuSummaries.length === 1) {
    const gpu = item.gpuSummaries[0];
    const alert = gpuAlertBadge(gpu.status);
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className="font-sans text-xs tabular-nums text-foreground"
          title={`${gpu.gpuResourceId} (${gpu.deviceLabel})`}
        >
          {gpu.nodeId} · {gpu.claimedMb.toLocaleString()}/{gpu.allocatableMb.toLocaleString()} MiB
        </span>
        {alert}
      </div>
    );
  }
  if (item.gpuSummaries.length > 1) {
    const maxSev = maxGpuSummarySeverity(item.gpuSummaries);
    const nodes = Array.from(new Set(item.gpuSummaries.map((g) => g.nodeId))).join(", ");
    return (
      <div className="flex flex-wrap items-center gap-1.5" title={nodes}>
        <span className="font-sans text-xs tabular-nums text-foreground">
          {item.gpuSummaries.length} 张 GPU
        </span>
        {maxSev ? gpuAlertBadge(maxSev) : null}
      </div>
    );
  }
  const memberGpu = item.members.find((m) => m.gpuSummary)?.gpuSummary ?? null;
  if (memberGpu) {
    return (
      <span
        className="font-sans text-xs tabular-nums text-muted-foreground"
        title={memberGpu.gpuResourceId}
      >
        {memberGpu.deviceLabel}
        {memberGpu.vramBudgetMb != null ? ` · ${memberGpu.vramBudgetMb.toLocaleString()} MiB` : ""}
      </span>
    );
  }
  return <NullCell>无声明</NullCell>;
}

function PoolBoundProjectsCell({
  item,
  scope,
  primaryPoolProjectCountsLoading,
  patchUrl,
}: {
  item: ConsolidatedPoolItem;
  scope: RegistryScope;
  primaryPoolProjectCountsLoading: boolean;
  patchUrl: RegistrySectionProps["patchUrl"];
}): ReactNode {
  if (scope.overview !== null) {
    if (item.boundProjects.length === 0) {
      return <NullCell>未绑定</NullCell>;
    }
    const visible = item.boundProjects.slice(0, 2);
    const overflow = item.boundProjects.length - visible.length;
    return (
      <div className="flex flex-wrap items-center gap-1">
        {visible.map((project) => (
          <Badge key={project.project_id} variant="outline">
            {project.project_name}
          </Badge>
        ))}
        {overflow > 0 && (
          <button
            type="button"
            onClick={() =>
              patchUrl({ registryView: "projects", bindingPool: item.pool.id }, { replace: false })
            }
            className="cursor-pointer rounded border border-border bg-muted/40 px-1.5 py-0.5 font-sans text-xs tabular-nums text-foreground hover:bg-accent"
            title={`查看服务池「${item.pool.name}」关联的全部 ${item.boundProjects.length} 个项目`}
          >
            +{overflow}
          </button>
        )}
      </div>
    );
  }

  if (scope.loading.overview || primaryPoolProjectCountsLoading) {
    return <NullCell>加载中</NullCell>;
  }

  if (item.boundProjectCountFallback !== null) {
    if (item.boundProjectCountFallback === 0) {
      return <NullCell>未绑定</NullCell>;
    }
    return (
      <span className="font-sans text-sm tabular-nums text-foreground">
        {item.boundProjectCountFallback}
      </span>
    );
  }

  return <NullCell>不可用</NullCell>;
}

function PoolMembersSubRows({
  item,
  poolIdentity,
  memberOrdinals,
  scope,
  ledgerFresh,
  onOpenDetail,
  onConfirm,
  onEdit,
}: {
  item: ConsolidatedPoolItem;
  poolIdentity: string;
  memberOrdinals: ReadonlyMap<string, DuplicateNameOrdinal>;
  scope: RegistryScope;
  ledgerFresh: boolean;
  onOpenDetail: (backend: GlobalBackendItem) => void;
  onConfirm: (state: InstanceConfirmState) => void;
  onEdit: (target: GlobalRegistryEditTarget) => void;
}): ReactNode {
  const { pool } = item;
  const subColSpan = scope.isSuperAdmin ? 5 : 4;

  if (item.members.length === 0) {
    return (
      <TableRow className="bg-muted/20">
        <TableCell />
        <TableCell colSpan={subColSpan}>
          <div className="py-2 text-xs text-muted-foreground">该池暂无成员实例</div>
        </TableCell>
      </TableRow>
    );
  }

  return (
    <>
      {item.members.map((entry) => {
        const m = entry.member;
        if (!m) return null;
        const memberBackend = entry.backend;
        const memberOrdinal = memberOrdinals.get(entry.registryId);
        const memberIdentity = identityName(entry.name, "实例", memberOrdinal);
        return (
          <TableRow key={entry.registryId} className="bg-muted/20">
            <TableCell />
            <TableCell colSpan={subColSpan}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-0.5 text-xs">
                <span className="inline-flex min-w-0 items-center gap-1">
                  <span className="font-medium text-foreground">{entry.name}</span>
                  {memberOrdinal && (
                    <Badge variant="outline">
                      同名实例 {memberOrdinal.index}/{memberOrdinal.total}
                    </Badge>
                  )}
                  <CopyValueButton
                    value={entry.registryId}
                    kind="id"
                    label={memberOrdinal ? `复制实例「${memberIdentity}」ID` : "复制实例 ID"}
                  />
                </span>
                {entry.url && (
                  <span
                    className="font-mono max-w-[240px] truncate text-xs text-muted-foreground"
                    title={entry.url}
                  >
                    {entry.url}
                  </span>
                )}
                <Badge variant={trafficBadgeVariant(m.traffic_state)}>
                  {formatTrafficState(m.traffic_state)}
                </Badge>
                <span className="font-sans tabular-nums text-muted-foreground">
                  权重 {scope.isSuperAdmin && m.weight != null ? m.weight : "—"}
                </span>
                {scope.isSuperAdmin && entry.gpuSummary && (
                  <span
                    className="font-sans tabular-nums text-muted-foreground"
                    title={entry.gpuSummary.gpuResourceId}
                  >
                    {entry.gpuSummary.nodeId ?? entry.gpuSummary.deviceLabel}
                    {entry.gpuSummary.vramBudgetMb != null
                      ? ` · ${entry.gpuSummary.vramBudgetMb.toLocaleString()} MiB`
                      : ""}
                  </span>
                )}
                {entry.lastCheckedAt && (
                  <span
                    className="font-sans tabular-nums text-muted-foreground"
                    title={formatDateTime(entry.lastCheckedAt)}
                  >
                    检查 {formatTime(entry.lastCheckedAt)}
                  </span>
                )}
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  {entry.pluginCatalogId && (
                    <Link
                      to={pluginDetailHref(entry.pluginCatalogId)}
                      className="inline-flex h-(--sc-ctrl-h-xs) items-center rounded px-1.5 text-xs font-medium whitespace-nowrap text-foreground no-underline hover:bg-accent"
                    >
                      插件详情
                    </Link>
                  )}
                  {memberBackend && (
                    <Button size="xs" variant="ghost" onClick={() => onOpenDetail(memberBackend)}>
                      详情
                    </Button>
                  )}
                  {scope.isSuperAdmin && (
                    <PoolMemberActions
                      pool={pool}
                      poolIdentity={poolIdentity}
                      member={m}
                      memberIdentity={memberIdentity}
                      memberOrdinal={memberOrdinal}
                      pluginManaged={Boolean(
                        memberBackend && registryEditTarget(memberBackend, null).plugin,
                      )}
                    />
                  )}
                  {scope.isSuperAdmin && memberBackend && (
                    <InstanceActionsMenu
                      backend={memberBackend}
                      poolInfo={{
                        poolId: pool.id,
                        poolName: pool.name,
                        poolEnabled: pool.enabled,
                        member: m,
                      }}
                      routerMode={scope.vm.router_mode}
                      ledgerFresh={ledgerFresh}
                      onConfirm={onConfirm}
                      onEdit={onEdit}
                    />
                  )}
                </div>
              </div>
            </TableCell>
          </TableRow>
        );
      })}
    </>
  );
}

function UnassignedInstancesBlock({
  items,
  scope,
  ledgerFresh,
  showDivider,
  onOpenDetail,
  onConfirm,
  onEdit,
}: {
  items: ConsolidatedMemberItem[];
  scope: RegistryScope;
  ledgerFresh: boolean;
  showDivider: boolean;
  onOpenDetail: (backend: GlobalBackendItem) => void;
  onConfirm: (state: InstanceConfirmState) => void;
  onEdit: (target: GlobalRegistryEditTarget) => void;
}): ReactNode {
  const { isSuperAdmin } = scope;
  return (
    <section
      aria-label="未加入服务池的实例"
      className={
        showDivider ? "flex flex-col gap-2 border-t border-border pt-3" : "flex flex-col gap-2"
      }
    >
      <div className="flex items-center justify-between">
        <h3 className="m-0 text-sm font-semibold text-foreground">
          未加入服务池的实例{" "}
          <span className="font-sans text-xs font-normal tabular-nums text-muted-foreground">
            ({items.length})
          </span>
        </h3>
      </div>
      <div className={listStyles.surface}>
        <div className={listStyles.scroll}>
          <table aria-label="未加入服务池的实例" className={listStyles.table}>
            <thead>
              <TableRow>
                <TableHead>实例</TableHead>
                <TableHead>健康状态</TableHead>
                {isSuperAdmin && <TableHead>GPU</TableHead>}
                <TableHead>最近检查</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </thead>
            <tbody>
              {items.map((entry) => {
                const backend = entry.backend;
                if (!backend) return null;
                return (
                  <TableRow key={entry.registryId}>
                    <TableCell>
                      <div className="flex max-w-[300px] flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-foreground" title={entry.name}>
                            {entry.name}
                          </span>
                          <CopyValueButton value={entry.registryId} kind="id" label="复制实例 ID" />
                        </div>
                        {entry.url && (
                          <span
                            className="font-mono max-w-full truncate text-xs text-muted-foreground"
                            title={entry.url}
                          >
                            {entry.url}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      <RuntimeStatusBadge
                        axis="health"
                        value={registryStateToHealthAxis(backend.state)}
                      />
                    </TableCell>
                    {isSuperAdmin && (
                      <TableCell>
                        {entry.gpuSummary ? (
                          <span
                            className="font-sans text-xs tabular-nums text-foreground"
                            title={entry.gpuSummary.gpuResourceId}
                          >
                            {entry.gpuSummary.nodeId ?? entry.gpuSummary.deviceLabel}
                            {entry.gpuSummary.vramBudgetMb != null
                              ? ` · ${entry.gpuSummary.vramBudgetMb.toLocaleString()} MiB`
                              : ""}
                          </span>
                        ) : (
                          <NullCell>无声明</NullCell>
                        )}
                      </TableCell>
                    )}
                    <TableCell>
                      <span className="font-sans text-xs tabular-nums text-muted-foreground">
                        {formatDateTime(entry.lastCheckedAt)}
                      </span>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {entry.pluginCatalogId && (
                          <Link
                            to={pluginDetailHref(entry.pluginCatalogId)}
                            className="inline-flex h-(--sc-ctrl-h-sm) items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap text-foreground no-underline hover:bg-accent"
                          >
                            插件详情
                          </Link>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => onOpenDetail(backend)}>
                          详情
                        </Button>
                        {isSuperAdmin && (
                          <InstanceActionsMenu
                            backend={backend}
                            poolInfo={null}
                            routerMode={scope.vm.router_mode}
                            ledgerFresh={ledgerFresh}
                            onConfirm={onConfirm}
                            onEdit={onEdit}
                          />
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function PoolActionsMenu({
  pool,
  poolIdentity,
  scope,
  expanded,
  onToggle,
}: {
  pool: PoolViewModel;
  poolIdentity: string;
  scope: RegistryScope;
  expanded: boolean;
  onToggle: () => void;
}): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const drain = useDrainPoolMember();
  const resume = useResumePoolMember();
  const patch = usePatchServicePool();
  const putMember = usePutPoolMember();
  const deletePool = useDeleteServicePool();
  const [addOpen, setAddOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [registryId, setRegistryId] = useState("");
  const [weight, setWeight] = useState("1");
  const [nextName, setNextName] = useState(pool.name);
  const owned = new Set(scope.vm.pools.flatMap((item) => item.members.map((m) => m.registry_id)));
  const candidates = scope.backends.filter(
    (backend) => !owned.has(backend.id) && registryEditTarget(backend, null).plugin,
  );

  const anyActive = pool.members.some((m) => m.traffic_state === "active");
  const anyDraining = pool.members.some((m) => m.traffic_state === "draining");

  const onDrainAll = () => {
    const targets = pool.members.filter((m) => m.traffic_state === "active");
    Promise.all(
      targets.map((m) => drain.mutateAsync({ poolId: pool.id, registryId: m.registry_id })),
    )
      .then(() =>
        pushToast({
          msg: `已对「${poolIdentity}」${targets.length} 个成员发起停流`,
          kind: "success",
        }),
      )
      .catch((e) => pushToast({ msg: "停流失败", sub: (e as Error).message, kind: "warning" }));
  };

  const onResumeAll = () => {
    const targets = pool.members.filter((m) => m.traffic_state === "draining");
    Promise.all(
      targets.map((m) => resume.mutateAsync({ poolId: pool.id, registryId: m.registry_id })),
    )
      .then(() =>
        pushToast({
          msg: `已恢复「${poolIdentity}」${targets.length} 个成员接流`,
          kind: "success",
        }),
      )
      .catch((e) => pushToast({ msg: "恢复接流失败", sub: (e as Error).message, kind: "warning" }));
  };

  const onToggleEnabled = () => {
    patch.mutate(
      { poolId: pool.id, payload: { enabled: !pool.enabled } },
      {
        onSuccess: () =>
          pushToast({
            msg: pool.enabled ? `已停用「${poolIdentity}」` : `已启用「${poolIdentity}」`,
            kind: "success",
          }),
        onError: (e) => pushToast({ msg: "操作失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  type ActionEntry =
    | { id: string; divider: true }
    | { id: string; label: string; icon: IconName; disabled?: boolean; onSelect: () => void };
  const items: ActionEntry[] = [
    {
      id: "toggle-members",
      label: expanded ? "折叠成员" : "展开成员",
      icon: "layers",
      onSelect: onToggle,
    },
    {
      id: "add-member",
      label: "添加成员",
      icon: "plus",
      disabled: candidates.length === 0,
      onSelect: () => setAddOpen(true),
    },
    {
      id: "rename-pool",
      label: "重命名",
      icon: "edit",
      onSelect: () => {
        setNextName(pool.name);
        setRenameOpen(true);
      },
    },
    { id: "div-1", divider: true },
    {
      id: "drain",
      label: "暂停接流（全部 active 成员）",
      icon: "pause",
      disabled: !anyActive || drain.isPending,
      onSelect: onDrainAll,
    },
    {
      id: "resume",
      label: "恢复接流（全部 draining 成员）",
      icon: "play",
      disabled: !anyDraining || resume.isPending,
      onSelect: onResumeAll,
    },
    { id: "div-2", divider: true },
    {
      id: "toggle-enabled",
      label: pool.enabled ? "停用服务池" : "启用服务池",
      icon: pool.enabled ? "circleDot" : "checkCircle",
      disabled: patch.isPending,
      onSelect: onToggleEnabled,
    },
    {
      id: "delete-pool",
      label: "删除服务池",
      icon: "trash",
      disabled: pool.members.length > 0,
      onSelect: () => setDeleteOpen(true),
    },
  ];

  const submitMember = () => {
    if (!registryId) return;
    putMember.mutate(
      { poolId: pool.id, registryId, payload: { weight: Number(weight) } },
      {
        onSuccess: () => {
          pushToast({ msg: "已添加服务池成员", kind: "success" });
          setAddOpen(false);
          setRegistryId("");
          setWeight("1");
        },
        onError: (error) =>
          pushToast({ msg: "添加成员失败", sub: (error as Error).message, kind: "warning" }),
      },
    );
  };

  return (
    <>
      <Menu modal={false}>
        <MenuTrigger
          render={(props) => (
            <Button
              {...props}
              size="sm"
              variant="ghost"
              onClick={(e) => {
                e.stopPropagation();
                props.onClick?.(e);
              }}
              aria-label={poolIdentity !== pool.name ? `服务池操作：${poolIdentity}` : undefined}
              title="服务池操作"
            >
              <Icon name="more" size={11} />
              操作
            </Button>
          )}
        />
        <MenuContent
          render={<ScrollArea />}
          align="end"
          sideOffset={4}
          collisionPadding={8}
          className="z-popover max-h-[var(--available-height)] min-w-[200px] overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md outline-none"
        >
          {items.map((item) =>
            "divider" in item ? (
              <MenuSeparator key={item.id} className="my-1 h-px bg-border" />
            ) : (
              <MenuItem
                key={item.id}
                label={item.label}
                disabled={item.disabled}
                onSelect={item.onSelect}
                className="flex min-h-(--sc-ctrl-h-sm) cursor-pointer items-center gap-2 rounded-sm px-(--sc-ctrl-px-sm) py-1 text-left text-sm font-normal text-popover-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50"
              >
                <MenuItemIcon>
                  <Icon name={item.icon} size={13} />
                </MenuItemIcon>
                {item.label}
              </MenuItem>
            ),
          )}
        </MenuContent>
      </Menu>
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>向「{poolIdentity}」添加成员</DialogTitle>
            <DialogDescription>只能加入尚未归属其他服务池且能力指纹一致的实例。</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid gap-2">
              <span className="text-sm font-medium">实例</span>
              <Select
                label="实例"
                placeholder="选择实例"
                value={registryId || null}
                onValueChange={setRegistryId}
                items={candidates.map((backend) => ({ value: backend.id, label: backend.name }))}
              />
            </div>
            <div className="grid gap-2">
              <label htmlFor={`member-weight-${pool.id}`} className="text-sm font-medium">
                权重
              </label>
              <Input
                id={`member-weight-${pool.id}`}
                type="number"
                min={1}
                max={100}
                value={weight}
                onChange={(event) => setWeight(event.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setAddOpen(false)}>
              取消
            </Button>
            <Button onClick={submitMember} disabled={!registryId || putMember.isPending}>
              添加
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重命名服务池「{poolIdentity}」</DialogTitle>
            <DialogDescription>名称仅用于展示，不改变服务池 ID 或路由成员。</DialogDescription>
          </DialogHeader>
          <Input value={nextName} onChange={(event) => setNextName(event.target.value)} autoFocus />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRenameOpen(false)}>
              取消
            </Button>
            <Button
              disabled={!nextName.trim() || patch.isPending}
              onClick={() =>
                patch.mutate(
                  { poolId: pool.id, payload: { name: nextName.trim() } },
                  {
                    onSuccess: () => {
                      setRenameOpen(false);
                      pushToast({ msg: `服务池「${poolIdentity}」已重命名`, kind: "success" });
                    },
                    onError: (error) =>
                      pushToast({
                        msg: "服务池重命名失败",
                        sub: (error as Error).message,
                        kind: "warning",
                      }),
                  },
                )
              }
            >
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除服务池「{poolIdentity}」</AlertDialogTitle>
            <AlertDialogDescription>仅空服务池可删除，此操作不可撤销。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() =>
                deletePool.mutate(pool.id, {
                  onSuccess: () => setDeleteOpen(false),
                  onError: (error) =>
                    pushToast({
                      msg: "删除服务池失败",
                      sub: (error as Error).message,
                      kind: "warning",
                    }),
                })
              }
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function PoolMemberActions({
  pool,
  poolIdentity,
  member,
  memberIdentity,
  memberOrdinal,
  pluginManaged,
}: {
  pool: PoolViewModel;
  poolIdentity: string;
  member: PoolViewModel["members"][number];
  memberIdentity: string;
  memberOrdinal?: DuplicateNameOrdinal;
  pluginManaged: boolean;
}): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const put = usePutPoolMember();
  const remove = useRemovePoolMember();
  const [editOpen, setEditOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [weight, setWeight] = useState(String(member.weight ?? 1));
  return (
    <>
      {pluginManaged && (
        <>
          <Button
            size="xs"
            variant="ghost"
            aria-label={memberOrdinal ? `编辑实例「${memberIdentity}」权重` : undefined}
            onClick={() => setEditOpen(true)}
          >
            编辑权重
          </Button>
          {member.traffic_state === "disabled" && (
            <Button
              size="xs"
              variant="ghost"
              aria-label={memberOrdinal ? `审核实例「${memberIdentity}」能力变更` : undefined}
              onClick={() => setReviewOpen(true)}
            >
              审核能力变更
            </Button>
          )}
        </>
      )}
      <Button
        size="xs"
        variant="ghost"
        aria-label={memberOrdinal ? `移除实例「${memberIdentity}」` : undefined}
        onClick={() => setRemoveOpen(true)}
      >
        移除
      </Button>
      <CapabilityDriftReviewDialog
        open={reviewOpen}
        onOpenChange={setReviewOpen}
        poolId={pool.id}
        poolName={poolIdentity}
        poolEnabled={pool.enabled}
        registryId={member.registry_id}
        registryName={memberIdentity}
      />
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑「{memberIdentity}」权重</DialogTitle>
            <DialogDescription>服务池「{poolIdentity}」中的实例。</DialogDescription>
          </DialogHeader>
          <Input
            type="number"
            min={1}
            max={100}
            value={weight}
            onChange={(event) => setWeight(event.target.value)}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditOpen(false)}>
              取消
            </Button>
            <Button
              onClick={() =>
                put.mutate(
                  {
                    poolId: pool.id,
                    registryId: member.registry_id,
                    payload: { weight: Number(weight) },
                  },
                  {
                    onSuccess: () => setEditOpen(false),
                    onError: (error) =>
                      pushToast({
                        msg: "权重更新失败",
                        sub: (error as Error).message,
                        kind: "warning",
                      }),
                  },
                )
              }
            >
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={removeOpen} onOpenChange={setRemoveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              从服务池「{poolIdentity}」移除实例「{memberIdentity}」
            </AlertDialogTitle>
            <AlertDialogDescription>
              成员须先停流；服务端会确认后台任务已结束，再解除成员关系。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() =>
                remove.mutate(
                  { poolId: pool.id, registryId: member.registry_id },
                  {
                    onSuccess: () => setRemoveOpen(false),
                    onError: (error) =>
                      pushToast({
                        msg: "移除成员失败",
                        sub: (error as Error).message,
                        kind: "warning",
                      }),
                  },
                )
              }
            >
              移除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
