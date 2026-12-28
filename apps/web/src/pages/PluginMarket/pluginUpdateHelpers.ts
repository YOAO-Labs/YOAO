import type {
  PluginInstallationUpdateStatusOut,
  PluginUpdateCutoverStrategy,
} from "@/api/adminPluginDeployments";

import type { InstalledPluginEntry, StaticCatalogPluginManifest } from "./pluginMarketTypes";
import { pinnedGitSource } from "./useUvSource";

export const PLUGIN_UPDATES_STATUS_QUERY_KEY = [
  "admin",
  "plugin-deployments",
  "updates",
  "status",
] as const;

export function isInferenceGpuEntry(entry: InstalledPluginEntry): boolean {
  if (entry.extensionPoint !== "inference") return false;
  return (
    Boolean(entry.raw.summary?.locally_arbitrated_gpu) ||
    entry.raw.installation.manifest.resource.device === "cuda"
  );
}

export function isPluginUpdateJobActive(
  status: PluginInstallationUpdateStatusOut | null | undefined,
): boolean {
  const s = status?.active_job?.status;
  return s === "queued" || s === "running";
}

export function isPluginUpdateJobPendingInspection(
  status: PluginInstallationUpdateStatusOut | null | undefined,
): boolean {
  return status?.active_job?.phase === "requires_inspection";
}

export function resolveEffectiveCutoverStrategy(
  status: PluginInstallationUpdateStatusOut,
  isGpuInstance: boolean,
): PluginUpdateCutoverStrategy {
  return status.recommended_strategy ?? (isGpuInstance ? "drain_and_replace" : "blue_green");
}

export function needsSourceApproval(status: PluginInstallationUpdateStatusOut): boolean {
  return (
    status.execution_mode === "uv_venv" &&
    (status.tracked_source?.source_tier !== "official" || Boolean(status.candidate_local_source))
  );
}

export function hasCheckedSource(status: PluginInstallationUpdateStatusOut): boolean {
  if (status.execution_mode !== "uv_venv") return true;
  if (
    !status.last_checked_at ||
    status.last_check_error ||
    status.offline ||
    status.target_supported === false ||
    !/^[0-9a-f]{64}$/.test(status.upstream_source_tree_sha256 ?? "")
  )
    return false;
  const local = status.candidate_local_source;
  if (local) {
    const archive = local.offline_bundle_sha256;
    return (
      !status.candidate_git_source &&
      !!local.path &&
      local.source_tree_sha256 === status.upstream_source_tree_sha256 &&
      (archive != null
        ? /^[0-9a-f]{64}$/.test(archive)
        : !status.tracked_source?.local_source?.offline_bundle_sha256)
    );
  }
  const git = pinnedGitSource(status.candidate_git_source);
  return !!git && git.commit_sha === status.upstream_commit_sha;
}

export function needsUpdateConfirmation(
  status: PluginInstallationUpdateStatusOut,
  isGpuInstance: boolean,
): boolean {
  const strategy = resolveEffectiveCutoverStrategy(status, isGpuInstance);
  const needsInterruptionConfirm =
    Boolean(status.interruption_expected) || strategy === "drain_and_replace";
  return (
    needsInterruptionConfirm ||
    needsSourceApproval(status) ||
    Boolean(status.requires_reconfirmation) ||
    !status.compatible ||
    Boolean(status.requires_approval)
  );
}

export function canOneClickUpdateDirectly(
  status: PluginInstallationUpdateStatusOut | null | undefined,
  isGpuInstance: boolean,
): boolean {
  if (!status) return false;
  return (
    status.update_available &&
    status.can_platform_update &&
    status.execution_mode !== "direct" &&
    hasCheckedSource(status) &&
    !isPluginUpdateJobActive(status) &&
    !isPluginUpdateJobPendingInspection(status) &&
    !needsUpdateConfirmation(status, isGpuInstance)
  );
}

export function formatUpdateTargetVersion(
  status: PluginInstallationUpdateStatusOut | null | undefined,
): string | null {
  if (!status?.update_available) return null;
  const upstream = status.upstream_available_version?.trim();
  const current = (
    status.execution_mode === "uv_venv"
      ? (status.installed_version ?? "")
      : status.running_version || status.installed_version || ""
  ).trim();
  if (status.execution_mode === "uv_venv" && (!upstream || upstream === current)) {
    return "新源码快照";
  }
  if (upstream && upstream !== current) {
    return upstream.startsWith("v") ? upstream : `v${upstream}`;
  }
  if (status.change_classification === "tag_digest_drift") {
    return "新摘要";
  }
  return upstream ? (upstream.startsWith("v") ? upstream : `v${upstream}`) : null;
}

export interface CatalogPluginUpdateSummary {
  updatableCount: number;
  activeUpdateCount: number;
  pendingInspectionCount: number;
  primaryInstallationId: string | null;
  primaryStatus: PluginInstallationUpdateStatusOut | null;
  targetVersionLabel: string | null;
  canDirectUpdateSingle: boolean;
  hasIncompatibleUpdate: boolean;
}

export function summarizeCatalogPluginUpdates(
  item: StaticCatalogPluginManifest,
  updateStatusByInstallationId: ReadonlyMap<string, PluginInstallationUpdateStatusOut> | undefined,
  entriesByInstallationId?: ReadonlyMap<string, InstalledPluginEntry>,
): CatalogPluginUpdateSummary | null {
  if (
    item.category !== "inference" ||
    !updateStatusByInstallationId ||
    updateStatusByInstallationId.size === 0
  ) {
    return null;
  }

  const matchIds = new Set(
    [item.catalogId, ...(item.backendBinding.matchPluginIds ?? [])]
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean),
  );

  const updatableStatuses: PluginInstallationUpdateStatusOut[] = [];
  const activeUpdateStatuses: PluginInstallationUpdateStatusOut[] = [];
  const pendingInspectionStatuses: PluginInstallationUpdateStatusOut[] = [];
  let hasIncompatibleUpdate = false;

  for (const st of updateStatusByInstallationId.values()) {
    const pid = st.plugin_id.trim().toLowerCase();
    if (!matchIds.has(pid)) continue;
    const matchedEntry = entriesByInstallationId?.get(st.installation_id);
    if (matchedEntry && matchedEntry.rawStatus === "retired") continue;

    if (isPluginUpdateJobActive(st)) {
      activeUpdateStatuses.push(st);
    } else if (isPluginUpdateJobPendingInspection(st)) {
      pendingInspectionStatuses.push(st);
    } else if (st.update_available) {
      updatableStatuses.push(st);
      if (!st.compatible) hasIncompatibleUpdate = true;
    }
  }

  if (
    updatableStatuses.length === 0 &&
    activeUpdateStatuses.length === 0 &&
    pendingInspectionStatuses.length === 0
  ) {
    return null;
  }

  const primaryStatus =
    updatableStatuses[0] ?? activeUpdateStatuses[0] ?? pendingInspectionStatuses[0] ?? null;
  const primaryInstallationId = primaryStatus?.installation_id ?? null;
  const matchedPrimaryEntry = primaryInstallationId
    ? entriesByInstallationId?.get(primaryInstallationId)
    : undefined;
  const isGpu = matchedPrimaryEntry
    ? isInferenceGpuEntry(matchedPrimaryEntry)
    : primaryStatus?.recommended_strategy === "drain_and_replace";

  const canDirectUpdateSingle =
    updatableStatuses.length === 1 &&
    activeUpdateStatuses.length === 0 &&
    pendingInspectionStatuses.length === 0 &&
    canOneClickUpdateDirectly(primaryStatus, isGpu);

  return {
    updatableCount: updatableStatuses.length,
    activeUpdateCount: activeUpdateStatuses.length,
    pendingInspectionCount: pendingInspectionStatuses.length,
    primaryInstallationId,
    primaryStatus,
    targetVersionLabel: formatUpdateTargetVersion(primaryStatus),
    canDirectUpdateSingle,
    hasIncompatibleUpdate,
  };
}
