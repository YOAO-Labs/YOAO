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

export const pluginsApi = {
  getCatalogStatus: () => apiClient.get<PublicPluginCatalogStatusItem[]>("/plugins/catalog-status"),
  inspectUrl: (sourceUrl: string) =>
    apiClient.silentPost<PluginUrlInspectResponse>("/plugins/inspect-url", {
      source_url: sourceUrl,
    }),
};
