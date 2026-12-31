import { apiClient } from "./client";
import type { PluginAssetApprovalUpdate } from "@yoao/api-types";

export type PluginDeployAction =
  | "open_inference_data_channel"
  | "close_inference_data_channel"
  | "open_training_data_channel"
  | "close_training_data_channel"
  | "deploy_inference_container"
  | "deploy_inference_uv"
  | "inspect_inference_source"
  | "deploy_inference_ssh"
  | "manage_inference_ssh"
  | "prepare_inference_weights"
  | "update_inference_plugin"
  | "start_inference_container"
  | "stop_inference_container"
  | "retire_inference_container"
  | "recover_inference_container"
  | "logs_inference_container"
  | "build_plugin_image";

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

export type JobInspectionKind =
  | "manual_acknowledge"
  | "ssh_launch_pending"
  | "cutover_pending"
  | "recovery_governance";

export type SshManageOperation = "logs" | "restart" | "stop" | "uninstall" | "recover";

export interface PluginSshTargetOut {
  installation_id: string;
  pending_start_job_id?: string | null;
  deployment?: string | null;
  remote_node_id?: string | null;
  ssh_host: string;
  ssh_port: number;
  ssh_username: string;
  expected_host_key_fingerprint: string;
  runtime_mode: "container" | "uv_venv";
  host_port: number;
  last_verified_at?: string | null;
  host_os?: string | null;
  host_arch?: string | null;
  python_version?: string | null;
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

export interface ProjectAuthorizationScopeItemOut {
  project_id: string;
  status: "pending" | "succeeded" | "failed" | "skipped";
  error?: string | null;
}

export interface ProjectAuthorizationScopeOut {
  requested_by_id?: string | null;
  target_project_ids: string[];
  installation_id?: string | null;
  pool_id?: string | null;
  items: ProjectAuthorizationScopeItemOut[];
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
  project_authorization_scope?: ProjectAuthorizationScopeOut | null;
  events: PluginDeployEventOut[];
  logs?: PluginDeployLogLineOut[];
  error?: string | null;
  result?: Record<string, unknown> | null;
  requires_inspection: boolean;
  inspection_kind?: JobInspectionKind | null;
  can_acknowledge?: boolean;
  can_delete?: boolean;
  operation_key?: string | null;
  attempt_count?: number | null;
  max_attempts?: number | null;
  next_attempt_at?: string | null;
  waiting_for?: string[];
  blocker_code?: string | null;
  recovery_stage?: string | null;
}

export interface PluginDeployJobSummaryOut {
  id: string;
  action: PluginDeployAction;
  status: "queued" | "running" | "succeeded" | "failed" | "interrupted";
  phase: PluginDeployPhase;
  created_at: string;
  updated_at: string;
  deployment: string;
  endpoint_host?: string | null;
  request_summary?: Record<string, unknown> | null;
  error?: string | null;
  requires_inspection: boolean;
  inspection_kind?: JobInspectionKind | null;
  can_acknowledge: boolean;
  can_delete: boolean;
  installation_id?: string | null;
  plugin_id?: string | null;
  catalog_id?: string | null;
  built_image?: string | null;
  result_outcome?: string | null;
  operation_key?: string | null;
  attempt_count?: number | null;
  max_attempts?: number | null;
  next_attempt_at?: string | null;
  waiting_for?: string[];
  blocker_code?: string | null;
  recovery_stage?: string | null;
}

export interface PluginDeployJobsPageOut {
  items: PluginDeployJobSummaryOut[];
  next_cursor?: string | null;
  has_more: boolean;
  total?: number | null;
}

export interface ListPluginDeployJobsParams {
  deployment?: string;
  status?: PluginDeployJobOut["status"];
  requires_inspection?: boolean;
  catalog_id?: string;
  limit?: number;
  cursor?: string;
  include_total?: boolean;
}

export interface PluginDeployNodeRecordOut {
  node_id: string;
  deployment: string;
  status: "active" | "revoked";
  hostname?: string | null;
  endpoint_host?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  last_seen_at?: string | null;
  revoked_at?: string | null;
}

export type PluginDeployNodePairIn =
  | {
      deployment: string;
      hostname?: string | null;
      endpoint_host?: string | null;
      mode: "create_only";
      expected_node_id?: never;
    }
  | {
      deployment: string;
      hostname?: string | null;
      endpoint_host?: string | null;
      mode: "rotate";
      expected_node_id: string;
    };

export interface PluginDeployNodePairOut extends PluginDeployNodeRecordOut {
  token: string;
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
  allowed_git_hosts?: string[];
  requires_inspection: boolean;
  queued_jobs_count?: number;
  running_jobs_count?: number;
  in_progress_jobs_count?: number;
  requires_inspection_jobs_count?: number;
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

export interface GitPluginSourceIn {
  repo: string;
  ref: string;
  subdir: string;
  commit_sha: string;
}

export interface LocalPluginSourceIn {
  path: string;
  source_tree_sha256: string;
  offline_bundle_sha256?: string | null;
}

export type PluginSource =
  | { git_source: GitPluginSourceIn; local_source?: never }
  | { git_source?: never; local_source: LocalPluginSourceIn };

export type UvDevice = "cpu" | "cuda" | "mps";

export type InspectPluginSourceIn = {
  expected_deployment: string;
  expected_runner_id: string;
  remote_node_id?: string | null;
  device: UvDevice;
} & (
  | {
      git_source: Omit<GitPluginSourceIn, "commit_sha"> & { commit_sha?: string };
      local_source?: never;
      offline_bundle?: never;
    }
  | {
      local_source: Pick<LocalPluginSourceIn, "path">;
      offline_bundle?: boolean;
      git_source?: never;
    }
);

export interface InspectPluginSourceOut {
  plugin_id: string;
  version: string;
  source_tree_sha256: string;
  git_source?: GitPluginSourceIn | null;
  local_source?: LocalPluginSourceIn | null;
}

export type UvSourcePayload = {
  catalog_id: string;
  device: UvDevice;
} & (
  | {
      source_tier: "official";
      git_source: GitPluginSourceIn;
      local_source?: never;
      approved_source_snapshot?: never;
    }
  | (PluginSource & { source_tier: "third_party"; approved_source_snapshot: true })
);

export type DeployInferenceUvPayload = UvSourcePayload & {
  name: string;
  host_port: number;
  gpu_resource_id?: string | null;
  physical_gpu_uuid?: string | null;
};

export type DeployInferenceSshPayload = {
  name: string;
  remote_node_id: string;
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
      prepare_assets?: boolean;
      git_source?: never;
      local_source?: never;
    }
  | (UvSourcePayload & { runtime_mode: "uv_venv"; image?: never })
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
  remote_node_id: string;
  runtime_mode?: "container" | "uv_venv";
  tail?: number;
};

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
  installed_source_tree_sha256?: string | null;
  upstream_source_tree_sha256?: string | null;
  installed_commit_sha?: string | null;
  upstream_commit_sha?: string | null;
  tracked_source?: (PluginSource & { source_tier: "official" | "third_party" }) | null;
  candidate_git_source?: GitPluginSourceIn | null;
  candidate_local_source?: LocalPluginSourceIn | null;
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
  ui_approval_diff?: PluginUiApprovalDiffOut | null;
}

export interface PluginUiApprovalDiffPanelOut {
  id: string;
  title?: string | null;
  slot?: string | null;
  renderer?: string | null;
  contexts: string[];
  methods: string[];
  proposal_methods?: string[];
  initial_method?: string | null;
}

export interface PluginUiApprovalDiffPanelChangeOut {
  id: string;
  old_title: string;
  new_title: string;
  contexts_added: string[];
  contexts_removed: string[];
  methods_added: string[];
  methods_removed: string[];
  proposal_methods_added?: string[];
  proposal_methods_removed?: string[];
  initial_method_changed: boolean;
  copy_only: boolean;
}

export interface PluginUiApprovalDiffMethodOut {
  name: string;
  read_only?: boolean | null;
  output_kind?: string | null;
  timeout_ms?: number | null;
  input_fields: string[];
}

export interface PluginUiApprovalDiffMethodChangeOut {
  name: string;
  old_read_only: boolean;
  new_read_only: boolean;
  old_output_kind: string;
  new_output_kind: string;
  old_timeout_ms: number;
  new_timeout_ms: number;
  input_schema_changed: boolean;
  input_scope_expanded: boolean;
  old_input_fields: string[];
  new_input_fields: string[];
}

export interface PluginUiApprovalDiffOut {
  has_changes: boolean;
  compatible: boolean;
  permissions_expanded: boolean;
  expansion_reasons: string[];
  missing_capabilities: string[];
  unsupported_features: string[];
  compatibility_errors: string[];
  installed_artifact_digest?: string | null;
  candidate_artifact_digest?: string | null;
  panels_added: PluginUiApprovalDiffPanelOut[];
  panels_removed: PluginUiApprovalDiffPanelOut[];
  panels_changed: PluginUiApprovalDiffPanelChangeOut[];
  methods_added: PluginUiApprovalDiffMethodOut[];
  methods_removed: PluginUiApprovalDiffMethodOut[];
  methods_changed: PluginUiApprovalDiffMethodChangeOut[];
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

export interface ManagedPanelBundle {
  bundle_b64: string;
  preflight_digest: string;
}

export interface ManagedPanelPreflight {
  preflight_digest: string;
  confirmation: {
    headline: string;
    summary: string;
    targets: string[];
    publisher: string;
    artifact: Record<string, string>;
    technical_details: {
      plugin_id: string;
      version: string;
      key_fingerprint: string;
      scripts: { panel_id: string; sha256: string }[];
    };
  };
}

export interface PluginUpdateApplyIn {
  panel_bundle?: ManagedPanelBundle;
  checked_at?: string | null;
  approved_source_snapshot?: boolean;
  candidate_image?: string | null;
  candidate_git_source?: GitPluginSourceIn | null;
  candidate_local_source?: LocalPluginSourceIn | null;
  cutover_strategy?: PluginUpdateCutoverStrategy | null;
  confirm_interruption?: boolean;
  confirm_permission_expansion?: boolean;
  allow_incompatible?: boolean;
  confirm_strict_approval?: boolean;
  defer_when_busy?: boolean;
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

export interface PluginDeployJobSubmission {
  panel_bundle?: ManagedPanelBundle;
  action: PluginDeployAction;
  expected_deployment: string;
  expected_runner_id: string;
  target_project_ids?: string[];
  deploy_inference?: DeployInferenceContainerPayload;
  deploy_uv?: DeployInferenceUvPayload;
  deploy_ssh?: DeployInferenceSshPayload;
  manage_ssh?: ManageInferenceSshPayload;
  manage_inference?: ManageInferenceContainerPayload;
  build_image?: BuildPluginImagePayload;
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
  remote_node_id?: string | null;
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
  git_source?: GitPluginSourceIn | null;
  source_tree_sha256?: string | null;
  extras?: string[];
  system_dependencies?: string[];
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
  suggested_host_port?: number | null;
  selected_deployment?: string | null;
  single_target_auto?: boolean;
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
        allowed_git_hosts: status.allowed_git_hosts,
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
export const PLUGIN_DEPLOYER_NODES_QUERY_KEY = ["admin", "plugin-deployments", "nodes"] as const;
export const PLUGIN_DEPLOY_JOBS_QUERY_KEY = ["admin", "plugin-deployments", "jobs"] as const;

export const adminPluginDeploymentsApi = {
  getStatus: (ctx?: { signal?: AbortSignal }) =>
    apiClient.silentGet<PluginDeployerStatusOut>("/admin/plugin-deployments/status", {
      signal: ctx?.signal,
    }),
  listNodes: (signal?: AbortSignal) =>
    apiClient.silentGet<PluginDeployNodeRecordOut[]>("/admin/plugin-deployments/nodes", {
      signal,
    }),
  pairNode: (body: PluginDeployNodePairIn) =>
    apiClient.silentPost<PluginDeployNodePairOut>("/admin/plugin-deployments/nodes/pair", body),
  revokeNode: (nodeId: string) =>
    apiClient.silentPost<PluginDeployNodeRecordOut>(
      `/admin/plugin-deployments/nodes/${encodeURIComponent(nodeId)}/revoke`,
      {},
    ),
  listJobs: (params: ListPluginDeployJobsParams = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (params.deployment) query.set("deployment", params.deployment);
    if (params.status) query.set("status", params.status);
    if (typeof params.requires_inspection === "boolean") {
      query.set("requires_inspection", params.requires_inspection ? "true" : "false");
    }
    if (params.catalog_id) query.set("catalog_id", params.catalog_id);
    if (typeof params.limit === "number") query.set("limit", String(params.limit));
    if (params.cursor) query.set("cursor", params.cursor);
    if (typeof params.include_total === "boolean") {
      query.set("include_total", params.include_total ? "true" : "false");
    }
    const qs = query.toString();
    return apiClient.silentGet<PluginDeployJobsPageOut>(
      `/admin/plugin-deployments/jobs${qs ? `?${qs}` : ""}`,
      { signal },
    );
  },
  preflightPanel: (bundle: File) => {
    const form = new FormData();
    form.append("bundle", bundle);
    return apiClient.silentPostForm<ManagedPanelPreflight>(
      "/admin/plugin-deployments/panel-preflight",
      form,
    );
  },
  submitJob: (body: PluginDeployJobSubmission) =>
    apiClient.silentPost<PluginDeployJobOut>("/admin/plugin-deployments/jobs", body),
  readJob: (jobId: string) =>
    apiClient.get<PluginDeployJobOut>(
      `/admin/plugin-deployments/jobs/${encodeURIComponent(jobId)}`,
    ),
  enableJobProjects: (jobId: string) =>
    apiClient.silentPost<PluginDeployJobOut>(
      `/admin/plugin-deployments/jobs/${encodeURIComponent(jobId)}/enable-projects`,
      {},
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
  inspectSource: (body: InspectPluginSourceIn) =>
    apiClient.silentPost<InspectPluginSourceOut>("/admin/plugin-deployments/inspect-source", body),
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
