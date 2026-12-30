import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  type PluginInstallationUpdateStatusOut,
} from "@/api/adminPluginDeployments";
import { InferenceUpdateSection } from "./InferenceUpdateSection";

function makeStatus(
  overrides: Partial<PluginInstallationUpdateStatusOut> = {},
): PluginInstallationUpdateStatusOut {
  return {
    installation_id: "00000000-0000-0000-0000-000000000101",
    plugin_id: "yoao.sample.attribute-qc",
    execution_mode: "container",
    policy: "auto_compatible_idle",
    installed_version: "1.0.0",
    installed_digest: "sha256:1111",
    running_version: "1.0.0",
    running_digest: "sha256:1111",
    upstream_available_version: "1.1.0",
    upstream_digest: "sha256:2222",
    update_available: true,
    change_classification: "new_version",
    compatible: true,
    requires_reconfirmation: true,
    reconfirmation_reasons: ["新增面板 inspect（上下文：annotate:image, review:image）"],
    requires_approval: false,
    can_platform_update: true,
    can_auto_execute: false,
    offline: false,
    is_ssh_managed: false,
    recommended_strategy: "blue_green",
    interruption_expected: false,
    candidate_artifact: "ghcr.io/yoao/qc@sha256:2222",
    blocked_reasons: [],
    traffic_halted: false,
    active_job: null,
    last_result: null,
    ui_approval_diff: {
      has_changes: true,
      compatible: true,
      permissions_expanded: true,
      expansion_reasons: ["新增面板 inspect（上下文：annotate:image, review:image）"],
      missing_capabilities: [],
      unsupported_features: [],
      compatibility_errors: [],
      panels_added: [
        {
          id: "inspect",
          title: "必填属性质检",
          slot: "workbench.inspector",
          renderer: "declarative",
          contexts: ["annotate:image", "review:image"],
          methods: ["inspect_required_attributes"],
          initial_method: "inspect_required_attributes",
        },
      ],
      panels_removed: [],
      panels_changed: [],
      methods_added: [
        {
          name: "inspect_required_attributes",
          read_only: true,
          output_kind: "ui_view",
          timeout_ms: 5000,
          input_fields: ["only_missing"],
        },
      ],
      methods_removed: [],
      methods_changed: [],
    },
    ...overrides,
  };
}

describe("InferenceUpdateSection UI approval diff", () => {
  it("renders added panels, RPC methods, and permission expansion badge", async () => {
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: [makeStatus()],
    });

    render(
      <InferenceUpdateSection
        installationId="00000000-0000-0000-0000-000000000101"
        isGpuInstance={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("plugin-ui-approval-diff")).toBeTruthy();
    });
    expect(screen.getByText("工作台面板与 RPC 授权差异")).toBeTruthy();
    expect(screen.getByText("权限范围扩大，需重新核准")).toBeTruthy();
    expect(screen.getByText("inspect")).toBeTruthy();
    expect(screen.getAllByText("inspect_required_attributes").length).toBeGreaterThanOrEqual(1);
  });

  it("renders missing host capabilities when candidate UI is incompatible", async () => {
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: [
        makeStatus({
          compatible: false,
          ui_approval_diff: {
            has_changes: true,
            compatible: false,
            permissions_expanded: true,
            expansion_reasons: [],
            missing_capabilities: ["renderer:webview", "view_protocol:yoao-ui-view/v2"],
            unsupported_features: ["panels[0].renderer=webview"],
            compatibility_errors: [],
            panels_added: [],
            panels_removed: [],
            panels_changed: [],
            methods_added: [],
            methods_removed: [],
            methods_changed: [],
          },
        }),
      ],
    });

    render(
      <InferenceUpdateSection
        installationId="00000000-0000-0000-0000-000000000101"
        isGpuInstance={false}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("存在不兼容声明")).toBeTruthy();
    });
    expect(screen.getByText(/renderer:webview, view_protocol:yoao-ui-view\/v2/)).toBeTruthy();
  });
});
