import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import type {
  GlobalBackendItem,
  GPUArbiterResourceItem,
  MLIntegrationsOverview,
} from "@/api/adminMlIntegrations";
import type { PluginDeployerStatusOut } from "@/api/adminPluginDeployments";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { useToastStore } from "@/components/ui/Toast";
import { isCpuFallback } from "@/utils/mlBackendCompute";
import { gpuSchedulingModeDescription, gpuSchedulingModeLabel } from "@/utils/inferenceErrorCopy";

import {
  GlobalBackendFormModal,
  type GlobalRegistryEditTarget,
} from "../ModelMarket/GlobalBackendFormModal";
import { RuntimeStatusBadge } from "../ModelMarket/runtime/RuntimeStatusBadge";
import {
  evaluateUnloadGate,
  sortDiagnostics,
  type Diagnostic,
  type HealthAxis,
  type MemberViewModel,
  type PoolViewModel,
  type RuntimeTopologyViewModel,
} from "../ModelMarket/runtimeTopology";
import {
  useDrainPoolMember,
  useInferenceReadiness,
  useRegistryHealth,
  useRegistryUnload,
  useResumePoolMember,
} from "../ModelMarket/useGlobalRegistry";
import { InferenceReadinessChecklist } from "./InferenceReadinessChecklist";
import {
  resolveInferenceRecoveryPresentation,
  type InstalledPluginEntry,
} from "./pluginMarketTypes";

export interface PluginInferenceRuntimeSectionProps {
  pluginName: string;
  entries: readonly InstalledPluginEntry[];
  backends: readonly GlobalBackendItem[];
  vm: RuntimeTopologyViewModel | null;
  gpuResources: readonly GPUArbiterResourceItem[] | null;
  overview: MLIntegrationsOverview | null;
  diagnostics: readonly Diagnostic[];
  deployerStatus?: PluginDeployerStatusOut | null;
  loading: boolean;
  onRefresh: () => void;
}

interface MatchedInstanceRuntime {
  entry: InstalledPluginEntry;
  registryId: string;
  backend: GlobalBackendItem | null;
  pool: PoolViewModel | null;
  member: MemberViewModel | null;
  gpuResourceId: string | null;
  gpuResource: GPUArbiterResourceItem | null;
  boundProjects: Array<{ project_id: string; project_name: string }>;
  instanceDiagnostics: Diagnostic[];
}

function backendStateToHealthAxis(state: string | null | undefined): HealthAxis {
  if (state === "connected") return "healthy";
  if (state === "error") return "offline";
  if (state === "disconnected") return "degraded";
  return "unknown";
}

function backendStateLabel(state: string | null | undefined): string {
  if (state === "connected") return "已连接";
  if (state === "error") return "探活异常";
  if (state === "disconnected") return "已断开";
  return "未探测";
}

function trafficStateLabel(state: MemberViewModel["traffic_state"]): string {
  if (state === "active") return "接流";
  if (state === "draining") return "停流中";
  return "已禁用";
}

function formatCheckedAt(iso: string | null | undefined): string {
  if (!iso) return "尚未探测";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function PluginInferenceRuntimeSection({
  pluginName,
  entries,
  backends,
  vm,
  gpuResources,
  overview,
  diagnostics,
  deployerStatus,
  loading,
  onRefresh,
}: PluginInferenceRuntimeSectionProps): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const healthMutation = useRegistryHealth();
  const drainMutation = useDrainPoolMember();
  const resumeMutation = useResumePoolMember();
  const unloadMutation = useRegistryUnload();
  const readinessQuery = useInferenceReadiness(entries.length > 0);
  const readinessByRegistry = useMemo(() => {
    const map = new Map(
      (readinessQuery.data?.items ?? []).map((item) => [item.registry_id, item] as const),
    );
    return map;
  }, [readinessQuery.data]);

  const [editTarget, setEditTarget] = useState<GlobalRegistryEditTarget | null>(null);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);

  const ledgerFresh = useMemo(() => {
    if (!vm) return false;
    return vm.sources.find((s) => s.name === "router_ledger")?.stale === false;
  }, [vm]);

  const routerMode = vm?.router_mode ?? "off";

  const matchedInstances = useMemo<MatchedInstanceRuntime[]>(() => {
    const backendsById = new Map<string, GlobalBackendItem>();
    for (const backend of backends) {
      backendsById.set(backend.id, backend);
    }

    const poolMemberByRegistryId = new Map<
      string,
      { pool: PoolViewModel; member: MemberViewModel }
    >();
    for (const pool of vm?.pools ?? []) {
      for (const member of pool.members) {
        if (!poolMemberByRegistryId.has(member.registry_id)) {
          poolMemberByRegistryId.set(member.registry_id, { pool, member });
        }
      }
    }

    const gpuById = new Map<string, GPUArbiterResourceItem>();
    for (const resource of gpuResources ?? []) {
      gpuById.set(resource.gpu_resource_id, resource);
    }

    return entries.map((entry) => {
      const candidateIds = new Set<string>([entry.primaryId]);
      if (entry.extensionPoint === "inference" && entry.raw.registry_id) {
        candidateIds.add(entry.raw.registry_id);
      }

      const backend =
        backendsById.get(entry.primaryId) ??
        (entry.extensionPoint === "inference"
          ? (backendsById.get(entry.raw.registry_id) ?? null)
          : null);

      const poolMatch =
        (backend ? poolMemberByRegistryId.get(backend.id) : undefined) ??
        poolMemberByRegistryId.get(entry.primaryId) ??
        (entry.extensionPoint === "inference"
          ? poolMemberByRegistryId.get(entry.raw.registry_id)
          : undefined) ??
        null;

      const registryId =
        backend?.id ??
        poolMatch?.member.registry_id ??
        (entry.extensionPoint === "inference" && entry.raw.registry_id
          ? entry.raw.registry_id
          : entry.primaryId);
      candidateIds.add(registryId);

      const gpuResourceId = backend?.gpu_resource_id ?? poolMatch?.member.gpu_resource_id ?? null;
      const gpuResource = gpuResourceId ? (gpuById.get(gpuResourceId) ?? null) : null;

      const seenProjects = new Set<string>();
      const boundProjects: Array<{ project_id: string; project_name: string }> = [];
      for (const project of overview?.projects ?? []) {
        if (
          !seenProjects.has(project.project_id) &&
          project.backends.some((b) => candidateIds.has(b.id))
        ) {
          seenProjects.add(project.project_id);
          boundProjects.push({
            project_id: project.project_id,
            project_name: project.project_name,
          });
        }
      }

      const scopedDiagnostics = sortDiagnostics(
        diagnostics.filter(
          (diag) =>
            diag.affected_instance_ids.some((id) => candidateIds.has(id)) ||
            (poolMatch !== null &&
              diag.subject_id !== "_global" &&
              diag.affected_service_pool_ids.includes(poolMatch.pool.id)) ||
            (gpuResourceId !== null && diag.affected_gpu_resource_ids.includes(gpuResourceId)),
        ),
      );

      return {
        entry,
        registryId,
        backend,
        pool: poolMatch?.pool ?? null,
        member: poolMatch?.member ?? null,
        gpuResourceId,
        gpuResource,
        boundProjects,
        instanceDiagnostics: scopedDiagnostics,
      };
    });
  }, [entries, backends, vm, gpuResources, overview, diagnostics]);

  const handleHealthCheck = (registryId: string, displayName: string) => {
    const key = `health:${registryId}`;
    setBusyActionKey(key);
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
      onSettled: () => setBusyActionKey(null),
    });
  };

  const handleDrain = (poolId: string, registryId: string, displayName: string) => {
    const key = `drain:${registryId}`;
    setBusyActionKey(key);
    drainMutation.mutate(
      { poolId, registryId },
      {
        onSuccess: () => {
          pushToast({ msg: `已暂停「${displayName}」接流（draining）`, kind: "success" });
        },
        onError: (err) => {
          pushToast({
            msg: "暂停接流失败",
            sub: err instanceof Error ? err.message : undefined,
            kind: "error",
          });
        },
        onSettled: () => setBusyActionKey(null),
      },
    );
  };

  const handleResume = (poolId: string, registryId: string, displayName: string) => {
    const key = `resume:${registryId}`;
    setBusyActionKey(key);
    resumeMutation.mutate(
      { poolId, registryId },
      {
        onSuccess: () => {
          pushToast({ msg: `已恢复「${displayName}」接流（active）`, kind: "success" });
        },
        onError: (err) => {
          pushToast({
            msg: "恢复接流失败",
            sub: err instanceof Error ? err.message : undefined,
            kind: "error",
          });
        },
        onSettled: () => setBusyActionKey(null),
      },
    );
  };

  const handleUnload = (registryId: string, displayName: string) => {
    const key = `unload:${registryId}`;
    setBusyActionKey(key);
    unloadMutation.mutate(registryId, {
      onSuccess: (res) => {
        pushToast({
          msg: res.unloaded
            ? `已向「${displayName}」发起模型卸载请求`
            : `「${displayName}」当前无驻留模型需要卸载`,
          kind: "success",
        });
      },
      onError: (err) => {
        pushToast({
          msg: "卸载模型失败",
          sub: err instanceof Error ? err.message : undefined,
          kind: "error",
        });
      },
      onSettled: () => setBusyActionKey(null),
    });
  };

  return (
    <section className="flex flex-col gap-3 border-b border-border pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2 className="m-0 text-sm font-semibold text-foreground">
            实例运行态、GPU 仲裁与项目绑定
          </h2>
          <InfoHint
            kind="help"
            label="查看实例运行态说明"
            content={`实时查看 ${pluginName} 已部署实例的端点健康、服务池流量、GPU 显存预算及项目绑定关系。`}
          />
        </div>
        <Button type="button" size="xs" variant="ghost" disabled={loading} onClick={onRefresh}>
          {loading ? <Spinner className="size-3" /> : <Icon name="refresh" size={12} />}
          刷新运行态
        </Button>
      </div>

      {loading && backends.length === 0 && !vm ? (
        <div role="status" className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          正在读取推理实例运行态与 GPU 仲裁数据…
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-border">
          {matchedInstances.map((item) => {
            const {
              entry,
              registryId,
              backend,
              pool,
              member,
              gpuResourceId,
              gpuResource,
              boundProjects,
              instanceDiagnostics,
            } = item;
            const rawState = backend?.state ?? member?.state ?? null;
            const healthAxis = backendStateToHealthAxis(rawState);
            const checkedAt = backend?.last_checked_at ?? member?.last_checked_at ?? null;
            const maxConcurrency = backend?.extra_params?.max_concurrency;
            const compute = backend?.health_meta?.compute ?? null;
            const computeDevice =
              compute?.effective_device ??
              compute?.configured_device ??
              compute?.effective_provider ??
              null;
            const modelVersion = backend?.health_meta?.model_version ?? null;
            const vramBudgetMb = backend?.vram_budget_mb ?? gpuResource?.claimed_budget_mb ?? null;
            const allocatableMb =
              gpuResource?.allocatable_mb ?? backend?.gpu_config?.allocatable_mb ?? null;
            const arbiterMode =
              gpuResource?.effective_mode ?? backend?.gpu_config?.effective_mode ?? "off";
            const unloadGate = member ? evaluateUnloadGate(member, routerMode, ledgerFresh) : null;
            const canUnload = Boolean(backend && unloadGate?.can_request_unload);
            const unloadTitle = !backend
              ? "未匹配到全局推理注册实例，暂无法卸载模型"
              : !unloadGate
                ? "实例尚未加入服务池，无法核验停流状态"
                : unloadGate.can_request_unload
                  ? "请求卸载驻留模型并释放显存"
                  : `暂不可卸载：${unloadGate.reasons.join("；")}`;
            const displayLabel = backend?.name ?? entry.displayName;
            const recovery =
              entry.extensionPoint === "inference" && entry.runtimeKind === "container"
                ? resolveInferenceRecoveryPresentation(entry.raw, deployerStatus)
                : null;

            return (
              <div key={entry.uid} className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground">{displayLabel}</span>
                    <RuntimeStatusBadge axis="health" value={healthAxis} />
                    {recovery && (
                      <>
                        <Badge variant={recovery.desiredState === "running" ? "accent" : "outline"}>
                          {recovery.desiredLabel}
                        </Badge>
                        {recovery.recoveryLabel && (
                          <Badge variant={recovery.recoveryVariant}>{recovery.recoveryLabel}</Badge>
                        )}
                      </>
                    )}
                    {member && (
                      <>
                        <RuntimeStatusBadge axis="routing" value={member.routing} />
                        <Badge variant="outline" className="tabular-nums">
                          {trafficStateLabel(member.traffic_state)}
                          {member.weight != null ? ` · 权重 ${member.weight}` : ""}
                        </Badge>
                      </>
                    )}
                    {isCpuFallback(compute) && <Badge variant="warning">CPU 回退</Badge>}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={!backend || busyActionKey === `health:${registryId}`}
                      onClick={() => handleHealthCheck(registryId, displayLabel)}
                    >
                      {busyActionKey === `health:${registryId}` ? (
                        <Spinner className="size-3" />
                      ) : (
                        <Icon name="activity" size={12} />
                      )}
                      健康检查
                    </Button>

                    {pool && member?.traffic_state === "active" && (
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={busyActionKey === `drain:${registryId}`}
                        onClick={() => handleDrain(pool.id, registryId, displayLabel)}
                      >
                        <Icon name="pause" size={12} />
                        暂停接流
                      </Button>
                    )}

                    {pool && member?.traffic_state === "draining" && (
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={busyActionKey === `resume:${registryId}`}
                        onClick={() => handleResume(pool.id, registryId, displayLabel)}
                      >
                        <Icon name="play" size={12} />
                        恢复接流
                      </Button>
                    )}

                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={!canUnload || busyActionKey === `unload:${registryId}`}
                      title={unloadTitle}
                      onClick={() => handleUnload(registryId, displayLabel)}
                    >
                      <Icon name="box" size={12} />
                      卸载模型
                    </Button>

                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={!backend}
                      onClick={() => {
                        if (!backend) return;
                        setEditTarget({
                          id: backend.id,
                          name: backend.name,
                          url: backend.url,
                          auth_method: backend.auth_method,
                          gpu_resource_id: backend.gpu_resource_id,
                          vram_budget_mb: backend.vram_budget_mb,
                          eviction_priority: backend.eviction_priority ?? 0,
                        });
                      }}
                    >
                      <Icon name="edit" size={12} />
                      编辑实例与 GPU
                    </Button>
                  </div>
                </div>

                <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">推理端点</dt>
                    <dd className="m-0 flex items-center gap-1 text-foreground">
                      {backend?.url ? (
                        <>
                          <span className="min-w-0 truncate font-mono" title={backend.url}>
                            {backend.url}
                          </span>
                          <CopyValueButton value={backend.url} label="推理端点 URL" />
                        </>
                      ) : (
                        <span className="text-muted-foreground">暂未同步到全局注册表</span>
                      )}
                    </dd>
                  </div>

                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">健康状态与最近探测</dt>
                    <dd className="m-0 flex flex-wrap items-center gap-1.5 text-foreground">
                      <span>{backendStateLabel(rawState)}</span>
                      {rawState && (
                        <span className="font-mono text-muted-foreground">({rawState})</span>
                      )}
                      <span className="text-muted-foreground">·</span>
                      <span className="font-sans tabular-nums text-muted-foreground">
                        {formatCheckedAt(checkedAt)}
                      </span>
                    </dd>
                  </div>

                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">所属服务池</dt>
                    <dd className="m-0 flex flex-wrap items-center gap-1.5 text-foreground">
                      {pool ? (
                        <>
                          <Link
                            to={`/model-market?tab=registry&pool_id=${encodeURIComponent(pool.id)}`}
                            className="font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                          >
                            {pool.name}
                          </Link>
                          {member?.runtime?.route_inflight != null && (
                            <span className="font-sans tabular-nums text-muted-foreground">
                              · 在途 {member.runtime.route_inflight}
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="text-muted-foreground">未加入服务池</span>
                      )}
                    </dd>
                  </div>

                  <div className="flex min-w-0 flex-col gap-0.5">
                    <dt className="text-muted-foreground">GPU 分配与显存预算</dt>
                    <dd className="m-0 flex min-w-0 flex-col gap-0.5 text-foreground">
                      {gpuResourceId ? (
                        <>
                          <span className="truncate font-mono" title={gpuResourceId}>
                            {gpuResourceId}
                          </span>
                          <span className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                            <span className="font-sans tabular-nums">
                              {vramBudgetMb != null ? vramBudgetMb.toLocaleString("en-US") : "—"} /{" "}
                              {allocatableMb != null ? allocatableMb.toLocaleString("en-US") : "—"}{" "}
                              MiB
                            </span>
                            <span>·</span>
                            <span title={gpuSchedulingModeDescription(arbiterMode)}>
                              {gpuSchedulingModeLabel(arbiterMode)}
                            </span>
                          </span>
                        </>
                      ) : (
                        <span className="text-muted-foreground">CPU / 无 GPU 声明</span>
                      )}
                    </dd>
                  </div>

                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">最大并发限制</dt>
                    <dd className="m-0 font-sans tabular-nums text-foreground">
                      {typeof maxConcurrency === "number" ? maxConcurrency : "未声明"}
                    </dd>
                  </div>

                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">计算设备与模型版本</dt>
                    <dd className="m-0 flex flex-wrap items-center gap-1.5 text-foreground">
                      {computeDevice || modelVersion ? (
                        <>
                          {computeDevice && <span className="font-mono">{computeDevice}</span>}
                          {computeDevice && modelVersion && (
                            <span className="text-muted-foreground">·</span>
                          )}
                          {modelVersion && (
                            <span className="font-mono text-muted-foreground">{modelVersion}</span>
                          )}
                        </>
                      ) : (
                        <span className="text-muted-foreground">未上报</span>
                      )}
                    </dd>
                  </div>
                </dl>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted-foreground">绑定项目：</span>
                  {boundProjects.length > 0 ? (
                    boundProjects.map((project) => (
                      <Link
                        key={project.project_id}
                        to={`/projects/${encodeURIComponent(project.project_id)}/settings/ml-backends`}
                        className="inline-flex items-center gap-1 text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                      >
                        <Icon name="folder" size={12} className="text-muted-foreground" />
                        <span>{project.project_name}</span>
                      </Link>
                    ))
                  ) : (
                    <>
                      <span className="text-muted-foreground">暂未绑定项目</span>
                      <Link
                        to="/model-market?tab=registry&registry_view=projects"
                        className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                      >
                        前往服务池与项目绑定
                      </Link>
                    </>
                  )}
                </div>

                <div className="border-t border-border/60">
                  <InferenceReadinessChecklist
                    readiness={readinessByRegistry.get(registryId) ?? null}
                    loading={readinessQuery.isLoading}
                    onRefresh={() => {
                      void readinessQuery.refetch();
                      onRefresh();
                    }}
                    compact
                  />
                </div>

                {instanceDiagnostics.length > 0 && (
                  <ul className="m-0 flex list-none flex-col gap-1.5 border-t border-border pt-2 pl-0">
                    {instanceDiagnostics.map((diag) => (
                      <li
                        key={diag.id}
                        className="flex flex-wrap items-center gap-2 text-xs text-foreground"
                      >
                        <RuntimeStatusBadge axis="severity" value={diag.severity} />
                        <span>{diag.message}</span>
                        {diag.remediation && (
                          <span className="text-muted-foreground">建议：{diag.remediation}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}

      <GlobalBackendFormModal
        open={editTarget !== null}
        backend={editTarget}
        onClose={() => setEditTarget(null)}
      />
    </section>
  );
}
