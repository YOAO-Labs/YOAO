import { apiClient } from "./client";

export type RemoteComputeNodeStatus =
  | "pending_pair"
  | "paired"
  | "fingerprint_mismatch"
  | "revoked_local"
  | "cleanup_pending"
  | "unpaired";

export type RemoteComputeNodeCleanupStatus = "none" | "pending" | "verified" | "failed";

export type RemoteBootstrapAuthMethod = "password" | "private_key" | "manual_command";

export interface RemoteComputeNodeOut {
  id: string;
  name: string;
  ssh_host: string;
  ssh_port: number;
  ssh_username: string;
  host_key_fingerprint: string;
  host_key_type: string;
  last_observed_fingerprint?: string | null;
  ssh_public_key: string;
  ssh_key_fingerprint: string;
  ssh_key_comment: string;
  key_generation: number;
  status: RemoteComputeNodeStatus;
  remote_cleanup_status: RemoteComputeNodeCleanupStatus;
  remote_cleanup_error?: string | null;
  remote_cleanup_verified_at?: string | null;
  paired_at?: string | null;
  revoked_at?: string | null;
  last_verified_at?: string | null;
  created_by_user_id?: string | null;
  created_at: string;
  updated_at: string;
  has_private_key: boolean;
  pairing_command?: string | null;
}

export interface RemoteNodeCleanupCommandOut {
  node_id: string;
  key_comment: string;
  cleanup_command: string;
}

export interface RemoteComputeNodeListOut {
  items: RemoteComputeNodeOut[];
}

export interface RemoteNodeFingerprintProbeIn {
  ssh_host: string;
  ssh_port?: number;
}

export interface RemoteNodeFingerprintProbeOut {
  host: string;
  port: number;
  key_type: string;
  fingerprint: string;
}

export interface PairRemoteComputeNodeIn {
  name?: string;
  ssh_host: string;
  ssh_port?: number;
  ssh_username: string;
  expected_host_key_fingerprint: string;
  host_key_type?: string;
  bootstrap_auth_method: RemoteBootstrapAuthMethod;
  bootstrap_password?: string | null;
  bootstrap_private_key?: string | null;
  bootstrap_passphrase?: string | null;
}

export interface PairRemoteComputeNodeOut {
  node: RemoteComputeNodeOut;
  pairing_command?: string | null;
}

export interface UnpairRemoteComputeNodeOut {
  node: RemoteComputeNodeOut;
  cleanup_command: string;
  disconnected_inference_channels: string[];
  disconnected_training_nodes: string[];
}

export const ADMIN_REMOTE_NODES_QUERY_KEY_PREFIX = ["admin", "remote-nodes"] as const;

export function adminRemoteNodesListQueryKey(includeUnpaired = false) {
  return [...ADMIN_REMOTE_NODES_QUERY_KEY_PREFIX, "list", includeUnpaired] as const;
}

export function adminRemoteNodeDetailQueryKey(nodeId: string) {
  return [...ADMIN_REMOTE_NODES_QUERY_KEY_PREFIX, "detail", nodeId] as const;
}

export function findPairedRemoteNodeForTarget(
  nodes: readonly RemoteComputeNodeOut[],
  target: {
    remote_node_id?: string | null;
    ssh_host: string;
    ssh_port?: number | null;
    ssh_username: string;
  },
): RemoteComputeNodeOut | null {
  if (target.remote_node_id) {
    const byId = nodes.find((node) => node.id === target.remote_node_id);
    if (byId && byId.status === "paired") return byId;
    if (byId) return null;
  }
  const normalizedHost = target.ssh_host.trim().toLowerCase();
  const normalizedPort = target.ssh_port || 22;
  const normalizedUser = target.ssh_username.trim();
  return (
    nodes.find(
      (node) =>
        node.status === "paired" &&
        node.ssh_host.trim().toLowerCase() === normalizedHost &&
        node.ssh_port === normalizedPort &&
        node.ssh_username.trim() === normalizedUser,
    ) ?? null
  );
}

export const adminRemoteNodesApi = {
  probeFingerprint(body: RemoteNodeFingerprintProbeIn): Promise<RemoteNodeFingerprintProbeOut> {
    return apiClient.silentPost<RemoteNodeFingerprintProbeOut>(
      "/admin/remote-nodes/fingerprint",
      body,
    );
  },

  listNodes(includeUnpaired = false, signal?: AbortSignal): Promise<RemoteComputeNodeListOut> {
    return apiClient.silentGet<RemoteComputeNodeListOut>(
      `/admin/remote-nodes?include_unpaired=${includeUnpaired ? "true" : "false"}`,
      { signal },
    );
  },

  getNode(nodeId: string, signal?: AbortSignal): Promise<RemoteComputeNodeOut> {
    return apiClient.silentGet<RemoteComputeNodeOut>(
      `/admin/remote-nodes/${encodeURIComponent(nodeId)}`,
      { signal },
    );
  },

  pairNode(body: PairRemoteComputeNodeIn): Promise<PairRemoteComputeNodeOut> {
    return apiClient.silentPost<PairRemoteComputeNodeOut>("/admin/remote-nodes/pair", body);
  },

  confirmPair(nodeId: string): Promise<RemoteComputeNodeOut> {
    return apiClient.silentPost<RemoteComputeNodeOut>(
      `/admin/remote-nodes/${encodeURIComponent(nodeId)}/confirm-pair`,
      {},
    );
  },

  rePairNode(nodeId: string, body: PairRemoteComputeNodeIn): Promise<PairRemoteComputeNodeOut> {
    return apiClient.silentPost<PairRemoteComputeNodeOut>(
      `/admin/remote-nodes/${encodeURIComponent(nodeId)}/re-pair`,
      body,
    );
  },

  unpairNode(nodeId: string): Promise<UnpairRemoteComputeNodeOut> {
    return apiClient.silentPost<UnpairRemoteComputeNodeOut>(
      `/admin/remote-nodes/${encodeURIComponent(nodeId)}/unpair`,
      {},
    );
  },

  markCleaned(nodeId: string): Promise<RemoteComputeNodeOut> {
    return apiClient.silentPost<RemoteComputeNodeOut>(
      `/admin/remote-nodes/${encodeURIComponent(nodeId)}/mark-cleaned`,
      {},
    );
  },

  getCleanupCommand(nodeId: string, signal?: AbortSignal): Promise<RemoteNodeCleanupCommandOut> {
    return apiClient.silentGet<RemoteNodeCleanupCommandOut>(
      `/admin/remote-nodes/${encodeURIComponent(nodeId)}/cleanup-command`,
      { signal },
    );
  },
};
