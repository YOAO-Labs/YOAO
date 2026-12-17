import { listStyles } from "@/components/ui/listStyles";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import type { VirtualListHandle } from "@/components/ui/VirtualListViewport";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { TableCell, TableHead, TableRow } from "@/components/shadcn/ui/table";
import { Progress } from "@/components/shadcn/ui/progress";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { SearchInput } from "@/components/ui/SearchInput";
import { gpuSchedulingModeDescription, gpuSchedulingModeLabel } from "@/utils/inferenceErrorCopy";

import type {
  GPUArbiterResourceItem,
  GPUArbiterResourcesResponse,
  GlobalBackendItem,
} from "@/api/adminMlIntegrations";
import {
  formatRoutingModeDiff,
  formatShortGpuId,
  pluginDetailHref,
  resolvePluginCatalogIdForBackend,
} from "./registryModel";
import { urlIssuesForView } from "../marketUrlState";
import { EmptyState, LoadingState, NullCell, UrlIssueChips } from "./registryUi";
import type { RegistryScope, RegistrySectionProps } from "./registryTypes";
import type { Diagnostic } from "../runtimeTopology";
import { DiagnosticBadge } from "../runtime/DiagnosticBadge";

type GpuStatus = GPUArbiterResourceItem["status"];

const GPU_STATUS_VARIANT: Record<GpuStatus, "success" | "accent" | "warning" | "danger"> = {
  ok: "success",
  info: "accent",
  warning: "warning",
  critical: "danger",
  blocker: "danger",
};

function gpuStatusLabel(s: GpuStatus): string {
  switch (s) {
    case "ok":
      return "正常";
    case "info":
      return "信息";
    case "warning":
      return "告警";
    case "critical":
      return "严重";
    case "blocker":
      return "阻断";
    default:
      return s;
  }
}

interface AffectedGpuInstance {
  registryId: string;
  name: string;
  poolName: string | null;
  vramBudgetMb: number | null;
  pluginCatalogId: string | null;
}

export function GPUResourcesSection({
  scope,
  url,
  patchUrl,
  urlIssues,
  summary,
}: RegistrySectionProps & { summary: GPUArbiterResourcesResponse | null }): ReactNode {
  const { gpuResources, loading } = scope;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const toggle = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const focusGpuId = url.gpuId;
  const resources = gpuResources ?? [];
  const focusGpuExists = resources.some((r) => r.gpu_resource_id === focusGpuId);

  const backendById = useMemo(() => {
    const map = new Map<string, GlobalBackendItem>();
    for (const backend of scope.backends) map.set(backend.id, backend);
    return map;
  }, [scope.backends]);

  const rows = resources.filter((r) => {
    if (!url.gpuQ) return true;
    const q = url.gpuQ.trim().toLowerCase();
    return `${r.gpu_resource_id} ${r.node_id} ${r.physical_device_token ?? ""}`
      .toLowerCase()
      .includes(q);
  });

  const tableHandleRef = useRef<VirtualListHandle>(null);

  useEffect(() => {
    if (!focusGpuId || !focusGpuExists) return;
    setExpanded((prev) => {
      if (prev.has(focusGpuId)) return prev;
      const next = new Set(prev);
      next.add(focusGpuId);
      return next;
    });
    const index = rows.findIndex((resource) => resource.gpu_resource_id === focusGpuId);
    if (index >= 0) tableHandleRef.current?.scrollToIndex(index, "center");
    const row = document.querySelector<HTMLElement>(`[data-gpu-row="${focusGpuId}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [focusGpuId, focusGpuExists, rows]);

  if (loading.gpu) {
    return <LoadingState label="加载 GPU 资源…" />;
  }

  if (!gpuResources) {
    return (
      <EmptyState
        icon="activity"
        message="GPU 资源不可用"
        hint="仅超级管理员可见；若刚切换角色请刷新页面。"
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {summary ? <GPUResourceSummary summary={summary} /> : <span />}
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            ariaLabel="搜索 GPU 资源"
            placeholder="搜索资源 ID / 节点 / 设备"
            value={url.gpuQ}
            onChange={(value) => patchUrl({ gpuQ: value })}
            width={240}
          />
          <UrlIssueChips issues={urlIssuesForView(urlIssues, "gpu")} onDismiss={() => undefined} />
        </div>
      </div>

      {focusGpuId && !focusGpuExists && (
        <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <span>对象不存在或当前不可访问（gpu_id={focusGpuId}）</span>
          <Button size="sm" variant="ghost" onClick={() => patchUrl({ gpuId: "" })}>
            移除定位
          </Button>
        </div>
      )}

      {resources.length === 0 ? (
        <EmptyState icon="activity" message="尚未配置 GPU_ARBITER_RESOURCES_JSON" />
      ) : (
        <VirtualTableViewport
          items={rows}
          getItemKey={(resource) => resource.gpu_resource_id}
          columnCount={5}
          estimateSize={72}
          pinnedKey={focusGpuId || undefined}
          handleRef={tableHandleRef}
          tableAriaLabel="GPU 资源"
          className={`${listStyles.surface} max-h-[min(60dvh,36rem)]`}
          tableClassName={listStyles.table}
          header={
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>GPU 资源</TableHead>
              <TableHead>显存预算</TableHead>
              <TableHead>运行时</TableHead>
              <TableHead>仲裁模式</TableHead>
            </TableRow>
          }
          empty={
            <TableRow>
              <TableCell colSpan={5}>
                <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
                  没有匹配的 GPU 资源
                </div>
              </TableCell>
            </TableRow>
          }
          renderRow={(resource) => (
            <GpuResourceRow
              key={resource.gpu_resource_id}
              resource={resource}
              scope={scope}
              backendById={backendById}
              expanded={expanded.has(resource.gpu_resource_id)}
              focused={resource.gpu_resource_id === focusGpuId}
              onToggle={() => toggle(resource.gpu_resource_id)}
            />
          )}
        />
      )}
    </div>
  );
}

function GPUResourceSummary({ summary }: { summary: GPUArbiterResourcesResponse }): ReactNode {
  return (
    <div
      data-testid="gpu-resource-summary"
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs"
    >
      <Badge variant={summary.runtime_ready ? "success" : "danger"}>
        <Icon name={summary.runtime_ready ? "checkCircle" : "alert-triangle"} size={11} />
        {summary.runtime_ready ? "运行时就绪" : "运行时未就绪"}
      </Badge>
      <span className="inline-flex items-center gap-1.5">
        <span className="text-muted-foreground">默认调度模式</span>
        <span
          className="font-medium text-foreground"
          title={gpuSchedulingModeDescription(summary.global_desired_mode)}
        >
          {gpuSchedulingModeLabel(summary.global_desired_mode)}
        </span>
      </span>
      <span className="text-muted-foreground">
        仅监控{" "}
        <span
          className={summary.observe_runtime_ready ? "text-status-positive" : "text-status-caution"}
        >
          {summary.observe_runtime_ready ? "就绪" : "未就绪"}
        </span>
      </span>
      <span className="text-muted-foreground">
        自动调度{" "}
        <span
          className={summary.enforce_runtime_ready ? "text-status-positive" : "text-status-caution"}
        >
          {summary.enforce_runtime_ready ? "就绪" : "未就绪"}
        </span>
      </span>
      <span className="text-muted-foreground">
        Rollout{" "}
        <span
          className={
            summary.rollout_enabled ? "text-foreground font-medium" : "text-muted-foreground"
          }
        >
          {summary.rollout_enabled ? "已启用" : "未启用"}
        </span>
      </span>
    </div>
  );
}

function GpuResourceRow({
  resource,
  scope,
  backendById,
  expanded,
  focused,
  onToggle,
}: {
  resource: GPUArbiterResourceItem;
  scope: RegistryScope;
  backendById: ReadonlyMap<string, GlobalBackendItem>;
  expanded: boolean;
  focused: boolean;
  onToggle: () => void;
}): ReactNode {
  const allocatable = resource.allocatable_mb;
  const claimed = resource.claimed_budget_mb;
  const committed = resource.runtime?.committed_mb ?? null;
  const leaseCount = resource.runtime?.lease_count ?? null;
  const cardQueue = resource.runtime?.card_queue_count ?? null;
  const backendQueue = resource.runtime?.backend_queue_count ?? null;
  const hasRuntimeMetrics =
    committed != null || leaseCount != null || cardQueue != null || backendQueue != null;

  const budgetKnown = allocatable > 0;
  const staticPct = budgetKnown ? (claimed / allocatable) * 100 : null;
  const runtimePct =
    committed != null && budgetKnown ? Math.min(100, (committed / allocatable) * 100) : null;
  const maxDiagnostic = pickMaxSeverityGpuDiagnostic(resource.gpu_resource_id, scope.diagnostics);
  const affectedInstances = collectAffectedInstances(resource.gpu_resource_id, scope, backendById);
  const deviceLabel =
    resource.physical_device_token?.trim() || formatShortGpuId(resource.gpu_resource_id);
  const modeLabel = formatRoutingModeDiff(resource.desired_mode, resource.effective_mode);

  return (
    <>
      <TableRow
        data-gpu-row={resource.gpu_resource_id}
        className={expanded || focused ? "bg-muted/40" : undefined}
      >
        <TableCell className="align-middle">
          <button
            type="button"
            onClick={onToggle}
            aria-label={expanded ? "折叠受影响实例" : "展开受影响实例"}
            aria-expanded={expanded}
            className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent"
          >
            <Icon name={expanded ? "chevDown" : "chevRight"} size={12} />
          </button>
        </TableCell>
        <TableCell>
          <div className="flex flex-col gap-0.5">
            <div className="flex items-center gap-1.5">
              <Badge variant={GPU_STATUS_VARIANT[resource.status]}>
                <Icon
                  name={resource.status === "ok" ? "checkCircle" : "alert-triangle"}
                  size={11}
                />
                <span>{gpuStatusLabel(resource.status)}</span>
              </Badge>
              <span className="font-mono text-xs font-medium text-foreground">{deviceLabel}</span>
              <CopyValueButton
                value={resource.gpu_resource_id}
                kind="id"
                label="复制 GPU 资源 ID"
              />
            </div>
            <div className="text-xs text-muted-foreground">节点 · {resource.node_id}</div>
          </div>
        </TableCell>
        <TableCell>
          <div className="flex w-44 flex-col gap-1">
            <div className="flex items-center justify-between gap-2 font-sans text-xs tabular-nums">
              <span className="text-foreground">
                {budgetKnown
                  ? `${claimed.toLocaleString()} / ${allocatable.toLocaleString()} MiB`
                  : `${claimed.toLocaleString()} MiB`}
              </span>
              <span className="text-muted-foreground">
                {staticPct != null ? `${Math.round(staticPct)}%` : "预算未知"}
              </span>
            </div>
            {staticPct != null && (
              <Progress
                aria-label="静态显存预算占用"
                value={Math.min(100, staticPct)}
                className={staticPct > 100 ? "bg-status-caution-soft" : undefined}
              />
            )}
            <div className="flex items-center gap-1.5 font-sans text-xs tabular-nums text-muted-foreground">
              <span>{resource.claimed_backend_count} 个实例</span>
              {staticPct != null && staticPct > 100 && (
                <span className="text-status-caution">· 弹性超售</span>
              )}
            </div>
          </div>
        </TableCell>
        <TableCell>
          {!hasRuntimeMetrics ? (
            <NullCell>未上报</NullCell>
          ) : (
            <div className="flex flex-col gap-1 font-sans text-xs tabular-nums">
              {committed != null && (
                <div className="flex w-36 flex-col gap-1">
                  <div className="flex items-center justify-between text-foreground">
                    <span>{committed.toLocaleString()} MiB</span>
                    {runtimePct != null && (
                      <span className="text-muted-foreground">{Math.round(runtimePct)}%</span>
                    )}
                  </div>
                  {runtimePct != null && (
                    <Progress aria-label="运行时显存预算占用" value={runtimePct} />
                  )}
                </div>
              )}
              {(leaseCount != null || cardQueue != null || backendQueue != null) && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
                  {leaseCount != null && <span>租约 {leaseCount}</span>}
                  {(cardQueue != null || backendQueue != null) && (
                    <span>
                      队列 {cardQueue ?? 0}/{backendQueue ?? 0}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="w-fit font-mono">
              {modeLabel}
            </Badge>
            {maxDiagnostic && <DiagnosticBadge diagnostic={maxDiagnostic} showAffected />}
          </div>
        </TableCell>
      </TableRow>
      {expanded && (
        <TableRow className="bg-muted/20">
          <TableCell />
          <TableCell colSpan={4}>
            <AffectedInstancesSubRow
              gpuResourceId={resource.gpu_resource_id}
              instances={affectedInstances}
            />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

function AffectedInstancesSubRow({
  gpuResourceId,
  instances,
}: {
  gpuResourceId: string;
  instances: AffectedGpuInstance[];
}): ReactNode {
  if (instances.length === 0) {
    return (
      <div className="py-2 text-xs text-muted-foreground">
        GPU 资源 {formatShortGpuId(gpuResourceId)} 当前没有声明使用该卡的实例
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5 py-1.5">
      <div className="font-sans text-xs tabular-nums text-muted-foreground">
        已声明使用实例（{instances.length}）
      </div>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs">
        {instances.map((it) => (
          <li key={it.registryId} className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <Icon name="bot" size={11} className="text-muted-foreground" />
            <span className="font-medium text-foreground">{it.name}</span>
            <span className="text-muted-foreground">
              {it.poolName ? `服务池 · ${it.poolName}` : "未加入服务池"}
            </span>
            {it.vramBudgetMb != null && (
              <span className="font-sans tabular-nums text-muted-foreground">
                {it.vramBudgetMb.toLocaleString()} MiB
              </span>
            )}
            {it.pluginCatalogId && (
              <Link
                to={pluginDetailHref(it.pluginCatalogId)}
                className="ml-auto whitespace-nowrap text-xs font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
              >
                插件详情 →
              </Link>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function pickMaxSeverityGpuDiagnostic(
  gpuResourceId: string,
  diagnostics: Diagnostic[],
): Diagnostic | null {
  const sevRank: Record<Diagnostic["severity"], number> = {
    info: 0,
    warning: 1,
    critical: 2,
    blocker: 3,
  };
  const related = diagnostics.filter((d) => d.affected_gpu_resource_ids.includes(gpuResourceId));
  if (related.length === 0) return null;
  return related.reduce((max, d) => (sevRank[d.severity] > sevRank[max.severity] ? d : max));
}

function collectAffectedInstances(
  gpuResourceId: string,
  scope: RegistryScope,
  backendById: ReadonlyMap<string, GlobalBackendItem>,
): AffectedGpuInstance[] {
  const seen = new Set<string>();
  const out: AffectedGpuInstance[] = [];

  for (const pool of scope.vm.pools) {
    for (const member of pool.members) {
      const backend = backendById.get(member.registry_id) ?? null;
      const memberGpuId = member.gpu_resource_id ?? backend?.gpu_resource_id ?? null;
      if (memberGpuId !== gpuResourceId) continue;
      seen.add(member.registry_id);
      out.push({
        registryId: member.registry_id,
        name: member.name,
        poolName: pool.name,
        vramBudgetMb: backend?.vram_budget_mb ?? null,
        pluginCatalogId: resolvePluginCatalogIdForBackend(backend, member.name),
      });
    }
  }

  for (const backend of scope.backends) {
    if (seen.has(backend.id)) continue;
    if (backend.gpu_resource_id !== gpuResourceId) continue;
    seen.add(backend.id);
    out.push({
      registryId: backend.id,
      name: backend.name,
      poolName: null,
      vramBudgetMb: backend.vram_budget_mb,
      pluginCatalogId: resolvePluginCatalogIdForBackend(backend),
    });
  }

  return out;
}
