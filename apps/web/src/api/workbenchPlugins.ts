import { apiClient } from "./client";

export interface WorkbenchPluginConfirmationPrompt {
  headline: string;
  summary: string;
  runtime_notice: string;
  trust_notice: string;
  source_label: string;
  publisher: string;
  publisher_verified: boolean;
  can_install: boolean;
  risk_level: "low" | "medium" | "blocked";
  requires_backend_node: boolean;
  data_access_items: string[];
  action_items: string[];
  targets: string[];
  block_reason?: string | null;
  block_message?: string | null;
  remediation?: string | null;
  technical_details: {
    plugin_id?: string | null;
    version?: string | null;
    extension_point?: string | null;
    key_id?: string | null;
    key_fingerprint?: string | null;
    manifest_sha256?: string | null;
    payload_sha256?: string | null;
    bundle_sha256?: string | null;
    bridge_versions?: string[];
    required_capabilities?: string[];
    scripts?: Array<{
      panel_id: string;
      entry: string;
      media_type: string;
      sha256: string;
      size_bytes: number;
    }>;
  };
}

export interface WorkbenchPluginPreflightOut {
  bundle_sha256: string;
  preflight_digest: string;
  can_install: boolean;
  block_reason?: string | null;
  block_message?: string | null;
  remediation?: string | null;
  verification: {
    status: "verified" | "unverified_confirmable" | "blocked";
    publisher_verified: boolean;
    signature_valid: boolean;
    key_fingerprint?: string | null;
    key_id?: string | null;
    manifest_sha256: string;
    payload_sha256?: string | null;
    block_reason?: string | null;
    message: string;
    remediation?: string | null;
  };
  compatibility: {
    compatible: boolean;
    missing_capabilities: string[];
    unsupported_features: string[];
    errors: string[];
  };
  confirmation: WorkbenchPluginConfirmationPrompt;
  manifest?: Record<string, unknown> | null;
  ui_approval_diff?: Record<string, unknown> | null;
  is_downgrade?: boolean;
}

export interface WorkbenchPluginProjectBindingOut {
  project_id: string;
  installation_id: string;
  enabled: boolean;
  updated_at?: string | null;
}

export interface WorkbenchPluginInstallationOut {
  installation_id: string;
  plugin_id: string;
  version: string;
  display_name?: string | null;
  publisher: string;
  source_tier: string;
  status: string;
  revision: number;
  manifest_json: Record<string, unknown>;
  manifest_sha256: string;
  key_fingerprint: string;
  publisher_verified: boolean;
  approved_by?: string | null;
  approved_at?: string | null;
  install_target: string;
  install_source: string;
  permissions_json: {
    panels?: Array<{
      panel_id: string;
      summary_fields: { fields: string[]; attributes: string[] };
      allowed_actions: string[];
    }>;
  };
  icon_url?: string | null;
  bundle_sha256: string;
  rollback_available: boolean;
  project_bindings: WorkbenchPluginProjectBindingOut[];
}

export interface WorkbenchPluginListResponse {
  installations: WorkbenchPluginInstallationOut[];
}

export interface WorkbenchPluginSource {
  url: string;
  manifestSha256?: string | null;
}

export function isWorkbenchArchiveUrl(url: string): boolean {
  return /\.(?:zip|tar\.gz|tgz)$/i.test(url.split(/[?#]/, 1)[0]);
}

export const workbenchPluginsApi = {
  download: async ({ url, manifestSha256 }: WorkbenchPluginSource, signal: AbortSignal) => {
    const blob = await apiClient.postBlob(
      "/plugins/workbench-bundle",
      { source_url: url, expected_manifest_sha256: manifestSha256 },
      { signal },
    );
    const filename = /\.(?:tgz|tar\.gz)$/i.test(url) ? "plugin.tar.gz" : "plugin.zip";
    return new File([blob], filename, { type: blob.type });
  },
  preflight: (file: File, installSource = "offline_bundle") => {
    const fd = new FormData();
    fd.append("bundle", file);
    fd.append("install_source", installSource);
    return apiClient.silentPostForm<WorkbenchPluginPreflightOut>(
      "/workbench-plugins/preflight",
      fd,
    );
  },
  install: (file: File, expectedPreflightDigest: string, installSource = "offline_bundle") => {
    const fd = new FormData();
    fd.append("bundle", file);
    fd.append("expected_preflight_digest", expectedPreflightDigest);
    fd.append("install_source", installSource);
    return apiClient.silentPostForm<WorkbenchPluginInstallationOut>(
      "/workbench-plugins/install",
      fd,
    );
  },
  listInstallations: () =>
    apiClient.silentGet<WorkbenchPluginListResponse>("/workbench-plugins/installations"),
  updatePreflight: (installationId: string, file: File, installSource = "offline_bundle") => {
    const fd = new FormData();
    fd.append("bundle", file);
    fd.append("install_source", installSource);
    return apiClient.silentPostForm<WorkbenchPluginPreflightOut>(
      `/workbench-plugins/installations/${encodeURIComponent(installationId)}/update-preflight`,
      fd,
    );
  },
  update: (
    installationId: string,
    file: File,
    expectedPreflightDigest: string,
    confirmChanges: boolean,
    installSource = "offline_bundle",
  ) => {
    const fd = new FormData();
    fd.append("bundle", file);
    fd.append("expected_preflight_digest", expectedPreflightDigest);
    fd.append("confirm_changes", String(confirmChanges));
    fd.append("install_source", installSource);
    return apiClient.silentPostForm<WorkbenchPluginInstallationOut>(
      `/workbench-plugins/installations/${encodeURIComponent(installationId)}/update`,
      fd,
    );
  },
  rollback: (installationId: string) =>
    apiClient.post<WorkbenchPluginInstallationOut>(
      `/workbench-plugins/installations/${encodeURIComponent(installationId)}/rollback`,
      {},
    ),
  disable: (installationId: string) =>
    apiClient.post<WorkbenchPluginInstallationOut>(
      `/workbench-plugins/installations/${encodeURIComponent(installationId)}/disable`,
      {},
    ),
  enable: (installationId: string) =>
    apiClient.post<WorkbenchPluginInstallationOut>(
      `/workbench-plugins/installations/${encodeURIComponent(installationId)}/enable`,
      {},
    ),
  uninstall: (installationId: string) =>
    apiClient.delete<void>(
      `/workbench-plugins/installations/${encodeURIComponent(installationId)}`,
    ),
  setProjectBinding: (installationId: string, projectId: string, enabled: boolean) =>
    apiClient.put<WorkbenchPluginProjectBindingOut>(
      `/workbench-plugins/installations/${encodeURIComponent(installationId)}/projects/${encodeURIComponent(projectId)}`,
      { enabled },
    ),
};
