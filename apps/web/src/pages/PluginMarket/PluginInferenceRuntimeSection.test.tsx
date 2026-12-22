import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminInferenceDataChannelsApi } from "@/api/adminInferenceDataChannels";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { buildInstallation } from "./inferenceUpdateFixtures";
import { PluginInferenceRuntimeSection } from "./PluginInferenceRuntimeSection";
import { normalizeInstalledPlugins } from "./pluginMarketTypes";

describe("PluginInferenceRuntimeSection (PR-01 data channel + PR-03 failure isolation & Model Market links)", () => {
  beforeEach(() => {
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      gpu_arbiter_global_mode: "observe",
      gpu_arbiter_rollout_enabled: false,
      items: [],
    });
    vi.spyOn(adminMlIntegrationsApi, "topology").mockResolvedValue({
      pools: [],
      router_mode: "off",
      generated_at: "2026-12-22T00:00:00Z",
    });
    vi.spyOn(adminMlIntegrationsApi, "listAll").mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("mounts single-instance channel only for super_admin on non-retired registered instances", async () => {
    const getSpy = vi.spyOn(adminInferenceDataChannelsApi, "getChannel").mockResolvedValue({
      registry_id: "registry-A",
      name: "remote-a",
      endpoint_url: "http://10.0.0.10:8001",
      is_remote: true,
      has_ssh_target: false,
      installation_id: "A",
      connection_state: "return_unreachable",
      channel_epoch: 1,
      active_input_grants: 0,
      reachability: {
        platform_to_model_ok: true,
        platform_to_model_detail: "HTTP 200",
        model_to_input_ok: false,
        model_to_input_mode: "blocked",
        model_to_input_detail: "未配置",
      },
    });
    const listSpy = vi.spyOn(adminInferenceDataChannelsApi, "listChannels");

    const active = buildInstallation("A", 1, "active");
    const retired = buildInstallation("R", 1, "retired");
    const unregistered = buildInstallation("U", 1, "active");
    unregistered.registry_id = "";

    const entries = normalizeInstalledPlugins({
      inference: [active, retired, unregistered],
      trainers: [],
      channels: [],
      formats: [],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderSection = (isSuperAdmin: boolean) => (
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <PluginInferenceRuntimeSection
            pluginName="RapidOCR"
            entries={entries}
            isSuperAdmin={isSuperAdmin}
            onRefresh={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );

    const { rerender } = render(renderSection(false));
    expect(screen.queryAllByRole("region", { name: "远端推理数据通道" })).toHaveLength(0);

    rerender(renderSection(true));
    const regions = screen.getAllByRole("region", { name: "远端推理数据通道" });
    expect(regions).toHaveLength(1);
    expect(getSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "查看通道状态" }));
    await waitFor(() => {
      expect(getSpy).toHaveBeenCalledWith("registry-A", expect.any(AbortSignal));
    });
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("isolates topology failures so readiness, health probe, data channel, and Model Market links still render", async () => {
    vi.spyOn(adminMlIntegrationsApi, "topology").mockRejectedValue(
      new Error("gpu_arbiter_unavailable"),
    );
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      gpu_arbiter_global_mode: "observe",
      gpu_arbiter_rollout_enabled: false,
      items: [
        {
          registry_id: "registry-A",
          name: "yolo-gpu-0",
          plugin_id: "yolo",
          gpu_resource_id: "gpu-node-1",
          ready: true,
          summary: "已就绪",
          can_reset_gpu_ledger: false,
          checks: [],
        },
      ],
    });
    const healthSpy = vi.spyOn(adminMlIntegrationsApi, "registryHealth").mockResolvedValue({
      status: "ok",
      backend_id: "registry-A",
      backend_name: "yolo-gpu-0",
    });

    const active = buildInstallation("A", 1, "active");
    const entries = normalizeInstalledPlugins({
      inference: [active],
      trainers: [],
      channels: [],
      formats: [],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <PluginInferenceRuntimeSection
            pluginName="YOLO"
            entries={entries}
            isSuperAdmin
            onRefresh={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("yolo-gpu-0")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /流量与卸载/ })).toHaveAttribute(
      "href",
      "/model-market?tab=registry&registry_view=instances&instance_id=registry-A",
    );
    expect(screen.getByRole("link", { name: /服务池管理/ })).toHaveAttribute(
      "href",
      "/model-market?tab=registry",
    );
    expect(screen.getByRole("link", { name: /GPU 仲裁/ })).toHaveAttribute(
      "href",
      "/model-market?tab=registry&registry_view=gpu&gpu_id=gpu-node-1",
    );
    expect(screen.getByRole("link", { name: /项目绑定/ })).toHaveAttribute(
      "href",
      "/model-market?tab=registry&registry_view=projects",
    );
    expect(screen.getByRole("region", { name: "远端推理数据通道" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /健康检查/ }));
    await waitFor(() => expect(healthSpy).toHaveBeenCalledWith("registry-A"));
  });

  it("deep-links to pool_id and binding_pool when topology returns a matching service pool", async () => {
    vi.spyOn(adminMlIntegrationsApi, "topology").mockResolvedValue({
      router_mode: "enforce",
      generated_at: "2026-12-22T00:00:00Z",
      pools: [
        {
          id: "pool-yolo-1",
          name: "检测主服务池",
          members: [
            {
              registry_id: "registry-A",
              name: "yolo-gpu-0",
              gpu_resource_id: "gpu-node-1",
            },
          ],
        },
      ],
    } as never);

    const active = buildInstallation("A", 1, "active");
    const entries = normalizeInstalledPlugins({
      inference: [active],
      trainers: [],
      channels: [],
      formats: [],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <PluginInferenceRuntimeSection
            pluginName="YOLO"
            entries={entries}
            isSuperAdmin
            onRefresh={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const poolLink = await screen.findByRole("link", { name: /服务池：检测主服务池/ });
    expect(poolLink).toHaveAttribute("href", "/model-market?tab=registry&pool_id=pool-yolo-1");
    expect(screen.getByRole("link", { name: /项目绑定/ })).toHaveAttribute(
      "href",
      "/model-market?tab=registry&registry_view=projects&binding_pool=pool-yolo-1",
    );
  });
});
