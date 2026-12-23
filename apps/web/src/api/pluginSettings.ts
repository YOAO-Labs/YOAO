import { apiClient } from "./client";
import type { PluginRuntimeReadinessOut, PluginSettingsOut } from "./generated/types.gen";

export type PluginSecurityProfile = "default" | "strict";
export type PluginRuntimeReadiness = PluginRuntimeReadinessOut;
export type PluginSettingsResponse = PluginSettingsOut;

export const PLUGIN_SETTINGS_QUERY_KEY = ["settings", "plugins"] as const;

export const pluginSettingsApi = {
  get: (options?: { signal?: AbortSignal }) =>
    apiClient.get<PluginSettingsResponse>("/settings/plugins", options),
};
