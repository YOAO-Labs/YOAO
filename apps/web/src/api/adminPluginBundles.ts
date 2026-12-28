import { apiClient } from "./client";

export type BundleExecutionMode = "container" | "uv_venv";
export type BundleTargetOs = "linux" | "darwin" | "windows";
export type BundleTargetArch = "amd64" | "arm64";
export type BundleInstallDevice = "cpu" | "cuda";
export type BundleCompletenessStatus = "complete" | "incomplete_restricted_weights";
export type BundleExportJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type BundleExportJobPhase =
  | "queued"
  | "validating"
  | "pulling"
  | "exporting_artifacts"
  | "packaging"
  | "uploading"
  | "verifying"
  | "complete"
  | "cancelled"
  | "failed";

export interface ManualBundleWeightIn {
  path: string;
  sha256?: string | null;
  size_bytes?: number | null;
  license?: string;
  redistributable?: boolean;
  auth_scope?: string | null;
  preparation_hint?: string | null;
  acquisition_instructions?: string | null;
}

export interface ManualBundlePlanIn {
  plugin_id: string;
  execution_mode?: BundleExecutionMode;
  image_ref?: string | null;
  device?: BundleInstallDevice;
  target_os?: BundleTargetOs;
  target_arch?: BundleTargetArch;
  target_python_version?: string | null;
  host_port?: number;
  container_port?: number;
  uv_source_dir?: string | null;
  uv_entrypoint?: string[] | null;
  uv_lockfile_name?: string | null;
  uv_lockfile_sha256?: string | null;
  python_requirement?: string | null;
  weights?: ManualBundleWeightIn[];
  acknowledge_restricted_weights?: boolean;
  deployment?: string | null;
}

export interface ManualBundleWeightOut {
  path: string;
  target_path: string;
  sha256?: string | null;
  size_bytes?: number | null;
  license: string;
  redistributable: boolean;
  auth_scope?: string | null;
  preparation_hint?: string | null;
  acquisition_instructions?: string | null;
}

export interface PlannedBundleFileOut {
  path: string;
  role: string;
  size_bytes?: number | null;
  sha256?: string | null;
  license: string;
  included: boolean;
}

export interface BundleRuntimePrerequisitesOut {
  os: string;
  target_arch: BundleTargetArch;
  expected_uname_m: string[];
  execution_mode: BundleExecutionMode;
  device: BundleInstallDevice;
  required_commands: string[];
  container_runtime?: Record<string, unknown> | null;
  python_runtime?: Record<string, unknown> | null;
  gpu_driver_required: boolean;
  network_access_required: boolean;
}

interface BundleSourceDetails {
  source_tree_sha256?: string | null;
  target_python_version?: string | null;
  selected_extras: string[];
  system_dependencies: string[];
}

export interface ManualBundlePlanOut extends BundleSourceDetails {
  plugin_id: string;
  plugin_version?: string | null;
  plugin_license: string;
  execution_mode: BundleExecutionMode;
  resolved_image?: string | null;
  device: BundleInstallDevice;
  target_arch: BundleTargetArch;
  host_port: number;
  container_port: number;
  uv_source_dir: string;
  uv_entrypoint?: string[] | null;
  uv_lockfile_name?: string | null;
  uv_lockfile_sha256?: string | null;
  python_requirement?: string | null;
  runtime_prerequisites: BundleRuntimePrerequisitesOut;
  docker_command?: string | null;
  compose_yaml?: string | null;
  uv_command?: string | null;
  redistributable_weights: ManualBundleWeightOut[];
  restricted_weights: ManualBundleWeightOut[];
  planned_files: PlannedBundleFileOut[];
  complete: boolean;
  completeness_status: BundleCompletenessStatus;
  contains_platform_secrets: boolean;
  next_step_hint: string;
}

export interface BundleIncludedFileOut {
  path: string;
  size_bytes: number;
  sha256: string;
  license: string;
}

export interface BundleManifestOut extends BundleSourceDetails {
  schema_version: number;
  plugin_id: string;
  plugin_version?: string | null;
  plugin_license: string;
  execution_mode: BundleExecutionMode;
  target_arch: BundleTargetArch;
  device: BundleInstallDevice;
  resolved_image?: string | null;
  uv_entrypoint?: string[] | null;
  uv_lockfile?: string | null;
  uv_lockfile_sha256?: string | null;
  host_port: number;
  container_port: number;
  complete: boolean;
  completeness_status: BundleCompletenessStatus;
  contains_platform_secrets: boolean;
  runtime_prerequisites: BundleRuntimePrerequisitesOut;
  included_files: BundleIncludedFileOut[];
  redistributable_weights: ManualBundleWeightOut[];
  restricted_weights: ManualBundleWeightOut[];
}

export interface OfflineBundleExportEventOut {
  at: string;
  phase: string;
  message: string;
  kind: string;
}

export interface OfflineBundleExportJobOut {
  id: string;
  status: BundleExportJobStatus;
  phase: BundleExportJobPhase;
  progress_percent: number;
  created_at: string;
  updated_at: string;
  deployment: string;
  runner_id: string;
  plugin_id: string;
  execution_mode: BundleExecutionMode;
  target_arch: BundleTargetArch;
  device: BundleInstallDevice;
  host_port: number;
  container_port: number;
  acknowledge_restricted_weights: boolean;
  complete: boolean;
  completeness_status: BundleCompletenessStatus;
  cancel_requested: boolean;
  archive_filename: string;
  archive_size_bytes?: number | null;
  archive_sha256?: string | null;
  manifest?: BundleManifestOut | null;
  error?: string | null;
  events: OfflineBundleExportEventOut[];
}

export interface OfflineBundleExportDeleteOut {
  deleted: boolean;
  export_id: string;
}

export const adminPluginBundlesApi = {
  getManualPlan: (body: ManualBundlePlanIn) =>
    apiClient.silentPost<ManualBundlePlanOut>("/admin/plugin-bundles/manual-plan", body),
  createExport: (body: ManualBundlePlanIn) =>
    apiClient.silentPost<OfflineBundleExportJobOut>("/admin/plugin-bundles/exports", body),
  getExport: (exportId: string) =>
    apiClient.silentGet<OfflineBundleExportJobOut>(
      `/admin/plugin-bundles/exports/${encodeURIComponent(exportId)}`,
    ),
  cancelExport: (exportId: string) =>
    apiClient.silentPost<OfflineBundleExportJobOut>(
      `/admin/plugin-bundles/exports/${encodeURIComponent(exportId)}/cancel`,
      {},
    ),
  deleteExport: (exportId: string) =>
    apiClient.silentDelete<OfflineBundleExportDeleteOut>(
      `/admin/plugin-bundles/exports/${encodeURIComponent(exportId)}`,
    ),
  downloadExport: (exportId: string, init?: RequestInit) =>
    apiClient.silentGetBlob(
      `/admin/plugin-bundles/exports/${encodeURIComponent(exportId)}/download`,
      init,
    ),
};
