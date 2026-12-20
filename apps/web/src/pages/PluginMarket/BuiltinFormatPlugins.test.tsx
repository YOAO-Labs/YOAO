import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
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
import { useAuthStore } from "@/stores/authStore";

import { PluginMarketPage } from "./PluginMarketPage";

const YOLO_BLOCKER = "在线学习（Ultralytics YOLO 训练数据集冻结）依赖此格式，不可停用";

function makeBuiltinCatalogStatuses(): PublicPluginCatalogStatusItem[] {
  return [
    {
      extension_point: "format_adapter",
      plugin_id: "voc",
      version: "1.0.0",
      display_name: "Pascal VOC",
      description: "Pascal VOC XML 检测标注同步下载包。",
      homepage: null,
      source_tier: "builtin",
      status: "active",
      capabilities: ["export"],
      media_types: ["image"],
      required_by: [],
      can_disable: true,
      disable_blocker_reason: null,
    },
    {
      extension_point: "format_adapter",
      plugin_id: "yolo-det",
      version: "1.0.0",
      display_name: "YOLO 检测",
      description: "导出矩形框，用于 YOLOv8 检测。",
      homepage: null,
      source_tier: "builtin",
      status: "active",
      capabilities: ["export"],
      media_types: ["image"],
      required_by: ["training:ultralytics-yolo"],
      can_disable: false,
      disable_blocker_reason: YOLO_BLOCKER,
    },
    {
      extension_point: "format_adapter",
      plugin_id: "yolo-seg",
      version: "2.0.0",
      display_name: "YOLO 分割",
      description: "将多边形和 Mask 导出为归一化多边形。",
      homepage: null,
      source_tier: "builtin",
      status: "active",
      capabilities: ["import", "export"],
      media_types: ["image"],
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
      format_id: "voc",
      display_name: "Pascal VOC",
      description: "Pascal VOC XML 检测标注同步下载包。",
      homepage: null,
      source_tier: "builtin",
      mode: "builtin",
      status: "active",
      revision: 1,
      endpoint_url: "",
      protocol_version: "yoao-format-adapter/builtin",
      adapter_version: "1.0.0",
      manifest_version: "1",
      media_types: ["image"],
      capabilities: ["export"],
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
      format_id: "yolo-det",
      display_name: "YOLO 检测",
      description: "导出矩形框，用于 YOLOv8 检测。",
      homepage: null,
      source_tier: "builtin",
      mode: "builtin",
      status: "active",
      revision: 1,
      endpoint_url: "",
      protocol_version: "yoao-format-adapter/builtin",
      adapter_version: "1.0.0",
      manifest_version: "1",
      media_types: ["image"],
      capabilities: ["export"],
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
    {
      id: "00000000-0000-5000-8000-000000000003",
      format_id: "yolo-seg",
      display_name: "YOLO 分割",
      description: "将多边形和 Mask 导出为归一化多边形。",
      homepage: null,
      source_tier: "builtin",
      mode: "builtin",
      status: "active",
      revision: 1,
      endpoint_url: "",
      protocol_version: "yoao-format-adapter/builtin",
      adapter_version: "2.0.0",
      manifest_version: "1",
      media_types: ["image"],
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
          <Routes>
            <Route path="/plugins" element={<PluginMarketPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

describe("PluginMarketPage built-in formats", () => {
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
      allowlists: [],
      readiness: {
        format_adapter_encryption_key_configured: true,
        notification_channel_encryption_key_configured: true,
        training_enabled: true,
        training_heartbeat_timeout_seconds: 60,
        notification_channel_verify_rate_limit_per_minute: 5,
        notification_channel_sweep_interval_seconds: 10,
      },
    });
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([]);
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

  it("renders built-in formats dynamically under 内置格式 and supports tier/category filters", async () => {
    renderMarket("/plugins?tier=builtin&cat=format_adapter");

    const heading = await screen.findByRole("heading", { name: "内置格式" });
    expect(heading).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "官方插件" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "第三方插件" })).not.toBeInTheDocument();

    const section = heading.closest("section") as HTMLElement;
    expect(within(section).getByText("Pascal VOC")).toBeInTheDocument();
    expect(within(section).getByText("YOLO 检测")).toBeInTheDocument();
    expect(within(section).getByText("YOLO 分割")).toBeInTheDocument();
    expect(within(section).queryByRole("button", { name: /部署与启动/ })).not.toBeInTheDocument();
  });

  it("allows super_admin to disable Pascal VOC with confirmation and invalidates format queries", async () => {
    const disableSpy = vi.spyOn(adminFormatAdaptersApi, "disable").mockResolvedValue({
      ...makeBuiltinAdminRecords()[0],
      status: "disabled",
      revision: 2,
      disabled_at: "2026-12-15T00:00:00Z",
    });

    const { qc } = renderMarket("/plugins?tier=builtin");
    qc.setQueryData(["projects", "p1", "formats", "export"], ["voc"]);
    qc.setQueryData(["projects", "p1", "tasks"], ["t1"]);

    const vocSwitch = await screen.findByRole("switch", { name: "开关：Pascal VOC" });
    await waitFor(() => expect(vocSwitch).not.toBeDisabled());
    expect(vocSwitch).toHaveAttribute("aria-checked", "true");

    fireEvent.click(vocSwitch);

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/确认停用「Pascal VOC」/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/从项目导入向导、预测导入与导出格式列表中隐藏/),
    ).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "停用插件" }));

    await waitFor(() => {
      expect(disableSpy).toHaveBeenCalledWith("voc", 1);
    });
    await waitFor(() => {
      expect(qc.getQueryState(["projects", "p1", "formats", "export"])?.isInvalidated).toBe(true);
    });
    expect(qc.getQueryState(["projects", "p1", "tasks"])?.isInvalidated).toBe(false);
  });

  it("locks YOLO 检测 and YOLO 分割 switches with visible blocker reason in card, detail view, and governance table", async () => {
    const disableSpy = vi.spyOn(adminFormatAdaptersApi, "disable");

    renderMarket("/plugins?tier=builtin");

    for (const label of ["YOLO 检测", "YOLO 分割"]) {
      const sw = await screen.findByRole("switch", { name: `开关：${label}` });
      expect(sw).toBeDisabled();
      expect(sw).toHaveAttribute("aria-checked", "true");
      expect(sw).toHaveAttribute("title", YOLO_BLOCKER);
      expect(screen.getByRole("button", { name: `不可停用原因：${label}` })).toBeInTheDocument();
      fireEvent.click(sw);
    }
    expect(disableSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "YOLO 检测" }));

    expect(await screen.findByText(YOLO_BLOCKER)).toBeInTheDocument();
    expect(screen.getAllByText("training:ultralytics-yolo").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("button", { name: /部署与启动/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /清单与文件检测/ }));
    expect(await screen.findByText("平台内置免审批")).toBeInTheDocument();
    expect(screen.queryByText("纯数据免审批")).not.toBeInTheDocument();
    expect(screen.getByText(/符合 yoao-format-adapter\/builtin/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /启停与状态/ }));
    expect(screen.queryByRole("button", { name: /接入格式适配器端点/ })).not.toBeInTheDocument();
    const detailInstanceSwitch = await screen.findByRole("switch", { name: "实例开关：YOLO 检测" });
    expect(detailInstanceSwitch).toBeDisabled();
    expect(detailInstanceSwitch).toHaveAttribute("title", YOLO_BLOCKER);
  });

  it("shows builtin-specific sync copy when builtin format entries are not yet loaded", async () => {
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue([]);

    renderMarket("/plugins?tier=builtin");

    fireEvent.click(await screen.findByRole("button", { name: "Pascal VOC" }));
    fireEvent.click(await screen.findByRole("tab", { name: /启停与状态/ }));

    expect(
      await screen.findByText("正在同步平台内置格式状态，请稍后刷新查看。"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/容器部署或端点接入/)).not.toBeInTheDocument();
  });

  it("renders built-in format governance rows without probe or retire actions", async () => {
    renderMarket("/plugins?tab=governance&ext=format_adapter");

    const yoloSwitch = await screen.findByRole("switch", { name: "开关：YOLO 检测" });
    expect(yoloSwitch).toBeDisabled();
    expect(yoloSwitch).toHaveAttribute("title", YOLO_BLOCKER);
    expect(screen.getAllByText(YOLO_BLOCKER).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("button", { name: "更多操作：Pascal VOC" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "更多操作：YOLO 检测" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "详情：YOLO 检测" }));
    const modal = await screen.findByRole("dialog");
    expect(within(modal).getByText("进程内内置")).toBeInTheDocument();
    expect(within(modal).getByText(YOLO_BLOCKER)).toBeInTheDocument();
    expect(within(modal).queryByText("只读实时探活")).not.toBeInTheDocument();
    expect(within(modal).queryByRole("button", { name: /只读探活/ })).not.toBeInTheDocument();
  });

  it("lets project_admin re-enable a disabled built-in format from the instances tab", async () => {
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
        instance_id: "voc",
        plugin_id: "voc",
        version: "1.0.0",
        display_name: "Pascal VOC",
        description: "Pascal VOC XML",
        homepage: null,
        source_tier: "builtin",
        execution_mode: "builtin",
        status: "disabled",
        revision: 2,
        capabilities: ["export"],
        can_start: true,
        start_blocker_reason: null,
        requires_host_runner: false,
        runner_available: false,
        required_by: [],
        can_disable: true,
        disable_blocker_reason: null,
      },
      {
        extension_point: "format_adapter",
        instance_id: "yolo-det",
        plugin_id: "yolo-det",
        version: "1.0.0",
        display_name: "YOLO 检测",
        description: "YOLO 检测导出",
        homepage: null,
        source_tier: "builtin",
        execution_mode: "builtin",
        status: "active",
        revision: 1,
        capabilities: ["export"],
        can_start: false,
        start_blocker_reason: null,
        requires_host_runner: false,
        runner_available: false,
        required_by: ["training:ultralytics-yolo"],
        can_disable: false,
        disable_blocker_reason: YOLO_BLOCKER,
      },
    ];

    vi.spyOn(pluginsApi, "listManageableInstances").mockResolvedValue(instances);
    const startSpy = vi.spyOn(pluginsApi, "startInstance").mockResolvedValue({
      extension_point: "format_adapter",
      instance_id: "voc",
      status: "active",
      revision: 3,
      job_id: null,
      message: "内置格式已重新启用。",
    });

    renderMarket("/plugins?tab=instances");

    const yoloSwitch = await screen.findByRole("switch", { name: "开关：YOLO 检测" });
    expect(yoloSwitch).toBeDisabled();
    expect(yoloSwitch).toHaveAttribute("title", YOLO_BLOCKER);
    expect(screen.getByText(YOLO_BLOCKER)).toBeInTheDocument();

    const vocSwitch = screen.getByRole("switch", { name: "开关：Pascal VOC" });
    expect(vocSwitch).not.toBeDisabled();
    expect(vocSwitch).toHaveAttribute("aria-checked", "false");

    fireEvent.click(vocSwitch);

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith("format_adapter", "voc", 2);
    });
  });

  it("renders directional import/export badges for a v2 format adapter in governance detail modal", async () => {
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue([
      ...makeBuiltinAdminRecords(),
      {
        id: "00000000-0000-5000-8000-000000000099",
        format_id: "labelme-json",
        display_name: "LabelMe JSON",
        description: "LabelMe v2 adapter",
        homepage: "https://example.com/labelme",
        source_tier: "official",
        mode: "direct",
        status: "active",
        revision: 1,
        endpoint_url: "http://labelme.test",
        protocol_version: "yoao-format-adapter/v2",
        adapter_version: "2.0.0",
        manifest_version: "1",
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

    fireEvent.click(await screen.findByRole("button", { name: "详情：LabelMe JSON" }));
    const modal = await screen.findByRole("dialog");
    expect(within(modal).getByText("分组: LabelMe")).toBeInTheDocument();
    expect(within(modal).getByText(".json")).toBeInTheDocument();
    expect(within(modal).getByText(/ignore_unsupported_shapes/)).toBeInTheDocument();
    expect(within(modal).getByText(/导入:/)).toBeInTheDocument();
    expect(within(modal).getByText(/include_images/)).toBeInTheDocument();
    expect(within(modal).getByText(/导出:/)).toBeInTheDocument();
  });

  it("renders group badge in governance detail modal even when import_spec and export_spec are null", async () => {
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue([
      ...makeBuiltinAdminRecords(),
      {
        id: "00000000-0000-5000-8000-000000000098",
        format_id: "labelme-minimal",
        display_name: "LabelMe Minimal",
        description: "Minimal v2 adapter",
        homepage: null,
        source_tier: "third_party",
        mode: "direct",
        status: "active",
        revision: 1,
        endpoint_url: "http://labelme-min.test",
        protocol_version: "yoao-format-adapter/v2",
        adapter_version: "2.0.0",
        manifest_version: "1",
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
