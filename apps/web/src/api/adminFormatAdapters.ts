import { apiClient } from "./client";
import type {
  FormatAdapterEnvironmentOut,
  FormatAdapterPluginRecord,
  InstallStagedFormatAdapterRequest,
  StageFormatAdapterUrlRequest,
  StagedFormatAdapterBundleOut,
  TransitionFormatAdapterRequest,
} from "./generated/types.gen";

export type {
  FormatAdapterEnvironmentOut,
  FormatAdapterPluginRecord,
  InstallStagedFormatAdapterRequest,
  StageFormatAdapterUrlRequest,
  StagedFormatAdapterBundleOut,
  TransitionFormatAdapterRequest,
};

export const adminFormatAdaptersApi = {
  list: (includeRetired = true) =>
    apiClient.get<FormatAdapterPluginRecord[]>(
      `/admin/format-adapters?include_retired=${includeRetired ? "true" : "false"}`,
    ),
  get: (formatId: string) =>
    apiClient.get<FormatAdapterPluginRecord>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}`,
    ),
  getEnvironment: () =>
    apiClient.get<FormatAdapterEnvironmentOut>("/admin/format-adapters/environment"),
  enableOfficial: (pluginId: string) =>
    apiClient.silentPost<FormatAdapterPluginRecord>(
      `/admin/format-adapters/official/${encodeURIComponent(pluginId)}/enable`,
      {},
    ),
  uploadBundle: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return apiClient.silentPostForm<StagedFormatAdapterBundleOut>(
      "/admin/format-adapters/bundles/upload",
      form,
    );
  },
  stageBundleUrl: (url: string) =>
    apiClient.silentPost<StagedFormatAdapterBundleOut>("/admin/format-adapters/bundles/stage-url", {
      url,
    } satisfies StageFormatAdapterUrlRequest),
  installBundle: (payload: InstallStagedFormatAdapterRequest) =>
    apiClient.silentPost<FormatAdapterPluginRecord>(
      "/admin/format-adapters/bundles/install",
      payload,
    ),
  activate: (formatId: string, expectedRevision: number, expectedInstallationId?: string | null) =>
    apiClient.silentPost<FormatAdapterPluginRecord>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}/activate`,
      {
        expected_revision: expectedRevision,
        ...(expectedInstallationId ? { expected_installation_id: expectedInstallationId } : {}),
      } satisfies TransitionFormatAdapterRequest,
    ),
  disable: (formatId: string, expectedRevision: number, expectedInstallationId?: string | null) =>
    apiClient.silentPost<FormatAdapterPluginRecord>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}/disable`,
      {
        expected_revision: expectedRevision,
        ...(expectedInstallationId ? { expected_installation_id: expectedInstallationId } : {}),
      } satisfies TransitionFormatAdapterRequest,
    ),
  retire: (formatId: string, expectedRevision: number, expectedInstallationId?: string | null) =>
    apiClient.silentPost<FormatAdapterPluginRecord>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}/retire`,
      {
        expected_revision: expectedRevision,
        ...(expectedInstallationId ? { expected_installation_id: expectedInstallationId } : {}),
      } satisfies TransitionFormatAdapterRequest,
    ),
};
