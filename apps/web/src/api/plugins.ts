import { apiClient } from "./client";
import type {
  DetectedPluginFileOut,
  InspectedManifestSummaryOut,
  PluginUrlInspectResponse,
  PublicPluginCatalogStatusItem,
} from "./generated/types.gen";

export type {
  DetectedPluginFileOut,
  InspectedManifestSummaryOut,
  PluginUrlInspectResponse,
  PublicPluginCatalogStatusItem,
};

export type BackendPluginExtensionPoint =
  | "inference"
  | "trainer"
  | "format_adapter"
  | "notification_channel";

export interface ManageablePluginInstanceOut {
  extension_point: BackendPluginExtensionPoint;
  instance_id: string;
  plugin_id: string;
  version: string;
  display_name: string;
  description: string | null;
  homepage: string | null;
  source_tier: "builtin" | "official" | "third_party";
  execution_mode: "direct" | "container" | "uv_venv" | "local_process" | "builtin";
  status: "prepared" | "registered" | "qualified" | "active" | "enabled" | "disabled";
  revision: number;
  capabilities: string[];
  can_start: boolean;
  start_blocker_reason: string | null;
  requires_host_runner: boolean;
  runner_available: boolean;
  required_by?: string[];
  can_disable?: boolean;
  disable_blocker_reason?: string | null;
}

export interface PluginInstanceStartResponse {
  extension_point: BackendPluginExtensionPoint;
  instance_id: string;
  status: "active" | "enabled" | "queued";
  revision: number;
  job_id: string | null;
  message: string;
}

export interface RemoteCatalogPluginItemOut {
  catalog_id: string;
  category: "ui_theme" | "notification_channel" | "inference" | "trainer" | "format_adapter";
  extension_point: "theme" | "notification_channel" | "inference" | "trainer" | "format_adapter";
  scope_tier: "personal" | "project" | "platform";
  display_name: string;
  version: string;
  publisher: string;
  license: string;
  source_tier: "official";
  summary: string;
  capabilities: string[];
  homepage: string;
  source_url: string;
  repo_path: string;
  commit_sha: string;
  content_hash: string;
  icon_data_url: string | null;
  readme_markdown: string;
  readme_markdown_zh_cn?: string | null;
  readme_markdown_en?: string | null;
  install_markdown?: string;
  install_markdown_zh_cn?: string | null;
  install_markdown_en?: string | null;
  raw_manifest_json: string | null;
  artifact: string | null;
  files: DetectedPluginFileOut[];
  theme_tokens: Record<string, Record<string, string>> | null;
  match_plugin_ids: string[];
}

export interface RemotePluginCatalogResponse {
  source_repo: string;
  ref: string;
  commit_sha: string | null;
  synced_at: string | null;
  cached: boolean;
  items: RemoteCatalogPluginItemOut[];
  warnings: string[];
}

export interface RemotePluginCatalogSyncResponse extends RemotePluginCatalogResponse {
  added_ids: string[];
  updated_ids: string[];
  removed_ids: string[];
  unchanged_count: number;
}

export const pluginsApi = {
  getCatalogStatus: () => apiClient.get<PublicPluginCatalogStatusItem[]>("/plugins/catalog-status"),
  getRemoteCatalog: () => apiClient.get<RemotePluginCatalogResponse>("/plugins/catalog"),
  syncRemoteCatalog: (ref?: string) =>
    apiClient.silentPost<RemotePluginCatalogSyncResponse>(
      "/plugins/catalog/sync",
      ref ? { ref } : {},
    ),
  listManageableInstances: () => apiClient.get<ManageablePluginInstanceOut[]>("/plugins/instances"),
  startInstance: (
    extensionPoint: BackendPluginExtensionPoint,
    instanceId: string,
    expectedRevision: number,
  ) =>
    apiClient.silentPost<PluginInstanceStartResponse>(
      `/plugins/instances/${encodeURIComponent(extensionPoint)}/${encodeURIComponent(instanceId)}/start`,
      { expected_revision: expectedRevision },
    ),
  inspectUrl: (sourceUrl: string) =>
    apiClient.silentPost<PluginUrlInspectResponse>("/plugins/inspect-url", {
      source_url: sourceUrl,
    }),
};
