import type { PluginInstallationResponse } from "@/api/adminInferencePlugins";
import type {
  PluginDeployJobOut,
  PluginInstallationUpdateStatusOut,
  PluginUpdatesStatusListOut,
} from "@/api/adminPluginDeployments";

export function buildInstallation(
  installationId: string,
  revision: number,
  status: PluginInstallationResponse["installation"]["status"] = "active",
): PluginInstallationResponse {
  return {
    registry_id: `registry-${installationId}`,
    installation: {
      installation_id: installationId,
      revision,
      status,
      execution_mode: "container",
      source_tier: "official",
      resource: { logical_device: "cpu" },
      manifest: {
        plugin_id: "rapidocr",
        display_name: `RapidOCR ${installationId}`,
        version: `${revision}.0.0`,
        publisher: "YOAO",
        license: "MIT",
        capabilities: ["inference", "ocr"],
        models: [],
        pools: {},
        resource: { device: "cpu" },
      },
    },
  };
}

export function buildStatus(
  overrides: Partial<PluginInstallationUpdateStatusOut> = {},
): PluginInstallationUpdateStatusOut {
  return {
    installation_id: "inst-1111",
    plugin_id: "rapidocr",
    execution_mode: "container",
    policy: "notify_only",
    installed_version: "1.0.0",
    installed_digest: `sha256:${"a".repeat(64)}`,
    running_version: "0.9.5",
    running_digest: `sha256:${"c".repeat(64)}`,
    upstream_available_version: "1.1.0",
    upstream_digest: `sha256:${"b".repeat(64)}`,
    tracked_image_ref: "ghcr.io/yoao-labs/rapidocr-cpu:v1",
    update_available: true,
    change_classification: "new_version",
    compatible: true,
    requires_reconfirmation: false,
    reconfirmation_reasons: [],
    requires_approval: false,
    requires_reauth: false,
    can_platform_update: true,
    can_auto_execute: false,
    offline: false,
    last_checked_at: "2026-12-18T10:00:00Z",
    last_successful_check_at: "2026-12-18T09:55:00Z",
    last_check_error: null,
    is_ssh_managed: false,
    recommended_strategy: "blue_green",
    interruption_expected: false,
    candidate_artifact: "ghcr.io/yoao-labs/rapidocr-cpu:1.1.0",
    blocked_reasons: [],
    traffic_halted: false,
    active_job: null,
    last_result: null,
    target_supported: true,
    ...overrides,
  };
}

export function buildJob(overrides: Partial<PluginDeployJobOut> = {}): PluginDeployJobOut {
  return {
    id: "55555555-5555-5555-5555-555555555555",
    action: "update_inference_plugin",
    status: "queued",
    phase: "queued",
    created_at: "2026-12-18T10:05:00Z",
    updated_at: "2026-12-18T10:05:00Z",
    deployment: "local",
    events: [],
    logs: [],
    requires_inspection: false,
    ...overrides,
  };
}

export function deferredStatuses() {
  let resolve!: (value: PluginUpdatesStatusListOut) => void;
  const promise = new Promise<PluginUpdatesStatusListOut>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
