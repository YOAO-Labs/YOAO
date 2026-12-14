import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginMarketPage } from "./PluginMarketPage";
import { ActiveThemePluginHost } from "./ActiveThemePluginHost";
import { canonicalJsonSha256 } from "./pluginCanonicalHash";
import { authApi } from "@/api/auth";
import { pluginsApi } from "@/api/plugins";
import { notificationChannelsApi } from "@/api/notificationChannels";
import { adminInferencePluginsApi } from "@/api/adminInferencePlugins";
import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { adminFormatAdaptersApi } from "@/api/adminFormatAdapters";
import { useAuthStore } from "@/stores/authStore";

function renderMarket(initialEntry = "/plugins") {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <ActiveThemePluginHost />
        <Routes>
          <Route path="/plugins" element={<PluginMarketPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PluginMarketPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    document.getElementById("yoao-active-theme-plugin")?.remove();
    useAuthStore.setState({
      user: {
        id: "u-annotator",
        username: "annotator",
        display_name: "标注员甲",
        email: "annotator@example.com",
        role: "annotator",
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
    vi.spyOn(pluginsApi, "getCatalogStatus").mockResolvedValue([]);
    vi.spyOn(notificationChannelsApi, "listUserChannels").mockResolvedValue([]);
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([]);
    vi.spyOn(adminTrainerPluginsApi, "list").mockResolvedValue([]);
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue([]);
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
    document.getElementById("yoao-active-theme-plugin")?.remove();
  });

  it("renders official catalog for annotator and opens README detail view on card click", async () => {
    renderMarket("/plugins");

    const card = await screen.findByText("Gruvbox");
    expect(card).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /平台实例治理/ })).toBeNull();

    fireEvent.click(card);

    await waitFor(() => {
      expect(screen.getByText("README 文档")).toBeTruthy();
    });
    expect(screen.getByText(/yoao\.theme\.gruvbox/)).toBeTruthy();
  });

  it("persists personal theme selection via authApi.updatePreferences and injects dual-mode theme CSS", async () => {
    renderMarket("/plugins");

    const themeSwitch = await screen.findByRole("switch", { name: "开关：GitHub" });
    fireEvent.click(themeSwitch);

    await waitFor(
      () => {
        expect(authApi.updatePreferences).toHaveBeenCalledWith(
          expect.objectContaining({
            ui: expect.objectContaining({
              active_theme_plugin: "yoao.theme.github",
            }),
          }),
        );
      },
      { timeout: 500 },
    );
    const styleEl = document.getElementById("yoao-active-theme-plugin");
    expect(styleEl).not.toBeNull();
    expect(styleEl?.textContent).toContain('[data-theme="light"]');
    expect(styleEl?.textContent).toContain('[data-theme="dark"]');
  });

  it("inspects third-party URL via pluginsApi.inspectUrl", async () => {
    vi.spyOn(pluginsApi, "inspectUrl").mockResolvedValue({
      ok: true,
      source_url: "https://example.com/my-theme",
      normalized_source: "https://example.com/my-theme/manifest.json",
      files: [
        {
          path: "manifest.json",
          role_label: "插件清单",
          required: true,
          status: "valid",
          detail: "yoao-extension-manifest/v1",
        },
        {
          path: "README.zh-CN.md",
          role_label: "中文文档",
          required: false,
          status: "valid",
          detail: "中文文档",
        },
      ],
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        plugin_id: "acme.theme.forest",
        display_name: "森林护眼主题",
        version: "1.0.0",
        extension_point: "theme",
        protocol_version: "yoao-theme/v1",
        capabilities: ["ui.theme.tokens"],
        publisher: "Acme",
        license: "MIT",
        description: "森林护眼暗色主题",
      },
      readme_markdown: "# 森林护眼主题\n\n安全声明式主题。",
      theme_tokens: {
        dark: {
          "--sc-surface": "#101815",
          "--sc-surface-1": "#15211d",
          "--sc-surface-2": "#1c2b26",
          "--sc-surface-3": "#243630",
          "--sc-bg": "#0b110f",
          "--sc-primary": "#34d399",
          "--sc-border": "#2a3e37",
        },
      },
    });

    renderMarket("/plugins");

    const openAddBtn = await screen.findByRole("button", { name: /添加插件到目录/ });
    fireEvent.click(openAddBtn);

    const urlInput = await screen.findByLabelText(/Git 仓库地址、子路径或 manifest\.json 清单链接/);
    fireEvent.change(urlInput, { target: { value: "https://example.com/my-theme" } });

    const inspectBtn = screen.getByRole("button", { name: /检测仓库清单/ });
    fireEvent.click(inspectBtn);

    await waitFor(() => {
      expect(pluginsApi.inspectUrl).toHaveBeenCalledWith("https://example.com/my-theme");
    });

    expect(await screen.findByText("森林护眼主题")).toBeTruthy();
  });

  it("shows super_admin governance tab and degrades gracefully when one domain fails", async () => {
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

    vi.spyOn(adminTrainerPluginsApi, "list").mockRejectedValue(new Error("trainer service down"));

    renderMarket("/plugins?tab=governance");

    expect(await screen.findByRole("tab", { name: /平台实例治理/ })).toBeTruthy();
    expect(await screen.findByText(/trainer service down/)).toBeTruthy();
  });

  it("matches Python canonical_json_digest byte-for-byte for Unicode, null, and nested keys", async () => {
    const digest = await canonicalJsonSha256({
      z: 1,
      a: null,
      中文: "测试",
      nested: { b: -0, a: true },
      passed: true,
    });
    expect(digest).toBe("0af0c23da388d26045cf8d2bba8aecccde6c247f96d365a2269984d201e9a32e");
  });

  it("registers direct inference with advanced compatibility auth without double-activating", async () => {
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
    const regSpy = vi.spyOn(adminInferencePluginsApi, "registerDirect").mockResolvedValue({
      registry_id: "reg-1",
      installation: {
        installation_id: "inst-1",
        revision: 1,
        status: "active",
        execution_mode: "direct",
        manifest: {
          plugin_id: "acme.direct",
          version: "1.0.0",
          publisher: "Acme",
          license: "MIT",
          capabilities: ["inference", "detection", "managed_models", "managed_evaluation"],
          models: [],
          pools: {},
          resource: { device: "cpu", memory_mb: 1024, gpu_memory_mb: 0 },
        },
        resource: {},
      },
    } as never);
    const activateSpy = vi.spyOn(adminInferencePluginsApi, "activateDirect");

    renderMarket("/plugins?tab=governance&register=inference");

    fireEvent.change(await screen.findByLabelText("注册名称"), {
      target: { value: "remote-libreyolo" },
    });
    expect(screen.queryByText("扩展点类型")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("服务基础地址"), {
      target: { value: "https://infer.example.com" },
    });
    fireEvent.change(screen.getByLabelText(/共享访问令牌/), {
      target: { value: "a".repeat(36) },
    });

    fireEvent.click(screen.getByRole("button", { name: /更多元数据与高级授权/ }));
    fireEvent.click(screen.getByRole("button", { name: /添加受控模型兼容项/ }));
    fireEvent.change(screen.getByLabelText("框架 #1"), { target: { value: "libreyolo" } });
    fireEvent.click(screen.getByLabelText(/批准受控评估/));

    fireEvent.click(screen.getByRole("button", { name: "探活并注册激活" }));

    await waitFor(() => {
      expect(regSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "remote-libreyolo",
          url: "https://infer.example.com",
          approved_managed_model_compatibility: [
            { framework: "libreyolo", format: null, runtime_device: "cpu" },
          ],
          approved_managed_evaluation: true,
        }),
      );
    });
    expect(activateSpy).not.toHaveBeenCalled();
  });

  it("registers trainer structurally and qualifies with full report + computed SHA-256", async () => {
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
    const artifact = `ghcr.io/yoao-labs/trainer-libreyolo@sha256:${"a".repeat(64)}`;
    const capsDigest = "b".repeat(64);
    const regTrainerSpy = vi
      .spyOn(adminTrainerPluginsApi, "register")
      .mockResolvedValue({} as never);
    const qualifySpy = vi.spyOn(adminTrainerPluginsApi, "qualify").mockResolvedValue({} as never);
    vi.spyOn(adminTrainerPluginsApi, "list").mockResolvedValue([
      {
        id: "tr-1",
        plugin_id: "yoao.trainer.libreyolo",
        version: "1.0.0",
        extension_point: "trainer",
        framework_id: "libreyolo",
        display_name: "LibreYOLO 训练器",
        description: "MIT",
        homepage: null,
        publisher: "YOAO Official",
        license: "MIT",
        source_tier: "official",
        execution_mode: "container",
        status: "registered",
        revision: 1,
        protocol_version: "yoao-trainer/v1",
        artifact,
        entrypoint: ["python3", "-m", "libreyolo_trainer"],
        resource: { memory_mb: 8192, cpus: 4 },
        capabilities: ["train"],
        manifest: {},
        capabilities_snapshot: {
          supported_tasks: ["detect"],
          architectures: [{ id: "libreyolo9t" }],
        },
        capabilities_digest: capsDigest,
        qualification_report_sha256: null,
        qualification_report: null,
        qualified_at: null,
        enabled_at: null,
        disabled_at: null,
        retired_at: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
    ]);

    renderMarket("/plugins?tab=governance&register=trainer");

    fireEvent.change(await screen.findByLabelText("不可变 OCI 镜像摘要"), {
      target: { value: artifact },
    });
    expect(screen.queryByText("扩展点类型")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/训练器主清单/), {
      target: {
        value: JSON.stringify({
          manifest_schema: "yoao-extension-manifest/v1",
          extension_point: "trainer",
          protocol_version: "yoao-trainer/v1",
          plugin_id: "yoao.trainer.libreyolo",
          display_name: "LibreYOLO 训练器",
          version: "1.0.0",
        }),
      },
    });
    fireEvent.change(screen.getByLabelText(/能力快照/), {
      target: {
        value: JSON.stringify({
          protocol_version: "yoao-trainer/v1",
          framework_id: "libreyolo",
        }),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "登记训练器清单" }));

    await waitFor(() => {
      expect(regTrainerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          execution_mode: "container",
          artifact,
          source_tier: "third_party",
          manifest: expect.objectContaining({ plugin_id: "yoao.trainer.libreyolo" }),
          capabilities_snapshot: expect.objectContaining({ framework_id: "libreyolo" }),
        }),
      );
    });

    fireEvent.click(await screen.findByRole("button", { name: "核验资格：LibreYOLO 训练器" }));
    const report = {
      passed: true,
      plugin_id: "yoao.trainer.libreyolo",
      version: "1.0.0",
      execution_mode: "container",
      capabilities_digest: capsDigest,
      artifact,
    };
    const expectedSha = await canonicalJsonSha256(report);
    fireEvent.change(await screen.findByLabelText(/隔离冒烟资格核验报告/), {
      target: { value: JSON.stringify(report) },
    });
    fireEvent.click(screen.getByRole("button", { name: /提交资格核验报告并晋升/ }));

    await waitFor(() => {
      expect(qualifySpy).toHaveBeenCalledWith("yoao.trainer.libreyolo", {
        expected_revision: 1,
        qualification_report_sha256: expectedSha,
        qualification_report: report,
      });
    });
  });

  it("supports notification channel token rotation and endpoint editing via PATCH", async () => {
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
    const updateSpy = vi
      .spyOn(notificationChannelsApi, "updateAdmin")
      .mockResolvedValue({} as never);
    vi.spyOn(notificationChannelsApi, "listAdmin").mockResolvedValue([
      {
        id: "ch-1",
        channel_id: "feishu_dm",
        display_name: "飞书私信",
        description: null,
        homepage: null,
        source_tier: "official",
        mode: "direct",
        status: "active",
        revision: 3,
        endpoint_url: "https://notify.example.com",
        auth_token_sha256: "c".repeat(64),
        protocol_version: "yoao-notification-channel/v1",
        capabilities: ["deliver", "verify_address"],
        address_schema: {},
        manifest: null,
        rate_limit_per_minute: 60,
        consecutive_auth_errors: 2,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
        disabled_at: null,
        retired_at: null,
      },
    ]);

    renderMarket("/plugins?tab=governance&detail=notification_channel:feishu_dm");

    const tokenInput = await screen.findByLabelText(/轮换共享访问令牌/);
    fireEvent.change(tokenInput, { target: { value: "t".repeat(40) } });
    fireEvent.click(screen.getByRole("button", { name: "保存渠道配置" }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith("feishu_dm", {
        expected_revision: 3,
        auth_token: "t".repeat(40),
      });
    });
  });

  it("prefills registration modal from URL inspection result", async () => {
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
    vi.spyOn(pluginsApi, "inspectUrl").mockResolvedValue({
      ok: true,
      source_url: "https://github.com/acme/labelme",
      normalized_source: "github:acme/labelme@main",
      needs_approval: true,
      grants: [],
      files: [],
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        plugin_id: "acme.labelme",
        display_name: "Acme LabelMe",
        version: "1.2.0",
        extension_point: "format_adapter",
        protocol_version: "yoao-format-adapter/v1",
        capabilities: ["import", "export"],
        publisher: "Acme",
        license: "MIT",
        description: "LabelMe adapter",
        homepage: "https://github.com/acme/labelme",
      },
      raw_manifest_json: '{"manifest_schema":"yoao-extension-manifest/v1"}',
    });

    renderMarket("/plugins");
    expect(screen.queryByRole("button", { name: /注册平台插件/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /部署容器插件/ })).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /添加插件到目录/ }));
    fireEvent.change(await screen.findByLabelText(/Git 仓库地址/), {
      target: { value: "https://github.com/acme/labelme" },
    });
    fireEvent.click(screen.getByRole("button", { name: /检测仓库清单/ }));
    fireEvent.click(await screen.findByRole("button", { name: /添加到插件目录/ }));

    fireEvent.click(await screen.findByRole("button", { name: /接入格式适配器端点/ }));
    const nameInput = (await screen.findByLabelText("显示名称")) as HTMLInputElement;
    expect(nameInput.value).toBe("Acme LabelMe");
    expect(screen.queryByText("扩展点类型")).not.toBeInTheDocument();
  });

  it("shows deployed instances tab for project_admin and starts vetted plugins without governance actions", async () => {
    useAuthStore.setState({
      user: {
        id: "u-pm",
        username: "pm",
        display_name: "项目管理员",
        email: "pm@example.com",
        role: "project_admin",
        is_active: true,
        permissions: [],
      } as never,
    });
    vi.spyOn(pluginsApi, "listManageableInstances").mockResolvedValue([
      {
        extension_point: "trainer",
        instance_id: "yoao.trainer.libreyolo",
        plugin_id: "yoao.trainer.libreyolo",
        version: "1.0.0",
        display_name: "LibreYOLO 训练器",
        description: null,
        homepage: null,
        source_tier: "official",
        execution_mode: "container",
        status: "qualified",
        revision: 2,
        capabilities: ["train"],
        can_start: true,
        start_blocker_reason: null,
        requires_host_runner: false,
        runner_available: false,
      },
      {
        extension_point: "trainer",
        instance_id: "thirdparty.trainer.draft",
        plugin_id: "thirdparty.trainer.draft",
        version: "0.1.0",
        display_name: "未核验训练器",
        description: null,
        homepage: null,
        source_tier: "third_party",
        execution_mode: "container",
        status: "registered",
        revision: 1,
        capabilities: ["train"],
        can_start: false,
        start_blocker_reason: "等待超级管理员完成断网冒烟资格核验（qualify）",
        requires_host_runner: false,
        runner_available: false,
      },
    ]);
    const startSpy = vi.spyOn(pluginsApi, "startInstance").mockResolvedValue({
      extension_point: "trainer",
      instance_id: "yoao.trainer.libreyolo",
      status: "enabled",
      revision: 3,
      job_id: null,
      message: "训练器插件已启动。",
    });

    renderMarket("/plugins?tab=instances");

    expect(await screen.findByRole("tab", { name: /已部署实例/ })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /平台实例治理/ })).not.toBeInTheDocument();
    expect(await screen.findByText(/等待超级管理员完成断网冒烟资格核验/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "开关：LibreYOLO 训练器" }));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith("trainer", "yoao.trainer.libreyolo", 2);
    });
  });

  it("hides deployed instances tab from employee role", async () => {
    renderMarket("/plugins?tab=instances");
    expect(await screen.findByRole("tab", { name: /插件目录/ })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /已部署实例/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /平台实例治理/ })).not.toBeInTheDocument();
  });

  it("allows super_admin to submit container plugin deployment and poll job progress", async () => {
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
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: true,
      reason: null,
      deployment: "local-host",
      runner_id: "runner-42",
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18100, 18101],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: false,
      jobs: [],
    });
    const submitSpy = vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockResolvedValue({
      id: "job-123",
      action: "deploy_inference_container",
      status: "queued",
      phase: "queued",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:00Z",
      deployment: "local-host",
      events: [],
      error: null,
      result: null,
      requires_inspection: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue({
      id: "job-123",
      action: "deploy_inference_container",
      status: "succeeded",
      phase: "complete",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:05Z",
      deployment: "local-host",
      events: [
        {
          at: "2026-12-14T10:00:05Z",
          message: "部署任务执行完成。",
          kind: "success",
        },
      ],
      error: null,
      result: { installation_id: "inst-new", status: "active", revision: 2 },
      requires_inspection: false,
    });

    const digestImage = `ghcr.io/yoao-labs/libreyolo@sha256:${"a".repeat(64)}`;
    renderMarket("/plugins?plugin=libreyolo&pTab=setup");

    fireEvent.click(await screen.findByRole("button", { name: /宿主机容器部署/ }));
    expect(await screen.findByText("部署器在线")).toBeInTheDocument();
    expect(screen.queryByLabelText("选择要部署的容器插件类型")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("实例名称"), { target: { value: "libreyolo-cpu" } });
    fireEvent.change(screen.getByLabelText(/不可变 OCI 镜像摘要/), {
      target: { value: digestImage },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交推理容器部署" }));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_container",
          expected_deployment: "local-host",
          expected_runner_id: "runner-42",
          deploy_inference: expect.objectContaining({
            name: "libreyolo-cpu",
            image: digestImage,
            host_port: 18100,
          }),
        }),
      );
    });
    expect(await screen.findByText("部署任务执行完成。")).toBeInTheDocument();
  });

  it("adds a manual catalog plugin without triggering backend registration until opened in its deploy tab", async () => {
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
    const regDirectSpy = vi.spyOn(adminInferencePluginsApi, "registerDirect");
    const submitJobSpy = vi.spyOn(adminPluginDeploymentsApi, "submitJob");

    renderMarket("/plugins");
    fireEvent.click(await screen.findByRole("button", { name: /添加插件到目录/ }));
    fireEvent.click(await screen.findByRole("radio", { name: "手动录入目录清单" }));

    fireEvent.change(screen.getByLabelText(/插件标识/), {
      target: { value: "corp.infer.defect" },
    });
    fireEvent.change(screen.getByLabelText("插件显示名称"), {
      target: { value: "内部缺陷检测" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加到插件目录" }));

    expect(await screen.findByRole("heading", { name: "内部缺陷检测" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /宿主机容器部署/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /HTTP 直连端点接入/ })).toBeInTheDocument();
    expect(regDirectSpy).not.toHaveBeenCalled();
    expect(submitJobSpy).not.toHaveBeenCalled();
  });

  it("opens dedicated trainer container onboard modal and notification channel connect modal without generic switchers", async () => {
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
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: true,
      reason: null,
      deployment: "local-host",
      runner_id: "runner-42",
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18100],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: false,
      jobs: [],
    });
    const submitSpy = vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockResolvedValue({
      id: "job-trainer-1",
      action: "onboard_trainer_container",
      status: "queued",
      phase: "queued",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:00Z",
      deployment: "local-host",
      events: [],
      error: null,
      result: null,
      requires_inspection: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue({
      id: "job-trainer-1",
      action: "onboard_trainer_container",
      status: "succeeded",
      phase: "complete",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:03Z",
      deployment: "local-host",
      events: [
        { at: "2026-12-14T10:00:03Z", message: "训练器自动冒烟核验完成。", kind: "success" },
      ],
      error: null,
      result: null,
      requires_inspection: false,
    });
    const regNotifSpy = vi
      .spyOn(notificationChannelsApi, "registerAdmin")
      .mockResolvedValue({} as never);

    const trainerDigest = `ghcr.io/yoao-labs/trainer-libreyolo@sha256:${"b".repeat(64)}`;
    const { unmount } = renderMarket("/plugins?plugin=yoao.trainer.libreyolo&pTab=setup");

    fireEvent.click(await screen.findByRole("button", { name: /容器自动接入/ }));
    expect(await screen.findByText("部署器在线")).toBeInTheDocument();
    expect(screen.queryByLabelText("选择要部署的容器插件类型")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("实例名称")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/不可变 OCI 镜像摘要/), {
      target: { value: trainerDigest },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交训练器自动接入" }));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "onboard_trainer_container",
          onboard_trainer: expect.objectContaining({
            image: trainerDigest,
            auto_enable: false,
          }),
        }),
      );
    });
    expect(await screen.findByText("训练器自动冒烟核验完成。")).toBeInTheDocument();

    unmount();
    renderMarket("/plugins?plugin=yoao-feishu-dm&pTab=setup");

    fireEvent.click(await screen.findByRole("button", { name: /接入通知渠道服务/ }));
    expect(await screen.findByLabelText("全局投递限流（次/分钟）")).toBeInTheDocument();
    expect(screen.queryByText("扩展点类型")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("服务基础地址"), {
      target: { value: "https://notify.example.com" },
    });
    fireEvent.change(screen.getByLabelText(/共享访问令牌/), {
      target: { value: "n".repeat(36) },
    });
    fireEvent.click(screen.getByRole("button", { name: "探活并接入通知渠道" }));

    await waitFor(() => {
      expect(regNotifSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint_url: "https://notify.example.com",
          mode: "direct",
          status: "active",
          rate_limit_per_minute: 60,
        }),
      );
    });
  });

  it("switches target deployment node to remote host, streams live logs, and animates deployment deck", async () => {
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
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: true,
      reason: null,
      deployment: "local-host",
      runner_id: "runner-local",
      endpoint_host: "172.17.0.1",
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18100],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: false,
      nodes: [
        {
          deployment: "local-host",
          runner_id: "runner-local",
          endpoint_host: "172.17.0.1",
          hostname: "local-box",
          transport: "local",
          online: true,
          available: true,
          reason: null,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18100],
          available_gpus: [],
          owned_installations: [],
          requires_inspection: false,
          active_job_id: null,
          last_seen_at: "2026-12-14T10:00:00Z",
        },
        {
          deployment: "gpu-node-17",
          runner_id: "runner-remote-17",
          endpoint_host: "172.26.1.17",
          hostname: "gpu-node-17",
          transport: "http",
          online: true,
          available: true,
          reason: null,
          allowed_image_hosts: ["172.26.1.23:5050"],
          docker_network: "yoao-plugins",
          allowed_ports: [8005],
          available_gpus: [],
          owned_installations: [],
          requires_inspection: false,
          active_job_id: null,
          last_seen_at: "2026-12-14T10:00:00Z",
        },
      ],
      jobs: [],
    });
    const submitSpy = vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockResolvedValue({
      id: "job-remote-17",
      action: "deploy_inference_container",
      status: "running",
      phase: "pulling",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:02Z",
      deployment: "gpu-node-17",
      endpoint_host: "172.26.1.17",
      events: [
        {
          at: "2026-12-14T10:00:01Z",
          phase: "pulling",
          message: "正在拉取不可变镜像",
          kind: "info",
        },
      ],
      logs: [
        {
          seq: 1,
          at: "2026-12-14T10:00:01Z",
          phase: "pulling",
          stream: "system",
          line: "$ docker pull 172.26.1.23:5050/yoao/rapidocr@sha256:...",
        },
        {
          seq: 2,
          at: "2026-12-14T10:00:02Z",
          phase: "pulling",
          stream: "stdout",
          line: "Digest: sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        },
      ],
      error: null,
      result: null,
      requires_inspection: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue({
      id: "job-remote-17",
      action: "deploy_inference_container",
      status: "running",
      phase: "pulling",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:02Z",
      deployment: "gpu-node-17",
      endpoint_host: "172.26.1.17",
      events: [
        {
          at: "2026-12-14T10:00:01Z",
          phase: "pulling",
          message: "正在拉取不可变镜像",
          kind: "info",
        },
      ],
      logs: [
        {
          seq: 1,
          at: "2026-12-14T10:00:01Z",
          phase: "pulling",
          stream: "system",
          line: "$ docker pull 172.26.1.23:5050/yoao/rapidocr@sha256:...",
        },
        {
          seq: 2,
          at: "2026-12-14T10:00:02Z",
          phase: "pulling",
          stream: "stdout",
          line: "Digest: sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        },
      ],
      error: null,
      result: null,
      requires_inspection: false,
    });

    const remoteDigest = `172.26.1.23:5050/yoao/rapidocr@sha256:${"c".repeat(64)}`;
    renderMarket("/plugins?plugin=rapidocr&pTab=setup");

    fireEvent.click(await screen.findByRole("button", { name: /宿主机容器部署/ }));
    expect(await screen.findByText("2 台部署节点在线")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /接入远程部署节点/ }));
    fireEvent.change(screen.getByLabelText("目标机 IP / 域名"), {
      target: { value: "172.26.1.99" },
    });
    expect(
      screen.getByText(/--transport http .*--endpoint-host 172\.26\.1\.99/),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    const nodeTrigger = screen.getByRole("combobox", { name: "目标部署节点" });
    await user.click(nodeTrigger);
    await user.click(await screen.findByRole("option", { name: /gpu-node-17 \(172\.26\.1\.17\)/ }));

    fireEvent.change(screen.getByLabelText("实例名称"), { target: { value: "rapidocr-17" } });
    fireEvent.change(screen.getByLabelText(/不可变 OCI 镜像摘要/), {
      target: { value: remoteDigest },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交推理容器部署" }));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_container",
          expected_deployment: "gpu-node-17",
          expected_runner_id: "runner-remote-17",
          deploy_inference: expect.objectContaining({
            name: "rapidocr-17",
            image: remoteDigest,
            host_port: 8005,
          }),
        }),
      );
    });

    expect(await screen.findByRole("list", { name: "插件部署阶段进度" })).toBeInTheDocument();
    const logList = await screen.findByRole("list", { name: "部署实时日志列表" });
    expect(within(logList).getByText(/Digest: sha256:cccc/)).toBeInTheDocument();
    expect(screen.getByText(/gpu-node-17 · 172\.26\.1\.17/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "阶段摘要" }));
    expect(within(logList).queryByText(/Digest: sha256:cccc/)).not.toBeInTheDocument();
    expect(within(logList).getByText("正在拉取不可变镜像")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部输出" }));
    expect(within(logList).getByText(/Digest: sha256:cccc/)).toBeInTheDocument();
  });
});
