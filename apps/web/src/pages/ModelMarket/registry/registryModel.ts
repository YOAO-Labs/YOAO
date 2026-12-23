import type { GPUArbiterResourceItem, GlobalBackendItem } from "@/api/adminMlIntegrations";
import { OFFICIAL_PLUGIN_CATALOG } from "@/pages/PluginMarket/officialPluginCatalog";

import type { FreshnessViewModel, MemberViewModel, PoolViewModel } from "../runtimeTopology";
import type { RegistryScope } from "./registryTypes";

export interface MemberGpuSummary {
  gpuResourceId: string;
  nodeId: string | null;
  deviceLabel: string;
  vramBudgetMb: number | null;
  claimedMb: number | null;
  allocatableMb: number | null;
  status: GPUArbiterResourceItem["status"] | null;
}

export interface ConsolidatedMemberItem {
  registryId: string;
  name: string;
  url: string | null;
  member: MemberViewModel | null;
  backend: GlobalBackendItem | null;
  pluginCatalogId: string | null;
  gpuSummary: MemberGpuSummary | null;
  lastCheckedAt: string | null;
}

export interface PoolGpuSummary {
  gpuResourceId: string;
  nodeId: string;
  deviceLabel: string;
  claimedMb: number;
  allocatableMb: number;
  status: GPUArbiterResourceItem["status"];
}

export interface BoundProjectRef {
  project_id: string;
  project_name: string;
}

export interface ConsolidatedPoolItem {
  pool: PoolViewModel;
  members: ConsolidatedMemberItem[];
  boundProjects: BoundProjectRef[];
  boundProjectCountFallback: number | null;
  primaryPluginCatalogId: string | null;
  gpuSummaries: PoolGpuSummary[];
  diagnosticsCount: number;
}

export interface GlobalFreshnessSummary {
  topology: FreshnessViewModel | null;
  routerLedger: FreshnessViewModel | null;
  health: FreshnessViewModel | null;
  latestUpdatedAt: string | null;
  anyStale: boolean;
  partialReason: string | null;
}

export interface ConsolidatedRegistryModel {
  pools: ConsolidatedPoolItem[];
  unassignedInstances: ConsolidatedMemberItem[];
  globalFreshness: GlobalFreshnessSummary;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const INFERENCE_PLUGIN_LOOKUP: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const item of OFFICIAL_PLUGIN_CATALOG) {
    if (item.category !== "inference") continue;
    map.set(item.catalogId.trim().toLowerCase(), item.catalogId);
    for (const alias of item.backendBinding.matchPluginIds) {
      const normalized = alias.trim().toLowerCase();
      if (normalized) map.set(normalized, item.catalogId);
    }
  }
  return map;
})();

function extractPluginIdsFromExtraParams(
  extraParams: Record<string, unknown> | undefined,
): string[] {
  if (!extraParams) return [];
  const plugin = extraParams.plugin;
  if (!isPlainRecord(plugin)) return [];
  const ids: string[] = [];
  const manifest = plugin.manifest;
  if (isPlainRecord(manifest) && typeof manifest.plugin_id === "string") {
    const trimmed = manifest.plugin_id.trim();
    if (trimmed) ids.push(trimmed);
  }
  if (typeof plugin.plugin_id === "string") {
    const trimmed = plugin.plugin_id.trim();
    if (trimmed) ids.push(trimmed);
  }
  return ids;
}

export function resolvePluginCatalogIdForBackend(
  backend: GlobalBackendItem | null | undefined,
  fallbackName?: string,
): string | null {
  const candidates: string[] = [...extractPluginIdsFromExtraParams(backend?.extra_params)];
  if (backend?.name) {
    const trimmed = backend.name.trim();
    if (trimmed) candidates.push(trimmed);
  }
  if (fallbackName) {
    const trimmed = fallbackName.trim();
    if (trimmed) candidates.push(trimmed);
  }
  for (const candidate of candidates) {
    const matched = INFERENCE_PLUGIN_LOOKUP.get(candidate.toLowerCase());
    if (matched) return matched;
  }
  return null;
}

export function pluginDetailHref(catalogId: string): string {
  return `/plugins?plugin=${encodeURIComponent(catalogId)}&pTab=setup`;
}

export function formatTrafficState(state: string): string {
  switch (state) {
    case "active":
      return "接流";
    case "draining":
      return "停流中";
    case "disabled":
      return "已禁用";
    default:
      return state;
  }
}

export function formatShortGpuId(gpuResourceId: string): string {
  const trimmed = gpuResourceId.trim();
  if (!trimmed) return "—";
  const slashIdx = trimmed.lastIndexOf("/");
  const segment = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  if (segment.length <= 16) return segment;
  return `${segment.slice(0, 12)}…`;
}

export function formatGpuResourceLabel(id: string): string {
  const separator = id.lastIndexOf("/");
  const device = id.slice(separator + 1);
  if (device.length <= 16) return id;
  return `${id.slice(0, separator + 1)}${formatShortGpuId(id)}${device.slice(-4)}`;
}

export function formatRoutingModeDiff(desired: string, effective: string): string {
  if (desired === effective) return effective;
  return `${desired} → ${effective}`;
}

export function formatPartialReason(reason: string | null): string {
  if (!reason) return "部分运行时数据源暂不可用，当前仅展示已采集字段";
  if (reason === "runtime_snapshot_unavailable") {
    return "运行时快照暂不可用，当前仅展示静态拓扑配置";
  }
  return `数据部分可用（${reason}）`;
}

function buildMemberGpuSummary(
  gpuResourceId: string | null,
  backend: GlobalBackendItem | null,
  gpuById: ReadonlyMap<string, GPUArbiterResourceItem>,
): MemberGpuSummary | null {
  if (!gpuResourceId) return null;
  const resource = gpuById.get(gpuResourceId) ?? null;
  return {
    gpuResourceId,
    nodeId: resource?.node_id ?? null,
    deviceLabel: resource?.physical_device_token?.trim() || formatShortGpuId(gpuResourceId),
    vramBudgetMb: backend?.vram_budget_mb ?? null,
    claimedMb: resource?.claimed_budget_mb ?? null,
    allocatableMb: resource?.allocatable_mb ?? null,
    status: resource?.status ?? null,
  };
}

function latestIsoTimestamp(candidates: Array<string | null | undefined>): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const raw of candidates) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isNaN(ms)) {
      if (latest === null) latest = raw;
      continue;
    }
    if (ms > latestMs) {
      latestMs = ms;
      latest = raw;
    }
  }
  return latest;
}

function resolvePrimaryPluginCatalogId(members: readonly ConsolidatedMemberItem[]): string | null {
  if (members.length === 0) return null;
  const first = members[0].pluginCatalogId;
  if (!first) return null;
  return members.every((member) => member.pluginCatalogId === first) ? first : null;
}

export function buildConsolidatedRegistryModel(
  scope: RegistryScope,
  primaryPoolProjectCounts: Partial<Record<string, number>> | null,
): ConsolidatedRegistryModel {
  const backendById = new Map<string, GlobalBackendItem>();
  for (const backend of scope.backends) {
    backendById.set(backend.id, backend);
  }

  const gpuById = new Map<string, GPUArbiterResourceItem>();
  for (const resource of scope.gpuResources ?? []) {
    gpuById.set(resource.gpu_resource_id, resource);
  }

  const assignedRegistryIds = new Set<string>();

  const pools: ConsolidatedPoolItem[] = scope.vm.pools.map((pool) => {
    const memberIds = new Set<string>();
    const poolGpuIds = new Set<string>();

    const members: ConsolidatedMemberItem[] = pool.members.map((member) => {
      assignedRegistryIds.add(member.registry_id);
      memberIds.add(member.registry_id);
      const backend = backendById.get(member.registry_id) ?? null;
      const gpuId = member.gpu_resource_id ?? backend?.gpu_resource_id ?? null;
      if (gpuId) poolGpuIds.add(gpuId);
      return {
        registryId: member.registry_id,
        name: member.name,
        url: backend?.url ?? null,
        member,
        backend,
        pluginCatalogId: resolvePluginCatalogIdForBackend(backend, member.name),
        gpuSummary: buildMemberGpuSummary(gpuId, backend, gpuById),
        lastCheckedAt: backend?.last_checked_at ?? member.last_checked_at ?? null,
      };
    });

    const boundProjects: BoundProjectRef[] = [];
    if (scope.overview) {
      for (const project of scope.overview.projects) {
        if (project.backends.some((backend) => memberIds.has(backend.id))) {
          boundProjects.push({
            project_id: project.project_id,
            project_name: project.project_name,
          });
        }
      }
    }

    const boundProjectCountFallback =
      scope.overview === null && primaryPoolProjectCounts !== null
        ? (primaryPoolProjectCounts[pool.id] ?? 0)
        : null;

    const gpuSummaries: PoolGpuSummary[] = [];
    for (const gpuId of poolGpuIds) {
      const resource = gpuById.get(gpuId);
      if (!resource) continue;
      gpuSummaries.push({
        gpuResourceId: resource.gpu_resource_id,
        nodeId: resource.node_id,
        deviceLabel: resource.physical_device_token?.trim() || formatShortGpuId(gpuId),
        claimedMb: resource.claimed_budget_mb,
        allocatableMb: resource.allocatable_mb,
        status: resource.status,
      });
    }

    const diagnosticsCount = scope.diagnostics.filter(
      (diag) =>
        diag.subject_id !== "_global" &&
        ((diag.subject_type === "service_pool" && diag.subject_id === pool.id) ||
          diag.affected_service_pool_ids.includes(pool.id)),
    ).length;

    return {
      pool,
      members,
      boundProjects,
      boundProjectCountFallback,
      primaryPluginCatalogId: resolvePrimaryPluginCatalogId(members),
      gpuSummaries,
      diagnosticsCount,
    };
  });

  const unassignedInstances: ConsolidatedMemberItem[] = scope.backends
    .filter((backend) => !assignedRegistryIds.has(backend.id))
    .map((backend) => ({
      registryId: backend.id,
      name: backend.name,
      url: backend.url,
      member: null,
      backend,
      pluginCatalogId: resolvePluginCatalogIdForBackend(backend),
      gpuSummary: buildMemberGpuSummary(backend.gpu_resource_id, backend, gpuById),
      lastCheckedAt: backend.last_checked_at,
    }));

  const topology = scope.vm.sources.find((s) => s.name === "topology") ?? null;
  const routerLedger = scope.vm.sources.find((s) => s.name === "router_ledger") ?? null;
  const health = scope.vm.sources.find((s) => s.name === "health") ?? null;

  const globalFreshness: GlobalFreshnessSummary = {
    topology,
    routerLedger,
    health,
    latestUpdatedAt: latestIsoTimestamp([
      routerLedger?.updated_at,
      topology?.updated_at,
      health?.updated_at,
      scope.vm.observed_at,
      scope.vm.generated_at,
    ]),
    anyStale: Boolean(topology?.stale || routerLedger?.stale || health?.stale),
    partialReason: scope.vm.partial_reason,
  };

  return {
    pools,
    unassignedInstances,
    globalFreshness,
  };
}
