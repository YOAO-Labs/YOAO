import { apiClient } from "./client";

export type DataChannelState =
  | "authorized"
  | "connecting"
  | "connected"
  | "disconnected"
  | "revoked"
  | "expired";

export type InferenceDataChannelState =
  | "colocated"
  | "bidirectional"
  | `channel_${DataChannelState}`
  | "channel_ready"
  | "return_unreachable";

export type InferenceInputTransportMode =
  | "colocated"
  | "direct_url"
  | "ssh_data_channel"
  | "blocked";

export interface ReachabilitySplitOut {
  platform_to_model_ok: boolean;
  platform_to_model_detail: string;
  model_to_input_ok: boolean;
  model_to_input_mode: InferenceInputTransportMode;
  model_to_input_detail: string;
  target_storage_host?: string | null;
  actionable_guidance?: string | null;
}

export interface InferenceDataChannelStatusOut {
  registry_id: string;
  name: string;
  endpoint_url: string;
  is_remote: boolean;
  has_ssh_target: boolean;
  installation_id?: string | null;
  connection_state: InferenceDataChannelState;
  channel_state?: DataChannelState | null;
  channel_epoch: number;
  remote_bind_port?: number | null;
  target_storage_host?: string | null;
  authorized_at?: string | null;
  grant_expires_at?: string | null;
  disconnected_at?: string | null;
  disconnect_reason?: string | null;
  active_input_grants: number;
  reachability: ReachabilitySplitOut;
}

export interface InferenceDataChannelListOut {
  items: InferenceDataChannelStatusOut[];
}

export type AuthorizeDataChannelIn = {
  remote_bind_port: number;
  ttl_seconds: number;
} & (
  | { auth_method: "password"; ssh_password: string }
  | { auth_method: "private_key"; ssh_private_key: string; ssh_passphrase?: string }
);

export const INFERENCE_DATA_CHANNELS_QUERY_KEY_PREFIX = [
  "admin",
  "inference-data-channels",
] as const;

export function inferenceDataChannelsListQueryKey(remoteOnly = true) {
  return [...INFERENCE_DATA_CHANNELS_QUERY_KEY_PREFIX, "list", remoteOnly] as const;
}

export function inferenceDataChannelDetailQueryKey(registryId: string) {
  return [...INFERENCE_DATA_CHANNELS_QUERY_KEY_PREFIX, "detail", registryId] as const;
}

export const adminInferenceDataChannelsApi = {
  listChannels(remoteOnly = true, signal?: AbortSignal): Promise<InferenceDataChannelListOut> {
    return apiClient.silentGet<InferenceDataChannelListOut>(
      `/admin/inference-data-channels?remote_only=${remoteOnly ? "true" : "false"}`,
      { signal },
    );
  },

  getChannel(registryId: string, signal?: AbortSignal): Promise<InferenceDataChannelStatusOut> {
    return apiClient.silentGet<InferenceDataChannelStatusOut>(
      `/admin/inference-data-channels/${encodeURIComponent(registryId)}`,
      { signal },
    );
  },

  probeChannel(registryId: string): Promise<InferenceDataChannelStatusOut> {
    return apiClient.silentPost<InferenceDataChannelStatusOut>(
      `/admin/inference-data-channels/${encodeURIComponent(registryId)}/probe`,
      {},
    );
  },

  configureStorageHost(
    registryId: string,
    targetStorageHost: string | null,
  ): Promise<InferenceDataChannelStatusOut> {
    return apiClient.put<InferenceDataChannelStatusOut>(
      `/admin/inference-data-channels/${encodeURIComponent(registryId)}/storage-host`,
      { target_storage_host: targetStorageHost },
    );
  },

  authorizeChannel(
    registryId: string,
    payload: AuthorizeDataChannelIn,
  ): Promise<InferenceDataChannelStatusOut> {
    return apiClient.silentPost<InferenceDataChannelStatusOut>(
      `/admin/inference-data-channels/${encodeURIComponent(registryId)}/authorize`,
      payload,
    );
  },

  disconnectChannel(registryId: string): Promise<InferenceDataChannelStatusOut> {
    return apiClient.silentPost<InferenceDataChannelStatusOut>(
      `/admin/inference-data-channels/${encodeURIComponent(registryId)}/disconnect`,
      {},
    );
  },
};
