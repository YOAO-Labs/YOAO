import { apiClient } from "./client";
import type { PluginAssetApprovalUpdate } from "./generated/types.gen";

export type PluginDeployAction =
  | "open_inference_data_channel"
  | "close_inference_data_channel"
  | "open_training_data_channel"
  | "close_training_data_channel"
  | "deploy_inference_container"
  | "deploy_inference_uv"
  | "deploy_inference_ssh"
  | "manage_inference_ssh"
  | "prepare_inference_weights"
  | "update_inference_plugin"
  | "start_inference_container"
  | "stop_inference_container"
  | "retire_inference_container"
  | "recover_inference_container"
  | "logs_inference_container"
  | "onboard_trainer_container"
  | "build_plugin_image"
  | "deploy_notification_channel_container"
  | "start_notification_channel_container"
  | "stop_notification_channel_container"
  | "retire_notification_channel_container";

export type PluginDeployPhase =
  | "queued"
  | "validating"
  | "pulling"
  | "preparing"
  | "building"
  | "pushing"
  | "describing"
  | "qualifying"
  | "activating"
  | "stopping"
  | "retiring"
  | "recovering"
  | "complete";

export type PluginDeployLogStream = "stdout" | "stderr" | "system";

export type SshManageOperation =
  | "logs"
  | "restart"
  | "stop"
  | "uninstall"
  | "reauth_preflight"
  | "recover";

export interface PluginSshTargetOut {
  installation_id: string;
  pending_start_job_id?: string | null;
  deployment?: string | null;
  ssh_host: string;
  ssh_port: number;
  ssh_username: string;
  expected_host_key_fingerprint: string;
  auth_method?: "password" | "private_key";
  runtime_mode: "container" | "uv_venv";
  host_port: number;
  last_verified_at?: string | null;
}

export interface PluginDeployEventOut {
  at: string;
  phase?: PluginDeployPhase | null;
  message: string;
  kind: "info" | "success" | "error";
}

export interface PluginDeployLogLineOut {
  seq: number;
  at: string;
  phase: PluginDeployPhase;
  stream: PluginDeployLogStream;
  line: string;
}

export interface PluginDeployGpuSlotOut {
  gpu_resource_id: string;
  physical_gpu_uuid: string;
  name?: string | null;
  memory_mb?: number | null;
}

export interface PluginCatalogImageOut {
  image: string;
  repo_tag?: string | null;
  registry_host: string;
  repository: string;
  tag?: string | null;
  digest: string;
  plugin_id?: string | null;
  version?: string | null;
  display_name?: string | null;
  device?: string | null;
  memory_mb?: number | null;
  gpu_memory_mb?: number | null;
  models: string[];
  has_prepare_assets: boolean;
  has_qualification: boolean;
  asset_manifest_sha256?: string | null;
  source: "local" | "registry";
}

export interface PluginDeployJobOut {
  id: string;
  action: PluginDeployAction;
  status: "queued" | "running" | "succeeded" | "failed" | "interrupted";
  phase: PluginDeployPhase;
  created_at: string;
  updated_at: string;
  deployment: string;
  endpoint_host?: string | null;
  request_summary?: Record<string, unknown> | null;
  events: PluginDeployEventOut[];
  logs?: PluginDeployLogLineOut[];
  error?: string | null;
  result?: Record<string, unknown> | null;
  requires_inspection: boolean;
  operation_key?: string | null;
  attempt_count?: number | null;
  max_attempts?: number | null;
  next_attempt_at?: string | null;
  waiting_for?: string[];
  blocker_code?: string | null;
  recovery_stage?: string | null;
}

export interface RunnerObservedContainerOut {
  installation_id: string;
  container_id?: string | null;
  image_id?: string | null;
  running: boolean;
  status: string;
  exit_code?: number | null;
  started_at?: string | null;
  finished_at?: string | null;
  recorded_host_boot_id?: string | null;
  current_host_boot_id?: string | null;
  host_boot_changed?: boolean;
  driver_version?: string | null;
  has_live_pids?: boolean | null;
}

export interface PluginDeployerNodeOut {
  deployment: string;
  node_id?: string | null;
  runner_id: string;
  runner_session_id?: string | null;
  host_boot_id?: string | null;
  observed_containers?: RunnerObservedContainerOut[];
  endpoint_host?: string | null;
  hostname?: string | null;
  host_os?: string | null;
  host_arch?: string | null;
  python_version?: string | null;
  transport: "local" | "http";
  online: boolean;
  available: boolean;
  reason?: string | null;
  allowed_image_hosts: string[];
  docker_network: string;
  allowed_ports: number[];
  occupied_ports?: number[];
  free_ports?: number[];
  available_gpus: PluginDeployGpuSlotOut[];
  owned_installations: string[];
  ssh_targets?: PluginSshTargetOut[];
  docker_insecure_registries?: string[];
  docker_available?: boolean;
  uv_available?: boolean;
  supports_data_channels?: boolean;
  execution_modes?: Array<"container" | "uv_venv">;
  build_enabled?: boolean;
  allowed_build_roots?: string[];
  allowed_git_hosts?: string[];
  build_push_registries?: string[];
  catalog_images?: PluginCatalogImageOut[];
  requires_inspection: boolean;
  active_job_id?: string | null;
  last_seen_at: string;
}

export interface PluginDeployerStatusOut {
  available: boolean;
  reason?: string | null;
  deployment?: string | null;
  runner_id?: string | null;
  endpoint_host?: string | null;
  allowed_image_hosts: string[];
  docker_network?: string | null;
  allowed_ports: number[];
  available_gpus: PluginDeployGpuSlotOut[];
  owned_installations: string[];
  ssh_targets?: PluginSshTargetOut[];
  docker_available?: boolean;
  uv_available?: boolean;
  execution_modes?: Array<"container" | "uv_venv">;
  allowed_build_roots?: string[];
  requires_inspection: boolean;
  nodes?: PluginDeployerNodeOut[];
  jobs: PluginDeployJobOut[];
}

export interface DeployInferenceContainerPayload {
  catalog_id?: string | null;
  name: string;
  image: string;
  host_port: number;
  cpus: number;
  gpu_resource_id?: string | null;
  physical_gpu_uuid?: string | null;
  prepare_assets?: boolean;
  run_qualify?: boolean;
  source_tier?: "official" | "third_party";
}

export type UvPackageSource = { catalog_id: string } & (
  | { package_path: string; package_url?: never; package_sha256?: never }
  | { package_url: string; package_sha256: string; package_path?: never }
);

export type DeployInferenceUvPayload = UvPackageSource & {
  name: string;
  host_port: number;
  gpu_resource_id?: string | null;
  physical_gpu_uuid?: string | null;
  source_tier: "official";
};

export type DeployInferenceSshPayload = {
  name: string;
  ssh_host: string;
  ssh_port?: number;
  ssh_username: string;
  expected_host_key_fingerprint: string;
  auth_method: "password" | "private_key";
  ssh_password?: string | null;
  ssh_private_key?: string | null;
  ssh_passphrase?: string | null;
  host_port: number;
  container_port?: number;
  cpus?: number;
  gpu_resource_id?: string | null;
  gpu_uuid?: string | null;
  return_probe_url?: string | null;
} & (
  | {
      runtime_mode: "container";
      image: string;
      catalog_id?: string | null;
      source_tier: "official" | "third_party";
      package_path?: never;
      package_url?: never;
      package_sha256?: never;
    }
  | (UvPackageSource & { runtime_mode: "uv_venv"; source_tier: "official"; image?: never })
);

export interface PrepareInferenceWeights {
  expected_asset_revision: number;
  descriptor_sha256: string;
  approved: PluginAssetApprovalUpdate["approved"];
  accepted_licenses: string[];
}

export type SshManageRequest =
  | { operation: SshManageOperation }
  | { operation: "prepare_weights"; weights: PrepareInferenceWeights };

export type ManageInferenceSshPayload = SshManageRequest & {
  installation_id: string;
  expected_revision?: number | null;
  reconcile_job_id?: string | null;
  ssh_host: string;
  ssh_port?: number;
  ssh_username: string;
  expected_host_key_fingerprint: string;
  auth_method: "password" | "private_key";
  ssh_password?: string | null;
  ssh_private_key?: string | null;
  ssh_passphrase?: string | null;
  runtime_mode?: "container" | "uv_venv";
  tail?: number;
};

export interface SshFingerprintProbeIn {
  host: string;
  port?: number;
}

export interface SshFingerprintProbeOut {
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
}

export type PluginUpdatePolicy =
  | "notify_only"
  | "auto_compatible_idle"
  | "follow_dev"
  | "pinned"
  | "external_manual";

export type PluginUpdateCutoverStrategy = "blue_green" | "drain_and_replace";

export interface PluginUpdateActiveJobOut {
  id: string;
  status: PluginDeployJobOut["status"];
  phase: string;
  trigger: "manual" | "scheduled";
  created_at: string;
}

export type PluginUpdateResultStatus =
  | "succeeded"
  | "no_change"
  | "deferred_busy"
  | "rolled_back"
  | "rollback_failed_halted"
  | "failed";

export interface PluginUpdateLastResultOut {
  job_id: string;
  status: PluginUpdateResultStatus;
  message: string;
  at: string;
  trigger: "manual" | "scheduled";
  previous_installation_id: string;
  candidate_installation_id: string | null;
}

export interface PluginUpdateSshReauthIn {
  auth_method: "password" | "private_key";
  ssh_password?: string;
  ssh_private_key?: string;
  ssh_passphrase?: string;
}

export interface PluginInstallationUpdateStatusOut {
  installation_id: string;
  plugin_id: string;
  execution_mode: string;
  policy: PluginUpdatePolicy;
  installed_version?: string | null;
  installed_digest?: string | null;
  running_version?: string | null;
  running_digest?: string | null;
  upstream_available_version?: string | null;
  upstream_digest?: string | null;
  tracked_image_ref?: string | null;
  update_available: boolean;
  change_classification:
    | "none"
    | "metadata_only"
    | "new_version"
    | "tag_digest_drift"
    | "incompatible";
  compatible: boolean;
  incompatibility_reason?: string | null;
  requires_reconfirmation: boolean;
  reconfirmation_reasons: string[];
  requires_approval: boolean;
  requires_reauth: boolean;
  can_platform_update: boolean;
  can_auto_execute: boolean;
  offline: boolean;
  last_checked_at?: string | null;
  last_successful_check_at?: string | null;
  last_check_error?: string | null;
  is_ssh_managed: boolean;
  recommended_strategy: PluginUpdateCutoverStrategy;
  interruption_expected: boolean;
  candidate_artifact: string | null;
  blocked_reasons: string[];
  traffic_halted: boolean;
  active_job: PluginUpdateActiveJobOut | null;
  last_result: PluginUpdateLastResultOut | null;
  target_supported?: boolean;
  target_unsupported_reason?: string | null;
  supported_targets?: Array<Record<string, unknown>>;
  superseded_by_installation_id?: string | null;
  supersedes_installation_id?: string | null;
}

export interface PluginUpdatesStatusListOut {
  items: PluginInstallationUpdateStatusOut[];
  checked_at?: string | null;
}

export interface PluginUpdatesCheckIn {
  installation_id?: string | null;
  sync_catalog?: boolean;
}

export interface PluginUpdatePolicyIn {
  policy: PluginUpdatePolicy;
  tracked_image_ref?: string | null;
}

export interface PluginUpdateApplyIn {
  candidate_image?: string | null;
  candidate_package_path?: string | null;
  candidate_package_url?: string | null;
  candidate_package_sha256?: string | null;
  cutover_strategy?: PluginUpdateCutoverStrategy | null;
  confirm_interruption?: boolean;
  confirm_permission_expansion?: boolean;
  allow_incompatible?: boolean;
  confirm_strict_approval?: boolean;
  defer_when_busy?: boolean;
  ssh_reauth?: PluginUpdateSshReauthIn | null;
}

export interface ManageInferenceContainerPayload {
  installation_id: string;
  expected_revision: number;
  tail?: number | null;
  weights?: PrepareInferenceWeights;
}

export interface BuildPluginImagePayload {
  catalog_id?: string | null;
  source_mode: "official_catalog" | "local_source" | "git_url";
  source_path?: string | null;
  git_url?: string | null;
  git_ref?: string | null;
  subdir?: string | null;
  dockerfile?: string | null;
  target_registry: string;
  image_repo: string;
  image_tag: string;
  device: "cuda" | "cpu";
  base_image?: string | null;
  push?: boolean;
  inject_sdk?: boolean;
}

export interface DeployNotificationChannelContainerPayload {
  catalog_id?: string | null;
  channel_id: string;
  display_name?: string | null;
  image: string;
  host_port: number;
  rate_limit_per_minute?: number;
  source_tier?: "official" | "third_party";
  description?: string | null;
  homepage?: string | null;
  auto_allowlist_host?: boolean;
  config_values?: Record<string, string>;
  secret_values?: Record<string, string>;
}

export interface ManageNotificationChannelContainerPayload {
  channel_id: string;
  expected_revision: number;
}

export interface PluginDeployJobSubmission {
  action: PluginDeployAction;
  expected_deployment: string;
  expected_runner_id: string;
  deploy_inference?: DeployInferenceContainerPayload;
  deploy_uv?: DeployInferenceUvPayload;
  deploy_ssh?: DeployInferenceSshPayload;
  manage_ssh?: ManageInferenceSshPayload;
  manage_inference?: ManageInferenceContainerPayload;
  build_image?: BuildPluginImagePayload;
  deploy_notification_channel?: DeployNotificationChannelContainerPayload;
  manage_notification_channel?: ManageNotificationChannelContainerPayload;
}

export interface ResolvePluginImageIn {
  image_ref: string;
  deployment?: string | null;
  target_os?: string | null;
  target_arch?: string | null;
  target_device?: string | null;
}

export interface ResolvePluginImageOut {
  resolved_image: string;
  digest: string;
  registry_host: string;
  repository: string;
  tag?: string | null;
  target_os?: string | null;
  target_arch?: string | null;
  verified_architecture?: string | null;
  supported_targets?: Array<Record<string, unknown>>;
  source: "registry" | "runner_cache";
  plugin_id?: string | null;
  version?: string | null;
  display_name?: string | null;
  device?: string | null;
  memory_mb?: number | null;
  gpu_memory_mb?: number | null;
  models: string[];
  has_prepare_assets: boolean;
  has_qualification: boolean;
  asset_manifest_sha256?: string | null;
}

export interface ResolvePluginTargetIn {
  plugin_id: string;
  deployment?: string | null;
  execution_mode?: "container" | "uv_venv";
  device?: string;
  target_os?: string | null;
  target_arch?: string | null;
  python_version?: string | null;
  image_ref?: string | null;
  ssh?: {
    host: string;
    port: number;
    username: string;
    expected_host_key_fingerprint: string;
  } & (
    | { auth_method: "password"; password: string }
    | { auth_method: "private_key"; private_key: string; passphrase?: string }
  );
}

export interface ResolvePluginTargetOut {
  plugin_id: string;
  version?: string | null;
  license: string;
  repo_path?: string | null;
  target: {
    os: string;
    arch: string;
    device: string;
    python_version?: string | null;
    execution_mode?: string | null;
  };
  execution_mode: "container" | "uv_venv";
  supported_targets: Array<{
    os?: string;
    arch?: string;
    device?: string;
    execution_mode?: string;
    python_version?: string | null;
  }>;
  resolved_image?: string | null;
  digest?: string | null;
  package_url?: string | null;
  package_sha256?: string | null;
  lockfile?: string | null;
  lockfile_sha256?: string | null;
  python_version?: string | null;
  entrypoint?: string[] | null;
  weights: Array<{
    id?: string;
    path: string;
    size_bytes?: number | null;
    sha256?: string | null;
    license?: string;
    redistributable?: boolean;
    auth_scope?: string | null;
  }>;
}

export interface NodeReadinessCheckItemOut {
  key: string;
  label: string;
  status: "ok" | "warn" | "action_required";
  message: string;
  remediation?: string | null;
}

export interface NodeReadinessCheckOut {
  deployment: string;
  online: boolean;
  overall_status: "ready" | "warning" | "action_required";
  can_auto_onboard: boolean;
  endpoint_host?: string | null;
  checks: NodeReadinessCheckItemOut[];
  suggested_gpu_arbiter_resources_json?: string | null;
  active_db_ports: number[];
  occupied_ports: number[];
  free_ports: number[];
  loopback_allowlist_configured: boolean;
}

export interface PluginDeployJobDeleteOut {
  deleted: boolean;
  job_id: string;
}

export interface PluginDeployJobsPruneIn {
  statuses?: Array<"succeeded" | "failed" | "interrupted">;
  deployment?: string | null;
  job_ids?: string[] | null;
}

export interface PluginDeployJobsPruneOut {
  deleted_count: number;
  deleted_ids: string[];
  skipped_count: number;
}

export interface NodeOnboardOut {
  deployment: string;
  actions_taken: string[];
  readiness: NodeReadinessCheckOut;
}

export function resolveDeployerNodes(
  status: PluginDeployerStatusOut | null | undefined,
): PluginDeployerNodeOut[] {
  if (!status) return [];
  if (Array.isArray(status.nodes) && status.nodes.length > 0) {
    return status.nodes;
  }
  if (status.deployment && status.runner_id) {
    return [
      {
        deployment: status.deployment,
        runner_id: status.runner_id,
        endpoint_host: status.endpoint_host ?? null,
        hostname: null,
        transport: "local",
        online: status.available || status.requires_inspection,
        available: status.available,
        reason: status.reason ?? null,
        allowed_image_hosts: status.allowed_image_hosts,
        docker_network: status.docker_network ?? "yoao-plugins",
        allowed_ports: status.allowed_ports,
        occupied_ports: [],
        free_ports: status.allowed_ports,
        available_gpus: status.available_gpus,
        owned_installations: status.owned_installations,
        ssh_targets: status.ssh_targets ?? [],
        docker_insecure_registries: [],
        docker_available: status.docker_available,
        uv_available: status.uv_available,
        execution_modes: status.execution_modes,
        build_enabled: false,
        allowed_build_roots: status.allowed_build_roots ?? [],
        allowed_git_hosts: [],
        build_push_registries: [],
        catalog_images: [],
        requires_inspection: status.requires_inspection,
        active_job_id: null,
        last_seen_at: new Date().toISOString(),
      },
    ];
  }
  return [];
}

export const PLUGIN_DEPLOYER_STATUS_QUERY_KEY = ["admin", "plugin-deployments", "status"] as const;

export const adminPluginDeploymentsApi = {
  getStatus: () => apiClient.get<PluginDeployerStatusOut>("/admin/plugin-deployments/status"),
  submitJob: (body: PluginDeployJobSubmission) =>
    apiClient.silentPost<PluginDeployJobOut>("/admin/plugin-deployments/jobs", body),
  readJob: (jobId: string) =>
    apiClient.get<PluginDeployJobOut>(
      `/admin/plugin-deployments/jobs/${encodeURIComponent(jobId)}`,
    ),
  acknowledgeJob: (jobId: string) =>
    apiClient.silentPost<PluginDeployJobOut>(
      `/admin/plugin-deployments/jobs/${encodeURIComponent(jobId)}/acknowledge`,
      {},
    ),
  deleteJob: (jobId: string) =>
    apiClient.silentDelete<PluginDeployJobDeleteOut>(
      `/admin/plugin-deployments/jobs/${encodeURIComponent(jobId)}`,
    ),
  pruneJobs: (body: PluginDeployJobsPruneIn) =>
    apiClient.silentPost<PluginDeployJobsPruneOut>("/admin/plugin-deployments/jobs/prune", body),
  resolveImage: (body: ResolvePluginImageIn) =>
    apiClient.silentPost<ResolvePluginImageOut>("/admin/plugin-deployments/resolve-image", body),
  resolveTarget: (body: ResolvePluginTargetIn) =>
    apiClient.silentPost<ResolvePluginTargetOut>("/admin/plugin-deployments/resolve-target", body),
  probeSshFingerprint: (body: SshFingerprintProbeIn) =>
    apiClient.silentPost<SshFingerprintProbeOut>("/admin/plugin-deployments/ssh/fingerprint", body),
  getUpdateStatuses: () =>
    apiClient.get<PluginUpdatesStatusListOut>("/admin/plugin-deployments/updates/status"),
  checkUpstreamUpdates: (body: PluginUpdatesCheckIn = {}) =>
    apiClient.silentPost<PluginUpdatesStatusListOut>(
      "/admin/plugin-deployments/updates/check",
      body,
    ),
  setUpdatePolicy: (installationId: string, body: PluginUpdatePolicyIn) =>
    apiClient.put<PluginInstallationUpdateStatusOut>(
      `/admin/plugin-deployments/updates/${encodeURIComponent(installationId)}/policy`,
      body,
    ),
  applyUpdate: (installationId: string, body: PluginUpdateApplyIn = {}) =>
    apiClient.silentPost<PluginDeployJobOut>(
      `/admin/plugin-deployments/updates/${encodeURIComponent(installationId)}/apply`,
      body,
    ),
  checkNode: (deployment: string) =>
    apiClient.silentPost<NodeReadinessCheckOut>(
      `/admin/plugin-deployments/nodes/${encodeURIComponent(deployment)}/check`,
      {},
    ),
  onboardNode: (deployment: string) =>
    apiClient.silentPost<NodeOnboardOut>(
      `/admin/plugin-deployments/nodes/${encodeURIComponent(deployment)}/onboard`,
      {},
    ),
  getLegacyTakeoverPreflight: (installationId: string) =>
    apiClient.get<LegacyHostRebootPreflightOut>(
      `/admin/plugin-deployments/installations/${encodeURIComponent(installationId)}/legacy-takeover-preflight`,
    ),
  triggerLegacyHostRebootTakeover: (installationId: string, body: LegacyHostRebootTakeoverIn) =>
    apiClient.silentPost<PluginDeployJobOut>(
      `/admin/plugin-deployments/installations/${encodeURIComponent(installationId)}/legacy-host-reboot-takeover`,
      body,
    ),
};

export interface LegacyTakeoverCheckItemOut {
  key: string;
  label: string;
  passed: boolean;
  message: string;
}

export interface LegacyHostRebootPreflightOut {
  installation_id: string;
  expected_revision: number;
  expected_intent_revision: number;
  status: string;
  desired_state: string;
  execution_mode: string;
  owner_node_id?: string | null;
  deployment?: string | null;
  runner_id?: string | null;
  current_host_boot_id?: string | null;
  kernel_boot_time?: string | null;
  container_id?: string | null;
  image_id?: string | null;
  container_running?: boolean | null;
  container_status?: string | null;
  exit_code?: number | null;
  started_at?: string | null;
  finished_at?: string | null;
  recorded_host_boot_id?: string | null;
  has_live_pids?: boolean | null;
  host_port?: number | null;
  host_port_free?: boolean | null;
  eligible: boolean;
  checks: LegacyTakeoverCheckItemOut[];
  blocking_reasons: string[];
}

export interface LegacyHostRebootTakeoverIn {
  expected_revision: number;
  expected_intent_revision: number;
  container_id: string;
  owner_node_id: string;
  current_host_boot_id: string;
  deployment: string;
  reason?: string;
}
