import { apiClient } from "./client";

export interface TrainingNodeSlotOut {
  slot_id: string;
  purpose: "training" | "preview";
  resource_id: string;
  device_kind: "cuda" | "cpu";
  physical_gpu_uuid?: string | null;
  state_dir: string;
  token_id: string;
  revoked: boolean;
  created_at: string;
  revoked_at?: string | null;
}

export interface TrainingNodeOut {
  node_id: string;
  host: string;
  install_mode: "local" | "ssh" | "manual";
  api_base_url: string;
  preview_slot_id: string;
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
  state_root?: string;
}

export interface TrainingNodeProvisionOut {
  node: TrainingNodeOut;
  reused_existing: boolean;
  newly_issued_slots: number;
  manual_setup_command: string;
  contains_lease_signing_key: boolean;
}

export const adminTrainingNodesApi = {
  listNodes: () => apiClient.get<TrainingNodeOut[]>("/admin/training/nodes"),
  provisionNode: (body: TrainingNodeProvisionIn) =>
    apiClient.silentPost<TrainingNodeProvisionOut>("/admin/training/nodes/provision", body),
  revokeNode: (nodeId: string, slotId?: string | null) =>
    apiClient.silentPost<TrainingNodeOut>(
      `/admin/training/nodes/${encodeURIComponent(nodeId)}/revoke`,
      slotId ? { slot_id: slotId } : {},
    ),
};
