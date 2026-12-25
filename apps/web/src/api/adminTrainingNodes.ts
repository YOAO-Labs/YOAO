import type { DataChannelState } from "./adminInferenceDataChannels";
import { apiClient } from "./client";

export type TrainingNodeLifecycleState =
  | "registered"
  | "installed"
  | "online"
  | "claimable"
  | "revoked";

export interface DiscoveredLocalTrainerOut {
  plugin_id: string;
  version?: string | null;
  display_name?: string | null;
  package_dir: string;
  package_digest: string;
  manifest_sha256: string;
  entrypoint_sha256: string;
  entrypoint?: string[];
  entrypoint_file?: string | null;
  lockfile?: string | null;
  lockfile_sha256?: string | null;
  node_id?: string | null;
  resource_id?: string | null;
  resource?: Record<string, unknown>;
}

export interface TrainingNodeSlotOut {
  slot_id: string;
  purpose: "training" | "preview";
  resource_id: string;
  device_kind: "gpu" | "cuda" | "mps" | "cpu";
  configured_device?: string | null;
  effective_device?: string | null;
  available_devices?: string[];
  unified_memory_mb?: number | null;
  physical_gpu_uuid?: string | null;
  cpu_slot?: number | null;
  state_dir: string;
  token_id: string;
  generation?: number;
  installed?: boolean;
  installed_unit?: string | null;
  online?: boolean;
  busy?: boolean;
  claimable?: boolean;
  draining?: boolean;
  lifecycle_state?: TrainingNodeLifecycleState;
  active_subject_id?: string | null;
  last_seen_at?: string | null;
  execution_modes?: string[];
  discovered_local_plugins?: DiscoveredLocalTrainerOut[];
  revoked: boolean;
  created_at: string;
  installed_at?: string | null;
  revoked_at?: string | null;
}

export interface TrainingNodeSshTargetOut {
  port: number;
  username: string;
  host_key_fingerprint: string;
  remote_node_id?: string | null;
}

export interface TrainingNodeOut {
  node_id: string;
  host: string;
  install_mode: "local" | "ssh" | "manual";
  api_base_url: string;
  executor_api_url?: string | null;
  preview_slot_id: string;
  lifecycle_state?: TrainingNodeLifecycleState;
  draining?: boolean;
  last_install_error?: string | null;
  ssh_target?: TrainingNodeSshTargetOut | null;
  revoked: boolean;
  created_at: string;
  updated_at: string;
  slots: TrainingNodeSlotOut[];
}

export interface TrainingNodeProvisionIn {
  node_id: string;
  host: string;
  install_mode: "local" | "ssh" | "manual";
  api_base_url: string;
  gpus?: Array<{ physical_gpu_uuid: string; name?: string | null }>;
  cpu_slots?: number;
  mps_slots?: number;
  state_root?: string;
  re_pair?: boolean;
  remote_node_id?: string | null;
}

export interface TrainingNodeProvisionOut {
  node: TrainingNodeOut;
  reused_existing: boolean;
  re_paired?: boolean;
  newly_issued_slots: number;
  configured_units?: string[];
  skipped_existing?: string[];
  manual_setup_command: string;
  contains_lease_signing_key: boolean;
}

export interface TrainingDataChannelOut {
  node_id: string;
  state: DataChannelState;
  channel_epoch: number;
  remote_bind_port: number | null;
  expires_at: string | null;
  disconnect_reason: string | null;
}

export interface TrainingDataChannelStatusOut {
  node_id: string;
  mode: "colocated" | "direct_url" | "ssh_data_channel" | "blocked";
  detail: string;
  channel: TrainingDataChannelOut | null;
}

function dataChannelPath(nodeId: string) {
  return `/admin/training/nodes/${encodeURIComponent(nodeId)}/data-channel`;
}

export const adminTrainingNodesApi = {
  listNodes: () => apiClient.get<TrainingNodeOut[]>("/admin/training/nodes"),
  getChannel: (nodeId: string, signal?: AbortSignal) =>
    apiClient.silentGet<TrainingDataChannelStatusOut>(dataChannelPath(nodeId), { signal }),
  provisionNode: (body: TrainingNodeProvisionIn) =>
    apiClient.silentPost<TrainingNodeProvisionOut>("/admin/training/nodes/provision", body),
  revokeNode: (nodeId: string, slotId?: string | null) =>
    apiClient.silentPost<TrainingNodeOut>(
      `/admin/training/nodes/${encodeURIComponent(nodeId)}/revoke`,
      slotId ? { slot_id: slotId } : {},
    ),
};
