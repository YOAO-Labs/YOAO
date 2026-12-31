import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminFormatAdaptersApi, type FormatAdapterPluginRecord } from "@/api/adminFormatAdapters";
import { adminInferenceDataChannelsApi } from "@/api/adminInferenceDataChannels";
import { adminInferencePluginsApi } from "@/api/adminInferencePlugins";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { authApi } from "@/api/auth";
import { notificationChannelsApi } from "@/api/notificationChannels";
import { notificationsApi } from "@/api/notifications";
import { pluginSettingsApi } from "@/api/pluginSettings";
import {
  pluginsApi,
  type ManageablePluginInstanceOut,
  type PublicPluginCatalogStatusItem,
} from "@/api/plugins";
import { workbenchPluginsApi } from "@/api/workbenchPlugins";
import { useAuthStore } from "@/stores/authStore";

import { PluginMarketPage } from "./PluginMarketPage";

const YOLO_BLOCKER = "在线学习（Ultralytics YOLO 训练数据集冻结）依赖此格式，不可停用";

function makeBuiltinCatalogStatuses(): PublicPluginCatalogStatusItem[] {
  return [
    {
      extension_point: "format_adapter",
      plugin_id: "coco",
      version: "1.0.0",
      display_name: "COCO",
      description: "图像、逐帧和多相机标注。",
      homepage: null,
      source_tier: "builtin",
      status: "active",
      capabilities: ["import", "export"],
      media_types: ["image", "video", "lidar"],
      required_by: [],
      can_disable: true,
      disable_blocker_reason: null,
    },
    {
      extension_point: "format_adapter",
      plugin_id: "yolo",
      version: "1.0.0",
      display_name: "Ultralytics YOLO",
      description: "图像与视频目标检测、分割。",
      homepage: null,
      source_tier: "builtin",
      status: "active",
      capabilities: ["import", "export"],
      media_types: ["image", "video"],
      required_by: ["training:ultralytics-yolo"],
      can_disable: false,
      disable_blocker_reason: YOLO_BLOCKER,
    },
  ];
}

function makeBuiltinAdminRecords(): FormatAdapterPluginRecord[] {
  return [
    {
      id: "00000000-0000-5000-8000-000000000001",
      format_id: "coco",
      display_name: "COCO",
      description: "图像、逐帧和多相机标注。",
      homepage: null,
      source_tier: "builtin",
      status: "active",
      revision: 1,
      protocol_version: "yoao-format-adapter/builtin",
      adapter_version: "1.0.0",
      manifest_version: "1",
      media_types: ["image", "video", "lidar"],
      capabilities: ["import", "export"],
      option_schema: {},
      manifest: null,
      required_by: [],
      can_disable: true,
      disable_blocker_reason: null,
      created_at: "1970-01-01T00:00:00Z",
      updated_at: "1970-01-01T00:00:00Z",
      disabled_at: null,
      retired_at: null,
    },
    {
      id: "00000000-0000-5000-8000-000000000002",
      format_id: "yolo",
      display_name: "Ultralytics YOLO",
      description: "图像与视频目标检测、分割。",
      homepage: null,
      source_tier: "builtin",
      status: "active",
      revision: 1,
      protocol_version: "yoao-format-adapter/builtin",
      adapter_version: "1.0.0",
      manifest_version: "1",
      media_types: ["image", "video"],
      capabilities: ["import", "export"],
      option_schema: {},
      manifest: null,
      required_by: ["training:ultralytics-yolo"],
      can_disable: false,
      disable_blocker_reason: YOLO_BLOCKER,
      created_at: "1970-01-01T00:00:00Z",
      updated_at: "1970-01-01T00:00:00Z",
      disabled_at: null,
      retired_at: null,
    },
  ];
}

function LocationEcho() {
  const location = useLocation();
  return <output data-testid="market-location">{`${location.pathname}${location.search}`}</output>;
}

function renderMarket(initialEntry = "/plugins") {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <LocationEcho />
          <Routes>
            <Route path="/plugins" element={<PluginMarketPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

describe("PluginMarketPage built-in format exclusion and external format retention", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();

    useAuthStore.setState({
      user: {
        id: "u-admin",
        username: "admin",
        display_name: "超级管理员",
        email: "admin@example.com",
        role: "super_admin",
        is_active: true,
        permissions: [],
      } as never,
    });

    vi.spyOn(authApi, "getPreferences").mockResolvedValue({
      ui: {
        active_theme_plugin: null,
        installed_frontend_plugins: [],
        custom_url_plugins: [],
      },
    } as never);
    vi.spyOn(authApi, "updatePreferences").mockResolvedValue({} as never);
    vi.spyOn(pluginsApi, "getCatalogStatus").mockResolvedValue(makeBuiltinCatalogStatuses());
    vi.spyOn(pluginsApi, "listCustomCatalog").mockResolvedValue([]);
    vi.spyOn(workbenchPluginsApi, "listInstallations").mockResolvedValue({ installations: [] });
    vi.spyOn(pluginsApi, "getRemoteCatalog").mockResolvedValue({
      source_repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      commit_sha: null,
      synced_at: null,
      cached: false,
      items: [],
      warnings: [],
    });
    vi.spyOn(notificationChannelsApi, "listUserChannels").mockResolvedValue([]);
    vi.spyOn(notificationsApi, "updatePreference").mockResolvedValue({ ok: true });
    vi.spyOn(pluginSettingsApi, "get").mockResolvedValue({
      version: "v1",
      readiness: {
        plugin_security_profile: "default",
        trusted_internal_networks: [],
        training_enabled: true,
        training_heartbeat_timeout_seconds: 60,
        notification_channel_verify_rate_limit_per_minute: 5,
        notification_channel_sweep_interval_seconds: 10,
      },
    });
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([]);
    vi.spyOn(adminInferencePluginsApi, "listRemovalJobs").mockResolvedValue({ items: [] });
    vi.spyOn(adminInferenceDataChannelsApi, "listChannels").mockResolvedValue({ items: [] });
    vi.spyOn(adminMlIntegrationsApi, "topology").mockResolvedValue({
      pools: [],
      router_mode: "off",
      generated_at: "2026-12-15T00:00:00Z",
    });
    vi.spyOn(adminMlIntegrationsApi, "listAll").mockResolvedValue({ items: [] });
    vi.spyOn(adminMlIntegrationsApi, "gpuResources").mockResolvedValue({
      global_desired_mode: "off",
      rollout_enabled: false,
      runtime_ready: false,
      observe_runtime_ready: false,
      enforce_runtime_ready: false,
      resources: [],
      diagnostics: [],
    });
    vi.spyOn(adminMlIntegrationsApi, "overview").mockResolvedValue({
      storage: { items: [], total_object_count: 0, total_size_bytes: 0 },
      projects: [],
      total_backends: 0,
      connected_backends: 0,
    });
    vi.spyOn(adminMlIntegrationsApi, "runtimeSnapshot").mockResolvedValue({
      pools: [],
      router_mode: "off",
      observed_at: "2026-12-15T00:00:00Z",
      partial: false,
      partial_reason: null,
      sources: [],
    });
    vi.spyOn(adminTrainerPluginsApi, "list").mockResolvedValue([]);
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue(makeBuiltinAdminRecords());
    vi.spyOn(notificationChannelsApi, "listAdmin").mockResolvedValue([]);
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: [],
      checked_at: null,
    });
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: false,
      reason: "offline",
      deployment: null,
      runner_id: null,
      allowed_image_hosts: [],
      docker_network: null,
      allowed_ports: [],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: false,
      jobs: [],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("excludes built-in formats from catalog, enabled view, count, search, and cleans legacy builtin URLs", async () => {
    renderMarket("/plugins?tier=builtin&mode=builtin&plugin=builtin.format.coco");

    await waitFor(() => {
      expect(screen.getByTestId("market-location")).toHaveTextContent("/plugins");
    });
    expect(screen.queryByRole("heading", { name: "内置格式" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "开关：COCO" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "开关：Ultralytics YOLO" }),
    ).not.toBeInTheDocument();

    const enabledRadio = screen.getByRole("radio", { name: /已启用/ });
    expect(enabledRadio).toHaveTextContent("已启用0");
    fireEvent.click(enabledRadio);
    expect(await screen.findByText("尚未启用任何插件")).toBeInTheDocument();
  });

  it("excludes built-in formats from governance table while retaining external v2 format adapters", async () => {
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue([
      ...makeBuiltinAdminRecords(),
      {
        id: "00000000-0000-5000-8000-000000000099",
        installation_id: "inst-labelme-01",
        plugin_id: "yoao.format.labelme-json",
        format_id: "labelme-json",
        display_name: "LabelMe JSON",
        description: "LabelMe stdio adapter",
        homepage: "https://example.com/labelme",
        source_tier: "official",
        status: "active",
        revision: 1,
        protocol_version: "yoao-format-adapter/stdio-v1",
        adapter_version: "3.0.0",
        manifest_version: "1",
        entrypoint: ["python3", "-m", "yoao_labelme"],
        artifact_sha256: "e".repeat(64),
        media_types: ["image"],
        capabilities: ["import", "export"],
        option_schema: {},
        group: "labelme",
        group_label: "LabelMe",
        group_description: "LabelMe JSON 格式族",
        import_spec: {
          accept: [".json"],
          options: {
            type: "object",
            additionalProperties: false,
            properties: {
              ignore_unsupported_shapes: {
                type: "boolean",
                title: "忽略不支持形状",
                default: false,
              },
            },
          },
        },
        export_spec: {
          options: {
            type: "object",
            additionalProperties: false,
            properties: {
              include_images: {
                type: "boolean",
                title: "包含原始图像",
                default: false,
              },
            },
          },
          includes_media: true,
        },
        manifest: null,
        required_by: [],
        can_disable: true,
        disable_blocker_reason: null,
        created_at: "2026-12-15T00:00:00Z",
        updated_at: "2026-12-15T00:00:00Z",
        disabled_at: null,
        retired_at: null,
      },
    ]);

    renderMarket("/plugins?tab=governance&ext=format_adapter");

    expect(await screen.findByRole("button", { name: "详情：LabelMe JSON" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "开关：COCO" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "开关：Ultralytics YOLO" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "详情：LabelMe JSON" }));
    const modal = await screen.findByRole("dialog");
    expect(within(modal).getByText("官方受限子进程")).toBeInTheDocument();
    expect(within(modal).getByText("python3 -m yoao_labelme")).toBeInTheDocument();
    expect(within(modal).getByText("inst-labelme-01")).toBeInTheDocument();
    expect(within(modal).getByText("e".repeat(64))).toBeInTheDocument();
    expect(within(modal).queryByRole("button", { name: /只读探活/ })).not.toBeInTheDocument();
    expect(within(modal).queryByRole("button", { name: /修改连接/ })).not.toBeInTheDocument();
    expect(within(modal).getByText("分组: LabelMe")).toBeInTheDocument();
    expect(within(modal).getByText(".json")).toBeInTheDocument();
    expect(within(modal).getByText(/ignore_unsupported_shapes/)).toBeInTheDocument();
    expect(within(modal).getByText(/导入:/)).toBeInTheDocument();
    expect(within(modal).getByText(/include_images/)).toBeInTheDocument();
    expect(within(modal).getByText(/导出:/)).toBeInTheDocument();
  });

  it("hides built-in formats from project_admin instances tab while allowing external adapter start", async () => {
    useAuthStore.setState({
      user: {
        id: "u-pa",
        username: "pa",
        display_name: "项目管理员",
        email: "pa@example.com",
        role: "project_admin",
        is_active: true,
        permissions: [],
      } as never,
    });

    const instances: ManageablePluginInstanceOut[] = [
      {
        extension_point: "format_adapter",
        instance_id: "coco",
        plugin_id: "coco",
        version: "1.0.0",
        display_name: "COCO",
        description: "多相机标注",
        homepage: null,
        source_tier: "builtin",
        execution_mode: "builtin",
        status: "disabled",
        revision: 2,
        capabilities: ["export"],
        can_start: false,
        start_blocker_reason: "内置格式仅限超级管理员在系统设置中恢复启用",
        requires_host_runner: false,
        runner_available: false,
        required_by: [],
        can_disable: true,
        disable_blocker_reason: null,
      },
      {
        extension_point: "format_adapter",
        instance_id: "labelme-json",
        plugin_id: "labelme-json",
        version: "2.0.0",
        display_name: "LabelMe JSON",
        description: "LabelMe 外部适配器",
        homepage: null,
        source_tier: "official",
        execution_mode: "stdio",
        status: "disabled",
        revision: 4,
        capabilities: ["import", "export"],
        can_start: true,
        start_blocker_reason: null,
        requires_host_runner: false,
        runner_available: false,
        required_by: [],
        can_disable: true,
        disable_blocker_reason: null,
      },
    ];

    vi.spyOn(pluginsApi, "listManageableInstances").mockResolvedValue(instances);
    const startSpy = vi.spyOn(pluginsApi, "startInstance").mockResolvedValue({
      extension_point: "format_adapter",
      instance_id: "labelme-json",
      status: "active",
      revision: 5,
      job_id: null,
      message: "格式适配器插件已启动。",
    });

    renderMarket("/plugins?tab=instances");

    const labelmeSwitch = await screen.findByRole("switch", { name: "开关：LabelMe JSON" });
    expect(screen.queryByRole("switch", { name: "开关：COCO" })).not.toBeInTheDocument();
    expect(labelmeSwitch).not.toBeDisabled();
    fireEvent.click(labelmeSwitch);

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith("format_adapter", "labelme-json", 4);
    });
  });

  it("renders group badge in governance detail modal even when import_spec and export_spec are null", async () => {
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue([
      ...makeBuiltinAdminRecords(),
      {
        id: "00000000-0000-5000-8000-000000000098",
        installation_id: "inst-min-01",
        format_id: "labelme-minimal",
        display_name: "LabelMe Minimal",
        description: "Minimal stdio adapter",
        homepage: null,
        source_tier: "third_party",
        status: "active",
        revision: 1,
        protocol_version: "yoao-format-adapter/stdio-v1",
        adapter_version: "3.0.0",
        manifest_version: "1",
        entrypoint: ["node", "index.mjs"],
        media_types: ["image"],
        capabilities: ["export"],
        option_schema: {},
        group: "labelme",
        group_label: "LabelMe",
        group_description: null,
        import_spec: null,
        export_spec: null,
        manifest: null,
        required_by: [],
        can_disable: true,
        disable_blocker_reason: null,
        created_at: "2026-12-15T00:00:00Z",
        updated_at: "2026-12-15T00:00:00Z",
        disabled_at: null,
        retired_at: null,
      },
    ]);

    renderMarket("/plugins?tab=governance&ext=format_adapter");

    fireEvent.click(await screen.findByRole("button", { name: "详情：LabelMe Minimal" }));
    const modal = await screen.findByRole("dialog");
    expect(within(modal).getByText("分组: LabelMe")).toBeInTheDocument();
  });
});
