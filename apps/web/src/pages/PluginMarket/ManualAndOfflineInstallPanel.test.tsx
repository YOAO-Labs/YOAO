import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
import { ManualAndOfflineInstallPanel } from "./ManualAndOfflineInstallPanel";

vi.mock("@/api/adminPluginDeployments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminPluginDeployments")>();
  return {
    ...actual,
    adminPluginDeploymentsApi: {
      ...actual.adminPluginDeploymentsApi,
      getManualPlan: vi.fn(),
      downloadOfflineBundle: vi.fn(),
    },
  };
});

describe("ManualAndOfflineInstallPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads shared Docker, Compose, and uv commands and exports offline bundle", async () => {
    vi.mocked(adminPluginDeploymentsApi.getManualPlan).mockResolvedValue({
      plugin_id: "rapidocr",
      resolved_image: `ghcr.io/yoao-labs/rapidocr@sha256:${"a".repeat(64)}`,
      device: "cpu",
      target_arch: "amd64",
      host_port: 8005,
      container_port: 8000,
      docker_command: "docker run -d -p 8005:8000 ghcr.io/yoao-labs/rapidocr",
      compose_yaml: 'services:\n  yoao-manual-rapidocr:\n    ports:\n      - "8005:8000"',
      uv_command: "cd plugins/rapidocr && uv venv .venv && uv sync --frozen --no-dev",
      redistributable_weights: [],
      restricted_weights: [],
      contains_platform_secrets: false,
      next_step_hint: "启动后填写 IP:8005 即可接入",
    });
    vi.mocked(adminPluginDeploymentsApi.downloadOfflineBundle).mockResolvedValue(
      new Blob(["tar-gz-bytes"], { type: "application/gzip" }),
    );
    const onConnect = vi.fn();

    render(
      <ManualAndOfflineInstallPanel
        pluginId="rapidocr"
        imageRef="ghcr.io/yoao-labs/rapidocr:cpu"
        onOpenConnectExisting={onConnect}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /自行安装命令与离线交付包/ }));

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.getManualPlan).toHaveBeenCalledWith(
        expect.objectContaining({ plugin_id: "rapidocr", host_port: 8005 }),
      );
    });
    expect(screen.getByText(/docker run -d -p 8005:8000/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Compose 配置" }));
    expect(screen.getByText(/yoao-manual-rapidocr/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "uv 命令" }));
    expect(screen.getByText(/uv sync --frozen --no-dev/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /启动后填入地址接入/ }));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });
});
