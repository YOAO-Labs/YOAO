import { apiClient } from "./client";
import type {
  FormatAdapterPluginRecord as GeneratedFormatAdapterPluginRecord,
  FormatAdapterProbeResponse as GeneratedFormatAdapterProbeResponse,
  RegisterFormatAdapterRequest as GeneratedRegisterFormatAdapterRequest,
  TransitionFormatAdapterRequest as GeneratedTransitionFormatAdapterRequest,
} from "./generated/types.gen";

export type FormatAdapterPluginRecord = GeneratedFormatAdapterPluginRecord & {
  installation_id?: string | null;
  auth_method?: "none" | "token";
};

export type FormatAdapterProbeResponse = GeneratedFormatAdapterProbeResponse & {
  error_code?: string | null;
};

export interface InspectFormatAdapterRequest {
  address: string;
  auth_token?: string | null;
}

export interface InspectFormatAdapterResponse {
  status: "ready" | "auth_required" | "auth_failed" | "unreachable" | "invalid_setup";
  normalized_url: string;
  effective_security_profile: "strict" | "lan";
  lan_unauthenticated_allowed: boolean;
  healthy: boolean;
  auth_required: boolean;
  error_code?: string | null;
  message?: string | null;
  format_id?: string | null;
  display_name?: string | null;
  description?: string | null;
  homepage?: string | null;
  protocol_version?: string | null;
  adapter_version?: string | null;
  manifest_version?: string | null;
  media_types: string[];
  capabilities: string[];
  group?: string | null;
  group_label?: string | null;
  group_description?: string | null;
  existing_installation_id?: string | null;
  existing_revision?: number | null;
  existing_status?: "prepared" | "active" | "disabled" | "retired" | null;
  existing_mode?: "direct" | "managed" | null;
  existing_endpoint_url?: string | null;
}

export type RegisterFormatAdapterRequest = Omit<
  GeneratedRegisterFormatAdapterRequest,
  "auth_token"
> & {
  auth_token?: string | null;
  idempotency_key?: string | null;
  replace_existing?: boolean;
  expected_installation_id?: string | null;
  expected_revision?: number | null;
};

export type TransitionFormatAdapterRequest = GeneratedTransitionFormatAdapterRequest & {
  expected_installation_id?: string | null;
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
  inspect: (payload: InspectFormatAdapterRequest) =>
    apiClient.silentPost<InspectFormatAdapterResponse>(
      "/admin/format-adapters/connect/inspect",
      payload,
    ),
  register: (payload: RegisterFormatAdapterRequest) =>
    apiClient.silentPost<FormatAdapterPluginRecord>("/admin/format-adapters", payload),
  probe: (formatId: string) =>
    apiClient.silentPost<FormatAdapterProbeResponse>(
      `/admin/format-adapters/${encodeURIComponent(formatId)}/probe`,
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
