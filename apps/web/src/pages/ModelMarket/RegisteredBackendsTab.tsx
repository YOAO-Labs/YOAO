import { CopyableError } from "@/components/ui/CopyableError";
import { Network } from "lucide-react";
import { useEffect, useMemo, type ReactNode } from "react";
import { Link, Navigate } from "react-router-dom";

import { useQuery, useQueryClient } from "@tanstack/react-query";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Card } from "@/components/ui/Card";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/shadcn/ui/tooltip";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { INFERENCE_DATA_CHANNELS_QUERY_KEY_PREFIX } from "@/api/adminInferenceDataChannels";
import { usePermissions } from "@/hooks/usePermissions";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";
import { useAuthStore } from "@/stores/authStore";

import {
  MARKET_URL_KEYS,
  PROJECT_ADMIN_REGISTRY_VIEWS,
  REGISTRY_URL_DEFAULTS,
  registryUrlCodec,
  type RegistryView,
} from "./marketUrlState";
import { collectDiagnostics, mergeTopologyAndSnapshot } from "./runtimeTopology";
import { ServicePoolsSection } from "./registry/ServicePoolsSection";
import { GPUResourcesSection } from "./registry/GPUResourcesSection";
import { ProjectBindingsSection } from "./registry/ProjectBindingsSection";
import { IssueCenter } from "./registry/IssueCenter";
import {
  buildConsolidatedRegistryModel,
  formatPartialReason,
  type GlobalFreshnessSummary,
} from "./registry/registryModel";
import { formatTime } from "./registry/registryShared";
import type { RegistryScope } from "./registry/registryTypes";
import type { Severity } from "./runtimeTopology";
import { SEVERITY_TOKENS } from "./runtime/StateTokens";
import {
  gpuSchedulingModeDescription,
  gpuSchedulingModeShortLabel,
} from "@/utils/inferenceErrorCopy";
import { InferenceDataChannelPanel } from "../PluginMarket/InferenceDataChannelPanel";

type ActiveRegistryTab = "pools" | "projects" | "gpu" | "channels" | "issues";

export function RegisteredBackendsTab(): ReactNode {
  const { role } = usePermissions();
  const isSuperAdmin = role === "super_admin";
  const canReadProjectCounts = isSuperAdmin || role === "project_admin";
  const sessionId = useAuthStore((state) => state.sessionId);
  const queryClient = useQueryClient();

  const {
    state: url,
    patch: patchUrl,
    issues: urlIssues,
  } = useUrlFilterState({
    codec: registryUrlCodec,
    defaults: REGISTRY_URL_DEFAULTS,
  });

  useEffect(() => {
    const invalidView = urlIssues.some((issue) => issue.key === MARKET_URL_KEYS.registryView);
    const needsRoleFallback =
      !isSuperAdmin && !PROJECT_ADMIN_REGISTRY_VIEWS.includes(url.registryView);
    if (invalidView || needsRoleFallback) {
      patchUrl({ registryView: "pools" });
    }
  }, [isSuperAdmin, urlIssues, url.registryView, patchUrl]);

  const setRegistryView = (view: RegistryView) => {
    if (view !== url.registryView) {
      patchUrl({ registryView: view }, { replace: false });
    }
  };

  const topologyQ = useQuery({
    queryKey: ["admin", "ml-integrations", "topology"],
    queryFn: () => adminMlIntegrationsApi.topology(),
    staleTime: 60_000,
  });

  const primaryPoolProjectCountsQ = useQuery({
    queryKey: ["admin", "ml-integrations", "primary-pool-project-counts", sessionId, role],
    queryFn: () => adminMlIntegrationsApi.primaryPoolProjectCounts(),
    enabled: canReadProjectCounts,
  });

  const snapshotQ = useQuery({
    queryKey: ["admin", "ml-integrations", "runtime-snapshot"],
    queryFn: () => adminMlIntegrationsApi.runtimeSnapshot(),
    staleTime: 30_000,
    enabled: isSuperAdmin,
  });

  const gpuQ = useQuery({
    queryKey: ["admin", "ml-integrations", "gpu-resources"],
    queryFn: () => adminMlIntegrationsApi.gpuResources(),
    staleTime: 60_000,
    enabled: isSuperAdmin,
  });

  const overviewQ = useQuery({
    queryKey: ["admin", "ml-integrations", "overview"],
    queryFn: () => adminMlIntegrationsApi.overview(),
    staleTime: 60_000,
    enabled: isSuperAdmin,
  });

  const allQ = useQuery({
    queryKey: ["admin", "ml-integrations", "all"],
    queryFn: () => adminMlIntegrationsApi.listAll(),
    staleTime: 60_000,
  });

  const refreshAll = () => {
    topologyQ.refetch();
    if (canReadProjectCounts) primaryPoolProjectCountsQ.refetch();
    if (isSuperAdmin) {
      snapshotQ.refetch();
      gpuQ.refetch();
      overviewQ.refetch();
      if (url.registryView === "channels") {
        void queryClient.refetchQueries({
          queryKey: [...INFERENCE_DATA_CHANNELS_QUERY_KEY_PREFIX, "list"],
          type: "active",
        });
      }
    }
    allQ.refetch();
  };
  const refreshing =
    topologyQ.isFetching ||
    primaryPoolProjectCountsQ.isFetching ||
    (isSuperAdmin && (snapshotQ.isFetching || gpuQ.isFetching || overviewQ.isFetching)) ||
    allQ.isFetching;

  const topology = topologyQ.data ?? null;
  const snapshot = isSuperAdmin ? (snapshotQ.data ?? null) : null;
  const vm = useMemo(() => {
    if (!topology) return null;
    return mergeTopologyAndSnapshot(topology, snapshot);
  }, [topology, snapshot]);

  const diagnostics = useMemo(() => {
    if (!topology) return [];
    return collectDiagnostics(
      topology,
      snapshot,
      isSuperAdmin ? (gpuQ.data?.resources ?? null) : null,
    );
  }, [topology, snapshot, gpuQ.data, isSuperAdmin]);

  const scope = useMemo<RegistryScope | null>(() => {
    if (!vm || !topology) return null;
    return {
      isSuperAdmin,
      vm,
      topology,
      servicePools: null,
      backends: allQ.data?.items ?? [],
      gpuResources: isSuperAdmin ? (gpuQ.data?.resources ?? null) : null,
      overview: isSuperAdmin ? (overviewQ.data ?? null) : null,
      diagnostics,
      routerMode: vm.router_mode,
      loading: {
        backends: allQ.isLoading,
        gpu: isSuperAdmin && gpuQ.isLoading,
        overview: isSuperAdmin && overviewQ.isLoading,
      },
    };
  }, [
    isSuperAdmin,
    vm,
    topology,
    allQ.data,
    allQ.isLoading,
    gpuQ.data,
    gpuQ.isLoading,
    overviewQ.data,
    overviewQ.isLoading,
    diagnostics,
  ]);

  const primaryPoolProjectCounts =
    canReadProjectCounts && primaryPoolProjectCountsQ.isSuccess
      ? primaryPoolProjectCountsQ.data.counts
      : null;

  const consolidatedModel = useMemo(
    () => (scope ? buildConsolidatedRegistryModel(scope, primaryPoolProjectCounts) : null),
    [scope, primaryPoolProjectCounts],
  );

  if (isSuperAdmin && url.registryView === "plugins") {
    return <Navigate to="/plugins?tab=governance&ext=inference" replace />;
  }

  if (topologyQ.isLoading) {
    return <LoadingShell label="加载服务池拓扑…" />;
  }
  if (topologyQ.isError && !topology) {
    return (
      <ErrorShell
        message={`拓扑加载失败：${(topologyQ.error as Error)?.message ?? "未知错误"}`}
        onRetry={() => topologyQ.refetch()}
      />
    );
  }
  if (!vm || !topology || !scope || !consolidatedModel) {
    return <LoadingShell label="组装视图模型…" />;
  }

  const narrowedVm = vm;
  const routableInstances = narrowedVm.pools.reduce((sum, p) => sum + p.availability.routable, 0);
  const totalInstances = narrowedVm.pools.reduce((sum, p) => sum + p.availability.total, 0);
  const poolCount = consolidatedModel.pools.length;
  const unassignedCount = consolidatedModel.unassignedInstances.length;
  const poolsTabCount = unassignedCount > 0 ? `${poolCount}+${unassignedCount}` : poolCount;

  const gpuCountPending = isSuperAdmin && gpuQ.isLoading;
  const gpuCount = gpuQ.data?.resources.length ?? 0;
  const gpuCountError = isSuperAdmin && gpuQ.isError;
  const projectCountPending = isSuperAdmin && overviewQ.isLoading;
  const projectCount = overviewQ.data?.projects.length ?? 0;
  const projectCountError = isSuperAdmin && overviewQ.isError;
  const issueCountPending = isSuperAdmin && snapshotQ.isLoading;
  const issueCount = diagnostics.length;
  const issueMaxSeverity = maxSeverityOf(diagnostics);
  const partialData = isSuperAdmin && narrowedVm.partial;
  const showIssuesTab = isSuperAdmin && (issueCount > 0 || url.registryView === "issues");

  const activeTab: ActiveRegistryTab =
    isSuperAdmin &&
    (url.registryView === "projects" ||
      url.registryView === "gpu" ||
      url.registryView === "channels" ||
      url.registryView === "issues")
      ? url.registryView
      : "pools";

  const poolsSection = (
    <ServicePoolsSection
      scope={scope}
      consolidatedModel={consolidatedModel}
      primaryPoolProjectCountsLoading={primaryPoolProjectCountsQ.isLoading}
      url={url}
      patchUrl={patchUrl}
      urlIssues={urlIssues}
    />
  );

  return (
    <TooltipProvider>
      <div className="flex flex-col gap-3">
        <div
          data-testid="registry-summary"
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs"
        >
          <SummaryItem label="可路由实例">
            <span className="font-sans tabular-nums">
              <span className="text-status-positive">{routableInstances}</span>
              <span className="text-muted-foreground"> / {totalInstances}</span>
            </span>
          </SummaryItem>
          <SummaryItem label="显存调度">
            <Badge
              variant={narrowedVm.router_mode === "enforce" ? "accent" : "outline"}
              title={gpuSchedulingModeDescription(narrowedVm.router_mode)}
            >
              {gpuSchedulingModeShortLabel(narrowedVm.router_mode)}
            </Badge>
          </SummaryItem>
          {isSuperAdmin && (
            <Link
              to="/plugins?tab=governance"
              className="inline-flex items-center gap-1 text-xs font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
            >
              前往插件市场管理推理实例与就绪检查
              <Icon name="arrowRight" size={12} />
            </Link>
          )}
          <GlobalFreshnessIndicator freshness={consolidatedModel.globalFreshness} />
          {partialData && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Badge tabIndex={0} variant="warning" className="cursor-help">
                    <Icon name="alert-triangle" size={11} />
                    数据部分可用
                  </Badge>
                }
              />
              <TooltipContent>{formatPartialReason(narrowedVm.partial_reason)}</TooltipContent>
            </Tooltip>
          )}
          {isSuperAdmin && (
            <button
              type="button"
              onClick={() => setRegistryView("issues")}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-0.5 text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              title="查看问题中心"
            >
              <span className="text-muted-foreground">待处理问题</span>
              {issueCountPending ? (
                <span className="font-sans tabular-nums text-muted-foreground">…</span>
              ) : issueCount > 0 && issueMaxSeverity ? (
                <Badge variant={SEVERITY_TOKENS[issueMaxSeverity].variant}>
                  <span className="font-sans tabular-nums">{issueCount}</span>
                </Badge>
              ) : (
                <span className="font-sans font-medium tabular-nums text-muted-foreground">0</span>
              )}
            </button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {(snapshotQ.isError || gpuQ.isError || overviewQ.isError || allQ.isError) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {isSuperAdmin && snapshotQ.isError && (
                  <SourceErrorBadge
                    label="运行时快照"
                    message={(snapshotQ.error as Error)?.message ?? "运行时快照加载失败"}
                  />
                )}
                {isSuperAdmin && gpuQ.isError && (
                  <SourceErrorBadge
                    label="GPU 资源"
                    message={(gpuQ.error as Error)?.message ?? "GPU 资源加载失败"}
                  />
                )}
                {isSuperAdmin && overviewQ.isError && (
                  <SourceErrorBadge
                    label="项目绑定"
                    message={(overviewQ.error as Error)?.message ?? "项目绑定概览加载失败"}
                  />
                )}
                {allQ.isError && (
                  <SourceErrorBadge
                    label="实例列表"
                    message={(allQ.error as Error)?.message ?? "实例列表加载失败"}
                  />
                )}
              </div>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={refreshAll}
              disabled={refreshing}
              title="刷新注册管理全部数据源"
            >
              {refreshing ? <Spinner className="size-3.5" /> : <Icon name="refresh" size={11} />}
              刷新
            </Button>
          </div>
        </div>

        {isSuperAdmin ? (
          <Tabs value={activeTab} activation="manual" onValueChange={setRegistryView}>
            <TabsList
              aria-label="后端注册表"
              className="mb-2 max-md:mb-2 max-md:w-full max-md:justify-start max-md:overflow-x-auto"
            >
              <TabsTrigger value="pools">
                <Icon name="layers" size={12} />
                服务池与实例
                <TabCount value={poolsTabCount} />
              </TabsTrigger>
              <TabsTrigger value="projects">
                <Icon name="folder" size={12} />
                项目绑定
                <TabCount
                  value={projectCountPending ? "…" : projectCountError ? "?" : projectCount}
                />
              </TabsTrigger>
              <TabsTrigger value="gpu">
                <Icon name="activity" size={12} />
                GPU 资源
                <TabCount value={gpuCountPending ? "…" : gpuCountError ? "?" : gpuCount} />
              </TabsTrigger>
              <TabsTrigger value="channels">
                <Network size={12} />
                远端数据通道
              </TabsTrigger>
              {showIssuesTab && (
                <TabsTrigger value="issues">
                  <Icon name="alert-triangle" size={12} />
                  问题中心
                  {issueCount > 0 && issueMaxSeverity && !issueCountPending ? (
                    <Badge variant={SEVERITY_TOKENS[issueMaxSeverity].variant} className="ml-1">
                      {issueCount}
                    </Badge>
                  ) : (
                    <TabCount value={issueCountPending ? "…" : issueCount} />
                  )}
                </TabsTrigger>
              )}
            </TabsList>
            <TabsContent value="pools">{poolsSection}</TabsContent>
            <TabsContent value="projects">
              <ProjectBindingsSection
                scope={scope}
                url={url}
                patchUrl={patchUrl}
                urlIssues={urlIssues}
              />
            </TabsContent>
            <TabsContent value="gpu">
              <GPUResourcesSection
                scope={scope}
                url={url}
                patchUrl={patchUrl}
                urlIssues={urlIssues}
                summary={gpuQ.data ?? null}
              />
            </TabsContent>
            <TabsContent value="channels">
              {isSuperAdmin && activeTab === "channels" && <InferenceDataChannelPanel />}
            </TabsContent>
            {showIssuesTab && (
              <TabsContent value="issues">
                <IssueCenter scope={scope} url={url} patchUrl={patchUrl} urlIssues={urlIssues} />
              </TabsContent>
            )}
          </Tabs>
        ) : (
          poolsSection
        )}
      </div>
    </TooltipProvider>
  );
}

function GlobalFreshnessIndicator({ freshness }: { freshness: GlobalFreshnessSummary }): ReactNode {
  const details: string[] = [];
  if (freshness.routerLedger) {
    const suffix = freshness.routerLedger.error
      ? `（${freshness.routerLedger.error}）`
      : freshness.routerLedger.stale
        ? "（已过期）"
        : "";
    details.push(`路由执行状态 ${formatTime(freshness.routerLedger.updated_at)}${suffix}`);
  }
  if (freshness.topology) {
    const suffix = freshness.topology.stale ? "（已过期）" : "";
    details.push(`拓扑 ${formatTime(freshness.topology.updated_at)}${suffix}`);
  }
  if (freshness.health) {
    const suffix = freshness.health.stale ? "（已过期）" : "";
    details.push(`健康探活 ${formatTime(freshness.health.updated_at)}${suffix}`);
  }
  if (!freshness.latestUpdatedAt && details.length === 0) return null;

  const displayTime = formatTime(freshness.latestUpdatedAt);
  const tooltipText = details.length > 0 ? details.join(" · ") : `拓扑更新于 ${displayTime}`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="inline-flex cursor-help items-center gap-1 text-xs text-muted-foreground"
          >
            <Icon
              name={freshness.anyStale ? "alert-triangle" : "clock"}
              size={11}
              className={freshness.anyStale ? "text-status-caution" : undefined}
            />
            <span className="font-sans tabular-nums">同步 {displayTime}</span>
          </span>
        }
      />
      <TooltipContent>{tooltipText}</TooltipContent>
    </Tooltip>
  );
}

function SummaryItem({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium">{children}</span>
    </span>
  );
}

function TabCount({ value }: { value: string | number }): ReactNode {
  return <span className="font-sans text-xs tabular-nums text-muted-foreground">{value}</span>;
}

function SourceErrorBadge({ label, message }: { label: string; message: string }): ReactNode {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge tabIndex={0} variant="danger" className="cursor-help">
            <Icon name="alert-triangle" size={11} />
            <CopyableError message={message} preview={`${label}加载失败`} />
          </Badge>
        }
      />
      <TooltipContent>{message}</TooltipContent>
    </Tooltip>
  );
}

function maxSeverityOf(diagnostics: Array<{ severity: Severity }>): Severity | null {
  const rank: Record<Severity, number> = { info: 0, warning: 1, critical: 2, blocker: 3 };
  let max: Severity | null = null;
  for (const d of diagnostics) {
    if (max === null || rank[d.severity] > rank[max]) max = d.severity;
  }
  return max;
}

function LoadingShell({ label }: { label: string }): ReactNode {
  return (
    <Card>
      <div className="flex items-center justify-center gap-2 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground">
        <Spinner className="size-4" />
        {label}
      </div>
    </Card>
  );
}

function ErrorShell({ message, onRetry }: { message: string; onRetry: () => void }): ReactNode {
  return (
    <Card>
      <div className="flex flex-col items-center gap-2 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-status-danger">
        <Icon name="warning" size={20} />
        <div>
          <CopyableError message={message} />
        </div>
        <Button size="sm" variant="ghost" onClick={onRetry}>
          <Icon name="refresh" size={11} />
          重试
        </Button>
      </div>
    </Card>
  );
}
