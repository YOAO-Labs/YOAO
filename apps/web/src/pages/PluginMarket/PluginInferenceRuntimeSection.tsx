import { ArrowUpCircle } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";

import type { PluginRemovalJobOut } from "@/api/adminInferencePlugins";
import { adminMlIntegrationsApi, type GlobalBackendItem } from "@/api/adminMlIntegrations";
import type {
  PluginDeployerStatusOut,
  PluginInstallationUpdateStatusOut,
} from "@/api/adminPluginDeployments";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { useToastStore } from "@/components/ui/Toast";
import { usePermissions } from "@/hooks/usePermissions";

import { buildModelMarketRegistryHref, focusPatchFor } from "../ModelMarket/marketUrlState";
import { formatGpuResourceLabel } from "../ModelMarket/registry/registryModel";
import { useInferenceReadiness, useRegistryHealth } from "../ModelMarket/useGlobalRegistry";
import {
  ConnectInferenceServiceModal,
  registryEditTarget,
  type GlobalRegistryEditTarget,
} from "./ConnectInferenceServiceModal";
import { InstanceReturnPathDiagnosticsSection } from "./InstanceReturnPathDiagnosticsSection";
import { InferenceReadinessChecklist } from "./InferenceReadinessChecklist";
import { STATUS_BADGE_META } from "./PluginMarketModals";
import {
  resolveInferenceRecoveryPresentation,
  type InstalledPluginEntry,
} from "./pluginMarketTypes";
import {
  canOneClickUpdateDirectly,
  formatUpdateTargetVersion,
  isInferenceGpuEntry,
  isPluginUpdateJobActive,
  isPluginUpdateJobPendingInspection,
} from "./pluginUpdateHelpers";

export interface PluginInferenceRuntimeSectionProps {
  pluginName: string;
  entries: readonly InstalledPluginEntry[];
  isSuperAdmin?: boolean;
  deployerStatus?: PluginDeployerStatusOut | null;
  removalJobsByInstallation?: ReadonlyMap<string, PluginRemovalJobOut>;
  recheckingRemovalId?: string | null;
  updateStatusByInstallationId?: ReadonlyMap<string, PluginInstallationUpdateStatusOut>;
  updatingInstallationId?: string | null;
  onRefresh: () => void;
  onOpenDetail?: (entry: InstalledPluginEntry) => void;
  onQuickUpdate?: (entry: InstalledPluginEntry) => void;
  onOpenUpdateDetail?: (entry: InstalledPluginEntry) => void;
  onDeploy?: () => void;
  onRequestRemoval?: (entry: InstalledPluginEntry) => void;
  onRecheckRemoval?: (jobId: string) => void;
}

interface MatchedInstanceSummary {
  entry: InstalledPluginEntry;
  registryId: string;
  explicitRegistryId: string | null;
  channelRegistryId: string | null;
  backend: GlobalBackendItem | null;
  poolId: string | null;
  poolName: string | null;
  activePoolId: string | null;
  gpuResourceId: string | null;
}

function isRemovalInProgress(job: PluginRemovalJobOut | undefined): boolean {
  return (
    job !== undefined &&
    (job.status === "queued" || job.status === "draining" || job.status === "removing")
  );
}

export function PluginInferenceRuntimeSection({
  pluginName,
  entries,
  isSuperAdmin,
  deployerStatus,
  removalJobsByInstallation,
  recheckingRemovalId = null,
  updateStatusByInstallationId,
  updatingInstallationId = null,
  onRefresh,
  onOpenDetail,
  onQuickUpdate,
  onOpenUpdateDetail,
  onDeploy,
  onRequestRemoval,
  onRecheckRemoval,
}: PluginInferenceRuntimeSectionProps): ReactNode {
  const { role } = usePermissions();
  const canManageAdmin = isSuperAdmin ?? role === "super_admin";
  const pushToast = useToastStore((s) => s.push);
  const healthMutation = useRegistryHealth();
  const readinessQuery = useInferenceReadiness(entries.length > 0);
  const registryListQuery = useQuery({
    queryKey: ["admin", "ml-integrations", "all"],
    queryFn: () => adminMlIntegrationsApi.listAll(),
    staleTime: 60_000,
    enabled: canManageAdmin && entries.length > 0,
    retry: false,
  });
  const topologyQuery = useQuery({
    queryKey: ["admin", "ml-integrations", "topology"],
    queryFn: () => adminMlIntegrationsApi.topology(),
    staleTime: 60_000,
    enabled: entries.length > 0,
    retry: false,
  });

  const [busyHealthId, setBusyHealthId] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<GlobalRegistryEditTarget | null>(null);

  const readinessByRegistry = useMemo(
    () => new Map((readinessQuery.data?.items ?? []).map((item) => [item.registry_id, item])),
    [readinessQuery.data],
  );

  const backendById = useMemo(
    () =>
      new Map<string, GlobalBackendItem>(
        (registryListQuery.data?.items ?? []).map((b) => [b.id, b]),
      ),
    [registryListQuery.data],
  );

  const poolByRegistry = useMemo(() => {
    const map = new Map<
      string,
      { id: string; name: string; gpuResourceId: string | null; trafficState: string | null }
    >();
    for (const pool of topologyQuery.data?.pools ?? []) {
      for (const member of pool.members ?? []) {
        if (!map.has(member.registry_id)) {
          map.set(member.registry_id, {
            id: pool.id,
            name: pool.name,
            gpuResourceId: member.gpu_resource_id ?? null,
            trafficState: member.traffic_state ?? null,
          });
        }
      }
    }
    return map;
  }, [topologyQuery.data]);

  const matchedInstances = useMemo<MatchedInstanceSummary[]>(() => {
    return entries.map((entry) => {
      const explicitRegistryId =
        entry.extensionPoint === "inference" && entry.raw.registry_id?.trim()
          ? entry.raw.registry_id.trim()
          : null;
      const registryId = explicitRegistryId ?? entry.primaryId;
      const channelRegistryId = entry.rawStatus === "retired" ? null : explicitRegistryId;
      const readiness = readinessByRegistry.get(registryId) ?? null;
      const poolInfo = poolByRegistry.get(registryId) ?? null;
      const backend =
        (explicitRegistryId ? backendById.get(explicitRegistryId) : undefined) ??
        backendById.get(entry.primaryId) ??
        null;
      const resourceGpuId =
        entry.extensionPoint === "inference"
          ? (entry.raw.installation.resource?.gpu_resource_id ?? null)
          : null;
      const gpuResourceId =
        readiness?.gpu_resource_id ??
        backend?.gpu_resource_id ??
        resourceGpuId ??
        poolInfo?.gpuResourceId ??
        null;

      return {
        entry,
        registryId,
        explicitRegistryId,
        channelRegistryId,
        backend,
        poolId: poolInfo?.id ?? null,
        poolName: poolInfo?.name ?? null,
        activePoolId: poolInfo?.trafficState === "active" ? poolInfo.id : null,
        gpuResourceId,
      };
    });
  }, [entries, readinessByRegistry, poolByRegistry, backendById]);

  const handleHealthCheck = (registryId: string, displayName: string) => {
    setBusyHealthId(registryId);
    healthMutation.mutate(registryId, {
      onSuccess: (res) => {
        pushToast({
          msg:
            res.status === "ok"
              ? `「${res.backend_name || displayName}」健康检查通过`
              : `「${res.backend_name || displayName}」健康检查返回异常`,
          kind: res.status === "ok" ? "success" : "warning",
        });
      },
      onError: (err) => {
        pushToast({
          msg: "健康检查失败",
          sub: err instanceof Error ? err.message : "无法探测实例端点",
          kind: "error",
        });
      },
      onSettled: () => setBusyHealthId(null),
    });
  };

  const refreshing = readinessQuery.isFetching || topologyQuery.isFetching;

  return (
    <section className="flex flex-col gap-3 border-b border-border pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2 className="m-0 text-sm font-semibold text-foreground">实例就绪检查与运行态控制</h2>
          <InfoHint
            kind="help"
            label="查看实例运行态说明"
            content={`查看 ${pluginName} 实例的就绪检查、端点健康、并发与凭据编辑以及远端回程通道。`}
          />
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={refreshing}
          onClick={() => {
            void readinessQuery.refetch();
            void topologyQuery.refetch();
            void registryListQuery.refetch();
            onRefresh();
          }}
        >
          {refreshing ? <Spinner className="size-3" /> : <Icon name="refresh" size={12} />}
          刷新运行态
        </Button>
      </div>

      <div className="flex flex-col divide-y divide-border">
        {matchedInstances.map((item) => {
          const {
            entry,
            registryId,
            explicitRegistryId,
            channelRegistryId,
            backend,
            poolId,
            poolName,
            activePoolId,
            gpuResourceId,
          } = item;
          const readiness = readinessByRegistry.get(registryId) ?? null;
          const statusMeta = STATUS_BADGE_META[entry.rawStatus];
          const displayLabel = backend?.name || readiness?.name || entry.displayName;
          const removalJob = removalJobsByInstallation?.get(entry.primaryId);
          const removingNow = isRemovalInProgress(removalJob);
          const removalUncertain = removalJob?.status === "uncertain";
          const removalFailed = removalJob?.status === "failed";
          const isDirect = entry.runtimeKind === "direct";
          const updateStatus = updateStatusByInstallationId?.get(entry.primaryId) ?? null;
          const isUpdatingJob = isPluginUpdateJobActive(updateStatus);
          const isPendingInspectionUpdate = isPluginUpdateJobPendingInspection(updateStatus);
          const isSubmittingUpdate = updatingInstallationId === entry.primaryId;
          const updateTargetVersion = formatUpdateTargetVersion(updateStatus);
          const canDirectUpdate = canOneClickUpdateDirectly(
            updateStatus,
            isInferenceGpuEntry(entry),
          );
          const recovery =
            removingNow || removalUncertain
              ? null
              : resolveInferenceRecoveryPresentation(entry, deployerStatus);

          const instanceHref = explicitRegistryId
            ? buildModelMarketRegistryHref(focusPatchFor("instance", explicitRegistryId))
            : buildModelMarketRegistryHref();
          const poolHref = poolId
            ? buildModelMarketRegistryHref(focusPatchFor("pool", poolId))
            : buildModelMarketRegistryHref();
          const gpuHref = gpuResourceId
            ? buildModelMarketRegistryHref(focusPatchFor("gpu", gpuResourceId))
            : buildModelMarketRegistryHref({ registryView: "gpu" });
          const projectsHref = buildModelMarketRegistryHref({
            registryView: "projects",
            ...(poolId ? { bindingPool: poolId } : {}),
          });

          const openEditor = () => {
            if (backend) {
              setEditTarget(
                registryEditTarget(
                  backend,
                  activePoolId,
                  entry.extensionPoint === "inference" ? entry.raw.installation : undefined,
                ),
              );
              return;
            }
            if (entry.extensionPoint === "inference") {
              const inst = entry.raw.installation;
              setEditTarget({
                id: registryId,
                name: displayLabel,
                url: "",
                auth_method: "none",
                gpu_resource_id: inst.resource.gpu_resource_id ?? null,
                vram_budget_mb: inst.manifest.resource.gpu_memory_mb ?? null,
                eviction_priority: 0,
                plugin: {
                  id: inst.installation_id,
                  revision: inst.revision,
                  active: inst.status === "active",
                  executionMode: inst.execution_mode ?? inst.manifest.execution_mode,
                  maxConcurrency: null,
                  activePoolId,
                },
              });
            }
          };

          return (
            <div key={entry.uid} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="m-0 text-sm font-medium text-foreground">{displayLabel}</h3>
                  {removingNow ? (
                    <Badge variant="warning" dot>
                      正在移除
                    </Badge>
                  ) : removalUncertain ? (
                    <Badge variant="warning" dot>
                      移除结果待核对
                    </Badge>
                  ) : (
                    <Badge variant={statusMeta.variant} dot={statusMeta.dot}>
                      {statusMeta.label}
                    </Badge>
                  )}
                  {recovery && (
                    <Badge variant={recovery.desiredState === "running" ? "accent" : "outline"}>
                      {recovery.desiredLabel}
                    </Badge>
                  )}
                  {recovery?.recoveryLabel && (
                    <Badge variant={recovery.recoveryVariant}>{recovery.recoveryLabel}</Badge>
                  )}
                  {canManageAdmin &&
                  !removingNow &&
                  entry.rawStatus !== "retired" &&
                  isUpdatingJob ? (
                    <Badge variant="accent">
                      <Spinner className="size-2.5" />
                      更新中
                    </Badge>
                  ) : canManageAdmin &&
                    !removingNow &&
                    entry.rawStatus !== "retired" &&
                    isPendingInspectionUpdate ? (
                    <Badge variant="warning">
                      <ArrowUpCircle size={11} aria-hidden="true" />
                      更新待核查
                    </Badge>
                  ) : canManageAdmin &&
                    !removingNow &&
                    entry.rawStatus !== "retired" &&
                    updateStatus?.update_available ? (
                    <Badge variant={updateStatus.compatible ? "accent" : "warning"}>
                      <ArrowUpCircle size={11} aria-hidden="true" />
                      可更新
                      {updateTargetVersion && (
                        <span className="font-mono">{updateTargetVersion}</span>
                      )}
                    </Badge>
                  ) : null}
                  <span className="font-mono text-xs text-muted-foreground">
                    v{entry.version} · r{entry.revision}
                  </span>
                  {gpuResourceId && (
                    <span className="font-mono text-xs text-muted-foreground">
                      {formatGpuResourceLabel(gpuResourceId)}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {canManageAdmin &&
                    entry.rawStatus !== "retired" &&
                    !removingNow &&
                    (isUpdatingJob ||
                      isPendingInspectionUpdate ||
                      updateStatus?.update_available) && (
                      <Button
                        type="button"
                        size="xs"
                        variant={canDirectUpdate && !isUpdatingJob ? "primary" : "default"}
                        disabled={isSubmittingUpdate || isUpdatingJob}
                        aria-label={`${
                          isSubmittingUpdate || isUpdatingJob
                            ? "更新中"
                            : isPendingInspectionUpdate
                              ? "核查更新"
                              : canDirectUpdate
                                ? "一键更新"
                                : updateStatus?.can_platform_update
                                  ? "更新（需确认）"
                                  : "查看新版本"
                        }：${displayLabel}`}
                        onClick={() => {
                          if (canDirectUpdate && onQuickUpdate) {
                            onQuickUpdate(entry);
                          } else if (onOpenUpdateDetail) {
                            onOpenUpdateDetail(entry);
                          } else {
                            onOpenDetail?.(entry);
                          }
                        }}
                      >
                        {isSubmittingUpdate || isUpdatingJob ? (
                          <Spinner className="size-3" />
                        ) : (
                          <ArrowUpCircle size={12} aria-hidden="true" />
                        )}
                        {isSubmittingUpdate || isUpdatingJob
                          ? "更新中…"
                          : isPendingInspectionUpdate
                            ? "核查更新"
                            : canDirectUpdate
                              ? "一键更新"
                              : updateStatus?.can_platform_update
                                ? "更新（需确认）"
                                : "查看新版本"}
                      </Button>
                    )}

                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={!explicitRegistryId || busyHealthId === registryId || removingNow}
                    onClick={() => handleHealthCheck(registryId, displayLabel)}
                  >
                    {busyHealthId === registryId ? (
                      <Spinner className="size-3" />
                    ) : (
                      <Icon name="activity" size={12} />
                    )}
                    健康检查
                  </Button>

                  {canManageAdmin && entry.rawStatus !== "retired" && !removingNow && (
                    <Button type="button" size="xs" variant="default" onClick={openEditor}>
                      <Icon name="edit" size={12} />
                      {isDirect ? "编辑实例 / 凭据" : "编辑实例"}
                    </Button>
                  )}

                  {canManageAdmin && removalUncertain && removalJob && onRecheckRemoval && (
                    <Button
                      type="button"
                      size="xs"
                      variant="primary"
                      disabled={recheckingRemovalId === removalJob.id}
                      onClick={() => onRecheckRemoval(removalJob.id)}
                    >
                      {recheckingRemovalId === removalJob.id ? (
                        <Spinner className="size-3" />
                      ) : (
                        <Icon name="refresh" size={12} />
                      )}
                      继续核对
                    </Button>
                  )}

                  {canManageAdmin &&
                    entry.rawStatus !== "retired" &&
                    !removingNow &&
                    !removalUncertain &&
                    onRequestRemoval && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-status-danger"
                        onClick={() => onRequestRemoval(entry)}
                      >
                        <Icon name="trash" size={12} />
                        {isDirect ? "断开" : "卸载"}
                      </Button>
                    )}

                  <Link
                    to={instanceHref}
                    className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-md border border-border bg-card px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-foreground no-underline hover:bg-accent"
                  >
                    <Icon name="slidersHorizontal" size={12} />
                    流量与卸载
                  </Link>

                  <Link
                    to={poolHref}
                    className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-md border border-border bg-card px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-foreground no-underline hover:bg-accent"
                  >
                    <Icon name="layers" size={12} />
                    {poolName ? `服务池：${poolName}` : "服务池管理"}
                  </Link>

                  <Link
                    to={gpuHref}
                    className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-md border border-border bg-card px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-foreground no-underline hover:bg-accent"
                  >
                    <Icon name="cpu" size={12} />
                    GPU 仲裁
                  </Link>

                  <Link
                    to={projectsHref}
                    className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-md border border-border bg-card px-(--sc-ctrl-px-xs) text-xs font-medium leading-none text-foreground no-underline hover:bg-accent"
                  >
                    <Icon name="folder" size={12} />
                    项目绑定
                  </Link>
                </div>
              </div>

              {(removingNow || removalUncertain || removalFailed) && removalJob && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 border-l-2 border-status-caution pl-3 text-xs text-muted-foreground"
                >
                  <span>
                    {removingNow
                      ? `正在后台${removalJob.removal_kind === "disconnect" ? "断开连接" : "卸载清理"}（当前阶段：${removalJob.status}），新请求派发已立即停止。`
                      : removalUncertain
                        ? removalJob.error_message ||
                          "远端清理结果待确认，请点击「继续核对」以核查最终状态（不会重复提交移除）。"
                        : `移除失败：${removalJob.error_message || "请重试或核查节点状态。"}`}
                  </span>
                </div>
              )}

              {entry.rawStatus !== "retired" && (
                <div className="border-t border-border/60 pt-2">
                  <InferenceReadinessChecklist
                    readiness={readiness}
                    query={readinessQuery}
                    poolUrl={poolHref}
                    onApproveAssets={onOpenDetail ? () => onOpenDetail(entry) : undefined}
                    onRefresh={() => {
                      void readinessQuery.refetch();
                      onRefresh();
                    }}
                  />
                </div>
              )}

              {canManageAdmin && channelRegistryId && (
                <InstanceReturnPathDiagnosticsSection
                  key={channelRegistryId}
                  registryId={channelRegistryId}
                  className="border-border/60"
                />
              )}
            </div>
          );
        })}
      </div>

      <ConnectInferenceServiceModal
        key={editTarget?.id}
        open={editTarget !== null}
        backend={editTarget}
        onDeploy={onDeploy}
        onClose={() => setEditTarget(null)}
      />
    </section>
  );
}
