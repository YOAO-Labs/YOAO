import { apiClient } from "./client";
import type { MLBackendSupportedVariantGroup } from "./ml-backends";
import type {
  GPUArbiterResourcesResponse,
  CapabilityDriftAcceptRequest,
  CapabilityDriftPreviewResponse,
  GPUBackendConfigStatus,
  GpuInfo,
  MLBackendUnloadResponse,
  ResidencyInfo,
  TopologyResponse,
  RuntimeSnapshotResponse,
  ServicePoolAdminItem,
  ServicePoolCreateRequest,
  ServicePoolPatchRequest,
  ServicePoolMemberPutRequest,
} from "./generated/types.gen";
import type { MLBackendCompute } from "@/utils/mlBackendCompute";

export type {
  GPUArbiterResourceItem,
  GPUArbiterResourcesResponse,
  CapabilityDriftAcceptRequest,
  CapabilityDriftPreviewResponse,
  GPUBackendConfigStatus,
  GPUConfigDiagnostic,
  GpuInfo,
  MLBackendUnloadResponse,
  ResidencyInfo,
  TopologyResponse,
  TopologyPoolEntry,
  TopologyMemberInstance,
  RuntimeSnapshotResponse,
  RuntimePoolSnapshot,
  RuntimeMemberSnapshot,
  SourceFreshness,
  ServicePoolAdminItem,
  ServicePoolMemberItem,
  ServicePoolCreateRequest,
  ServicePoolPatchRequest,
  ServicePoolMemberPutRequest,
} from "./generated/types.gen";

export type { BucketSummary } from "./storage";
export type StorageOverview = Pick<
  import("./storage").BucketsResponse,
  "items" | "total_object_count" | "total_size_bytes"
>;

export interface CacheBucketStat {
  size?: number;
  hits?: number;
  misses?: number;
  hit_rate?: number;
}

export interface PoolLoadedKey {
  key: string;
  loaded_at?: string;
  last_used_at?: string;
  hit_count?: number;
}

export interface PoolEvictRecord {
  key: string;
  at: string;
  reason: string;
}

export interface BackendPoolMeta {
  cap?: number;
  current_size?: number;
  loaded_keys?: PoolLoadedKey[];
  last_evict?: PoolEvictRecord | null;
  loaded_variants?: Array<{ sam_variant: string; dino_variant: string }>;
  evict_count?: number;
  per_variant_lru_ts?: Record<string, number>;
}

export interface VideoPoolMeta {
  cap: number;
  current_size?: number;
  loaded_keys?: PoolLoadedKey[];
  last_evict?: PoolEvictRecord | null;
  loaded_variants: string[];
  active_sessions: number;
  idle_seconds?: number;
}

export interface BackendHealthMeta {
  gpu_info?: GpuInfo | null;
  cache?: {
    hit_rate?: number;
    hits?: number;
    misses?: number;
    buckets?: Record<string, CacheBucketStat>;
    [key: string]: unknown;
  } | null;
  model_version?: string | null;
  pool?: BackendPoolMeta | null;
  video_pool?: VideoPoolMeta | null;
  capabilities?: BackendCapabilities | null;
  compute?: MLBackendCompute | null;
  residency?: ResidencyInfo | Record<string, unknown> | null;
}

export interface BackendCapabilities {
  is_interactive: boolean;
  supported_prompts: string[];
  supported_trackers: string[];
  supported_text_outputs: string[];
  supported_geometric_outputs: string[];
  modalities: string[];
  models?: Array<{ id: string; task?: string }>;
  warmup_endpoint?: boolean;
}

export interface MLBackendItem {
  id: string;
  project_id: string;
  name: string;
  url: string;
  state: string;
  is_interactive: boolean;
  auth_method: string;
  extra_params: Record<string, unknown>;
  health_meta?: BackendHealthMeta | null;
  error_message: string | null;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectMLBackendsGroup {
  project_id: string;
  project_name: string;
  backends: MLBackendItem[];
}

export interface MLIntegrationsOverview {
  storage: StorageOverview;
  projects: ProjectMLBackendsGroup[];
  total_backends: number;
  connected_backends: number;
}

export interface ProbeRequest {
  url: string;
  auth_method?: "none" | "token";
  auth_token?: string | null;
}

export interface ProbeResponse {
  ok: boolean;
  latency_ms: number;
  status_code?: number | null;
  error?: string | null;
  gpu_info?: Record<string, unknown> | null;
  cache?: Record<string, unknown> | null;
  model_version?: string | null;
}

export interface RuntimeHints {
  ml_backend_default_url: string | null;
  managed_backend_urls?: Record<string, string>;
}

export interface GlobalBackendItem {
  id: string;
  name: string;
  url: string;
  state: string;
  is_interactive: boolean;
  auth_method: string;
  extra_params: Record<string, unknown>;
  gpu_resource_id: string | null;
  vram_budget_mb: number | null;
  eviction_priority: number | null;
  gpu_config: GPUBackendConfigStatus | null;
  health_meta: BackendHealthMeta | null;
  source_project_id: string;
  source_project_name: string;
  last_checked_at: string | null;
}

export interface GlobalBackendListResponse {
  items: GlobalBackendItem[];
}

export interface MLBackendOut {
  id: string;
  project_id: string | null;
  name: string;
  url: string;
  state: string;
  is_interactive: boolean;
  auth_method: string;
  extra_params: Record<string, unknown>;
  gpu_resource_id: string | null;
  vram_budget_mb: number | null;
  eviction_priority: number;
  health_meta?: BackendHealthMeta | null;
  error_message: string | null;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export type MLBackendAuthMethod =
  | "none"
  | "token"
  | `managed:${"gsam2" | "sam3" | "yolo" | "onnxtools" | "rapidocr"}`;

export interface MLBackendRegistryUpdatePayload {
  name?: string;
  url?: string;
  is_interactive?: boolean;
  auth_method?: MLBackendAuthMethod;
  auth_token?: string | null;
  extra_params?: Record<string, unknown>;
  gpu_resource_id?: string | null;
  vram_budget_mb?: number | null;
  eviction_priority?: number;
}

export interface RegistryHealthResponse {
  status: "ok" | "error";
  backend_id: string;
  backend_name: string;
}

export interface VariantCatalog {
  sam_variant: string[];
  dino_variant: string[];
}

export interface ObserveTarget {
  url: string;
  ok: boolean;
  latency_ms: number;
  status_code?: number | null;
  error?: string | null;
  gpu_info?: GpuInfo | null;
  model_version?: string | null;
  pool?: BackendPoolMeta | null;
  video_pool?: VideoPoolMeta | null;
  supported_trackers?: string[];
  cache?: { hit_rate?: number; buckets?: Record<string, CacheBucketStat> } | null;
  compute?: MLBackendCompute | null;
  residency?: ResidencyInfo | Record<string, unknown> | null;
  variant_catalog?: VariantCatalog | null;
  supported_variants?: MLBackendSupportedVariantGroup[];
  supports_variants: boolean;
  registered: boolean;
  registered_label?: string | null;
}

export interface ObserveResponse {
  targets: ObserveTarget[];
  configured_count: number;
}

export interface SmokeTestRequest {
  url: string;
  sam_variant?: string;
  dino_variant?: string;
  variant?: Record<string, string>;
}

export interface SmokeTestResponse {
  ok: boolean;
  skipped: boolean;
  reloaded?: boolean | null;
  auto_unloaded: boolean;
  load_latency_ms?: number | null;
  loaded_variant?: { sam_variant?: string; dino_variant?: string } | null;
  message: string;
  error?: string | null;
}

export type InferenceReadinessCheckStatus = "ok" | "warn" | "action_required";

export interface InferenceReadinessCheckItem {
  key: "container_health" | "asset_approval" | "gpu_admission" | "service_pool" | "storage_inputs";
  label: string;
  status: InferenceReadinessCheckStatus;
  message: string;
  remediation?: string | null;
  action?: "approve_assets" | "reset_gpu_ledger" | "open_pool" | null;
}

export interface InferenceBackendReadinessOut {
  registry_id: string;
  name: string;
  plugin_id?: string | null;
  gpu_resource_id?: string | null;
  ready: boolean;
  summary: string;
  lifecycle_gate?: string | null;
  gpu_arbiter_mode?: string | null;
  gpu_arbiter_ready?: boolean | null;
  can_reset_gpu_ledger: boolean;
  checks: InferenceReadinessCheckItem[];
}

export interface InferenceReadinessResponse {
  gpu_arbiter_global_mode: string;
  gpu_arbiter_rollout_enabled: boolean;
  items: InferenceBackendReadinessOut[];
}

export interface GPUArbiterLedgerResetResponse {
  gpu_resource_id: string;
  deleted_keys: number;
  repair_dispatched: boolean;
  message: string;
}

export interface InferenceConnectInspectRequest {
  address: string;
  auth_token?: string | null;
}

export interface InferenceConnectInspectResponse {
  status:
    | "ready"
    | "auth_required"
    | "auth_failed"
    | "unreachable"
    | "incompatible"
    | "gpu_collision";
  normalized_url: string;
  latency_ms: number;
  status_code?: number | null;
  message?: string | null;
  registration_mode?: "external_backend" | "direct_plugin" | null;
  requires_auth: boolean;
  strict_auth_required: boolean;
  effective_security_profile: "strict" | "lan";
  suggested_name?: string | null;
  plugin_id?: string | null;
  version?: string | null;
  device?: string | null;
  logical_device?: string | null;
  is_interactive: boolean;
  models: Array<Record<string, unknown>>;
  capabilities?: Record<string, unknown> | null;
  managed_model_compatibility: Array<{
    framework: string;
    format?: string | null;
    runtime_device: "cpu" | "cuda";
  }>;
  managed_evaluation_supported: boolean;
  asset_manifest_sha256?: string | null;
  missing_capabilities: string[];
  existing_backend_id?: string | null;
  existing_backend_name?: string | null;
  existing_pool_id?: string | null;
  existing_pool_enabled?: boolean;
  existing_resumable?: boolean;
}

export interface InferenceConnectRequest {
  address: string;
  auth_token?: string | null;
  name?: string | null;
  project_id?: string | null;
  resume_registry_id?: string | null;
  source_tier?: "official" | "third_party";
  display_name?: string | null;
  description?: string | null;
  homepage?: string | null;
  publisher?: string | null;
  license?: string | null;
  asset_manifest_sha256?: string | null;
  approved_managed_model_compatibility?: Array<{
    framework: string;
    format?: string | null;
    runtime_device: "cpu" | "cuda";
  }>;
  approved_managed_evaluation?: boolean;
  gpu_resource_id?: string | null;
  vram_budget_mb?: number | null;
  eviction_priority?: number;
  max_concurrency?: number | null;
}

export type InferenceConnectNextStep =
  | "ready"
  | "bind_project"
  | "check_health_then_bind"
  | "check_health";

export interface InferenceConnectResponse {
  registry_id: string;
  pool_id?: string | null;
  installation_id?: string | null;
  registration_mode: "external_backend" | "direct_plugin";
  name: string;
  normalized_url: string;
  state: string;
  version?: string | null;
  device?: string | null;
  models: Array<Record<string, unknown>>;
  is_interactive: boolean;
  project_id?: string | null;
  project_enabled: boolean;
  reused_existing?: boolean;
  next_step?: InferenceConnectNextStep;
  bind_error?: string | null;
}

export interface RegistryDisconnectResponse {
  registry_id: string;
  pool_id?: string | null;
  disconnected: boolean;
  traffic_state?: string | null;
  pool_enabled?: boolean | null;
}

export const adminMlIntegrationsApi = {
  overview: () => apiClient.get<MLIntegrationsOverview>("/admin/ml-integrations/overview"),
  probe: (payload: ProbeRequest) =>
    apiClient.post<ProbeResponse>("/admin/ml-integrations/probe", payload),
  inspectConnect: (payload: InferenceConnectInspectRequest) =>
    apiClient.silentPost<InferenceConnectInspectResponse>(
      "/admin/ml-integrations/connect/inspect",
      payload,
    ),
  connectService: (payload: InferenceConnectRequest) =>
    apiClient.silentPost<InferenceConnectResponse>("/admin/ml-integrations/connect", payload),
  disconnectRegistry: (id: string) =>
    apiClient.post<RegistryDisconnectResponse>(`/admin/ml-integrations/registry/${id}/disconnect`),
  runtimeHints: () => apiClient.get<RuntimeHints>("/admin/ml-integrations/runtime-hints"),
  listAll: () => apiClient.get<GlobalBackendListResponse>("/admin/ml-integrations/all"),
  gpuResources: () =>
    apiClient.get<GPUArbiterResourcesResponse>("/admin/ml-integrations/gpu-resources"),
  inferenceReadiness: () =>
    apiClient.get<InferenceReadinessResponse>("/admin/ml-integrations/inference-readiness"),
  resetGpuArbiterLedger: (gpuResourceId: string) =>
    apiClient.post<GPUArbiterLedgerResetResponse>(
      "/admin/ml-integrations/gpu-arbiter/resources/reset-ledger",
      { gpu_resource_id: gpuResourceId },
    ),
  observe: () => apiClient.get<ObserveResponse>("/admin/ml-integrations/observe"),
  observeSmokeTest: (payload: SmokeTestRequest) =>
    apiClient.post<SmokeTestResponse>("/admin/ml-integrations/observe/smoke-test", payload),
  updateRegistry: (id: string, payload: MLBackendRegistryUpdatePayload) =>
    apiClient.put<MLBackendOut>(`/admin/ml-integrations/registry/${id}`, payload),
  deleteRegistry: (id: string) => apiClient.delete<void>(`/admin/ml-integrations/registry/${id}`),
  registryHealth: (id: string) =>
    apiClient.post<RegistryHealthResponse>(`/admin/ml-integrations/registry/${id}/health`),
  registryUnload: (id: string) =>
    apiClient.post<MLBackendUnloadResponse>(`/admin/ml-integrations/registry/${id}/unload`),

  topology: () => apiClient.get<TopologyResponse>("/admin/ml-integrations/topology"),
  primaryPoolProjectCounts: () =>
    apiClient.get<{ counts: Partial<Record<string, number>> }>(
      "/admin/ml-integrations/primary-pool-project-counts",
    ),
  runtimeSnapshot: () =>
    apiClient.get<RuntimeSnapshotResponse>("/admin/ml-integrations/runtime-snapshot"),
  listServicePools: () =>
    apiClient.get<ServicePoolAdminItem[]>("/admin/ml-integrations/service-pools"),
  createServicePool: (payload: ServicePoolCreateRequest) =>
    apiClient.post<ServicePoolAdminItem>("/admin/ml-integrations/service-pools", payload),
  getServicePool: (poolId: string) =>
    apiClient.get<ServicePoolAdminItem>(`/admin/ml-integrations/service-pools/${poolId}`),
  patchServicePool: (poolId: string, payload: ServicePoolPatchRequest) =>
    apiClient.patch<ServicePoolAdminItem>(
      `/admin/ml-integrations/service-pools/${poolId}`,
      payload,
    ),
  deleteServicePool: (poolId: string) =>
    apiClient.delete<void>(`/admin/ml-integrations/service-pools/${poolId}`),
  addOrUpdatePoolMember: (
    poolId: string,
    registryId: string,
    payload: ServicePoolMemberPutRequest,
  ) =>
    apiClient.put<ServicePoolAdminItem>(
      `/admin/ml-integrations/service-pools/${poolId}/members/${registryId}`,
      payload,
    ),
  removePoolMember: (poolId: string, registryId: string) =>
    apiClient.delete<ServicePoolAdminItem>(
      `/admin/ml-integrations/service-pools/${poolId}/members/${registryId}`,
    ),
  drainPoolMember: (poolId: string, registryId: string) =>
    apiClient.post<ServicePoolAdminItem>(
      `/admin/ml-integrations/service-pools/${poolId}/members/${registryId}/drain`,
    ),
  resumePoolMember: (poolId: string, registryId: string) =>
    apiClient.post<ServicePoolAdminItem>(
      `/admin/ml-integrations/service-pools/${poolId}/members/${registryId}/resume`,
    ),
  previewCapabilityDrift: (poolId: string, registryId: string) =>
    apiClient.get<CapabilityDriftPreviewResponse>(
      `/admin/ml-integrations/service-pools/${poolId}/members/${registryId}/capability-drift`,
    ),
  acceptCapabilityDrift: (
    poolId: string,
    registryId: string,
    payload: CapabilityDriftAcceptRequest,
  ) =>
    apiClient.post<ServicePoolAdminItem>(
      `/admin/ml-integrations/service-pools/${poolId}/members/${registryId}/capability-drift/accept`,
      payload,
    ),
};
