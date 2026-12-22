import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";

import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { useToastStore } from "@/components/ui/Toast";
import { usePermissions } from "@/hooks/usePermissions";

import { buildModelMarketRegistryHref, focusPatchFor } from "../ModelMarket/marketUrlState";
import { useInferenceReadiness, useRegistryHealth } from "../ModelMarket/useGlobalRegistry";
import { InstanceInferenceDataChannelSection } from "./InferenceDataChannelPanel";
import { InferenceReadinessChecklist } from "./InferenceReadinessChecklist";
import { STATUS_BADGE_META } from "./PluginMarketModals";
import type { InstalledPluginEntry } from "./pluginMarketTypes";

export interface PluginInferenceRuntimeSectionProps {
  pluginName: string;
  entries: readonly InstalledPluginEntry[];
  isSuperAdmin?: boolean;
  onRefresh: () => void;
}

interface MatchedInstanceSummary {
  entry: InstalledPluginEntry;
  registryId: string;
  explicitRegistryId: string | null;
  channelRegistryId: string | null;
  poolId: string | null;
  poolName: string | null;
  gpuResourceId: string | null;
}

export function PluginInferenceRuntimeSection({
  pluginName,
  entries,
  isSuperAdmin,
  onRefresh,
}: PluginInferenceRuntimeSectionProps): ReactNode {
  const { role } = usePermissions();
  const canManageDataChannels = isSuperAdmin ?? role === "super_admin";
  const pushToast = useToastStore((s) => s.push);
  const healthMutation = useRegistryHealth();
  const readinessQuery = useInferenceReadiness(entries.length > 0);
  const topologyQuery = useQuery({
    queryKey: ["admin", "ml-integrations", "topology"],
    queryFn: () => adminMlIntegrationsApi.topology(),
    staleTime: 60_000,
    enabled: entries.length > 0,
    retry: false,
  });

  const [busyHealthId, setBusyHealthId] = useState<string | null>(null);

  const readinessByRegistry = useMemo(
    () => new Map((readinessQuery.data?.items ?? []).map((item) => [item.registry_id, item])),
    [readinessQuery.data],
  );

  const poolByRegistry = useMemo(() => {
    const map = new Map<string, { id: string; name: string; gpuResourceId: string | null }>();
    for (const pool of topologyQuery.data?.pools ?? []) {
      for (const member of pool.members ?? []) {
        if (!map.has(member.registry_id)) {
          map.set(member.registry_id, {
            id: pool.id,
            name: pool.name,
            gpuResourceId: member.gpu_resource_id ?? null,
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
      const resourceGpuId =
        entry.extensionPoint === "inference"
          ? (entry.raw.installation.resource?.gpu_resource_id ?? null)
          : null;
      const gpuResourceId =
        readiness?.gpu_resource_id ?? resourceGpuId ?? poolInfo?.gpuResourceId ?? null;

      return {
        entry,
        registryId,
        explicitRegistryId,
        channelRegistryId,
        poolId: poolInfo?.id ?? null,
        poolName: poolInfo?.name ?? null,
        gpuResourceId,
      };
    });
  }, [entries, readinessByRegistry, poolByRegistry]);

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
          <h2 className="m-0 text-sm font-semibold text-foreground">实例就绪检查与运行态入口</h2>
          <InfoHint
            kind="help"
            label="查看实例运行态说明"
            content={`查看 ${pluginName} 实例的就绪检查、端点健康与远端回程通道；停流、恢复、模型卸载、GPU 仲裁与项目授权统一在模型市场管理。`}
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
            poolId,
            poolName,
            gpuResourceId,
          } = item;
          const readiness = readinessByRegistry.get(registryId) ?? null;
          const statusMeta = STATUS_BADGE_META[entry.rawStatus];
          const displayLabel = readiness?.name || entry.displayName;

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

          return (
            <div key={entry.uid} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground">{displayLabel}</span>
                  <Badge variant={statusMeta.variant} dot={statusMeta.dot}>
                    {statusMeta.label}
                  </Badge>
                  <span className="font-mono text-xs text-muted-foreground">
                    v{entry.version} · r{entry.revision}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={!explicitRegistryId || busyHealthId === registryId}
                    onClick={() => handleHealthCheck(registryId, displayLabel)}
                  >
                    {busyHealthId === registryId ? (
                      <Spinner className="size-3" />
                    ) : (
                      <Icon name="activity" size={12} />
                    )}
                    健康检查
                  </Button>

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

              <div className="border-t border-border/60">
                <InferenceReadinessChecklist
                  readiness={readiness}
                  loading={readinessQuery.isLoading}
                  onRefresh={() => {
                    void readinessQuery.refetch();
                    onRefresh();
                  }}
                  compact
                />
              </div>

              {canManageDataChannels && channelRegistryId && (
                <InstanceInferenceDataChannelSection
                  key={channelRegistryId}
                  registryId={channelRegistryId}
                  className="border-border/60"
                />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
