import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminInferenceDataChannelsApi } from "@/api/adminInferenceDataChannels";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { buildInstallation } from "./inferenceUpdateFixtures";
import { PluginInferenceRuntimeSection } from "./PluginInferenceRuntimeSection";
import { normalizeInstalledPlugins } from "./pluginMarketTypes";

describe("PluginInferenceRuntimeSection (remote data channel guards)", () => {
  beforeEach(() => {
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      gpu_arbiter_global_mode: "observe",
      gpu_arbiter_rollout_enabled: false,
      items: [],
    });
  });

  afterEach(() => {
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
            backends={[]}
            vm={null}
            gpuResources={null}
            overview={null}
            diagnostics={[]}
            loading={false}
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
});
