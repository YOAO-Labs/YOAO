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
  source_tier: "official" | "third_party";
  execution_mode: "direct" | "container" | "local_process";
  status: "prepared" | "registered" | "qualified" | "active" | "enabled" | "disabled";
  revision: number;
  capabilities: string[];
  can_start: boolean;
  start_blocker_reason: string | null;
  requires_host_runner: boolean;
  runner_available: boolean;
}

export interface PluginInstanceStartResponse {
  extension_point: BackendPluginExtensionPoint;
  instance_id: string;
  status: "active" | "enabled" | "queued";
  revision: number;
  job_id: string | null;
  message: string;
}

export const pluginsApi = {
  getCatalogStatus: () => apiClient.get<PublicPluginCatalogStatusItem[]>("/plugins/catalog-status"),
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
