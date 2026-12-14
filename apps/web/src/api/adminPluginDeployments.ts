import { apiClient } from "./client";

export type PluginDeployAction =
  | "deploy_inference_container"
  | "start_inference_container"
  | "stop_inference_container"
  | "retire_inference_container"
  | "onboard_trainer_container";

export type PluginDeployPhase =
  | "queued"
  | "validating"
  | "pulling"
  | "preparing"
  | "describing"
  | "qualifying"
  | "activating"
  | "stopping"
  | "retiring"
  | "complete";

export type PluginDeployLogStream = "stdout" | "stderr" | "system";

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

export interface PluginDeployJobOut {
  id: string;
  action: PluginDeployAction;
  status: "queued" | "running" | "succeeded" | "failed" | "interrupted";
  phase: PluginDeployPhase;
  created_at: string;
  updated_at: string;
  deployment: string;
  endpoint_host?: string | null;
  events: PluginDeployEventOut[];
  logs?: PluginDeployLogLineOut[];
  error?: string | null;
  result?: Record<string, unknown> | null;
  requires_inspection: boolean;
}

export interface PluginDeployerNodeOut {
  deployment: string;
  runner_id: string;
  endpoint_host?: string | null;
  hostname?: string | null;
  transport: "local" | "http";
  online: boolean;
  available: boolean;
  reason?: string | null;
  allowed_image_hosts: string[];
  docker_network: string;
  allowed_ports: number[];
  available_gpus: PluginDeployGpuSlotOut[];
  owned_installations: string[];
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

export interface ManageInferenceContainerPayload {
  installation_id: string;
  expected_revision: number;
}

export interface OnboardTrainerContainerPayload {
  image: string;
  source_tier?: "official" | "third_party";
  auto_enable?: boolean;
}

export interface PluginDeployJobSubmission {
  action: PluginDeployAction;
  expected_deployment: string;
  expected_runner_id: string;
  deploy_inference?: DeployInferenceContainerPayload;
  manage_inference?: ManageInferenceContainerPayload;
  onboard_trainer?: OnboardTrainerContainerPayload;
}

export function resolveDeployerNodes(
  status: PluginDeployerStatusOut | null | undefined,
): PluginDeployerNodeOut[] {
  if (!status) return [];
  if (Array.isArray(status.nodes) && status.nodes.length > 0) {
    return status.nodes;
  }
  if (status.deployment && status.runner_id && status.docker_network) {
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
        docker_network: status.docker_network,
        allowed_ports: status.allowed_ports,
        available_gpus: status.available_gpus,
        owned_installations: status.owned_installations,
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
};
