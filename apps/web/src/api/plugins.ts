import { apiClient } from "./client";
import type {
  DetectedPluginFileOut,
  InspectedManifestSummaryOut,
  ManageablePluginProjectItem,
  ManageablePluginProjectsResponse,
  PluginUrlInspectResponse,
  PublicPluginCatalogStatusItem,
} from "@yoao/api-types";

export type {
  DetectedPluginFileOut,
  InspectedManifestSummaryOut,
  ManageablePluginProjectItem,
  ManageablePluginProjectsResponse,
  PluginUrlInspectResponse,
  PublicPluginCatalogStatusItem,
};

export interface ListManageableProjectsParams {
  registry_id?: string | null;
  pool_id?: string | null;
  plugin_id?: string | null;
}

export type CustomCatalogExtensionPoint = "inference" | "trainer" | "format_adapter";

export type BackendPluginExtensionPoint = CustomCatalogExtensionPoint | "notification_channel";

export interface ManageablePluginInstanceOut {
  extension_point: BackendPluginExtensionPoint;
  instance_id: string;
  plugin_id: string;
  version: string;
  display_name: string;
  description: string | null;
  homepage: string | null;
  icon_url?: string | null;
  source_tier: "builtin" | "official" | "third_party";
  execution_mode: "direct" | "container" | "uv_venv" | "local_process" | "builtin" | "stdio";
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
  category: "ui_theme" | "inference" | "trainer" | "format_adapter";
  extension_point: "theme" | "inference" | "trainer" | "format_adapter";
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
  icon_url: string | null;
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

export type CustomCatalogSourceType = "url" | "manual";

export type CustomPluginCatalogEntryOut = (
  | { extension_point: CustomCatalogExtensionPoint }
  | { extension_point: "workbench" }
) & {
  id: string;
  catalog_id: string;
  source_type: CustomCatalogSourceType;
  source_url: string | null;
  normalized_source: string | null;
  pinned_ref: string | null;
  source_tier: "third_party";
  display_name: string;
  version: string;
  publisher: string;
  license: string;
  summary: string;
  homepage: string | null;
  capabilities: string[];
  match_plugin_ids: string[];
  manifest_plugin_id: string | null;
  runtime_format_id: string | null;
  protocol_version: string | null;
  artifact: string | null;
  icon_url: string | null;
  readme_markdown: string | null;
  readme_markdown_zh_cn: string | null;
  readme_markdown_en: string | null;
  install_markdown: string | null;
  install_markdown_zh_cn: string | null;
  install_markdown_en: string | null;
  projected_manifest: Record<string, unknown> | null;
  files: DetectedPluginFileOut[];
  content_hash: string;
  has_valid_manifest: boolean;
  install_eligible: boolean;
  revision: number;
  created_by_id: string | null;
  updated_by_id: string | null;
  created_at: string;
  updated_at: string;
};

export interface CustomPluginCatalogUpsertRequest {
  source_type: CustomCatalogSourceType;
  source_url?: string | null;
  catalog_id?: string | null;
  extension_point?: CustomPluginCatalogEntryOut["extension_point"] | null;
  display_name?: string | null;
  version?: string | null;
  publisher?: string | null;
  license?: string | null;
  summary?: string | null;
  homepage?: string | null;
  artifact?: string | null;
  capabilities?: string[] | null;
  raw_manifest_json?: string | null;
  expected_revision?: number | null;
}

export interface CustomPluginCatalogMutationResponse {
  outcome: "created" | "updated" | "unchanged";
  entry: CustomPluginCatalogEntryOut;
}

export const pluginsApi = {
  getCatalogStatus: () => apiClient.get<PublicPluginCatalogStatusItem[]>("/plugins/catalog-status"),
  getRemoteCatalog: () => apiClient.get<RemotePluginCatalogResponse>("/plugins/catalog"),
  listCustomCatalog: () => apiClient.get<CustomPluginCatalogEntryOut[]>("/plugins/custom-catalog"),
  upsertCustomCatalog: (payload: CustomPluginCatalogUpsertRequest) =>
    apiClient.silentPost<CustomPluginCatalogMutationResponse>(
      "/admin/plugins/custom-catalog",
      payload,
    ),
  deleteCustomCatalog: (catalogId: string, expectedRevision: number) =>
    apiClient.silentDelete<CustomPluginCatalogEntryOut>(
      `/admin/plugins/custom-catalog/${encodeURIComponent(catalogId)}?expected_revision=${expectedRevision}`,
    ),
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
  listManageableProjects: (params: ListManageableProjectsParams = {}) => {
    const query = new URLSearchParams();
    if (params.registry_id) query.set("registry_id", params.registry_id);
    if (params.pool_id) query.set("pool_id", params.pool_id);
    if (params.plugin_id) query.set("plugin_id", params.plugin_id);
    const qs = query.toString();
    return apiClient.get<ManageablePluginProjectsResponse>(
      qs ? `/plugins/manageable-projects?${qs}` : "/plugins/manageable-projects",
    );
  },
};
