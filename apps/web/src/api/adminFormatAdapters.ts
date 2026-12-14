import { apiClient } from "./client";
import type {
  FormatAdapterPluginRecord,
  FormatAdapterProbeResponse,
  RegisterFormatAdapterRequest,
  TransitionFormatAdapterRequest,
} from "./generated/types.gen";

export type {
  FormatAdapterPluginRecord,
  FormatAdapterProbeResponse,
  RegisterFormatAdapterRequest,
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
  register: (payload: RegisterFormatAdapterRequest) =>
    apiClient.silentPost<FormatAdapterPluginRecord>("/admin/format-adapters", payload),
  probe: (formatId: string) =>
    apiClient.silentPost<FormatAdapterProbeResponse>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}/probe`,
    ),
  activate: (formatId: string, expectedRevision: number) =>
    apiClient.silentPost<FormatAdapterPluginRecord>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}/activate`,
      { expected_revision: expectedRevision } satisfies TransitionFormatAdapterRequest,
    ),
  disable: (formatId: string, expectedRevision: number) =>
    apiClient.silentPost<FormatAdapterPluginRecord>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}/disable`,
      { expected_revision: expectedRevision } satisfies TransitionFormatAdapterRequest,
    ),
  retire: (formatId: string, expectedRevision: number) =>
    apiClient.silentPost<FormatAdapterPluginRecord>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}/retire`,
      { expected_revision: expectedRevision } satisfies TransitionFormatAdapterRequest,
    ),
};
