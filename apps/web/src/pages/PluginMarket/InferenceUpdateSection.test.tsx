import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  type PluginDeployJobOut,
  type PluginInstallationUpdateStatusOut,
} from "@/api/adminPluginDeployments";
import { InferenceUpdateSection } from "./InferenceUpdateSection";

vi.mock("@/api/adminPluginDeployments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminPluginDeployments")>();
  return {
    ...actual,
    adminPluginDeploymentsApi: {
      ...actual.adminPluginDeploymentsApi,
      getUpdateStatuses: vi.fn(),
      checkUpstreamUpdates: vi.fn(),
      setUpdatePolicy: vi.fn(),
      applyUpdate: vi.fn(),
    },
  };
});

const SAMPLE_STATUS: PluginInstallationUpdateStatusOut = {
  installation_id: "inst-1111",
  plugin_id: "rapidocr",
  execution_mode: "container",
  policy: "notify_only",
  installed_version: "1.0.0",
  installed_digest: `sha256:${"a".repeat(64)}`,
  running_version: "1.0.0",
  running_digest: `sha256:${"a".repeat(64)}`,
  upstream_available_version: "1.1.0",
  upstream_digest: `sha256:${"b".repeat(64)}`,
  tracked_image_ref: "ghcr.io/yoao-labs/rapidocr-cpu:v1",
  update_available: true,
  change_classification: "new_version",
  compatible: true,
  requires_reconfirmation: true,
  reconfirmation_reasons: ["新增权限或能力范围：gpu_exec"],
  requires_approval: true,
  requires_reauth: false,
  can_platform_update: true,
  can_auto_execute: false,
  offline: false,
  last_checked_at: "2026-12-18T10:00:00Z",
  last_successful_check_at: "2026-12-18T10:00:00Z",
};

describe("InferenceUpdateSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("displays separate upstream, installed, and running versions and requires confirmation before update", async () => {
    vi.mocked(adminPluginDeploymentsApi.getUpdateStatuses).mockResolvedValueOnce({
      items: [SAMPLE_STATUS],
      checked_at: "2026-12-18T10:00:00Z",
    });
    const fakeJob: PluginDeployJobOut = {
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
    };
    vi.mocked(adminPluginDeploymentsApi.applyUpdate).mockResolvedValueOnce(fakeJob);

    render(<InferenceUpdateSection installationId="inst-1111" isGpuInstance />);

    await waitFor(() => {
      expect(screen.getByText(/1\.1\.0/)).toBeTruthy();
    });
    expect(screen.getByText("上游可用版本")).toBeTruthy();
    expect(screen.getByText("已安装版本")).toBeTruthy();
    expect(screen.getByText("实际运行版本")).toBeTruthy();
    expect(screen.getByText(/单卡显存无法并行容纳双份模型/)).toBeTruthy();

    const applyBtn = screen.getByRole("button", {
      name: /一键更新/,
    }) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /确认权限或来源范围变更/ }));
    expect(applyBtn.disabled).toBe(false);

    fireEvent.click(applyBtn);
    await waitFor(() => {
      expect(adminPluginDeploymentsApi.applyUpdate).toHaveBeenCalledWith(
        "inst-1111",
        expect.objectContaining({
          cutover_strategy: "drain_and_replace",
          confirm_permission_expansion: true,
        }),
      );
    });
  });
});
