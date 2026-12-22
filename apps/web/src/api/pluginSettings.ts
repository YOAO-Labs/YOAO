import { apiClient } from "./client";

export type PluginAllowlistKey =
  | "inference_plugin_private_host_allowlist"
  | "inference_plugin_loopback_host_allowlist"
  | "format_adapter_host_allowlist"
  | "format_adapter_loopback_host_allowlist"
  | "format_adapter_allow_insecure_http_hosts"
  | "notification_channel_host_allowlist"
  | "notification_channel_allow_insecure_http_hosts"
  | "personal_notification_egress_host_allowlist"
  | "plugin_catalog_source_host_allowlist";

export type PluginAllowlistGroup =
  | "inference"
  | "format_adapter"
  | "notification_channel"
  | "catalog";

export interface PluginAllowlistItem {
  key: PluginAllowlistKey;
  group: PluginAllowlistGroup;
  label: string;
  env_var: string;
  description: string;
  entries: string[];
  deployment_default: string[];
  source: "deployment" | "database";
  updated_at: string | null;
  updated_by: string | null;
}

export interface PluginRuntimeReadiness {
  format_adapter_encryption_key_configured: boolean;
  notification_channel_encryption_key_configured: boolean;
  inference_plugin_encryption_key_configured?: boolean;
  plugin_security_profile?: "strict" | "lan";
  plugin_lan_policy_enabled?: boolean;
  effective_inference_security_profile?: "strict" | "lan";
  effective_format_adapter_security_profile?: "strict" | "lan";
  plugin_security_profile_source?: "deployment";
  training_enabled: boolean;
  training_heartbeat_timeout_seconds: number;
  notification_channel_verify_rate_limit_per_minute: number;
  notification_channel_sweep_interval_seconds: number;
}

export interface PluginSettingsResponse {
  version: string;
  allowlists: PluginAllowlistItem[];
  readiness: PluginRuntimeReadiness;
}

export const PLUGIN_SETTINGS_QUERY_KEY = ["settings", "plugins"] as const;

export const pluginSettingsApi = {
  get: (options?: { signal?: AbortSignal }) =>
    apiClient.get<PluginSettingsResponse>("/settings/plugins", options),
  updateAllowlists: (payload: {
    expected_version?: string;
    allowlists: Partial<Record<PluginAllowlistKey, string[]>>;
  }) => apiClient.put<PluginSettingsResponse>("/settings/plugins/allowlists", payload),
  resetAllowlist: (key: PluginAllowlistKey, expectedVersion?: string) => {
    const query = expectedVersion ? `?expected_version=${encodeURIComponent(expectedVersion)}` : "";
    return apiClient.delete<PluginSettingsResponse>(
      `/settings/plugins/allowlists/${encodeURIComponent(key)}${query}`,
    );
  },
};
