import { listStyles } from "@/components/ui/listStyles";
import { CopyableError } from "@/components/ui/CopyableError";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import type { VirtualListHandle } from "@/components/ui/VirtualListViewport";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon, type IconName } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { TableCell, TableHead, TableRow } from "@/components/shadcn/ui/table";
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
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/shadcn/ui/sheet";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { SearchInput } from "@/components/ui/SearchInput";
import { CopyValueButton } from "@/components/ui/CopyValueButton";

import type { GlobalBackendItem } from "@/api/adminMlIntegrations";
import { formatDateTime, gpuClaimOf, NO_LIMIT, registryStateToHealthAxis } from "./registryShared";
import {
  formatRoutingModeDiff,
  formatTrafficState,
  pluginDetailHref,
  resolvePluginCatalogIdForBackend,
} from "./registryModel";
import { EmptyState, LoadingState, NullCell, UrlIssueChips } from "./registryUi";
import { CapabilityDriftReviewDialog } from "./CapabilityDriftReviewDialog";
import type { RegistryScope, RegistrySectionProps } from "./registryTypes";
import type { MemberViewModel } from "../runtimeTopology";
import { evaluateUnloadGate } from "../runtimeTopology";
import { urlIssuesForView } from "../marketUrlState";
import { RuntimeStatusBadge } from "../runtime/RuntimeStatusBadge";
import { GlobalBackendFormModal, type GlobalRegistryEditTarget } from "../GlobalBackendFormModal";
import {
  useDeleteRegistry,
  useDrainPoolMember,
  useRegistryHealth,
  useRegistryUnload,
  useResumePoolMember,
} from "../useGlobalRegistry";

export interface InstanceDetailState {
  backend: GlobalBackendItem;
}

export interface InstanceConfirmState {
  kind: "unload" | "delete";
  backend: GlobalBackendItem;
}

export interface InstancePoolInfo {
  poolId: string;
  poolName: string;
  poolEnabled: boolean;
  member: MemberViewModel | null;
}

export function BackendInstancesSection({
  scope,
  url,
  patchUrl,
  urlIssues,
  onOpenRegister,
}: RegistrySectionProps & { onOpenRegister?: () => void }): ReactNode {
  const { isSuperAdmin, backends, loading } = scope;
  const [confirm, setConfirm] = useState<InstanceConfirmState | null>(null);
  const [editTarget, setEditTarget] = useState<GlobalRegistryEditTarget | null>(null);
  const [editOpen, setEditOpen] = useState(false);

  const registryToPool = useMemo(() => buildRegistryPoolLookup(scope), [scope]);
  const focusPool = url.instancePool
    ? (scope.vm.pools.find((p) => p.id === url.instancePool) ?? null)
    : null;
  const focusPoolUnknown = Boolean(url.instancePool) && !loading.backends && !focusPool;

  const focusInstanceId = url.instanceId;
  const detailBackend = backends.find((b) => b.id === focusInstanceId);
  const detail: InstanceDetailState | null = detailBackend ? { backend: detailBackend } : null;

  const closeDetail = () => {
    if (url.instanceId) patchUrl({ instanceId: "" });
  };

  const rows = useMemo(() => {
    return backends.filter((b) => {
      if (url.instancePool && registryToPool.get(b.id)?.poolId !== url.instancePool) {
        return false;
      }
      if (url.instanceQ) {
        const q = url.instanceQ.trim().toLowerCase();
        const hay = `${b.name} ${b.url} ${b.id} ${b.source_project_name ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (url.instanceHealth !== "all") {
        const axis = registryStateToHealthAxis(b.state);
        if (axis !== url.instanceHealth) return false;
      }
      return true;
    });
  }, [backends, url.instanceQ, url.instanceHealth, url.instancePool, registryToPool]);

  const tableHandleRef = useRef<VirtualListHandle>(null);

  useEffect(() => {
    if (!focusInstanceId) return;
    const index = rows.findIndex((backend) => backend.id === focusInstanceId);
    if (index >= 0) tableHandleRef.current?.scrollToIndex(index, "center");
  }, [focusInstanceId, rows]);

  if (loading.backends) {
    return <LoadingState label="加载实例列表…" />;
  }

  if (backends.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        <InstanceToolbar
          scope={scope}
          url={url}
          patchUrl={patchUrl}
          urlIssues={urlIssues}
          onOpenRegister={onOpenRegister}
        />
        <EmptyState
          icon="bot"
          message="尚无注册实例"
          hint={isSuperAdmin && onOpenRegister ? "点击「注册实例」添加。" : undefined}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <InstanceToolbar
        scope={scope}
        url={url}
        patchUrl={patchUrl}
        urlIssues={urlIssues}
        onOpenRegister={onOpenRegister}
      />
      {focusPool && (
        <div className="flex flex-wrap items-center gap-2">
          <ActiveFilterChip
            label={`仅显示服务池「${focusPool.name}」的实例`}
            onRemove={() => patchUrl({ instancePool: "" })}
          />
        </div>
      )}
      {focusPoolUnknown && (
        <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <span>对象不存在或当前不可访问（instance_pool={url.instancePool}）</span>
          <Button size="sm" variant="ghost" onClick={() => patchUrl({ instancePool: "" })}>
            移除定位
          </Button>
        </div>
      )}
      {focusInstanceId && !backends.some((b) => b.id === focusInstanceId) && (
        <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <span>对象不存在或当前不可访问（instance_id={focusInstanceId}）</span>
          <Button size="sm" variant="ghost" onClick={() => patchUrl({ instanceId: "" })}>
            移除定位
          </Button>
        </div>
      )}
      <VirtualTableViewport
        items={rows}
        getItemKey={(b) => b.id}
        columnCount={6}
        estimateSize={64}
        pinnedKey={focusInstanceId || undefined}
        handleRef={tableHandleRef}
        tableAriaLabel="注册实例"
        className={`${listStyles.surface} max-h-[min(60dvh,36rem)]`}
        tableClassName={listStyles.table}
        header={
          <TableRow>
            <TableHead>实例</TableHead>
            <TableHead>所属服务池</TableHead>
            <TableHead>健康及路由</TableHead>
            <TableHead>并发 / GPU</TableHead>
            <TableHead>最近检查</TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        }
        empty={
          <TableRow>
            <TableCell colSpan={6}>
              <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
                没有匹配的实例
              </div>
            </TableCell>
          </TableRow>
        }
        renderRow={(b) => (
          <InstanceRow
            key={b.id}
            backend={b}
            scope={scope}
            poolInfo={registryToPool.get(b.id) ?? null}
            onOpenDetail={(backend) => {
              patchUrl({ instanceId: backend.id }, { replace: false });
            }}
            onConfirm={setConfirm}
            onEdit={(target) => {
              setEditTarget(target);
              setEditOpen(true);
            }}
          />
        )}
      />

      <InstanceDetailSheet detail={detail} scope={scope} onClose={closeDetail} />

      <InstanceConfirmDialog confirm={confirm} scope={scope} onClose={() => setConfirm(null)} />

      <GlobalBackendFormModal
        open={editOpen}
        backend={editTarget}
        onClose={() => setEditOpen(false)}
      />
    </div>
  );
}

const INSTANCE_HEALTH_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部" },
  { value: "healthy", label: "健康" },
  { value: "degraded", label: "降级" },
  { value: "offline", label: "离线" },
  { value: "unknown", label: "未知" },
];

function InstanceToolbar({
  scope,
  url,
  patchUrl,
  urlIssues,
  onOpenRegister,
}: RegistrySectionProps & { onOpenRegister?: () => void }): ReactNode {
  const [filterOpen, setFilterOpen] = useState(false);
  const activeCount = Number(url.instanceHealth !== "all") + Number(Boolean(url.instancePool));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <SearchInput
          ariaLabel="搜索实例"
          placeholder="搜索名称 / ID / URL"
          value={url.instanceQ}
          onChange={(value) => patchUrl({ instanceQ: value })}
          width={240}
        />
        <FilterPanel
          open={filterOpen}
          onOpenChange={setFilterOpen}
          trigger={<FilterTrigger count={activeCount} />}
          title="筛选实例"
          className="w-72"
          footer={
            activeCount > 0 ? (
              <div className="flex justify-end">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => patchUrl({ instanceHealth: "all", instancePool: "" })}
                >
                  清除条件
                </Button>
              </div>
            ) : undefined
          }
        >
          <FilterCombobox
            label="按健康状态筛选实例"
            placeholder="筛选健康状态"
            options={INSTANCE_HEALTH_OPTIONS}
            value={url.instanceHealth}
            emptyValue="all"
            onValueChange={(next) =>
              patchUrl({
                instanceHealth: (next ?? "all") as typeof url.instanceHealth,
              })
            }
            className="w-full"
          />
        </FilterPanel>
        {scope.isSuperAdmin && onOpenRegister && (
          <Button size="sm" variant="primary" onClick={onOpenRegister}>
            <Icon name="plus" size={11} />
            注册实例
          </Button>
        )}
      </div>
      {url.instanceHealth !== "all" && (
        <div className="flex flex-wrap gap-1.5">
          <ActiveFilterChip
            label="健康状态"
            value={
              INSTANCE_HEALTH_OPTIONS.find((opt) => opt.value === url.instanceHealth)?.label ??
              url.instanceHealth
            }
            onClick={() => setFilterOpen(true)}
            onRemove={() => patchUrl({ instanceHealth: "all" })}
          />
        </div>
      )}
      <UrlIssueChips
        issues={urlIssuesForView(urlIssues, "instances")}
        onDismiss={(key) => {
          if (key === "instance_health") patchUrl({ instanceHealth: "all" });
        }}
      />
    </div>
  );
}

function InstanceRow({
  backend,
  scope,
  poolInfo,
  onOpenDetail,
  onConfirm,
  onEdit,
}: {
  backend: GlobalBackendItem;
  scope: RegistryScope;
  poolInfo: InstancePoolInfo | null;
  onOpenDetail: (b: GlobalBackendItem) => void;
  onConfirm: (s: InstanceConfirmState) => void;
  onEdit: (target: GlobalRegistryEditTarget) => void;
}): ReactNode {
  const { isSuperAdmin } = scope;
  const member = poolInfo?.member ?? null;
  const trafficState = member?.traffic_state ?? null;
  const claim = gpuClaimOf(backend);
  const maxConcurrency = backend.extra_params?.max_concurrency;

  return (
    <TableRow>
      <TableCell>
        <div className="flex max-w-[260px] flex-col gap-0.5">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-medium" title={backend.name}>
              {backend.name}
            </span>
            <CopyValueButton value={backend.id} kind="id" label="复制实例 ID" />
            <Badge variant="outline" className="shrink-0 text-muted-foreground">
              {backend.source_project_name || "env"}
            </Badge>
          </div>
          <span
            className="font-mono max-w-full truncate text-xs text-muted-foreground"
            title={backend.url}
          >
            {backend.url}
          </span>
        </div>
      </TableCell>
      <TableCell>
        {poolInfo?.poolId ? (
          <div className="flex items-center gap-1">
            <span className="text-sm">{poolInfo.poolName}</span>
            <CopyValueButton value={poolInfo.poolId} kind="id" label="复制服务池 ID" />
          </div>
        ) : (
          <NullCell>未纳管</NullCell>
        )}
      </TableCell>
      <TableCell>
        <TrafficStateCell
          axis={registryStateToHealthAxis(backend.state)}
          trafficState={trafficState}
          routing={member?.routing ?? "unknown"}
        />
      </TableCell>
      <TableCell>
        <div className="flex flex-col gap-0.5">
          <span className="text-sm">
            {typeof maxConcurrency === "number" ? (
              maxConcurrency
            ) : (
              <NullCell>并发 {NO_LIMIT}</NullCell>
            )}
          </span>
          {isSuperAdmin &&
            (claim ? (
              <span
                className="font-mono text-xs text-muted-foreground"
                title={`${claim.gpu_resource_id} · ${claim.vram_budget_mb} MiB`}
              >
                GPU {claim.gpu_resource_id}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">无 GPU 声明</span>
            ))}
        </div>
      </TableCell>
      <TableCell>
        <span className="text-xs text-muted-foreground">
          {formatDateTime(backend.last_checked_at)}
        </span>
      </TableCell>
      <TableCell className="text-right">
        <div className="flex items-center justify-end gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => onOpenDetail(backend)} title="详情">
            <Icon name="info" size={11} />
            详情
          </Button>
          {isSuperAdmin && (
            <InstanceActionsMenu
              backend={backend}
              poolInfo={poolInfo}
              routerMode={scope.vm.router_mode}
              ledgerFresh={
                scope.vm.sources.find((source) => source.name === "router_ledger")?.stale === false
              }
              onConfirm={onConfirm}
              onEdit={onEdit}
            />
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}

function TrafficStateCell({
  axis,
  trafficState,
  routing,
}: {
  axis: "healthy" | "degraded" | "offline" | "unknown";
  trafficState: MemberViewModel["traffic_state"] | null;
  routing: MemberViewModel["routing"];
}): ReactNode {
  return (
    <div className="flex flex-wrap items-center gap-1">
      <RuntimeStatusBadge axis="health" value={axis} />
      {trafficState && (
        <Badge variant="outline" className="w-fit">
          {formatTrafficState(trafficState)}
        </Badge>
      )}
      {routing !== "routable" && <RuntimeStatusBadge axis="routing" value={routing} />}
    </div>
  );
}

export function InstanceActionsMenu({
  backend,
  poolInfo,
  routerMode,
  ledgerFresh,
  onConfirm,
  onEdit,
}: {
  backend: GlobalBackendItem;
  poolInfo: InstancePoolInfo | null;
  routerMode: RegistryScope["vm"]["router_mode"];
  ledgerFresh: boolean;
  onConfirm: (s: InstanceConfirmState) => void;
  onEdit: (target: GlobalRegistryEditTarget) => void;
}): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const health = useRegistryHealth();
  const drain = useDrainPoolMember();
  const resume = useResumePoolMember();
  const [reviewOpen, setReviewOpen] = useState(false);

  const poolId = poolInfo?.poolId ?? null;
  const member = poolInfo?.member ?? null;
  const unloadGate = member ? evaluateUnloadGate(member, routerMode, ledgerFresh) : null;

  const onHealth = () => {
    health.mutate(backend.id, {
      onSuccess: (res) =>
        pushToast({
          msg:
            res.status === "ok"
              ? `「${res.backend_name}」健康检查通过`
              : `「${res.backend_name}」检查失败`,
          kind: res.status === "ok" ? "success" : "warning",
        }),
      onError: (e) =>
        pushToast({ msg: "健康检查失败", sub: (e as Error).message, kind: "warning" }),
    });
  };

  const onEditClick = () => {
    onEdit({
      id: backend.id,
      name: backend.name,
      url: backend.url,
      auth_method: backend.auth_method,
      gpu_resource_id: backend.gpu_resource_id,
      vram_budget_mb: backend.vram_budget_mb,
      eviction_priority: backend.eviction_priority ?? 0,
    });
  };

  const onDrain = () => {
    if (!poolId) {
      pushToast({ msg: "实例未纳管到服务池，无法停流", kind: "warning" });
      return;
    }
    drain.mutate(
      { poolId, registryId: backend.id },
      {
        onSuccess: () => pushToast({ msg: `已对「${backend.name}」发起停流`, kind: "success" }),
        onError: (e) => pushToast({ msg: "停流失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  const onResume = () => {
    if (!poolId) {
      pushToast({ msg: "实例未纳管到服务池，无法恢复", kind: "warning" });
      return;
    }
    resume.mutate(
      { poolId, registryId: backend.id },
      {
        onSuccess: () => pushToast({ msg: `已恢复「${backend.name}」接流`, kind: "success" }),
        onError: (e) =>
          pushToast({ msg: "恢复接流失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  const memberTraffic = member?.traffic_state ?? null;
  type ActionEntry =
    | { id: string; divider: true }
    | { id: string; label: string; icon: IconName; disabled?: boolean; onSelect: () => void };
  const items: ActionEntry[] = [
    {
      id: "health",
      label: "健康检查",
      icon: "activity",
      disabled: health.isPending,
      onSelect: onHealth,
    },
    {
      id: "edit",
      label: "编辑",
      icon: "edit",
      onSelect: onEditClick,
    },
    { id: "div-1", divider: true },
    {
      id: "drain",
      label: "暂停接流",
      icon: "pause",
      disabled: !poolId || memberTraffic !== "active" || drain.isPending,
      onSelect: onDrain,
    },
    {
      id: "resume",
      label: "恢复接流",
      icon: "play",
      disabled: !poolId || memberTraffic !== "draining" || resume.isPending,
      onSelect: onResume,
    },
    ...(memberTraffic === "disabled"
      ? [
          {
            id: "review-capability-drift",
            label: "审核能力变更",
            icon: "shield" as IconName,
            onSelect: () => setReviewOpen(true),
          },
        ]
      : []),
    { id: "div-2", divider: true },
    {
      id: "unload",
      label: "卸载",
      icon: "box",
      disabled: unloadGate !== null && !unloadGate.can_unload,
      onSelect: () => onConfirm({ kind: "unload", backend }),
    },
    {
      id: "delete",
      label: "删除",
      icon: "trash",
      onSelect: () => onConfirm({ kind: "delete", backend }),
    },
  ];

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
              aria-label="实例操作"
              title="实例操作"
            >
              <Icon name="more" size={11} />
            </Button>
          )}
        />
        <MenuContent
          render={<ScrollArea />}
          align="end"
          sideOffset={4}
          collisionPadding={8}
          className="z-popover max-h-[var(--available-height)] min-w-[180px] overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-md outline-none"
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
      {poolInfo && memberTraffic === "disabled" && (
        <CapabilityDriftReviewDialog
          open={reviewOpen}
          onOpenChange={setReviewOpen}
          poolId={poolInfo.poolId}
          poolName={poolInfo.poolName}
          poolEnabled={poolInfo.poolEnabled}
          registryId={backend.id}
          registryName={backend.name}
        />
      )}
    </>
  );
}

export function InstanceConfirmDialog({
  confirm,
  scope,
  onClose,
}: {
  confirm: InstanceConfirmState | null;
  scope: RegistryScope;
  onClose: () => void;
}): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const del = useDeleteRegistry();
  const unload = useRegistryUnload();

  if (!confirm) return null;
  const { kind, backend } = confirm;
  const member = findMemberByRegistry(scope, backend.id);
  const ledgerFresh =
    scope.vm.sources.find((source) => source.name === "router_ledger")?.stale === false;
  const unloadGate =
    kind === "unload" && member
      ? evaluateUnloadGate(member, scope.vm.router_mode, ledgerFresh)
      : null;
  const unloadBlocked = unloadGate !== null && !unloadGate.can_unload;

  const onConfirm = () => {
    if (kind === "delete") {
      del.mutate(backend.id, {
        onSuccess: () => {
          pushToast({ msg: `已删除「${backend.name}」`, kind: "success" });
          onClose();
        },
        onError: (e) => {
          const err = e as { status?: number; message?: string };
          pushToast({
            msg: err.status === 409 ? "存在运行中的预标任务，无法删除" : "删除失败",
            sub: err.status === 409 ? err.message : (e as Error).message,
            kind: "warning",
          });
          onClose();
        },
      });
    } else {
      unload.mutate(backend.id, {
        onSuccess: () => {
          pushToast({ msg: `已对「${backend.name}」发起卸载`, kind: "success" });
          onClose();
        },
        onError: (e) => pushToast({ msg: "卸载失败", sub: (e as Error).message, kind: "warning" }),
      });
    }
  };

  const submitting = del.isPending || unload.isPending;

  return (
    <AlertDialog
      open={!!confirm}
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {kind === "delete" ? "删除实例" : "卸载实例"}「{backend.name}」
          </AlertDialogTitle>
          <AlertDialogDescription
            render={<div />}
            className="flex flex-col gap-2 text-sm text-foreground"
          >
            {kind === "delete" ? (
              <p>
                确认删除实例？此操作不可撤销，且仅在没有运行中预标任务时可成功。删除前请先解除服务池成员关系。
              </p>
            ) : (
              <>
                <p>卸载会释放模型资源，服务端将先核验停止接流和后台任务状态。</p>
                {unloadBlocked && (
                  <div className="flex items-start gap-1.5 rounded-md border border-status-caution bg-status-caution-soft px-2.5 py-2 text-xs text-status-caution">
                    <Icon name="warning" size={12} className="mt-0.5 flex-shrink-0" />
                    <span>{unloadGate.reasons.join("；")}</span>
                  </div>
                )}
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={submitting}>取消</AlertDialogCancel>
          <AlertDialogAction
            variant={kind === "delete" ? "destructive" : "default"}
            disabled={submitting || unloadBlocked}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            {submitting
              ? kind === "delete"
                ? "删除中..."
                : "卸载中..."
              : kind === "delete"
                ? "确认删除"
                : "确认卸载"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function InstanceDetailSheet({
  detail,
  scope,
  onClose,
}: {
  detail: InstanceDetailState | null;
  scope: RegistryScope;
  onClose: () => void;
}): ReactNode {
  const pluginCatalogId = detail ? resolvePluginCatalogIdForBackend(detail.backend) : null;
  return (
    <Sheet open={!!detail} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-[min(560px,100vw)] sm:max-w-[560px]">
        <SheetHeader>
          <SheetTitle>{detail?.backend.name ?? ""}</SheetTitle>
          <SheetDescription>实例身份、服务池关系、GPU 配置与健康诊断</SheetDescription>
          {pluginCatalogId && (
            <div className="pt-1">
              <Link
                to={pluginDetailHref(pluginCatalogId)}
                className="inline-flex items-center gap-1 text-xs font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
              >
                在插件详情页查看完整运维 →
              </Link>
            </div>
          )}
        </SheetHeader>
        {detail && (
          <DetailBody
            backend={detail.backend}
            poolInfo={buildRegistryPoolLookup(scope).get(detail.backend.id) ?? null}
            isSuperAdmin={scope.isSuperAdmin}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

function DetailBody({
  backend,
  poolInfo,
  isSuperAdmin,
}: {
  backend: GlobalBackendItem;
  poolInfo: InstancePoolInfo | null;
  isSuperAdmin: boolean;
}): ReactNode {
  const gpuConfig = backend.gpu_config;
  const member = poolInfo?.member ?? null;
  return (
    <ScrollArea tabIndex={0} className="overflow-auto h-[calc(100vh-8rem)]">
      <div className="flex flex-col gap-4 px-4 pb-8 text-sm">
        <DetailSection title="基本">
          <DetailRow label="实例 ID">
            <CopyValueButton value={backend.id} kind="id" label="复制实例 ID" />
          </DetailRow>
          <DetailRow label="URL">
            <span className="font-mono text-xs">{backend.url}</span>
          </DetailRow>
          <DetailRow label="状态">
            <RuntimeStatusBadge axis="health" value={registryStateToHealthAxis(backend.state)} />
          </DetailRow>
          <DetailRow label="来源">
            <span>{backend.source_project_name || "—"}</span>
          </DetailRow>
          <DetailRow label="所属服务池">
            {poolInfo ? (
              <span className="inline-flex items-center gap-1 text-xs">
                <span>{poolInfo.poolName}</span>
                <CopyValueButton value={poolInfo.poolId} kind="id" label="复制服务池 ID" />
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">未纳管</span>
            )}
          </DetailRow>
          {isSuperAdmin && member && (
            <DetailRow label="接流状态">
              <span className="font-sans text-xs tabular-nums">
                {formatTrafficState(member.traffic_state)}
                {member.weight != null && ` · 权重 ${member.weight}`}
              </span>
            </DetailRow>
          )}
          {isSuperAdmin && member && (
            <DetailRow label="路由">
              <RuntimeStatusBadge axis="routing" value={member.routing} />
            </DetailRow>
          )}
          <DetailRow label="最大并发">
            <span className="font-sans text-xs tabular-nums">
              {typeof backend.extra_params?.max_concurrency === "number"
                ? backend.extra_params.max_concurrency
                : "未声明"}
            </span>
          </DetailRow>
          <DetailRow label="最近检查">
            <span className="font-sans text-xs tabular-nums text-muted-foreground">
              {formatDateTime(backend.last_checked_at)}
            </span>
          </DetailRow>
        </DetailSection>

        {gpuConfig && (
          <DetailSection title="GPU 仲裁">
            <DetailRow label="资源">
              <span className={backend.gpu_resource_id ? "font-mono text-xs" : "text-xs"}>
                {backend.gpu_resource_id || "无声明"}
              </span>
            </DetailRow>
            <DetailRow label="静态预算">
              <span className="font-sans text-xs tabular-nums">
                {backend.vram_budget_mb != null ? backend.vram_budget_mb.toLocaleString() : "—"} /{" "}
                {gpuConfig.allocatable_mb != null ? gpuConfig.allocatable_mb.toLocaleString() : "—"}{" "}
                MiB
              </span>
            </DetailRow>
            <DetailRow label="仲裁模式">
              <Badge variant="outline" className="font-mono">
                {formatRoutingModeDiff(
                  gpuConfig.desired_mode ?? "off",
                  gpuConfig.effective_mode ?? "off",
                )}
              </Badge>
            </DetailRow>
            {gpuConfig.rollout_state && (
              <DetailRow label="rollout">
                <Badge variant="outline">{gpuConfig.rollout_state}</Badge>
              </DetailRow>
            )}
          </DetailSection>
        )}

        {gpuConfig?.diagnostics && gpuConfig.diagnostics.length > 0 && (
          <DetailSection title="GPU 诊断">
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
              {gpuConfig.diagnostics.map((d, i) => (
                <li key={`${d.code}-${i}`} className="flex items-start gap-1.5">
                  <Badge
                    variant={
                      d.level === "critical" || d.level === "blocker"
                        ? "danger"
                        : d.level === "warning"
                          ? "warning"
                          : "outline"
                    }
                  >
                    {d.level}
                  </Badge>
                  <span>
                    <CopyableError message={d.message} />
                  </span>
                </li>
              ))}
            </ul>
          </DetailSection>
        )}

        {backend.health_meta && (
          <DetailSection title="健康自报">
            {backend.health_meta.model_version && (
              <DetailRow label="model_version">
                <span className="font-mono text-xs">{backend.health_meta.model_version}</span>
              </DetailRow>
            )}
            {backend.health_meta.capabilities && (
              <DetailRow label="能力">
                <div className="flex flex-wrap gap-1">
                  {backend.health_meta.capabilities.modalities.map((m) => (
                    <Badge key={m} variant="ai">
                      {m}
                    </Badge>
                  ))}
                </div>
              </DetailRow>
            )}
            {backend.health_meta.compute && (
              <DetailRow label="compute">
                <span className="text-xs text-muted-foreground">
                  {backend.health_meta.compute.effective_device ??
                    backend.health_meta.compute.configured_device ??
                    "—"}
                  {backend.health_meta.compute.effective_provider
                    ? ` · ${backend.health_meta.compute.effective_provider}`
                    : ""}
                </span>
              </DetailRow>
            )}
          </DetailSection>
        )}
      </div>
    </ScrollArea>
  );
}

function DetailSection({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <section className="flex flex-col gap-2">
      <h4 className="m-0 text-xs font-semibold text-muted-foreground">{title}</h4>
      <div className="flex flex-col gap-1.5">{children}</div>
    </section>
  );
}

function DetailRow({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="w-24 flex-shrink-0 text-xs text-muted-foreground">{label}</span>
      <div className="min-w-0 flex-1 text-right">{children}</div>
    </div>
  );
}

function buildRegistryPoolLookup(scope: RegistryScope): Map<string, InstancePoolInfo> {
  const out = new Map<string, InstancePoolInfo>();
  for (const pool of scope.vm.pools) {
    for (const member of pool.members) {
      out.set(member.registry_id, {
        poolId: pool.id,
        poolName: pool.name,
        poolEnabled: pool.enabled,
        member,
      });
    }
  }
  return out;
}

function findMemberByRegistry(scope: RegistryScope, registryId: string): MemberViewModel | null {
  for (const pool of scope.vm.pools) {
    for (const member of pool.members) {
      if (member.registry_id === registryId) return member;
    }
  }
  return null;
}
