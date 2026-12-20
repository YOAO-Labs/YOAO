import { apiClient } from "./client";

export type InferenceDataChannelState =
  | "colocated"
  | "bidirectional"
  | "channel_authorized"
  | "channel_connecting"
  | "channel_ready"
  | "channel_connected"
  | "channel_disconnected"
  | "channel_expired"
  | "channel_revoked"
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

export interface AuthorizeDataChannelIn {
  remote_bind_port?: number;
  ttl_seconds?: number;
  target_storage_host?: string | null;
  ssh_host?: string | null;
  ssh_port?: number | null;
  ssh_username?: string | null;
  expected_host_key_fingerprint?: string | null;
}

export const adminInferenceDataChannelsApi = {
  listChannels(remoteOnly = true): Promise<InferenceDataChannelListOut> {
    return apiClient.get<InferenceDataChannelListOut>(
      `/admin/inference-data-channels?remote_only=${remoteOnly ? "true" : "false"}`,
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
