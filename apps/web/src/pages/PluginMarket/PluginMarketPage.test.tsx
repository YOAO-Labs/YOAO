import { transferableAbortController } from "node:util";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createAgent } from "@ui-sdk/react/agent";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginMarketPage } from "./PluginMarketPage";
import { ActiveThemePluginHost } from "./ActiveThemePluginHost";
import { buildInstallation, buildJob, buildStatus } from "./inferenceUpdateFixtures";
import { canonicalJsonSha256 } from "./pluginCanonicalHash";
import { authApi } from "@/api/auth";
import { pluginsApi } from "@/api/plugins";
import {
  workbenchPluginsApi,
  type WorkbenchPluginInstallationOut,
  type WorkbenchPluginPreflightOut,
} from "@/api/workbenchPlugins";
import { notificationChannelsApi } from "@/api/notificationChannels";
import { notificationsApi } from "@/api/notifications";
import { pluginSettingsApi } from "@/api/pluginSettings";
import { adminInferenceDataChannelsApi } from "@/api/adminInferenceDataChannels";
import { adminInferencePluginsApi } from "@/api/adminInferencePlugins";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
import { adminRemoteNodesApi } from "@/api/adminRemoteNodes";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { adminTrainingNodesApi } from "@/api/adminTrainingNodes";
import { adminFormatAdaptersApi } from "@/api/adminFormatAdapters";
import { projectsApi } from "@/api/projects";
import { useAuthStore } from "@/stores/authStore";
import { toast } from "sonner";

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
  beforeAll(async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    await Promise.all([import("./PluginMarketModals"), import("./InferenceContainerDeployModal")]);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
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
    vi.spyOn(workbenchPluginsApi, "listInstallations").mockResolvedValue({ installations: [] });
    const customCatalogStore: Awaited<ReturnType<typeof pluginsApi.listCustomCatalog>> = [];
    vi.spyOn(pluginsApi, "listCustomCatalog").mockImplementation(async () => [
      ...customCatalogStore,
    ]);
    vi.spyOn(pluginsApi, "upsertCustomCatalog").mockImplementation(async (req) => {
      const cid = req.catalog_id ?? "custom.plugin";
      const existingIdx = customCatalogStore.findIndex((item) => item.catalog_id === cid);
      const rev = existingIdx >= 0 ? customCatalogStore[existingIdx].revision + 1 : 1;
      const entry = {
        id: `entry-${cid}`,
        catalog_id: cid,
        extension_point: req.extension_point ?? "format_adapter",
        source_type: req.source_type,
        source_url: req.source_type === "url" ? (req.source_url ?? null) : null,
        normalized_source: req.source_type === "url" ? (req.source_url ?? null) : null,
        pinned_ref: req.source_type === "url" ? "main" : null,
        source_tier: "third_party" as const,
        display_name: req.display_name ?? (cid === "acme.labelme" ? "Acme LabelMe" : cid),
        version: req.version ?? "1.0.0",
        publisher: req.publisher ?? "团队自建",
        license: req.license ?? "MIT",
        summary: req.summary ?? "",
        homepage: req.homepage ?? null,
        capabilities: req.capabilities ?? [req.extension_point ?? "format_adapter"],
        match_plugin_ids: [cid],
        manifest_plugin_id: req.source_type === "url" ? cid : null,
        runtime_format_id: null,
        protocol_version: null,
        artifact: req.artifact ?? null,
        icon_url: null,
        readme_markdown: null,
        readme_markdown_zh_cn: null,
        readme_markdown_en: null,
        install_markdown: null,
        install_markdown_zh_cn: null,
        install_markdown_en: null,
        projected_manifest: null,
        files: [],
        content_hash: "a".repeat(64),
        has_valid_manifest: req.source_type === "url" || Boolean(req.raw_manifest_json),
        install_eligible: req.source_type === "url" || Boolean(req.artifact),
        revision: rev,
        created_by_id: null,
        updated_by_id: null,
        created_at: "2026-12-22T00:00:00Z",
        updated_at: "2026-12-22T00:00:00Z",
      };
      if (existingIdx >= 0) customCatalogStore[existingIdx] = entry;
      else customCatalogStore.unshift(entry);
      return { outcome: existingIdx >= 0 ? "updated" : "created", entry };
    });
    vi.spyOn(pluginsApi, "deleteCustomCatalog").mockImplementation(async (cid) => {
      const idx = customCatalogStore.findIndex((item) => item.catalog_id === cid);
      const removed = idx >= 0 ? customCatalogStore.splice(idx, 1)[0] : customCatalogStore[0];
      return removed;
    });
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
    vi.spyOn(adminTrainingNodesApi, "listNodes").mockResolvedValue([]);
    vi.spyOn(adminPluginDeploymentsApi, "listNodes").mockResolvedValue([]);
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
    vi.spyOn(adminInferenceDataChannelsApi, "listChannels").mockResolvedValue({ items: [] });
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([]);
    vi.spyOn(adminInferencePluginsApi, "listRemovalJobs").mockResolvedValue({ items: [] });
    vi.spyOn(pluginsApi, "listManageableProjects").mockResolvedValue({
      edition: "team",
      items: [],
    });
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
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      gpu_arbiter_global_mode: "enforce",
      gpu_arbiter_rollout_enabled: true,
      items: [],
    });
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
    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      total: 0,
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: [],
      checked_at: null,
    });
    vi.spyOn(adminPluginDeploymentsApi, "checkUpstreamUpdates").mockResolvedValue({
      items: [],
      checked_at: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    document.getElementById("yoao-active-theme-plugin")?.remove();
  });

  describe("workbench plugins", () => {
    const source = "https://plugins.example.org/text/manifest.json";
    const agent = createAgent();
    const installation: WorkbenchPluginInstallationOut = {
      installation_id: "install-a",
      plugin_id: "demo.text",
      display_name: "Text Lens",
      version: "1.0.0",
      publisher: "Example",
      source_tier: "third_party",
      status: "active",
      revision: 1,
      manifest_json: {},
      manifest_sha256: "a".repeat(64),
      key_fingerprint: "f".repeat(64),
      publisher_verified: false,
      install_target: "web",
      install_source: source,
      permissions_json: {
        panels: [
          {
            panel_id: "text",
            summary_fields: { fields: ["label"], attributes: ["caption"] },
            allowed_actions: ["focus_annotation"],
          },
        ],
      },
      bundle_sha256: "b".repeat(64),
      rollback_available: false,
      project_bindings: [],
    };
    const preflight: WorkbenchPluginPreflightOut = {
      bundle_sha256: installation.bundle_sha256,
      preflight_digest: "c".repeat(64),
      can_install: true,
      verification: {
        status: "unverified_confirmable",
        publisher_verified: false,
        signature_valid: true,
        manifest_sha256: installation.manifest_sha256,
        message: "ok",
      },
      compatibility: {
        compatible: true,
        missing_capabilities: [],
        unsupported_features: [],
        errors: [],
      },
      confirmation: {
        headline: "安装 Text Lens？",
        summary: "只读摘要",
        runtime_notice: "本地运行",
        trust_notice: "请仅在信任来源时安装。",
        source_label: source,
        publisher: "Example",
        publisher_verified: false,
        can_install: true,
        risk_level: "medium",
        requires_backend_node: false,
        data_access_items: ["属性 caption"],
        action_items: ["定位标注"],
        targets: ["web"],
        technical_details: { plugin_id: "demo.text", version: "1.0.0" },
      },
    };

    beforeEach(() => {
      vi.spyOn(pluginsApi, "listManageableInstances").mockResolvedValue([]);
      vi.mocked(pluginsApi.listManageableProjects).mockResolvedValue({
        edition: "team",
        items: [
          { id: "p1", name: "训练素材", data_type: "image" },
          { id: "p2", name: "正式质检", data_type: "image" },
        ],
      });
    });

    it("permits only project binding for a team project owner and keeps duplicate installations separate", async () => {
      useAuthStore.setState(({ user }) => ({
        user: user && { ...user, role: "project_admin", edition: "team" },
      }));
      const second = { ...installation, installation_id: "install-b" };
      vi.mocked(workbenchPluginsApi.listInstallations).mockResolvedValue({
        installations: [installation, second],
      });
      const bind = vi
        .spyOn(workbenchPluginsApi, "setProjectBinding")
        .mockImplementation(async (id, project, enabled) => {
          const binding = { installation_id: id, project_id: project, enabled };
          vi.mocked(workbenchPluginsApi.listInstallations).mockResolvedValue({
            installations: [installation, { ...second, project_bindings: [binding] }],
          });
          return binding;
        });
      renderMarket("/plugins?cat=workbench&project_id=not-managed");
      const buttons = await screen.findAllByRole("button", { name: "在项目中启用" });
      expect(buttons).toHaveLength(2);
      expect(buttons[0]).toBeDisabled();
      expect(
        screen.queryByRole("button", { name: /安装纯前端插件|停用插件|卸载|更新版本/ }),
      ).toBeNull();
      await waitFor(() => expect(screen.getByLabelText("授权项目")).toBeEnabled());
      expect(agent.snapshot().some((control) => control.label === "授权项目")).toBe(true);
      await act(async () => {
        const result = await agent.act({
          steps: [{ ref: "授权项目", action: "setOpen", args: [true] }],
        });
        expect(result.ok, result.error?.message).toBe(true);
      });
      await userEvent.click(await screen.findByRole("option", { name: "正式质检" }));
      fireEvent.click(buttons[1]);
      expect(await screen.findByText("项目已授权")).toBeInTheDocument();
      expect(bind).toHaveBeenCalledWith("install-b", "p2", true);
      const revoke = screen.getByRole("button", { name: "撤销项目授权" });
      await waitFor(() => expect(revoke).toBeEnabled());
      fireEvent.click(revoke);
      await waitFor(() => expect(bind).toHaveBeenLastCalledWith("install-b", "p2", false));
      await waitFor(() => expect(screen.getAllByText("项目未授权")).toHaveLength(2));
    });

    it("does not request installations or allow an archive import for an annotator", async () => {
      const download = vi.spyOn(workbenchPluginsApi, "download");
      renderMarket();
      fireEvent.click(screen.getByRole("button", { name: "添加插件到目录" }));
      fireEvent.change(await screen.findByLabelText(/Git 仓库地址/), {
        target: { value: source + ".zip" },
      });
      expect(screen.getByRole("button", { name: "核验工作台插件包" })).toBeDisabled();
      expect(download).not.toHaveBeenCalled();
      expect(workbenchPluginsApi.listInstallations).not.toHaveBeenCalled();
    });

    it("imports a signed archive in personal edition and invalidates the market list only on confirmation", async () => {
      useAuthStore.setState(({ user }) => ({
        user: user && { ...user, role: "project_admin", edition: "personal" },
      }));
      const file = new File(["release"], "plugin.zip");
      const archive = "https://plugins.example.org/text.zip";
      const download = vi.spyOn(workbenchPluginsApi, "download").mockResolvedValue(file);
      const inspect = vi.spyOn(workbenchPluginsApi, "preflight").mockResolvedValue(preflight);
      const install = vi.spyOn(workbenchPluginsApi, "install").mockImplementation(async () => {
        vi.mocked(workbenchPluginsApi.listInstallations).mockResolvedValue({
          installations: [installation],
        });
        return installation;
      });
      renderMarket();
      fireEvent.click(screen.getByRole("button", { name: "添加插件到目录" }));
      fireEvent.change(await screen.findByLabelText(/Git 仓库地址/), {
        target: { value: archive },
      });
      fireEvent.click(screen.getByRole("button", { name: "核验工作台插件包" }));
      expect(await screen.findByText("属性 caption")).toBeInTheDocument();
      expect(download).toHaveBeenCalledWith({ url: archive }, expect.anything());
      expect(inspect).toHaveBeenCalledWith(file, archive);
      expect(screen.getByText(`来源：${archive}`)).toBeInTheDocument();
      expect(install).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "同意并安装" }));
      expect(await screen.findByText("Text Lens")).toBeInTheDocument();
      expect(install).toHaveBeenCalledTimes(1);
      expect(install).toHaveBeenCalledWith(file, preflight.preflight_digest, archive);
      expect(download).toHaveBeenCalledTimes(1);
      expect(pluginsApi.upsertCustomCatalog).not.toHaveBeenCalled();
    });

    it("keeps a workbench catalog preview separate from approval and verifies the saved manifest hash", async () => {
      useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
      const manifestHash = "3".repeat(64);
      vi.spyOn(pluginsApi, "inspectUrl").mockResolvedValue({
        ok: true,
        source_url: source,
        manifest_sha256: manifestHash,
        needs_approval: true,
        grants: [],
        files: [],
        manifest: {
          manifest_schema: "yoao-extension-manifest/v1",
          extension_point: "workbench",
          plugin_id: "demo.text",
          version: "1.0.0",
          display_name: "Text Lens",
          publisher: "Example",
          license: "MIT",
          protocol_version: "yoao-workbench/v1",
          capabilities: ["workbench_panel"],
          extension: {},
          description: "",
        },
      });
      const download = vi
        .spyOn(workbenchPluginsApi, "download")
        .mockResolvedValue(new File(["checked"], "panel.zip"));
      const install = vi.spyOn(workbenchPluginsApi, "install");
      vi.spyOn(workbenchPluginsApi, "preflight").mockResolvedValue(preflight);
      renderMarket();
      fireEvent.click(screen.getByRole("button", { name: "添加插件到目录" }));
      fireEvent.change(await screen.findByLabelText(/Git 仓库地址/), { target: { value: source } });
      fireEvent.click(screen.getByRole("button", { name: "检测仓库清单" }));
      const inspect = await screen.findByRole("button", { name: "核验工作台插件包" });
      expect(download).not.toHaveBeenCalled();
      fireEvent.click(inspect);
      expect(await screen.findByText("属性 caption")).toBeInTheDocument();
      expect(download).toHaveBeenCalledWith(
        { url: source, manifestSha256: manifestHash },
        expect.anything(),
      );
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(install).not.toHaveBeenCalled();
      expect(pluginsApi.upsertCustomCatalog).not.toHaveBeenCalled();
    });

    it("lists a published workbench source without creating an inference installation", async () => {
      useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
      await pluginsApi.upsertCustomCatalog({
        source_type: "url",
        source_url: source,
        extension_point: "workbench",
        catalog_id: "demo.text",
        display_name: "Text Lens",
      });
      const download = vi
        .spyOn(workbenchPluginsApi, "download")
        .mockRejectedValue(new Error("远端清单已变更"));
      renderMarket("/plugins?cat=workbench");
      fireEvent.click(await screen.findByRole("button", { name: "安装工作台插件" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("远端清单已变更");
      expect(download).toHaveBeenCalledWith(
        expect.objectContaining({ url: source }),
        expect.anything(),
      );
      expect(screen.getByRole("button", { name: "同意并安装" })).toBeDisabled();
      expect(adminInferencePluginsApi.list).not.toHaveBeenCalled();
    });

    it("blocks a downgrade even if the signature and publisher prompt are valid", async () => {
      useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
      vi.mocked(workbenchPluginsApi.listInstallations).mockResolvedValue({
        installations: [installation],
      });
      vi.spyOn(workbenchPluginsApi, "updatePreflight").mockResolvedValue({
        ...preflight,
        is_downgrade: true,
        can_install: false,
        block_message: "目标版本低于当前版本，禁止降级。",
      });
      const update = vi.spyOn(workbenchPluginsApi, "update");
      renderMarket("/plugins?cat=workbench");
      fireEvent.click(await screen.findByRole("button", { name: "更新版本" }));
      fireEvent.change(screen.getByLabelText(/本地插件包/), {
        target: { files: [new File(["old release"], "old.tgz")] },
      });
      expect(await screen.findByRole("alert")).toHaveTextContent("禁止降级");
      expect(screen.getByRole("button", { name: "同意并更新" })).toBeDisabled();
      expect(update).not.toHaveBeenCalled();
    });

    it("requires new approval for an online update and refreshes version, status, rollback and removal", async () => {
      useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
      const list = vi.mocked(workbenchPluginsApi.listInstallations);
      const respond = (next: WorkbenchPluginInstallationOut) => {
        list.mockResolvedValue({ installations: [next] });
        return next;
      };
      respond(installation);
      const upgraded = { ...installation, revision: 2, version: "2.0.0", rollback_available: true };
      const file = new File(["new release"], "panel.zip");
      vi.spyOn(workbenchPluginsApi, "download").mockResolvedValue(file);
      const inspect = vi.spyOn(workbenchPluginsApi, "updatePreflight").mockResolvedValue({
        ...preflight,
        confirmation: {
          ...preflight.confirmation,
          technical_details: { plugin_id: "demo.text", version: "2.0.0" },
        },
        ui_approval_diff: { expansion_reasons: ["签名密钥变更"] },
      });
      const update = vi
        .spyOn(workbenchPluginsApi, "update")
        .mockImplementation(async () => respond(upgraded));
      vi.spyOn(workbenchPluginsApi, "disable").mockImplementation(async () =>
        respond({ ...upgraded, status: "disabled" }),
      );
      vi.spyOn(workbenchPluginsApi, "enable").mockImplementation(async () => respond(upgraded));
      const rollback = vi
        .spyOn(workbenchPluginsApi, "rollback")
        .mockImplementation(async () => respond(installation));
      const remove = vi.spyOn(workbenchPluginsApi, "uninstall").mockImplementation(async () => {
        list.mockResolvedValue({ installations: [] });
      });
      renderMarket("/plugins?cat=workbench");
      const press = async (name: string) => {
        const button = await screen.findByRole("button", { name });
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
      };
      await press("更新版本");
      await press("核验链接");
      expect(await screen.findByText("签名密钥变更")).toBeInTheDocument();
      expect(inspect).toHaveBeenCalledWith("install-a", file, source);
      expect(update).not.toHaveBeenCalled();
      await press("同意并更新");
      expect(await screen.findByText(/v2\.0\.0 · install-/)).toBeInTheDocument();
      expect(update).toHaveBeenCalledWith(
        "install-a",
        file,
        preflight.preflight_digest,
        true,
        source,
      );
      await press("停用插件");
      await press("启用插件");
      await press("回滚");
      expect(rollback).not.toHaveBeenCalled();
      await press("确认回滚");
      expect(await screen.findByText(/v1\.0\.0 · install-/)).toBeInTheDocument();
      expect(rollback).toHaveBeenCalledWith("install-a");
      await press("卸载");
      expect(remove).not.toHaveBeenCalled();
      await press("确认卸载");
      await waitFor(() => expect(screen.queryByText("Text Lens")).toBeNull());
      expect(remove).toHaveBeenCalledWith("install-a");
    });
  });

  it("renders official catalog for annotator and opens right-side 2-tab drawer on card click without role badge or gate counter", async () => {
    renderMarket("/plugins");

    const card = await screen.findByText("Gruvbox");
    expect(card).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "插件市场视图" })).toBeNull();
    expect(screen.queryByRole("tab", { name: /实例/ })).toBeNull();
    const pageHeader = screen
      .getByRole("heading", { name: "插件市场" })
      .closest("header") as HTMLElement;
    expect(within(pageHeader).getByText("插件")).toBeInTheDocument();
    expect(within(pageHeader).queryByText(/视角/)).toBeNull();
    expect(within(pageHeader).queryByText(/门禁待处理/)).toBeNull();

    fireEvent.click(card);

    const drawer = await screen.findByRole("dialog", { name: "Gruvbox" });
    expect(screen.getByRole("heading", { name: "外观与工作台预设" })).toBeInTheDocument();
    expect(await within(drawer).findAllByRole("tab")).toHaveLength(2);
    expect(within(drawer).getByRole("tab", { name: "概览" })).toBeInTheDocument();
    expect(within(drawer).getByRole("tab", { name: "配置" })).toBeInTheDocument();
    expect(
      within(drawer).getByRole("heading", { name: "Gruvbox Retro 主题插件" }),
    ).toBeInTheDocument();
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

    const urlInput = await screen.findByLabelText(/Git 仓库地址/);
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

    expect(screen.queryByRole("tablist", { name: "插件市场视图" })).toBeNull();
    const pageHeader = (await screen.findByRole("heading", { name: "插件市场" })).closest(
      "header",
    ) as HTMLElement;
    expect(within(pageHeader).getByText("实例")).toBeInTheDocument();
    expect(await screen.findByRole("radio", { name: "全部扩展点" })).toBeInTheDocument();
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

  it("connects an existing inference service by address through the unified modal", async () => {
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
    vi.spyOn(projectsApi, "list").mockResolvedValue([]);
    const connectSpy = vi.spyOn(adminMlIntegrationsApi, "connectService").mockResolvedValue({
      registry_id: "reg-1",
      pool_id: "pool-1",
      installation_id: null,
      name: "remote-libreyolo",
      normalized_url: "http://192.168.1.100:8080",
      state: "connected",
      version: "1.0.0",
      device: "cpu",
      models: [{ id: "yolo11s", display_name: "YOLO11s", task: "detect" }],
      is_interactive: false,
      project_id: null,
      project_enabled: false,
    });
    const activateSpy = vi.spyOn(adminInferencePluginsApi, "activateDirect");

    renderMarket("/plugins?tab=governance&register=inference");

    fireEvent.change(await screen.findByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    expect(screen.queryByText("扩展点类型")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          address: "192.168.1.100:8080",
        }),
      );
    });
    expect(activateSpy).not.toHaveBeenCalled();
  });

  it("does not expose manual trainer registration and dispatches executor auto-verification trial from governance", async () => {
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
    const retryTrialSpy = vi.spyOn(adminTrainerPluginsApi, "retryPluginTrial").mockResolvedValue({
      id: "trial-1",
      plugin_id: "yoao.trainer.libreyolo",
      execution_mode: "container",
      artifact,
      artifact_identity: null,
      source_tier: "official",
      security_profile: "strict",
      auto_enable: false,
      target_resource_id: null,
      status: "succeeded",
      phase: "completed",
      cancel_requested: false,
      resource_id: "local/cpu-0",
      executor_id: "executor-1",
      exit_code: 0,
      logs: [],
      trial_evidence: {
        protocol_version: "yoao-trainer/v1",
        validate_config_ok: true,
        real_train_ok: true,
        exit_code: 0,
        events_count: 3,
        events_sha256: "d".repeat(64),
        result_sha256: "e".repeat(64),
        weights: [{ path: "best.pt", sha256: "f".repeat(64), size_bytes: 1024 }],
        checkpoints: [],
        loaded_members: ["train:00000000-0000-4000-8000-000000005b11"],
        trial_published: false,
      },
      qualification_report_sha256: "c".repeat(64),
      result_plugin: null,
      error_code: null,
      error_message: null,
      trial_published: false,
      heartbeat_at: null,
      started_at: null,
      completed_at: "2026-12-14T00:00:05Z",
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:05Z",
    });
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

    expect(screen.queryByLabelText("不可变 OCI 镜像摘要")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "登记训练器清单" })).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "核验资格：LibreYOLO 训练器" }));
    expect(screen.queryByLabelText(/隔离冒烟资格核验报告/)).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "发起执行器试训核验" }));

    await waitFor(() => {
      expect(retryTrialSpy).toHaveBeenCalledWith("yoao.trainer.libreyolo", {
        auto_enable: false,
      });
    });
  });

  it("restores a retired deep link through A → B → C and blocks writes until C is visible", async () => {
    vi.stubGlobal("AbortController", transferableAbortController().constructor);
    useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
    vi.mocked(adminInferencePluginsApi.list)
      .mockResolvedValueOnce([buildInstallation("A", 1, "retired")])
      .mockResolvedValueOnce([])
      .mockResolvedValue([buildInstallation("C", 3)]);
    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      total: 0,
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: [
        buildStatus({ installation_id: "A", superseded_by_installation_id: "B" }),
        buildStatus({ installation_id: "B", superseded_by_installation_id: "C" }),
        buildStatus({ installation_id: "C", installed_version: "3.0.0" }),
      ],
    });
    const router = createMemoryRouter([{ path: "/plugins", element: <PluginMarketPage /> }], {
      initialEntries: ["/plugins?tab=governance&ext=inference&detail=inference:A"],
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/尚未确认当前实例/)).toBeInTheDocument();
    const selected = new URLSearchParams(router.state.location.search);
    expect(selected.get("detail")).toBe("inference:C");
    expect(selected.get("ext")).toBe("inference");
    const pending = within(screen.getByRole("dialog"));
    expect(pending.queryByRole("button", { name: "检查上游更新" })).toBeNull();
    expect(pending.queryByRole("button", { name: /一键更新/ })).toBeNull();
    expect(pending.queryByRole("combobox", { name: "更新策略" })).toBeNull();
    fireEvent.click(pending.getByRole("button", { name: "刷新实例详情" }));
    const current = within(await screen.findByRole("dialog", { name: /RapidOCR C/ }));
    expect(current.getByText("修订版本 r3")).toBeInTheDocument();
    expect(await current.findByRole("button", { name: "检查上游更新" })).toBeEnabled();

    const restoredUrl = `/plugins${router.state.location.search}`;
    unmount();
    router.dispose();
    renderMarket(restoredUrl);
    const restored = within(await screen.findByRole("dialog", { name: /RapidOCR C/ }));
    expect(await restored.findByRole("combobox", { name: "更新策略" })).toBeEnabled();
    expect(restored.getByText("C")).toBeInTheDocument();
  });

  it("supports built-in org notification channel credential update and probe in governance detail modal", async () => {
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
    const probeSpy = vi.spyOn(notificationChannelsApi, "probeAdmin").mockResolvedValue({
      healthy: true,
      setup_ok: true,
      channel_id: "feishu_dm",
      display_name: "飞书私信",
      protocol_version: "yoao-builtin-org-channel/v1",
      capabilities: ["deliver", "verify_address"],
      error: null,
      health_detail: { status: "ok" },
    });
    vi.spyOn(notificationChannelsApi, "listAdmin").mockResolvedValue([
      {
        id: "ch-1",
        channel_id: "feishu_dm",
        display_name: "飞书私信",
        description: null,
        homepage: null,
        source_tier: "official",
        mode: "builtin_org",
        builtin_driver: "feishu_dm",
        status: "active",
        revision: 3,
        protocol_version: "yoao-builtin-org-channel/v1",
        capabilities: ["deliver", "verify_address"],
        address_schema: {},
        config_schema: {
          type: "object",
          required: ["app_id", "app_secret"],
          properties: {
            app_id: { type: "string", title: "App ID", secret: false, minLength: 4 },
            app_secret: { type: "string", title: "App Secret", secret: true, minLength: 8 },
          },
        },
        has_config: true,
        config_hint: "App ID: cli_****1234",
        needs_reauth: true,
        rate_limit_per_minute: 60,
        consecutive_auth_errors: 2,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
        disabled_at: null,
        retired_at: null,
      },
    ]);

    renderMarket("/plugins?tab=governance&detail=notification_channel:feishu_dm");

    expect(await screen.findByText(/当前组织通知凭据需要重新授权/)).toBeInTheDocument();
    expect(screen.getByText("App ID: cli_****1234")).toBeInTheDocument();

    const appIdInput = screen.getByLabelText(/App ID/);
    const appSecretInput = screen.getByLabelText(/App Secret/);
    expect(appSecretInput).toHaveAttribute("type", "password");

    fireEvent.change(appIdInput, { target: { value: "cli_rotated_9999" } });
    fireEvent.change(appSecretInput, { target: { value: "secret_rotated_9999" } });
    fireEvent.click(screen.getByRole("button", { name: "保存组织凭据" }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith("feishu_dm", {
        expected_revision: 3,
        config: {
          app_id: "cli_rotated_9999",
          app_secret: "secret_rotated_9999",
        },
      });
    });

    const probeBtn = screen.getByRole("button", { name: "验证凭据连通性" });
    await waitFor(() => {
      expect(probeBtn).toBeEnabled();
    });
    fireEvent.click(probeBtn);
    await waitFor(() => {
      expect(probeSpy).toHaveBeenCalledWith("feishu_dm");
    });
    expect(await within(screen.getByRole("dialog")).findByText(/凭据验证通过/)).toBeInTheDocument();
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

    const drawer = await screen.findByRole("dialog", { name: "Acme LabelMe" });
    fireEvent.click(within(drawer).getByRole("button", { name: /安装格式插件包/ }));
    const dialog = await screen.findByRole("dialog", { name: /安装格式插件包 · Acme LabelMe/ });
    expect(within(dialog).getByLabelText(/插件包归档链接/)).toHaveValue(
      "https://github.com/acme/labelme",
    );
    expect(within(dialog).queryByText("扩展点类型")).not.toBeInTheDocument();
  });

  it("enables official stdio format adapter in 1 click without opening a modal", async () => {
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
    const enableSpy = vi.spyOn(adminFormatAdaptersApi, "enableOfficial").mockResolvedValue({
      id: "fa-labelme-1",
      installation_id: "inst-labelme-1",
      plugin_id: "yoao.format.labelme-json",
      format_id: "labelme-json",
      display_name: "LabelMe JSON",
      description: "Official LabelMe JSON stdio adapter",
      homepage: null,
      source_tier: "official",
      status: "active",
      revision: 1,
      protocol_version: "yoao-format-adapter/stdio-v1",
      adapter_version: "3.0.0",
      manifest_version: "1",
      entrypoint: ["python3", "-m", "yoao_labelme"],
      media_types: ["image"],
      capabilities: ["import", "export"],
      option_schema: {},
      manifest: null,
      required_by: [],
      can_disable: true,
      disable_blocker_reason: null,
      created_at: "2026-12-22T00:00:00Z",
      updated_at: "2026-12-22T00:00:00Z",
      disabled_at: null,
      retired_at: null,
    });

    renderMarket("/plugins?cat=format_adapter");

    const oneClickBtn = await screen.findByRole("button", { name: "一键启用：LabelMe JSON" });
    fireEvent.click(oneClickBtn);

    await waitFor(() => {
      expect(enableSpy).toHaveBeenCalledWith("yoao.format.labelme-json");
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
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

    expect(screen.queryByRole("tablist", { name: "插件市场视图" })).not.toBeInTheDocument();
    const pageHeader = (await screen.findByRole("heading", { name: "插件市场" })).closest(
      "header",
    ) as HTMLElement;
    expect(within(pageHeader).getByText("实例")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /平台实例治理/ })).not.toBeInTheDocument();
    expect(await screen.findByText(/等待超级管理员完成断网冒烟资格核验/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "开关：LibreYOLO 训练器" }));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith("trainer", "yoao.trainer.libreyolo", 2);
    });
  });

  it("hides deployed instances view from employee role", async () => {
    renderMarket("/plugins?tab=instances");
    expect(await screen.findByRole("radio", { name: /插件目录/ })).toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "插件市场视图" })).not.toBeInTheDocument();
    const pageHeader = screen
      .getByRole("heading", { name: "插件市场" })
      .closest("header") as HTMLElement;
    expect(within(pageHeader).getByText("插件")).toBeInTheDocument();
    expect(within(pageHeader).queryByText("实例")).not.toBeInTheDocument();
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
    vi.spyOn(adminPluginDeploymentsApi, "resolveTarget").mockResolvedValue({
      plugin_id: "libreyolo",
      license: "MIT",
      execution_mode: "container",
      target: { os: "linux", arch: "amd64", device: "cpu" },
      supported_targets: [],
      resolved_image: digestImage,
      digest: `sha256:${"a".repeat(64)}`,
      weights: [],
      suggested_host_port: 18100,
      selected_deployment: "local-host",
      single_target_auto: true,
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
      nodes: [
        {
          deployment: "local-host",
          runner_id: "runner-42",
          endpoint_host: "127.0.0.1",
          hostname: "local",
          host_os: "linux",
          host_arch: "amd64",
          transport: "local",
          online: true,
          available: true,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18100, 18101],
          occupied_ports: [],
          free_ports: [18100, 18101],
          available_gpus: [],
          owned_installations: [],
          catalog_images: [],
          requires_inspection: false,
          last_seen_at: "2026-12-14T10:00:00Z",
        },
      ],
      jobs: [],
    });
    renderMarket("/plugins?plugin=libreyolo&pTab=setup");

    fireEvent.click(await screen.findByRole("button", { name: /部署推理服务（uv 或容器）/ }));
    expect(await screen.findByText("部署器在线")).toBeInTheDocument();
    expect(screen.queryByLabelText("选择要部署的容器插件类型")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("实例名称"), { target: { value: "libreyolo-cpu" } });
    await waitFor(() => expect(adminPluginDeploymentsApi.resolveTarget).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "一键安装容器" }));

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

    const drawer = await screen.findByRole("dialog", { name: "内部缺陷检测" });
    expect(
      within(drawer).getByRole("heading", { name: "内部缺陷检测", level: 2 }),
    ).toBeInTheDocument();
    expect(
      await within(drawer).findByRole("button", { name: /部署推理服务（uv 或容器）/ }),
    ).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: /HTTP 直连端点接入/ })).toBeInTheDocument();
    expect(regDirectSpy).not.toHaveBeenCalled();
    expect(submitJobSpy).not.toHaveBeenCalled();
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
          host_os: "linux",
          host_arch: "amd64",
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
          host_os: "linux",
          host_arch: "amd64",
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
    vi.spyOn(adminPluginDeploymentsApi, "resolveTarget").mockResolvedValue({
      plugin_id: "rapidocr",
      license: "Apache-2.0",
      execution_mode: "container",
      target: { os: "linux", arch: "amd64", device: "cpu" },
      supported_targets: [],
      resolved_image: remoteDigest,
      digest: `sha256:${"c".repeat(64)}`,
      weights: [],
      suggested_host_port: 8005,
      selected_deployment: "gpu-node-17",
      single_target_auto: false,
    });
    renderMarket("/plugins?plugin=rapidocr&pTab=setup");

    fireEvent.click(await screen.findByRole("button", { name: /部署推理服务（uv 或容器）/ }));
    expect(await screen.findByText("2 台部署节点在线")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /管理部署器/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /接入远程部署节点/ })).toBeNull();

    const user = userEvent.setup();
    const nodeTrigger = screen.getByRole("combobox", { name: "目标部署节点" });
    await user.click(nodeTrigger);
    await user.click(await screen.findByRole("option", { name: /gpu-node-17 \(172\.26\.1\.17\)/ }));

    fireEvent.change(screen.getByLabelText("实例名称"), { target: { value: "rapidocr-17" } });
    await waitFor(() => expect(adminPluginDeploymentsApi.resolveTarget).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "一键安装容器" }));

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

  const resolvedDigest = `172.26.1.23:5050/aap/rapidocr@sha256:${"d".repeat(64)}`;
  const builtDigest = `127.0.0.1:5050/aap/rapidocr@sha256:${"e".repeat(64)}`;

  function renderDeploymentMarket() {
    useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
    vi.mocked(adminPluginDeploymentsApi.getStatus).mockResolvedValue({
      available: true,
      reason: null,
      deployment: "local-host",
      runner_id: "runner-local",
      endpoint_host: "172.17.0.1",
      allowed_image_hosts: ["127.0.0.1:5050", "ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18100, 18101, 18102],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: false,
      nodes: [
        {
          deployment: "local-host",
          runner_id: "runner-local",
          endpoint_host: "172.17.0.1",
          hostname: "master-23",
          transport: "local",
          online: true,
          available: true,
          reason: null,
          allowed_image_hosts: ["127.0.0.1:5050", "ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18100, 18101, 18102],
          occupied_ports: [18100, 18101],
          free_ports: [18102],
          available_gpus: [],
          owned_installations: [],
          build_enabled: true,
          allowed_build_roots: ["/opt/yoao-plugins"],
          allowed_git_hosts: ["github.com"],
          build_push_registries: ["127.0.0.1:5050"],
          catalog_images: [],
          requires_inspection: false,
          active_job_id: null,
          last_seen_at: "2026-12-14T10:00:00Z",
        },
        {
          deployment: "gpu-node-17",
          runner_id: "runner-17",
          endpoint_host: "172.26.1.17",
          hostname: "gpu-17",
          transport: "http",
          online: true,
          available: true,
          reason: null,
          allowed_image_hosts: ["172.26.1.23:5050", "ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18100, 18105, 18106],
          occupied_ports: [18100, 18105],
          free_ports: [18106],
          available_gpus: [
            {
              gpu_resource_id: "gpu-node-17/GPU-58863733-f399-e302-3980-de3a0ead6df1",
              physical_gpu_uuid: "GPU-58863733-f399-e302-3980-de3a0ead6df1",
              name: "RTX 4060",
              memory_mb: 8188,
            },
          ],
          owned_installations: [],
          build_enabled: false,
          catalog_images: [
            {
              image: resolvedDigest,
              repo_tag: "172.26.1.23:5050/aap/rapidocr:plugin-cuda-v1",
              registry_host: "172.26.1.23:5050",
              repository: "aap/rapidocr",
              tag: "plugin-cuda-v1",
              digest: `sha256:${"d".repeat(64)}`,
              plugin_id: "rapidocr",
              version: "0.1.0",
              device: "cuda",
              gpu_memory_mb: 3072,
              models: ["ocr-det"],
              has_prepare_assets: true,
              has_qualification: true,
              source: "registry",
            },
          ],
          requires_inspection: false,
          active_job_id: null,
          last_seen_at: "2026-12-14T10:00:00Z",
        },
      ],
      jobs: [],
    });
    vi.mocked(adminPluginDeploymentsApi.listJobs).mockResolvedValue({
      total: 1,
      has_more: false,
      next_cursor: null,
      items: [
        {
          id: "job-failed-retry-1",
          action: "deploy_inference_container",
          status: "failed",
          phase: "pulling",
          created_at: "2026-12-14T10:00:00Z",
          updated_at: "2026-12-14T10:01:00Z",
          deployment: "gpu-node-17",
          endpoint_host: "172.26.1.17",
          request_summary: {
            catalog_id: "rapidocr",
            name: "rapidocr-prev",
            image: resolvedDigest,
            host_port: 18105,
            cpus: 4,
            gpu_resource_id: "gpu-node-17/GPU-11111111",
            physical_gpu_uuid: "GPU-11111111-2222-3333-4444-555555555555",
            prepare_assets: true,
            run_qualify: false,
            source_tier: "third_party",
          },
          error: "timeout",
          requires_inspection: false,
          inspection_kind: null,
          can_acknowledge: false,
          can_delete: true,
          catalog_id: "rapidocr",
        },
      ],
    });

    renderMarket("/plugins?plugin=rapidocr&pTab=setup");
  }

  async function openRetryDeployment() {
    renderDeploymentMarket();
    fireEvent.click(await screen.findByText("修改重试", { selector: "button" }));
    return within(await screen.findByRole("dialog", { name: /部署推理服务/ }));
  }

  function mockImageBuild() {
    const completed = buildJob({
      id: "job-build-1",
      action: "build_plugin_image",
      status: "succeeded",
      phase: "complete",
      deployment: "local-host",
      request_summary: { catalog_id: "rapidocr" },
      result: { image: builtDigest, plugin_id: "rapidocr", repository: "aap/rapidocr" },
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue(completed);
    return vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockResolvedValue(completed);
  }

  async function submitImageBuild() {
    const dialog = within(await screen.findByRole("dialog", { name: /构建受管插件镜像/ }));
    const submit = dialog.getByRole("button", { name: "开始构建并推送镜像" });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    const progress = within(await screen.findByRole("dialog", { name: "容器镜像构建与推送进度" }));
    return progress.findByRole("button", { name: "立即使用此镜像部署" });
  }

  it("restores the failed deployment draft but blocks its occupied port and missing GPU", async () => {
    const dialog = await openRetryDeployment();
    expect(await dialog.findByDisplayValue("rapidocr-prev")).toBeInTheDocument();
    expect(dialog.getByLabelText("CPU 配额")).toHaveValue(4);
    expect(dialog.getByRole("button", { name: /管理部署器/ })).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: /节点自检/ })).toBeNull();
    expect(await dialog.findByText(/原选端口 18105/)).toBeInTheDocument();
    expect(dialog.getByText(/所选 GPU 不可用/)).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "一键安装容器" })).toBeDisabled();
  });

  it("resolves a deployment tag on the selected GPU node and locks its digest", async () => {
    const resolveSpy = vi.spyOn(adminPluginDeploymentsApi, "resolveImage").mockResolvedValue({
      resolved_image: resolvedDigest,
      digest: `sha256:${"d".repeat(64)}`,
      registry_host: "172.26.1.23:5050",
      repository: "aap/rapidocr",
      tag: "plugin-cuda-v1",
      source: "registry",
      plugin_id: "rapidocr",
      version: "0.1.0",
      display_name: "RapidOCR",
      device: "cuda",
      memory_mb: 4096,
      gpu_memory_mb: 3072,
      models: ["ocr-det", "ocr-rec"],
      has_prepare_assets: true,
      has_qualification: true,
      asset_manifest_sha256: "a".repeat(64),
    });
    const dialog = await openRetryDeployment();
    const image = await dialog.findByLabelText("容器镜像");
    const qualify = dialog.getByRole("checkbox", { name: /自动运行 GPU 生命周期资格测试/ });
    expect(qualify).not.toBeChecked();
    fireEvent.click(dialog.getByRole("combobox", { name: "运行设备" }));
    fireEvent.click(screen.getByRole("option", { name: /RTX 4060/ }));
    expect(qualify).toBeChecked();
    const tag = "172.26.1.23:5050/aap/rapidocr:plugin-cuda-v1";
    fireEvent.change(image, { target: { value: tag } });
    const resolve = dialog.getByRole("button", { name: "解析 @sha256" });
    await waitFor(() => expect(resolve).toBeEnabled());
    fireEvent.click(resolve);
    expect(await dialog.findByText("摘要已锁定")).toBeInTheDocument();
    expect(resolveSpy).toHaveBeenCalledWith({
      image_ref: tag,
      deployment: "gpu-node-17",
      target_device: "cuda",
    });
    expect(image).toHaveValue(resolvedDigest);
    expect(dialog.getByText(/显存预算 3072 MB/)).toBeInTheDocument();
  });

  it("submits a catalog image build to the build-capable node and offers its result", async () => {
    const submit = mockImageBuild();
    renderDeploymentMarket();
    fireEvent.click(await screen.findByText("构建容器镜像", { selector: "button" }));
    expect(await submitImageBuild()).toBeEnabled();
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "build_plugin_image",
        expected_deployment: "local-host",
        build_image: expect.objectContaining({
          catalog_id: "rapidocr",
          source_mode: "official_catalog",
          target_registry: "127.0.0.1:5050",
          image_repo: "yoao/rapidocr",
          device: "cuda",
        }),
      }),
    );
  });

  it("hands the newly built digest back to the remote deployment using its reachable registry", async () => {
    mockImageBuild();
    const retry = await openRetryDeployment();
    fireEvent.click(await retry.findByRole("button", { name: "现场构建新镜像" }));
    fireEvent.click(await submitImageBuild());
    const dialog = within(await screen.findByRole("dialog", { name: /部署推理服务/ }));
    expect(
      await dialog.findByText(/已自动将本机镜像地址切换为当前节点可达的私有仓库地址/),
    ).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: /端口、镜像与高级设置/ }));
    const rewrittenForRemote = `172.26.1.23:5050/aap/rapidocr@sha256:${"e".repeat(64)}`;
    expect(await dialog.findByText(rewrittenForRemote)).toBeInTheDocument();
  });

  it("offers the completed image in recent jobs without reopening the plugin", async () => {
    useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
    const running = buildJob({
      action: "build_plugin_image",
      status: "running",
      phase: "building",
    });
    const image = `ghcr.io/yoao-labs/rapidocr@sha256:${"a".repeat(64)}`;
    const completed = buildJob({
      ...running,
      status: "succeeded",
      phase: "complete",
      result: { image },
    });
    vi.mocked(adminPluginDeploymentsApi.listJobs)
      .mockResolvedValueOnce({
        items: [{ ...running, can_acknowledge: false, can_delete: false }],
        has_more: false,
      })
      .mockResolvedValue({
        items: [{ ...completed, can_acknowledge: false, can_delete: true, built_image: image }],
        has_more: false,
      });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue(completed);
    renderMarket("/plugins?plugin=rapidocr&pTab=setup");
    fireEvent.click(await screen.findByRole("button", { name: "查看进度与日志" }));
    expect(await screen.findByText(image)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "完成并关闭" }));
    const row = await screen.findByRole("row", { name: /55555555.*立即部署/ });
    expect(within(row).getByRole("button", { name: "立即部署" })).toBeEnabled();
  });

  it("confirms deletion once from recent plugin tasks and progress, preserving progress on cancel", async () => {
    useAuthStore.setState({
      user: {
        id: "u-super-scope",
        username: "admin",
        display_name: "超管",
        email: "admin@example.com",
        role: "super_admin",
        is_active: true,
        permissions: [],
      } as never,
    });

    const rapidFailId = "11111111-1111-1111-1111-111111111111";
    const rapidOkId = "22222222-2222-2222-2222-222222222222";
    const yoloFailId = "33333333-3333-3333-3333-333333333333";

    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: true,
      reason: null,
      deployment: "gpu-node-17",
      runner_id: "runner-17",
      endpoint_host: "172.26.1.17",
      allowed_image_hosts: ["172.26.1.23:5050"],
      docker_network: "yoao-plugins",
      allowed_ports: [18105],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: false,
      nodes: [],
      jobs: [
        {
          id: rapidFailId,
          action: "deploy_inference_container",
          status: "failed",
          phase: "qualifying",
          created_at: "2026-12-15T00:05:00Z",
          updated_at: "2026-12-15T00:06:00Z",
          deployment: "gpu-node-17",
          endpoint_host: "172.26.1.17",
          request_summary: { catalog_id: "rapidocr", name: "rapidocr" },
          events: [],
          logs: [],
          error: "qualify failed",
          result: null,
          requires_inspection: false,
        },
        {
          id: rapidOkId,
          action: "build_plugin_image",
          status: "succeeded",
          phase: "complete",
          created_at: "2026-12-15T00:08:00Z",
          updated_at: "2026-12-15T00:09:00Z",
          deployment: "local-host",
          endpoint_host: "172.17.0.1",
          request_summary: { catalog_id: "rapidocr", image_repo: "aap/rapidocr" },
          events: [],
          logs: [],
          error: null,
          result: { plugin_id: "rapidocr" },
          requires_inspection: false,
        },
        {
          id: yoloFailId,
          action: "deploy_inference_container",
          status: "failed",
          phase: "preparing",
          created_at: "2026-12-15T00:10:00Z",
          updated_at: "2026-12-15T00:11:00Z",
          deployment: "local-host",
          endpoint_host: "172.17.0.1",
          request_summary: { catalog_id: "yolo", name: "yolo" },
          events: [],
          logs: [],
          error: "yolo failed",
          result: null,
          requires_inspection: false,
        },
      ],
    });

    const listJobsSpy = vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      total: 2,
      has_more: false,
      next_cursor: null,
      items: [
        {
          id: rapidFailId,
          action: "deploy_inference_container",
          status: "failed",
          phase: "qualifying",
          created_at: "2026-12-15T00:05:00Z",
          updated_at: "2026-12-15T00:06:00Z",
          deployment: "gpu-node-17",
          endpoint_host: "172.26.1.17",
          request_summary: { catalog_id: "rapidocr", name: "rapidocr" },
          error: "qualify failed",
          requires_inspection: false,
          inspection_kind: null,
          can_acknowledge: false,
          can_delete: true,
          catalog_id: "rapidocr",
        },
        {
          id: rapidOkId,
          action: "build_plugin_image",
          status: "succeeded",
          phase: "complete",
          created_at: "2026-12-15T00:08:00Z",
          updated_at: "2026-12-15T00:09:00Z",
          deployment: "local-host",
          endpoint_host: "172.17.0.1",
          request_summary: { catalog_id: "rapidocr", image_repo: "aap/rapidocr" },
          error: null,
          requires_inspection: false,
          inspection_kind: null,
          can_acknowledge: false,
          can_delete: true,
          catalog_id: "rapidocr",
          plugin_id: "rapidocr",
        },
      ],
    });

    const deleteSpy = vi
      .spyOn(adminPluginDeploymentsApi, "deleteJob")
      .mockImplementation(async (jobId) => ({ deleted: true, job_id: jobId }));
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue(
      buildJob({
        id: rapidFailId,
        deployment: "gpu-node-17",
        action: "deploy_inference_container",
        status: "failed",
        can_delete: true,
      }),
    );

    renderMarket("/plugins?plugin=rapidocr&pTab=setup");

    await waitFor(() =>
      expect(listJobsSpy).toHaveBeenCalledWith(
        { catalog_id: "rapidocr", limit: 3 },
        expect.anything(),
      ),
    );
    expect(await screen.findByText(/11111111 · deploy_inference_container/)).toBeInTheDocument();
    expect(screen.getByText(/22222222 · build_plugin_image/)).toBeInTheDocument();
    expect(screen.queryByText(/33333333 · deploy_inference_container/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /查看全部任务/ })).toHaveAttribute(
      "href",
      "/plugins/deployers?tab=jobs&catalog_id=rapidocr",
    );
    expect(screen.queryByRole("button", { name: /清理失败记录/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "删除记录 22222222" }));
    const confirmation = await screen.findByRole("dialog", { name: "删除部署任务记录" });
    expect(confirmation).toHaveTextContent("22222222");
    expect(confirmation).toHaveTextContent("local-host");
    expect(deleteSpy).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "删除任务记录" }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith(rapidOkId));
    expect(deleteSpy).toHaveBeenCalledOnce();

    const failedRow = screen.getByRole("row", { name: /11111111/ });
    fireEvent.click(within(failedRow).getByRole("button", { name: "查看进度与日志" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除此记录" }));
    const cancel = await screen.findByRole("dialog", { name: "删除部署任务记录" });
    expect(cancel).toHaveTextContent("11111111");
    fireEvent.click(within(cancel).getByRole("button", { name: "取消" }));
    expect(deleteSpy).toHaveBeenCalledOnce();
    fireEvent.click(await screen.findByRole("button", { name: "删除此记录" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除任务记录" }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(2));
    expect(deleteSpy).toHaveBeenLastCalledWith(rapidFailId);
    await waitFor(() => expect(screen.queryByText("实时部署日志")).not.toBeInTheDocument());
  });

  it("syncs remote official plugin catalog, merges new and updated entries, and shows sync summary toast", async () => {
    useAuthStore.setState({
      user: {
        id: "u-admin-sync",
        username: "admin",
        display_name: "超级管理员",
        email: "admin@example.com",
        role: "super_admin",
        is_active: true,
        permissions: [],
      } as never,
    });

    const toastSpy = vi.spyOn(toast, "success");
    const syncSpy = vi.spyOn(pluginsApi, "syncRemoteCatalog").mockResolvedValue({
      source_repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      commit_sha: "abc1234deadbeef567890",
      synced_at: "2026-12-15T03:00:00Z",
      cached: true,
      added_ids: ["yoao.theme.solarized"],
      updated_ids: ["libreyolo"],
      removed_ids: [],
      unchanged_count: 10,
      warnings: [],
      items: [
        {
          catalog_id: "libreyolo",
          category: "inference",
          extension_point: "inference",
          scope_tier: "project",
          display_name: "LibreYOLO",
          version: "1.7.0",
          publisher: "YOAO Official",
          license: "MIT",
          source_tier: "official",
          summary: "远程同步更新后的 LibreYOLO 推理插件。",
          capabilities: ["图像目标检测", "INT8 加速"],
          homepage:
            "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/inference/libreyolo",
          source_url:
            "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/inference/libreyolo",
          repo_path: "plugins/inference/libreyolo",
          commit_sha: "abc1234deadbeef567890",
          content_hash: "11223344556677889900aabbccddeeff",
          icon_url: null,
          readme_markdown: "# LibreYOLO 远端新版说明\n\n已同步远端仓库最新特性。",
          raw_manifest_json: '{"plugin_id":"libreyolo","version":"1.7.0"}',
          artifact: "ghcr.io/yoao-labs/plugin-libreyolo@sha256:112233",
          files: [
            {
              path: "manifest.json",
              role_label: "扩展主清单",
              required: true,
              status: "valid",
              size_bytes: 512,
              detail: "yoao-extension-manifest/v1",
            },
          ],
          theme_tokens: null,
          match_plugin_ids: ["libreyolo", "yoao.libreyolo"],
        },
        {
          catalog_id: "yoao.theme.solarized",
          category: "ui_theme",
          extension_point: "theme",
          scope_tier: "personal",
          display_name: "Solarized",
          version: "1.1.0",
          publisher: "YOAO Official",
          license: "MIT",
          source_tier: "official",
          summary: "远端仓库新增的 Solarized 双模主题。",
          capabilities: ["明暗双色自适应"],
          homepage: "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/solarized",
          source_url: "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/solarized",
          repo_path: "plugins/theme/solarized",
          commit_sha: "abc1234deadbeef567890",
          content_hash: "ffeeddccbbaa00998877665544332211",
          icon_url: null,
          readme_markdown: "# Solarized Theme",
          raw_manifest_json: '{"plugin_id":"yoao.theme.solarized","version":"1.1.0"}',
          artifact: null,
          files: [],
          theme_tokens: {
            light: {
              "--sc-background": "#fdf6e3",
              "--sc-card": "#eee8d5",
              "--sc-foreground": "#073642",
              "--sc-muted-foreground": "#586e75",
              "--sc-input": "#657b83",
            },
            dark: {
              "--sc-background": "#002b36",
              "--sc-card": "#073642",
              "--sc-foreground": "#fdf6e3",
              "--sc-muted-foreground": "#93a1a1",
              "--sc-input": "#839496",
            },
          },
          match_plugin_ids: ["yoao.theme.solarized"],
        },
      ],
    });

    renderMarket("/plugins");

    const syncBtn = await screen.findByRole("button", { name: /^更新$/ });
    fireEvent.click(syncBtn);

    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));
    const pageHeader = screen
      .getByRole("heading", { name: "插件市场" })
      .closest("header") as HTMLElement;
    expect(await screen.findByText("YOAO-Plugins@abc1234")).toBeInTheDocument();
    expect(within(pageHeader).queryByText("YOAO-Plugins@abc1234")).not.toBeInTheDocument();
    expect(await screen.findByText("Solarized")).toBeInTheDocument();
    expect(screen.getByText("CVAT 快捷键")).toBeInTheDocument();
    expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining("abc1234"), expect.anything());

    fireEvent.click(screen.getByText("LibreYOLO"));
    const drawer = await screen.findByRole("dialog", { name: "LibreYOLO" });
    expect(within(drawer).getByText("v1.7.0")).toBeInTheDocument();
    expect(await within(drawer).findByText(/LibreYOLO 远端新版说明/)).toBeInTheDocument();
  });

  it("refreshes a platform custom URL plugin from its detail page via admin upsert with expected_revision", async () => {
    useAuthStore.setState({
      user: {
        id: "u-super-admin-refresh",
        username: "admin",
        display_name: "超级管理员",
        email: "admin@example.com",
        role: "super_admin",
        is_active: true,
        permissions: [],
      } as never,
    });

    let currentEntry = {
      id: "entry-acme-1",
      catalog_id: "acme.labelme",
      extension_point: "format_adapter" as const,
      source_type: "url" as const,
      source_url: "https://github.com/acme/labelme",
      normalized_source: "github:acme/labelme@v1.2.0",
      pinned_ref: "v1.2.0",
      source_tier: "third_party" as const,
      display_name: "Acme LabelMe",
      version: "1.2.0",
      publisher: "Acme",
      license: "MIT",
      summary: "旧版 LabelMe 适配器",
      homepage: "https://github.com/acme/labelme",
      capabilities: ["import"],
      match_plugin_ids: ["acme-labelme", "acme.labelme"],
      manifest_plugin_id: "acme.labelme",
      runtime_format_id: "acme-labelme",
      protocol_version: "yoao-format-adapter/v2",
      artifact: null,
      icon_url: null,
      readme_markdown: "# Acme LabelMe v1.2",
      readme_markdown_zh_cn: null,
      readme_markdown_en: null,
      install_markdown: null,
      install_markdown_zh_cn: null,
      install_markdown_en: null,
      projected_manifest: { plugin_id: "acme.labelme", version: "1.2.0" },
      files: [],
      content_hash: "a".repeat(64),
      has_valid_manifest: true,
      install_eligible: true,
      revision: 1,
      created_by_id: "u-super-admin-refresh",
      updated_by_id: "u-super-admin-refresh",
      created_at: "2026-12-22T00:00:00Z",
      updated_at: "2026-12-22T00:00:00Z",
    };

    vi.spyOn(pluginsApi, "listCustomCatalog").mockImplementation(async () => [currentEntry]);
    const upsertSpy = vi.spyOn(pluginsApi, "upsertCustomCatalog").mockImplementation(async () => {
      currentEntry = {
        ...currentEntry,
        display_name: "Acme LabelMe Pro",
        version: "1.3.0",
        capabilities: ["import", "export"],
        readme_markdown: "# Acme LabelMe Pro v1.3\n\n支持批量导出。",
        revision: 2,
      };
      return { outcome: "updated", entry: currentEntry };
    });

    renderMarket("/plugins?plugin=acme.labelme&pTab=readme");

    const drawer = await screen.findByRole("dialog", { name: "Acme LabelMe" });
    expect(within(drawer).getByText("v1.2.0")).toBeInTheDocument();

    fireEvent.click(within(drawer).getByRole("button", { name: /更新信息/ }));

    await waitFor(() =>
      expect(upsertSpy).toHaveBeenCalledWith({
        source_type: "url",
        source_url: "https://github.com/acme/labelme",
        catalog_id: "acme.labelme",
        extension_point: "format_adapter",
        expected_revision: 1,
      }),
    );
    const updatedDrawer = await screen.findByRole("dialog", { name: "Acme LabelMe Pro" });
    expect(within(updatedDrawer).getByText("v1.3.0")).toBeInTheDocument();
    expect(await within(updatedDrawer).findByText(/Acme LabelMe Pro v1\.3/)).toBeInTheDocument();
  });

  it("renders inference runtime details on setup tab for super_admin and triggers health check", async () => {
    useAuthStore.setState({
      user: {
        id: "u-admin-runtime",
        username: "admin",
        display_name: "超级管理员",
        email: "admin@example.com",
        role: "super_admin",
        is_active: true,
        permissions: [],
      } as never,
    });

    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([
      {
        registry_id: "reg-libreyolo-1",
        installation: {
          installation_id: "inst-libreyolo-1",
          revision: 3,
          status: "active",
          execution_mode: "container",
          source_tier: "official",
          manifest: {
            plugin_id: "libreyolo",
            version: "1.6.0",
            display_name: "LibreYOLO",
            description: "LibreYOLO container",
            homepage: null,
            publisher: "YOAO Official",
            license: "MIT",
            protocol_version: "yoao-inference/v2",
            capabilities: ["inference", "detection"],
            models: [{ id: "yolov9-c", task: "detect" }],
            pools: {},
            resource: { device: "cuda", memory_mb: 8192, gpu_memory_mb: 6000 },
          },
          resource: { gpu_resource_id: "gpu-node-a" },
        },
        summary: {
          extension_point: "inference",
          plugin_id: "libreyolo",
          version: "1.6.0",
          display_name: "LibreYOLO",
          description: "LibreYOLO container",
          homepage: null,
          source_tier: "official",
          execution_mode: "container",
          status: "active",
          device: "cuda",
          locally_arbitrated_gpu: true,
        },
      } as never,
    ]);

    vi.spyOn(adminMlIntegrationsApi, "listAll").mockResolvedValue({
      items: [
        {
          id: "reg-libreyolo-1",
          name: "libreyolo-gpu-0",
          url: "http://10.0.0.17:8006",
          state: "connected",
          is_interactive: false,
          auth_method: "token",
          extra_params: { max_concurrency: 4 },
          gpu_resource_id: "gpu-node-a",
          vram_budget_mb: 6000,
          eviction_priority: 10,
          gpu_config: {
            status: "ok",
            desired_mode: "observe",
            effective_mode: "observe",
            allocatable_mb: 18000,
            claimed_budget_mb: 6000,
            diagnostics: [],
          } as never,
          health_meta: {
            model_version: "libreyolo-v9c",
            compute: {
              configured_device: "cuda:0",
              effective_device: "cuda:0",
            },
          },
          source_project_id: "proj-road-1",
          source_project_name: "城市道路质检",
          last_checked_at: "2026-12-15T02:15:00Z",
        },
      ],
    });

    vi.spyOn(adminMlIntegrationsApi, "topology").mockResolvedValue({
      router_mode: "enforce",
      generated_at: "2026-12-15T02:15:00Z",
      pools: [
        {
          id: "pool-yolo-1",
          name: "检测主服务池",
          enabled: true,
          routing_policy: "weighted",
          legacy_instance_id: null,
          capability_fingerprint: "fp-yolo",
          routing_generation: 2,
          member_count: 1,
          routable_instances: 1,
          status: "healthy",
          status_reason_codes: [],
          members: [
            {
              registry_id: "reg-libreyolo-1",
              name: "libreyolo-gpu-0",
              traffic_state: "active",
              weight: 100,
              state: "connected",
              last_checked_at: "2026-12-15T02:15:00Z",
              gpu_resource_id: "gpu-node-a",
            },
          ],
        },
      ],
    } as never);

    vi.spyOn(adminMlIntegrationsApi, "runtimeSnapshot").mockResolvedValue({
      router_mode: "enforce",
      observed_at: "2026-12-15T02:15:00Z",
      partial: false,
      partial_reason: null,
      sources: [
        {
          name: "router_ledger",
          updated_at: "2026-12-15T02:15:00Z",
          stale: false,
          error: null,
        },
      ],
      pools: [
        {
          id: "pool-yolo-1",
          members: [
            {
              registry_id: "reg-libreyolo-1",
              name: "libreyolo-gpu-0",
              health_fresh: true,
              route_inflight: 2,
              circuit_open: false,
              registry_state: "connected",
              gpu_resource_id: "gpu-node-a",
            },
          ],
        },
      ],
    } as never);

    vi.spyOn(adminMlIntegrationsApi, "gpuResources").mockResolvedValue({
      global_desired_mode: "observe",
      rollout_enabled: true,
      runtime_ready: true,
      observe_runtime_ready: true,
      enforce_runtime_ready: false,
      diagnostics: [],
      resources: [
        {
          gpu_resource_id: "gpu-node-a",
          node_id: "node-a",
          physical_device_token: "GPU-aaaa",
          allocatable_mb: 18000,
          configured_mode: "observe",
          desired_mode: "observe",
          effective_mode: "observe",
          claimed_budget_mb: 6000,
          claimed_backend_count: 1,
          status: "warning",
          diagnostics: [],
          rollout: { enabled: true } as never,
          runtime: {} as never,
        },
      ],
    });

    vi.spyOn(adminMlIntegrationsApi, "overview").mockResolvedValue({
      storage: { items: [], total_object_count: 0, total_size_bytes: 0 },
      total_backends: 1,
      connected_backends: 1,
      projects: [
        {
          project_id: "proj-road-1",
          project_name: "城市道路质检",
          backends: [
            {
              id: "reg-libreyolo-1",
              project_id: "proj-road-1",
              name: "libreyolo-gpu-0",
              url: "http://10.0.0.17:8006",
              state: "connected",
              is_interactive: false,
              auth_method: "token",
              extra_params: {},
              error_message: null,
              last_checked_at: "2026-12-15T02:15:00Z",
              created_at: "2026-12-15T00:00:00Z",
              updated_at: "2026-12-15T02:15:00Z",
            },
          ],
        },
      ],
    });

    const healthSpy = vi.spyOn(adminMlIntegrationsApi, "registryHealth").mockResolvedValue({
      status: "ok",
      backend_id: "reg-libreyolo-1",
      backend_name: "libreyolo-gpu-0",
    });

    renderMarket("/plugins?plugin=libreyolo&pTab=setup");

    expect(await screen.findByText("实例就绪检查与运行态控制")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /卸载模型/ })).not.toBeInTheDocument();

    const poolLink = await screen.findByRole("link", { name: /服务池：检测主服务池/ });
    expect(poolLink).toHaveAttribute("href", "/model-market?tab=registry&pool_id=pool-yolo-1");
    expect(screen.getByRole("link", { name: /流量与卸载/ })).toHaveAttribute(
      "href",
      "/model-market?tab=registry&registry_view=instances&instance_id=reg-libreyolo-1",
    );
    expect(screen.getByRole("link", { name: /GPU 仲裁/ })).toHaveAttribute(
      "href",
      "/model-market?tab=registry&registry_view=gpu&gpu_id=gpu-node-a",
    );
    expect(screen.getByRole("link", { name: /项目绑定/ })).toHaveAttribute(
      "href",
      "/model-market?tab=registry&registry_view=projects&binding_pool=pool-yolo-1",
    );

    fireEvent.click(screen.getByRole("button", { name: /健康检查/ }));
    await waitFor(() => expect(healthSpy).toHaveBeenCalledWith("reg-libreyolo-1"));
  });

  it("groups catalog by functional domain with source badges and visible format connect action", async () => {
    useAuthStore.setState({
      user: {
        id: "u-admin-layout",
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
        active_theme_plugin: "yoao.theme.github",
        installed_frontend_plugins: ["yoao.theme.github"],
        custom_url_plugins: [
          {
            plugin_id: "acme.theme.sunset",
            display_name: "Sunset 自定义主题",
            version: "1.0.0",
            publisher: "Acme Studio",
            license: "MIT",
            description: "第三方暖色主题。",
            source_url: "https://example.com/sunset",
            content_hash: "a".repeat(64),
            base_appearance: "light",
            tokens: {
              light: {
                "--sc-background": "#ffffff",
                "--sc-card": "#ffffff",
                "--sc-popover": "#ffffff",
                "--sc-foreground": "#111827",
                "--sc-body": "#1f2937",
                "--sc-secondary": "#f3f4f6",
                "--sc-muted-foreground": "#4b5563",
                "--sc-accent": "#f3f4f6",
                "--sc-border": "#e5e7eb",
                "--sc-border-strong": "#d1d5db",
                "--sc-input": "#6b7280",
                "--sc-ring": "#111827",
              },
            },
          },
        ],
      },
    } as never);

    vi.spyOn(pluginsApi, "getCatalogStatus").mockResolvedValue([
      {
        extension_point: "inference",
        plugin_id: "yolo",
        version: "0.1.0",
        display_name: "Ultralytics YOLO",
        description: null,
        homepage: null,
        source_tier: "official",
        status: "active",
        capabilities: ["detection"],
      },
    ]);

    const user = userEvent.setup();
    const { unmount } = renderMarket("/plugins");

    const aiHeading = await screen.findByRole("heading", { name: "AI 推理与训练" });
    expect(screen.getByRole("heading", { name: "数据与格式扩展" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "通知与协作" })).toBeInTheDocument();
    const appearanceHeading = screen.getByRole("heading", { name: "外观与工作台预设" });
    expect(screen.queryByRole("tablist", { name: "插件市场视图" })).not.toBeInTheDocument();
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    const catalogHeader = screen
      .getByRole("heading", { name: "插件市场" })
      .closest("header") as HTMLElement;
    expect(within(catalogHeader).getByText("插件")).toBeInTheDocument();

    const catalogRadio = screen.getByRole("radio", { name: /插件目录/ });
    const enabledRadio = screen.getByRole("radio", { name: /已启用/ });
    expect(catalogRadio).toHaveAttribute("aria-checked", "true");
    expect(enabledRadio).toHaveTextContent("2");
    expect(screen.queryByRole("radio", { name: "外观主题" })).not.toBeInTheDocument();

    const appearanceSection = appearanceHeading.closest("section") as HTMLElement;
    expect(within(appearanceSection).getByText("GitHub")).toBeInTheDocument();
    expect(within(appearanceSection).getByText("Sunset 自定义主题")).toBeInTheDocument();
    expect(within(appearanceSection).getAllByText("官方").length).toBeGreaterThan(0);
    expect(within(appearanceSection).getAllByText("第三方").length).toBeGreaterThan(0);
    expect(aiHeading.closest("section")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /筛选/ }));
    const categoryCombo = await screen.findByRole("combobox", { name: "插件类型" });
    await user.click(categoryCombo);
    await user.click(await screen.findByRole("option", { name: "外观主题" }));

    expect(await screen.findByText("类型")).toBeInTheDocument();
    expect(within(appearanceSection).getByText("GitHub")).toBeInTheDocument();
    expect(screen.queryByText("Ultralytics YOLO")).not.toBeInTheDocument();
    expect(within(appearanceSection).getByText("Sunset 自定义主题")).toBeInTheDocument();

    await user.click(enabledRadio);
    expect(await screen.findByRole("radio", { name: /已启用/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByText("GitHub")).toBeInTheDocument();
    expect(screen.queryByText("Sunset 自定义主题")).not.toBeInTheDocument();

    unmount();
    renderMarket("/plugins?tab=governance");
    expect(await screen.findByRole("radio", { name: "全部扩展点" })).toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "插件市场视图" })).not.toBeInTheDocument();
    const instancesHeader = screen
      .getByRole("heading", { name: "插件市场" })
      .closest("header") as HTMLElement;
    expect(within(instancesHeader).getByText("实例")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "AI 推理与训练" })).not.toBeInTheDocument();
  });

  it("keeps catalog visible underneath right-side drawer and closes cleanly on back", async () => {
    renderMarket("/plugins");
    const targetTitle = await screen.findByText("LibreYOLO 训练器");

    fireEvent.click(targetTitle);

    const drawer = await screen.findByRole("dialog", { name: "LibreYOLO 训练器" });
    expect(within(drawer).getByRole("tab", { name: "概览" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "AI 推理与训练" })).toBeInTheDocument();

    fireEvent.click(within(drawer).getByText("返回插件目录"));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "LibreYOLO 训练器" })).toBeNull();
    });
    expect(screen.getByRole("heading", { name: "AI 推理与训练" })).toBeInTheDocument();
  });

  it("updates both official repository and remote third-party plugins in one click and isolates partial failures", async () => {
    useAuthStore.setState({
      user: {
        id: "u-admin-combined-update",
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
        active_theme_plugin: "acme.theme.sunset",
        installed_frontend_plugins: ["acme.theme.sunset"],
        custom_url_plugins: [
          {
            plugin_id: "acme.theme.sunset",
            display_name: "Sunset 旧版主题",
            version: "1.0.0",
            publisher: "Acme Studio",
            license: "MIT",
            summary: "旧版第三方主题",
            source_url: "https://example.com/sunset",
            content_hash: "11111111111111111111111111111111",
            base_appearance: "dark",
            tokens: {
              "--sc-background": "#121212",
              "--sc-card": "#1c1c1c",
              "--sc-foreground": "#f3f4f6",
              "--sc-muted-foreground": "#9ca3af",
              "--sc-input": "#374151",
            },
          },
        ],
      },
    } as never);

    let customEntries = [
      {
        id: "entry-1",
        catalog_id: "acme.labelme",
        extension_point: "format_adapter" as const,
        source_type: "url" as const,
        source_url: "https://example.com/labelme",
        normalized_source: "https://example.com/labelme",
        pinned_ref: "direct",
        source_tier: "third_party" as const,
        display_name: "Acme LabelMe",
        version: "1.0.0",
        publisher: "Acme",
        license: "MIT",
        summary: "旧版适配器",
        homepage: "https://example.com/labelme",
        capabilities: ["import"],
        match_plugin_ids: ["acme.labelme"],
        manifest_plugin_id: "acme.labelme",
        runtime_format_id: null,
        protocol_version: "yoao-format-adapter/v1",
        artifact: null,
        icon_url: null,
        readme_markdown: null,
        readme_markdown_zh_cn: null,
        readme_markdown_en: null,
        install_markdown: null,
        install_markdown_zh_cn: null,
        install_markdown_en: null,
        projected_manifest: null,
        files: [],
        content_hash: "1".repeat(64),
        has_valid_manifest: true,
        install_eligible: true,
        revision: 1,
        created_by_id: null,
        updated_by_id: null,
        created_at: "2026-12-22T00:00:00Z",
        updated_at: "2026-12-22T00:00:00Z",
      },
      {
        id: "entry-2",
        catalog_id: "acme.broken",
        extension_point: "format_adapter" as const,
        source_type: "url" as const,
        source_url: "https://example.com/broken",
        normalized_source: "https://example.com/broken",
        pinned_ref: "direct",
        source_tier: "third_party" as const,
        display_name: "Broken Adapter",
        version: "1.0.0",
        publisher: "Acme",
        license: "MIT",
        summary: "无法连通的第三方适配器",
        homepage: "https://example.com/broken",
        capabilities: ["import"],
        match_plugin_ids: ["acme.broken"],
        manifest_plugin_id: "acme.broken",
        runtime_format_id: null,
        protocol_version: "yoao-format-adapter/v1",
        artifact: null,
        icon_url: null,
        readme_markdown: null,
        readme_markdown_zh_cn: null,
        readme_markdown_en: null,
        install_markdown: null,
        install_markdown_zh_cn: null,
        install_markdown_en: null,
        projected_manifest: null,
        files: [],
        content_hash: "2".repeat(64),
        has_valid_manifest: true,
        install_eligible: true,
        revision: 1,
        created_by_id: null,
        updated_by_id: null,
        created_at: "2026-12-22T00:00:00Z",
        updated_at: "2026-12-22T00:00:00Z",
      },
      {
        id: "entry-3",
        catalog_id: "acme.manual",
        extension_point: "format_adapter" as const,
        source_type: "manual" as const,
        source_url: null,
        normalized_source: null,
        pinned_ref: null,
        source_tier: "third_party" as const,
        display_name: "Manual Adapter",
        version: "1.0.0",
        publisher: "Acme",
        license: "MIT",
        summary: "手动录入不走远端刷新",
        homepage: null,
        capabilities: ["import"],
        match_plugin_ids: ["acme.manual"],
        manifest_plugin_id: null,
        runtime_format_id: null,
        protocol_version: null,
        artifact: null,
        icon_url: null,
        readme_markdown: null,
        readme_markdown_zh_cn: null,
        readme_markdown_en: null,
        install_markdown: null,
        install_markdown_zh_cn: null,
        install_markdown_en: null,
        projected_manifest: null,
        files: [],
        content_hash: "3".repeat(64),
        has_valid_manifest: false,
        install_eligible: false,
        revision: 1,
        created_by_id: null,
        updated_by_id: null,
        created_at: "2026-12-22T00:00:00Z",
        updated_at: "2026-12-22T00:00:00Z",
      },
    ];
    vi.spyOn(pluginsApi, "listCustomCatalog").mockImplementation(async () => customEntries);

    const warnSpy = vi.spyOn(toast, "warning");
    const syncSpy = vi.spyOn(pluginsApi, "syncRemoteCatalog").mockResolvedValue({
      source_repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      commit_sha: "def56781234567890",
      synced_at: "2026-12-15T04:00:00Z",
      cached: true,
      added_ids: [],
      updated_ids: ["libreyolo"],
      removed_ids: [],
      unchanged_count: 14,
      warnings: [],
      items: [],
    });

    const inspectSpy = vi.spyOn(pluginsApi, "inspectUrl").mockImplementation(async (sourceUrl) => {
      if (sourceUrl === "https://example.com/sunset") {
        return {
          ok: true,
          source_url: sourceUrl,
          normalized_source: `${sourceUrl}/manifest.json`,
          content_hash: "22222222222222222222222222222222",
          needs_approval: false,
          grants: [],
          files: [],
          manifest: {
            manifest_schema: "yoao-extension-manifest/v1",
            plugin_id: "acme.theme.sunset",
            display_name: "Sunset 新版主题",
            version: "2.0.0",
            extension_point: "theme",
            protocol_version: "yoao-theme/v1",
            capabilities: ["ui.theme.tokens"],
            publisher: "Acme Studio",
            license: "MIT",
            description: "升级后的第三方主题",
          },
          readme_markdown: "# Sunset v2",
          theme_tokens: {
            dark: {
              "--sc-background": "#101010",
              "--sc-card": "#1b1b1b",
              "--sc-foreground": "#f8fafc",
              "--sc-muted-foreground": "#94a3b8",
              "--sc-input": "#334155",
            },
          },
        };
      }
      throw new Error("unexpected inspectUrl");
    });

    const upsertSpy = vi
      .spyOn(pluginsApi, "upsertCustomCatalog")
      .mockImplementation(async (req) => {
        if (req.source_url === "https://example.com/labelme") {
          const updated = {
            ...customEntries[0],
            display_name: "Acme LabelMe v2",
            version: "2.1.0",
            revision: 2,
          };
          customEntries = [updated, customEntries[1], customEntries[2]];
          return { outcome: "updated", entry: updated };
        }
        throw new Error("远端源连接超时");
      });

    renderMarket("/plugins");

    expect(await screen.findByText("Sunset 旧版主题")).toBeInTheDocument();
    expect(screen.getByText("Acme LabelMe")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^更新$/ }));

    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(inspectSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(upsertSpy).toHaveBeenCalledTimes(2));
    expect(inspectSpy).toHaveBeenCalledWith("https://example.com/sunset");
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: "url",
        source_url: "https://example.com/labelme",
        expected_revision: 1,
      }),
    );
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: "url",
        source_url: "https://example.com/broken",
        expected_revision: 1,
      }),
    );

    expect(await screen.findByText("YOAO-Plugins@def5678")).toBeInTheDocument();
    expect(await screen.findByText("Sunset 新版主题")).toBeInTheDocument();
    expect(await screen.findByText("Acme LabelMe v2")).toBeInTheDocument();
    expect(authApi.updatePreferences).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("第三方插件更新 2/3"),
      expect.objectContaining({ description: expect.stringContaining("Broken Adapter") }),
    );
  });

  it("allows employee to click 更新 without calling admin-only syncRemoteCatalog", async () => {
    vi.spyOn(authApi, "getPreferences").mockResolvedValue({
      ui: {
        active_theme_plugin: null,
        installed_frontend_plugins: [],
        custom_url_plugins: [
          {
            plugin_id: "acme.theme.moss",
            display_name: "Moss 旧版",
            version: "1.0.0",
            publisher: "Acme",
            license: "MIT",
            summary: "旧版个人主题",
            source_url: "https://example.com/moss",
            content_hash: "44444444444444444444444444444444",
            base_appearance: "dark",
            tokens: {
              "--sc-background": "#121212",
              "--sc-card": "#1c1c1c",
              "--sc-foreground": "#f3f4f6",
              "--sc-muted-foreground": "#9ca3af",
              "--sc-input": "#374151",
            },
          },
        ],
      },
    } as never);

    const syncSpy = vi.spyOn(pluginsApi, "syncRemoteCatalog");
    const getCatalogSpy = vi.spyOn(pluginsApi, "getRemoteCatalog").mockResolvedValue({
      source_repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      commit_sha: "cafe123999",
      synced_at: "2026-12-15T05:00:00Z",
      cached: true,
      items: [],
      warnings: [],
    });
    const inspectSpy = vi.spyOn(pluginsApi, "inspectUrl").mockResolvedValue({
      ok: true,
      source_url: "https://example.com/moss",
      normalized_source: "https://example.com/moss/manifest.json",
      content_hash: "55555555555555555555555555555555",
      needs_approval: false,
      grants: [],
      files: [],
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        plugin_id: "acme.theme.moss",
        display_name: "Moss 新版",
        version: "1.2.0",
        extension_point: "theme",
        protocol_version: "yoao-theme/v1",
        capabilities: ["ui.theme.tokens"],
        publisher: "Acme",
        license: "MIT",
        description: "升级后的个人主题",
      },
      readme_markdown: "# Moss v1.2",
      theme_tokens: {
        dark: {
          "--sc-background": "#101614",
          "--sc-card": "#18221e",
          "--sc-foreground": "#f1f5f9",
          "--sc-muted-foreground": "#94a3b8",
          "--sc-input": "#334155",
        },
      },
    });

    renderMarket("/plugins");

    expect(await screen.findByText("Moss 旧版")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^更新$/ }));

    await waitFor(() => expect(inspectSpy).toHaveBeenCalledWith("https://example.com/moss"));
    expect(syncSpy).not.toHaveBeenCalled();
    expect(getCatalogSpy).toHaveBeenCalled();
    expect(await screen.findByText("Moss 新版")).toBeInTheDocument();
  });

  it("switches between Chinese and English README and collapsible INSTALL docs in 2-tab drawer", async () => {
    renderMarket("/plugins?plugin=yoao.theme.github");

    const drawer = await screen.findByRole("dialog", { name: "GitHub" });
    expect(within(drawer).getAllByText("README.zh-CN.md").length).toBeGreaterThanOrEqual(1);
    expect(
      within(drawer).getByRole("heading", { name: "GitHub Primer 主题插件" }),
    ).toBeInTheDocument();
    const licenseLink = within(drawer).getByRole("link", { name: "MIT" });
    expect(licenseLink).toHaveAttribute(
      "href",
      "https://github.com/YOAO-Labs/YOAO-Plugins/blob/main/LICENSE",
    );

    const localeGroup = within(drawer).getAllByRole("radiogroup", { name: "文档语言" })[0];
    fireEvent.click(within(localeGroup).getByRole("radio", { name: "English" }));

    expect(
      await within(drawer).findByRole("heading", { name: "GitHub Primer Theme Plugin" }),
    ).toBeInTheDocument();

    fireEvent.click(within(drawer).getByText("安装说明文档（INSTALL）"));
    expect(
      await within(drawer).findByRole("heading", { name: "GitHub Primer Theme Installation" }),
    ).toBeInTheDocument();

    const installLocaleGroups = within(drawer).getAllByRole("radiogroup", { name: "文档语言" });
    fireEvent.click(
      within(installLocaleGroups[installLocaleGroups.length - 1]).getByRole("radio", {
        name: "简体中文",
      }),
    );
    expect(
      await within(drawer).findByRole("heading", { name: "GitHub Primer 主题安装与启用" }),
    ).toBeInTheDocument();
  });

  it("renders synced remote bilingual README and INSTALL verbatim with pinned commit links", async () => {
    vi.spyOn(pluginsApi, "getRemoteCatalog").mockResolvedValue({
      source_repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      commit_sha: "abc1234567890def",
      synced_at: "2026-12-15T06:00:00Z",
      cached: true,
      warnings: [],
      items: [
        {
          catalog_id: "libreyolo",
          category: "inference",
          extension_point: "inference",
          scope_tier: "project",
          display_name: "LibreYOLO",
          version: "1.6.0",
          publisher: "YOAO Official",
          license: "MIT",
          source_tier: "official",
          summary: "Native LibreYOLO inference plugin.",
          capabilities: ["detection"],
          homepage:
            "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/inference/libreyolo",
          source_url:
            "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/inference/libreyolo",
          repo_path: "plugins/inference/libreyolo",
          commit_sha: "abc1234567890def",
          content_hash: "deadbeef1234567890",
          icon_url: null,
          readme_markdown:
            "# LibreYOLO 推理插件\n\n[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)\n\n中文介绍正文。\n\n采用 [MIT](../../../LICENSE)。",
          readme_markdown_zh_cn:
            "# LibreYOLO 推理插件\n\n[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)\n\n中文介绍正文。\n\n采用 [MIT](../../../LICENSE)。",
          readme_markdown_en:
            "# LibreYOLO Inference Plugin\n\nEnglish | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)\n\nEnglish overview body.\n\nLicensed under [MIT](../../../LICENSE).",
          install_markdown:
            "# LibreYOLO 安装指南\n\n[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)\n\n中文安装步骤。",
          install_markdown_zh_cn:
            "# LibreYOLO 安装指南\n\n[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)\n\n中文安装步骤。",
          install_markdown_en:
            "# LibreYOLO Installation\n\nEnglish | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)\n\nEnglish install steps.",
          raw_manifest_json: null,
          artifact: null,
          files: [
            {
              path: "README.zh-CN.md",
              role_label: "中文介绍文档",
              required: false,
              status: "valid",
              size_bytes: 96,
              detail: "UTF-8",
            },
            {
              path: "README.md",
              role_label: "英文介绍文档",
              required: false,
              status: "valid",
              size_bytes: 112,
              detail: "UTF-8",
            },
            {
              path: "INSTALL.zh-CN.md",
              role_label: "中文安装文档",
              required: false,
              status: "valid",
              size_bytes: 80,
              detail: "UTF-8",
            },
            {
              path: "INSTALL.md",
              role_label: "英文安装文档",
              required: false,
              status: "valid",
              size_bytes: 88,
              detail: "UTF-8",
            },
          ],
          theme_tokens: null,
          match_plugin_ids: ["libreyolo"],
        },
      ],
    });

    renderMarket("/plugins?plugin=libreyolo");

    const drawer = await screen.findByRole("dialog", { name: "LibreYOLO" });
    expect(await within(drawer).findByText("中文介绍正文。")).toBeInTheDocument();
    expect(within(drawer).getAllByText("README.zh-CN.md").length).toBeGreaterThanOrEqual(1);
    expect(within(drawer).getByRole("link", { name: "MIT" })).toHaveAttribute(
      "href",
      "https://github.com/YOAO-Labs/YOAO-Plugins/blob/abc1234567890def/LICENSE",
    );

    const localeGroup = within(drawer).getAllByRole("radiogroup", { name: "文档语言" })[0];
    fireEvent.click(within(localeGroup).getByRole("radio", { name: "English" }));
    expect(await within(drawer).findByText("English overview body.")).toBeInTheDocument();

    fireEvent.click(within(drawer).getByText("安装说明文档（INSTALL）"));
    expect(await within(drawer).findByText("English install steps.")).toBeInTheDocument();

    const installLocaleGroups = within(drawer).getAllByRole("radiogroup", { name: "文档语言" });
    fireEvent.click(
      within(installLocaleGroups[installLocaleGroups.length - 1]).getByRole("radio", {
        name: "简体中文",
      }),
    );
    expect(await within(drawer).findByText("中文安装步骤。")).toBeInTheDocument();
  });

  it("supports bilingual README and shows actionable empty state when third-party plugin lacks INSTALL docs", async () => {
    vi.spyOn(authApi, "getPreferences").mockResolvedValue({
      ui: {
        active_theme_plugin: null,
        installed_frontend_plugins: [],
        custom_url_plugins: [
          {
            plugin_id: "acme.theme.bilingual",
            display_name: "双语主题",
            version: "1.0.0",
            publisher: "Acme",
            license: "MIT",
            description: "双语第三方主题",
            source_url: "https://github.com/acme/yoao-theme-bilingual",
            content_hash: "88888888888888888888888888888888",
            base_appearance: "dark",
            tokens: {
              dark: {
                "--sc-background": "#121212",
                "--sc-card": "#1c1c1c",
                "--sc-foreground": "#f3f4f6",
                "--sc-muted-foreground": "#9ca3af",
                "--sc-input": "#374151",
              },
            },
            readme_markdown: "# 双语主题\n\n中文说明。",
            readme_markdown_zh_cn: "# 双语主题\n\n中文说明。",
            readme_markdown_en: "# Bilingual Theme\n\nEnglish description.",
          },
        ],
      },
    } as never);

    renderMarket("/plugins?plugin=acme.theme.bilingual");

    const drawer = await screen.findByRole("dialog", { name: "双语主题" });
    expect(await within(drawer).findByText("中文说明。")).toBeInTheDocument();
    const localeGroup = within(drawer).getByRole("radiogroup", { name: "文档语言" });
    fireEvent.click(within(localeGroup).getByRole("radio", { name: "English" }));
    expect(await within(drawer).findByText("English description.")).toBeInTheDocument();

    expect(within(drawer).queryByText("安装说明文档（INSTALL）")).toBeNull();
    fireEvent.click(within(drawer).getByRole("tab", { name: "配置" }));
    expect(
      await within(drawer).findByText("个人主题开关与 WCAG 2.2 对比度实测"),
    ).toBeInTheDocument();
  });

  it("hides setup tab for non-admin on notification channel and closes single-page bind + recommended events loop", async () => {
    vi.spyOn(pluginsApi, "getCatalogStatus").mockResolvedValue([
      {
        extension_point: "notification_channel",
        plugin_id: "feishu_dm",
        version: "1.0.0",
        display_name: "飞书私信",
        description: null,
        homepage: null,
        source_tier: "official",
        status: "active",
        capabilities: ["deliver", "verify_address"],
      },
    ]);
    vi.spyOn(notificationChannelsApi, "listUserChannels").mockResolvedValue([
      {
        channel_id: "feishu_dm",
        display_name: "飞书私信",
        description: null,
        homepage: null,
        source_tier: "official",
        mode: "builtin_org",
        builtin_driver: "feishu_dm",
        status: "active",
        capabilities: ["deliver", "verify_address"],
        address_schema: {
          type: "object",
          properties: {
            open_id: { type: "string", title: "飞书 Open ID", minLength: 4 },
          },
          required: ["open_id"],
        },
        bound: false,
        address: null,
        locale: "zh-CN",
        verified_at: null,
        updated_at: null,
      },
    ]);
    const upsertSpy = vi.spyOn(notificationChannelsApi, "upsertBinding").mockResolvedValue({
      channel_id: "feishu_dm",
      address: { open_id: "ou_test_user" },
      locale: "zh-CN",
      verified_at: null,
      updated_at: "2026-12-15T08:00:00Z",
    });
    const prefSpy = vi.spyOn(notificationsApi, "updatePreference").mockResolvedValue({ ok: true });

    renderMarket("/plugins?plugin=yoao-feishu-dm");

    const drawer = await screen.findByRole("dialog", { name: /飞书私信/ });
    expect(within(drawer).getAllByRole("tab")).toHaveLength(2);
    fireEvent.click(within(drawer).getByRole("tab", { name: "配置" }));

    const openIdInput = await within(drawer).findByLabelText(/飞书 Open ID/);
    fireEvent.change(openIdInput, { target: { value: "ou_test_user" } });
    fireEvent.click(within(drawer).getByRole("button", { name: "保存个人绑定" }));

    await waitFor(() => {
      expect(upsertSpy).toHaveBeenCalledWith("feishu_dm", {
        address: { open_id: "ou_test_user" },
        locale: "zh-CN",
      });
    });
    await waitFor(() => {
      expect(prefSpy).toHaveBeenCalledTimes(6);
    });
    expect(prefSpy).toHaveBeenCalledWith("task.rejected", {
      external_channels: { feishu_dm: true },
    });
  });

  it("configures, probes, and enables built-in org channel without container deployment controls", async () => {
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
    let savedConfig = false;
    vi.spyOn(notificationChannelsApi, "listAdmin").mockImplementation(async () => [
      {
        id: "ch-dingtalk-1",
        channel_id: "dingtalk_dm",
        display_name: "钉钉企业通知",
        description: null,
        homepage: null,
        source_tier: "official",
        mode: "builtin_org",
        builtin_driver: "dingtalk_dm",
        status: "disabled",
        revision: savedConfig ? 2 : 1,
        protocol_version: "yoao-builtin-org-channel/v1",
        capabilities: ["deliver", "verify_address"],
        address_schema: {
          type: "object",
          required: ["user_id"],
          properties: { user_id: { type: "string", title: "钉钉 UserId" } },
        },
        config_schema: {
          type: "object",
          required: ["app_key", "app_secret", "robot_code"],
          properties: {
            app_key: { type: "string", title: "AppKey", secret: false, minLength: 4 },
            app_secret: { type: "string", title: "AppSecret", secret: true, minLength: 8 },
            robot_code: { type: "string", title: "RobotCode", secret: false, minLength: 4 },
          },
        },
        has_config: savedConfig,
        config_hint: savedConfig ? "AppKey: ding****1234 · Robot: robo****5678" : null,
        needs_reauth: false,
        rate_limit_per_minute: 60,
        consecutive_auth_errors: 0,
        created_at: "2026-12-15T08:00:00Z",
        updated_at: "2026-12-15T08:00:00Z",
        disabled_at: null,
        retired_at: null,
      },
    ]);
    const updateSpy = vi
      .spyOn(notificationChannelsApi, "updateAdmin")
      .mockImplementation(async () => {
        savedConfig = true;
        return {} as never;
      });
    const probeSpy = vi.spyOn(notificationChannelsApi, "probeAdmin").mockResolvedValue({
      healthy: true,
      setup_ok: true,
      channel_id: "dingtalk_dm",
      display_name: "钉钉企业通知",
      protocol_version: "yoao-builtin-org-channel/v1",
      capabilities: ["deliver", "verify_address"],
      error: null,
      health_detail: { status: "ok" },
    });
    const enableSpy = vi
      .spyOn(notificationChannelsApi, "enableAdmin")
      .mockResolvedValue({} as never);

    renderMarket("/plugins?plugin=yoao-dingtalk-dm&pTab=setup");

    expect(await screen.findByText("组织应用凭据配置")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /宿主机容器一键部署/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /HTTP 直连端点接入/ })).toBeNull();

    const enableSwitch = screen.getByRole("switch", { name: "启用组织通知渠道：钉钉企业通知" });
    expect(enableSwitch).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/AppKey/), { target: { value: "ding_key_1234" } });
    fireEvent.change(screen.getByLabelText(/AppSecret/), { target: { value: "ding_secret_9999" } });
    fireEvent.change(screen.getByLabelText(/RobotCode/), { target: { value: "robot_code_5678" } });
    fireEvent.click(screen.getByRole("button", { name: "保存组织凭据" }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith("dingtalk_dm", {
        expected_revision: 1,
        config: {
          app_key: "ding_key_1234",
          app_secret: "ding_secret_9999",
          robot_code: "robot_code_5678",
        },
      });
    });

    expect(
      await screen.findByText("AppKey: ding****1234 · Robot: robo****5678"),
    ).toBeInTheDocument();
    const enabledSwitch = screen.getByRole("switch", { name: "启用组织通知渠道：钉钉企业通知" });
    await waitFor(() => {
      expect(enabledSwitch).toBeEnabled();
    });

    const probeBtn = screen.getByRole("button", { name: "验证凭据连通性" });
    await waitFor(() => {
      expect(probeBtn).toBeEnabled();
    });
    fireEvent.click(probeBtn);
    await waitFor(() => {
      expect(probeSpy).toHaveBeenCalledWith("dingtalk_dm");
    });
    expect((await screen.findAllByText(/凭据验证通过/)).length).toBeGreaterThanOrEqual(1);

    fireEvent.click(enabledSwitch);
    await waitFor(() => {
      expect(enableSpy).toHaveBeenCalledWith("dingtalk_dm", 2);
    });
  });

  it("supports zero-deploy personal channel secret binding and hides container deploy actions", async () => {
    useAuthStore.setState({
      user: {
        id: "u-anno",
        username: "anno",
        display_name: "标注员",
        email: "anno@example.com",
        role: "employee",
        is_active: true,
        permissions: [],
      } as never,
    });
    vi.spyOn(pluginsApi, "getCatalogStatus").mockResolvedValue([
      {
        extension_point: "notification_channel",
        plugin_id: "personal_wxpusher",
        version: "1.0.0",
        display_name: "微信推送 · WxPusher（个人免部署）",
        description: null,
        homepage: null,
        source_tier: "official",
        status: "active",
        capabilities: ["deliver", "verify_address"],
      },
    ]);
    vi.spyOn(notificationChannelsApi, "listUserChannels").mockResolvedValue([
      {
        channel_id: "personal_wxpusher",
        display_name: "微信推送 · WxPusher（个人免部署）",
        description: null,
        homepage: null,
        source_tier: "official",
        mode: "builtin_personal",
        builtin_driver: "wxpusher",
        status: "active",
        capabilities: ["deliver", "verify_address"],
        address_schema: {
          type: "object",
          required: ["uid"],
          properties: {
            uid: { type: "string", title: "WxPusher UID", minLength: 4 },
          },
        },
        secret_schema: {
          type: "object",
          required: ["app_token"],
          properties: {
            app_token: { type: "string", title: "WxPusher AppToken", maxLength: 160 },
          },
        },
        bound: false,
        address: null,
        has_secret: false,
        secret_hint: null,
        locale: "zh-CN",
        verified_at: null,
        updated_at: null,
        enabled_event_count: 0,
        total_event_count: 23,
      },
    ]);
    const upsertSpy = vi.spyOn(notificationChannelsApi, "upsertBinding").mockResolvedValue({
      channel_id: "personal_wxpusher",
      address: { uid: "UID_anno123" },
      has_secret: true,
      secret_hint: "AppToken AT_****8999",
      locale: "zh-CN",
      verified_at: null,
      updated_at: "2026-12-15T08:00:00Z",
    });

    renderMarket("/plugins?plugin=yoao-personal-wxpusher&pTab=subscribe");

    const drawer = await screen.findByRole("dialog", { name: /微信推送/ });
    const uidInput = await within(drawer).findByLabelText(/WxPusher UID/);
    const tokenInput = await within(drawer).findByLabelText(/WxPusher AppToken/);
    expect(tokenInput).toHaveAttribute("type", "password");

    fireEvent.change(uidInput, { target: { value: "UID_anno123" } });
    fireEvent.change(tokenInput, { target: { value: "AT_secretToken8999" } });
    fireEvent.click(screen.getByRole("button", { name: "保存个人绑定" }));

    await waitFor(() => {
      expect(upsertSpy).toHaveBeenCalledWith("personal_wxpusher", {
        address: { uid: "UID_anno123" },
        locale: "zh-CN",
        secrets: { app_token: "AT_secretToken8999" },
      });
    });
  });

  it("exposes logs, restart, and uninstall for managed uv_venv inference installations while keeping direct external services unmanaged", async () => {
    const user = userEvent.setup();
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

    const uvInstId = "aaaaaaaa-1111-2222-3333-444444444444";
    const directInstId = "bbbbbbbb-1111-2222-3333-444444444444";
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([
      {
        registry_id: uvInstId,
        installation: {
          installation_id: uvInstId,
          execution_mode: "uv_venv",
          source_tier: "official",
          status: "active",
          revision: 2,
          manifest: {
            plugin_id: "rapidocr",
            version: "1.2.0",
            display_name: "RapidOCR 受管进程",
            publisher: "YOAO Official",
            license: "Apache-2.0",
            execution_mode: "uv_venv",
            entrypoint: ["python", "server.py", "--port", "18105"],
            lockfile_sha256: "a".repeat(64),
            artifact: null,
            capabilities: ["inference", "ocr"],
            models: [
              {
                id: "ocr-v1",
                task: "ocr",
                is_interactive: false,
                supported_prompts: ["auto"],
                supported_inputs: ["image"],
                supported_geometric_outputs: ["bbox"],
              },
            ],
            pools: { ocr: { cap: 1 } },
            resource: { device: "cpu", memory_mb: 1024, gpu_memory_mb: 0 },
            allowed_asset_sources: [],
            managed_model_compatibility: [],
          },
          resource: {
            gpu_resource_id: null,
            physical_gpu_uuid: null,
            logical_device: "cpu",
          },
        },
        summary: {
          extension_point: "inference",
          plugin_id: "rapidocr",
          version: "1.2.0",
          display_name: "RapidOCR 受管进程",
          source_tier: "official",
          execution_mode: "uv_venv",
          status: "active",
          device: "cpu",
          locally_arbitrated_gpu: false,
        },
      },
      {
        registry_id: directInstId,
        installation: {
          installation_id: directInstId,
          execution_mode: "direct",
          source_tier: "third_party",
          status: "active",
          revision: 1,
          manifest: {
            plugin_id: "external.ocr",
            version: "1.0.0",
            display_name: "外部直连推理服务",
            publisher: "External",
            license: "MIT",
            execution_mode: "direct",
            artifact: null,
            capabilities: ["inference", "ocr"],
            models: [
              {
                id: "ext-ocr",
                task: "ocr",
                is_interactive: false,
                supported_prompts: ["auto"],
                supported_inputs: ["image"],
                supported_geometric_outputs: ["bbox"],
              },
            ],
            pools: { ocr: { cap: 1 } },
            resource: { device: "cpu", memory_mb: 1024, gpu_memory_mb: 0 },
            allowed_asset_sources: [],
            managed_model_compatibility: [],
          },
          resource: {
            gpu_resource_id: null,
            physical_gpu_uuid: null,
            logical_device: "cpu",
          },
        },
        summary: {
          extension_point: "inference",
          plugin_id: "external.ocr",
          version: "1.0.0",
          display_name: "外部直连推理服务",
          source_tier: "third_party",
          execution_mode: "direct",
          status: "active",
          device: "cpu",
          locally_arbitrated_gpu: false,
        },
      },
    ] as never);

    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: true,
      deployment: "bare-uv",
      runner_id: "runner-uv-1",
      endpoint_host: "127.0.0.1",
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18105],
      available_gpus: [],
      owned_installations: [uvInstId],
      docker_available: false,
      uv_available: true,
      execution_modes: ["uv_venv"],
      allowed_build_roots: ["/srv/yoao-packages"],
      requires_inspection: false,
      nodes: [
        {
          deployment: "bare-uv",
          runner_id: "runner-uv-1",
          endpoint_host: "127.0.0.1",
          hostname: "bare-uv",
          transport: "http",
          online: true,
          available: true,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18105],
          occupied_ports: [18105],
          free_ports: [],
          available_gpus: [],
          owned_installations: [uvInstId],
          docker_available: false,
          uv_available: true,
          execution_modes: ["uv_venv"],
          allowed_build_roots: ["/srv/yoao-packages"],
          requires_inspection: false,
          last_seen_at: new Date().toISOString(),
        },
      ],
      jobs: [],
    });

    const submitSpy = vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockResolvedValue({
      id: "job-uv-action-1",
      action: "logs_inference_container",
      status: "queued",
      phase: "queued",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "bare-uv",
      events: [],
      requires_inspection: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue({
      id: "job-uv-action-1",
      action: "logs_inference_container",
      status: "succeeded",
      phase: "complete",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "bare-uv",
      events: [],
      requires_inspection: false,
    });

    renderMarket("/plugins?tab=governance");

    expect(await screen.findByText("RapidOCR 受管进程")).toBeInTheDocument();
    expect(screen.getByText("外部直连推理服务")).toBeInTheDocument();

    const directMenuTrigger = screen.getByRole("button", {
      name: "更多操作：外部直连推理服务",
    });
    await user.click(directMenuTrigger);
    expect(screen.queryByRole("menuitem", { name: /日志/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /重启/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /卸载/ })).toBeNull();
    await user.keyboard("{Escape}");

    const uvMenuTrigger = screen.getByRole("button", {
      name: "更多操作：RapidOCR 受管进程",
    });
    await user.click(uvMenuTrigger);
    expect(screen.getByRole("menuitem", { name: "查看运行日志" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "重启受管进程" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "卸载" })).toBeInTheDocument();

    await user.click(screen.getByRole("menuitem", { name: "重启受管进程" }));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "start_inference_container",
          expected_deployment: "bare-uv",
          expected_runner_id: "runner-uv-1",
          manage_inference: {
            installation_id: uvInstId,
            expected_revision: 2,
          },
        }),
      );
    });
  });

  it("routes SSH-managed inference instances to SSH re-authorization modal instead of unauthenticated local container jobs", async () => {
    const user = userEvent.setup();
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

    const sshInstId = "12121212-3434-4567-89ab-cdef01234567";
    const pinnedFp = `SHA256:${"F".repeat(43)}`;

    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([
      {
        registry_id: sshInstId,
        installation: {
          installation_id: sshInstId,
          execution_mode: "container",
          source_tier: "official",
          status: "active",
          revision: 3,
          manifest: {
            plugin_id: "yoao.ocr.rapidocr",
            version: "1.2.0",
            display_name: "RapidOCR 远程受管实例",
            publisher: "YOAO Official",
            license: "Apache-2.0",
            execution_mode: "container",
            artifact: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"a".repeat(64)}`,
            capabilities: ["inference", "ocr"],
            models: [
              {
                id: "rapidocr-ppv4",
                task: "ocr",
                is_interactive: false,
                supported_prompts: ["auto"],
                supported_inputs: ["image"],
                supported_geometric_outputs: ["bbox"],
              },
            ],
            pools: { ocr: { cap: 2 } },
            resource: { device: "cpu", memory_mb: 1024, gpu_memory_mb: 0 },
            allowed_asset_sources: [],
            managed_model_compatibility: [],
          },
          resource: {
            gpu_resource_id: null,
            physical_gpu_uuid: null,
            logical_device: "cpu",
          },
        },
        summary: {
          extension_point: "inference",
          plugin_id: "yoao.ocr.rapidocr",
          version: "1.2.0",
          display_name: "RapidOCR 远程受管实例",
          source_tier: "official",
          execution_mode: "container",
          status: "active",
          device: "cpu",
          locally_arbitrated_gpu: false,
        },
      },
    ] as never);

    const pairedNodeId = "11111111-aaaa-4bbb-8ccc-dddddddddddd";
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({
      items: [
        {
          id: pairedNodeId,
          name: "ssh-node-50",
          ssh_host: "192.168.10.50",
          ssh_port: 22,
          ssh_username: "ubuntu",
          host_key_fingerprint: pinnedFp,
          host_key_type: "ssh-ed25519",
          ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest",
          ssh_key_fingerprint: "SHA256:keyfp",
          ssh_key_comment: "yoao",
          key_generation: 1,
          status: "paired",
          remote_cleanup_status: "none",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          has_private_key: true,
        },
      ],
    });
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: true,
      deployment: "local",
      runner_id: "runner-local-1",
      endpoint_host: "127.0.0.1",
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18100],
      available_gpus: [],
      owned_installations: [sshInstId],
      ssh_targets: [
        {
          installation_id: sshInstId,
          deployment: "local",
          remote_node_id: pairedNodeId,
          ssh_host: "192.168.10.50",
          ssh_port: 22,
          ssh_username: "ubuntu",
          expected_host_key_fingerprint: pinnedFp,
          runtime_mode: "container",
          host_port: 8005,
        },
      ],
      requires_inspection: false,
      nodes: [
        {
          deployment: "local",
          runner_id: "runner-local-1",
          endpoint_host: "127.0.0.1",
          hostname: "local",
          transport: "http",
          online: true,
          available: true,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18100],
          occupied_ports: [],
          free_ports: [18100],
          available_gpus: [],
          owned_installations: [sshInstId],
          ssh_targets: [
            {
              installation_id: sshInstId,
              deployment: "local",
              remote_node_id: pairedNodeId,
              ssh_host: "192.168.10.50",
              ssh_port: 22,
              ssh_username: "ubuntu",
              expected_host_key_fingerprint: pinnedFp,
              runtime_mode: "container",
              host_port: 8005,
            },
          ],
          requires_inspection: false,
          last_seen_at: new Date().toISOString(),
        },
      ],
      jobs: [],
    });

    const submitSpy = vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockResolvedValue({
      id: "job-ssh-manage-1",
      action: "manage_inference_ssh",
      status: "queued",
      phase: "queued",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      events: [],
      requires_inspection: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue({
      id: "job-ssh-manage-1",
      action: "manage_inference_ssh",
      status: "succeeded",
      phase: "complete",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      events: [],
      requires_inspection: false,
    });

    renderMarket("/plugins?tab=governance");

    expect(await screen.findByText("RapidOCR 远程受管实例")).toBeInTheDocument();
    expect(screen.getByText("SSH 远程受管")).toBeInTheDocument();
    expect(screen.getByText("192.168.10.50:8005")).toBeInTheDocument();

    const menuTrigger = screen.getByRole("button", {
      name: "更多操作：RapidOCR 远程受管实例",
    });
    await user.click(menuTrigger);
    expect(screen.getByRole("menuitem", { name: "查看运行日志" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "重启远程实例" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /更新预授权核验/ })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "卸载远程实例" })).toBeInTheDocument();

    await user.click(screen.getByRole("menuitem", { name: "重启远程实例" }));
    expect(screen.queryByLabelText("临时 SSH 密码")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "manage_inference_ssh",
          expected_deployment: "local",
          expected_runner_id: "runner-local-1",
          manage_ssh: expect.objectContaining({
            installation_id: sshInstId,
            expected_revision: 3,
            remote_node_id: pairedNodeId,
            operation: "restart",
          }),
        }),
      );
    });
  });

  it("uninstalls a pending SSH instance without requesting activation and restores retry drafts without secrets", async () => {
    const user = userEvent.setup();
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

    const preparedInstId = "89898989-3434-4567-89ab-cdef01234567";
    const lockedJobId = "90909090-1212-4567-89ab-cdef01234567";
    const retryableJobId = "70707070-1212-4567-89ab-cdef01234567";
    const pinnedFp = `SHA256:${"D".repeat(43)}`;

    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([
      {
        registry_id: preparedInstId,
        installation: {
          installation_id: preparedInstId,
          execution_mode: "container",
          source_tier: "official",
          status: "prepared",
          revision: 1,
          manifest: {
            plugin_id: "yoao.ocr.rapidocr",
            version: "1.2.0",
            display_name: "RapidOCR 待核查远端实例",
            publisher: "YOAO Official",
            license: "Apache-2.0",
            execution_mode: "container",
            artifact: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"b".repeat(64)}`,
            capabilities: ["inference", "ocr"],
            models: [
              {
                id: "rapidocr-ppv4",
                task: "ocr",
                is_interactive: false,
                supported_prompts: ["auto"],
                supported_inputs: ["image"],
                supported_geometric_outputs: ["bbox"],
              },
            ],
            pools: { ocr: { cap: 2 } },
            resource: { device: "cpu", memory_mb: 1024, gpu_memory_mb: 0 },
            allowed_asset_sources: [],
            managed_model_compatibility: [],
          },
          resource: {
            gpu_resource_id: null,
            physical_gpu_uuid: null,
            logical_device: "cpu",
          },
        },
        summary: {
          extension_point: "inference",
          plugin_id: "yoao.ocr.rapidocr",
          version: "1.2.0",
          display_name: "RapidOCR 待核查远端实例",
          source_tier: "official",
          execution_mode: "container",
          status: "prepared",
          device: "cpu",
          locally_arbitrated_gpu: false,
        },
      },
    ] as never);

    const pendingNodeId = "22222222-aaaa-4bbb-8ccc-dddddddddddd";
    const retryNodeId = "33333333-aaaa-4bbb-8ccc-dddddddddddd";
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({
      items: [
        {
          id: pendingNodeId,
          name: "ssh-node-95",
          ssh_host: "192.168.10.95",
          ssh_port: 22,
          ssh_username: "ubuntu",
          host_key_fingerprint: pinnedFp,
          host_key_type: "ssh-ed25519",
          ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest",
          ssh_key_fingerprint: "SHA256:keyfp",
          ssh_key_comment: "yoao",
          key_generation: 1,
          status: "paired",
          remote_cleanup_status: "none",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          has_private_key: true,
        },
        {
          id: retryNodeId,
          name: "ssh-node-88",
          ssh_host: "192.168.10.88",
          ssh_port: 2222,
          ssh_username: "deployer",
          host_key_fingerprint: pinnedFp,
          host_key_type: "ssh-ed25519",
          ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest2",
          ssh_key_fingerprint: "SHA256:keyfp2",
          ssh_key_comment: "yoao",
          key_generation: 1,
          status: "paired",
          remote_cleanup_status: "none",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          has_private_key: true,
        },
      ],
    });
    const statusMock = vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: false,
      deployment: "local",
      runner_id: "runner-local-1",
      endpoint_host: "127.0.0.1",
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18100],
      available_gpus: [],
      owned_installations: [preparedInstId],
      ssh_targets: [
        {
          installation_id: preparedInstId,
          deployment: "local",
          remote_node_id: pendingNodeId,
          ssh_host: "192.168.10.95",
          ssh_port: 22,
          ssh_username: "ubuntu",
          expected_host_key_fingerprint: pinnedFp,
          runtime_mode: "container",
          host_port: 8015,
        },
      ],
      requires_inspection: true,
      nodes: [
        {
          deployment: "local",
          runner_id: "runner-local-1",
          endpoint_host: "127.0.0.1",
          hostname: "local",
          transport: "http",
          online: true,
          available: false,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18100],
          occupied_ports: [],
          free_ports: [18100],
          available_gpus: [],
          owned_installations: [preparedInstId],
          ssh_targets: [
            {
              installation_id: preparedInstId,
              pending_start_job_id: lockedJobId,
              deployment: "local",
              remote_node_id: pendingNodeId,
              ssh_host: "192.168.10.95",
              ssh_port: 22,
              ssh_username: "ubuntu",
              expected_host_key_fingerprint: pinnedFp,
              runtime_mode: "container",
              host_port: 8015,
            },
          ],
          requires_inspection: true,
          last_seen_at: new Date().toISOString(),
        },
        {
          deployment: "clean-node",
          runner_id: "runner-clean-1",
          endpoint_host: "127.0.0.2",
          hostname: "clean-node",
          transport: "http",
          online: true,
          available: true,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18101],
          occupied_ports: [],
          free_ports: [18101],
          available_gpus: [],
          owned_installations: [],
          ssh_targets: [],
          requires_inspection: false,
          last_seen_at: new Date().toISOString(),
        },
      ],
      jobs: [
        {
          id: lockedJobId,
          action: "deploy_inference_ssh",
          status: "failed",
          phase: "preparing",
          created_at: "2026-12-18T10:00:00Z",
          updated_at: "2026-12-18T10:01:00Z",
          deployment: "local",
          request_summary: {
            catalog_id: "rapidocr",
            name: "remote-drop-ocr",
            remote_node_id: pendingNodeId,
            ssh_host: "192.168.10.95",
            ssh_port: 22,
            ssh_username: "ubuntu",
            expected_host_key_fingerprint: pinnedFp,
            runtime_mode: "container",
            host_port: 8015,
          },
          events: [],
          requires_inspection: true,
        },
        {
          id: retryableJobId,
          action: "deploy_inference_ssh",
          status: "failed",
          phase: "validating",
          created_at: "2026-12-18T09:00:00Z",
          updated_at: "2026-12-18T09:01:00Z",
          deployment: "clean-node",
          request_summary: {
            catalog_id: "rapidocr",
            name: "remote-retry-ocr",
            remote_node_id: retryNodeId,
            runtime_mode: "container",
            image: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"c".repeat(64)}`,
            host_port: 8025,
            source_tier: "official",
          },
          events: [],
          error: "preflight failed before launch",
          requires_inspection: false,
        },
      ],
    });

    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      total: 2,
      has_more: false,
      next_cursor: null,
      items: [
        {
          id: lockedJobId,
          action: "deploy_inference_ssh",
          status: "failed",
          phase: "preparing",
          created_at: "2026-12-18T10:00:00Z",
          updated_at: "2026-12-18T10:01:00Z",
          deployment: "local",
          request_summary: {
            catalog_id: "rapidocr",
            name: "remote-drop-ocr",
            remote_node_id: pendingNodeId,
            ssh_host: "192.168.10.95",
            ssh_port: 22,
            ssh_username: "ubuntu",
            expected_host_key_fingerprint: pinnedFp,
            runtime_mode: "container",
            host_port: 8015,
          },
          requires_inspection: true,
          inspection_kind: "ssh_launch_pending",
          can_acknowledge: false,
          can_delete: false,
          catalog_id: "rapidocr",
        },
        {
          id: retryableJobId,
          action: "deploy_inference_ssh",
          status: "failed",
          phase: "validating",
          created_at: "2026-12-18T09:00:00Z",
          updated_at: "2026-12-18T09:01:00Z",
          deployment: "clean-node",
          request_summary: {
            catalog_id: "rapidocr",
            name: "remote-retry-ocr",
            remote_node_id: retryNodeId,
            runtime_mode: "container",
            image: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"c".repeat(64)}`,
            host_port: 8025,
            source_tier: "official",
          },
          error: "preflight failed before launch",
          requires_inspection: false,
          inspection_kind: null,
          can_acknowledge: false,
          can_delete: true,
          catalog_id: "rapidocr",
        },
      ],
    });

    vi.spyOn(adminPluginDeploymentsApi, "resolveTarget").mockResolvedValue({
      plugin_id: "rapidocr",
      version: "1.2.0",
      license: "Apache-2.0",
      target: { os: "linux", arch: "amd64", device: "cpu", execution_mode: "container" },
      execution_mode: "container",
      supported_targets: [],
      resolved_image: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"c".repeat(64)}`,
      weights: [],
    });
    const submitSpy = vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockResolvedValue({
      id: "job-reconcile-1",
      action: "manage_inference_ssh",
      status: "queued",
      phase: "queued",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      events: [],
      requires_inspection: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockImplementation(async (jobId) => {
      if (jobId === retryableJobId) {
        return {
          id: retryableJobId,
          action: "deploy_inference_ssh",
          status: "failed",
          phase: "validating",
          created_at: "2026-12-18T09:00:00Z",
          updated_at: "2026-12-18T09:01:00Z",
          deployment: "clean-node",
          request_summary: {
            catalog_id: "rapidocr",
            name: "remote-retry-ocr",
            remote_node_id: retryNodeId,
            runtime_mode: "container",
            image: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"c".repeat(64)}`,
            host_port: 8025,
            source_tier: "official",
          },
          events: [],
          error: "preflight failed before launch",
          requires_inspection: false,
        };
      }
      return {
        id: jobId,
        action: "manage_inference_ssh",
        status: "succeeded",
        phase: "complete",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        deployment: "local",
        events: [],
        requires_inspection: false,
      };
    });

    const { unmount } = renderMarket("/plugins?tab=governance");
    expect(await screen.findByText("RapidOCR 待核查远端实例")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "更多操作：RapidOCR 待核查远端实例" }));
    await user.click(screen.getByRole("menuitem", { name: "卸载远程实例" }));

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "manage_inference_ssh",
          expected_deployment: "local",
          manage_ssh: expect.objectContaining({
            installation_id: preparedInstId,
            remote_node_id: pendingNodeId,
            operation: "uninstall",
          }),
        }),
      );
    });

    expect(submitSpy.mock.calls[0][0].manage_ssh).not.toHaveProperty("reconcile_job_id");
    unmount();
    statusMock.mockClear();

    renderMarket("/plugins?plugin=rapidocr&pTab=setup");
    expect(await screen.findByText(/70707070 · deploy_inference_ssh/)).toBeInTheDocument();
    expect(
      within(screen.getByRole("row", { name: /90909090/ })).queryByText("修改重试"),
    ).toBeNull();
    const viewButtons = screen.getAllByRole("button", { name: "查看进度与日志" });
    await user.click(viewButtons[viewButtons.length - 1]);

    const retryBtn = await screen.findByRole("button", { name: "修改参数并重试" });
    await user.click(retryBtn);

    expect(await screen.findByText("ssh-node-88")).toBeInTheDocument();
    const storedDraft = window.sessionStorage.getItem("yoao:plugin-deploy-draft:v1:rapidocr") ?? "";
    expect(storedDraft).toContain(retryNodeId);
    expect(storedDraft).not.toContain("ssh_password");
    expect(storedDraft).not.toContain("ssh_private_key");
  });

  it.each([
    ["logs", "查看运行日志"],
    ["stop", "停止未决远程实例"],
    ["recover", "恢复并启用远程实例"],
    ["detail", "恢复并启用远程实例"],
    ["foreign", "查看运行日志"],
  ])("binds only explicit recovery to the pending SSH restart: %s", async (operation, menu) => {
    const user = userEvent.setup();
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

    const disabledInstId = "77777777-3434-4567-89ab-cdef01234567";
    const pendingRestartJobId = "88888888-1212-4567-89ab-cdef01234567";
    const remoteNodeId = "44444444-aaaa-4bbb-8ccc-dddddddddddd";
    const pinnedFp = `SHA256:${"E".repeat(43)}`;

    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({
      items: [
        {
          id: remoteNodeId,
          name: "ssh-node-99",
          ssh_host: "192.168.10.99",
          ssh_port: 22,
          ssh_username: "deployer",
          host_key_fingerprint: pinnedFp,
          host_key_type: "ssh-ed25519",
          ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest",
          ssh_key_fingerprint: "SHA256:keyfp",
          ssh_key_comment: "yoao",
          key_generation: 1,
          status: "paired",
          remote_cleanup_status: "none",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          has_private_key: true,
        },
      ],
    });
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([
      {
        registry_id: disabledInstId,
        installation: {
          installation_id: disabledInstId,
          execution_mode: "container",
          source_tier: "official",
          status: "disabled",
          revision: 4,
          manifest: {
            plugin_id: "yoao.ocr.rapidocr",
            version: "1.2.0",
            display_name: "RapidOCR 重启失联实例",
            publisher: "YOAO Official",
            license: "Apache-2.0",
            execution_mode: "container",
            artifact: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"b".repeat(64)}`,
            capabilities: ["inference", "ocr"],
            models: [
              {
                id: "rapidocr-ppv4",
                task: "ocr",
                is_interactive: false,
                supported_prompts: ["auto"],
                supported_inputs: ["image"],
                supported_geometric_outputs: ["bbox"],
              },
            ],
            pools: { ocr: { cap: 2 } },
            resource: { device: "cpu", memory_mb: 1024, gpu_memory_mb: 0 },
            allowed_asset_sources: [],
            managed_model_compatibility: [],
          },
          resource: {
            gpu_resource_id: null,
            physical_gpu_uuid: null,
            logical_device: "cpu",
          },
        },
        summary: {
          extension_point: "inference",
          plugin_id: "yoao.ocr.rapidocr",
          version: "1.2.0",
          display_name: "RapidOCR 重启失联实例",
          source_tier: "official",
          execution_mode: "container",
          status: "disabled",
          device: "cpu",
          locally_arbitrated_gpu: false,
        },
      } as never,
    ]);
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: false,
      deployment: "local",
      runner_id: "runner-r3-ui",
      endpoint_host: "127.0.0.1",
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18220],
      available_gpus: [],
      owned_installations: [disabledInstId],
      ssh_targets: [
        {
          installation_id: disabledInstId,
          deployment: "local",
          remote_node_id: remoteNodeId,
          ssh_host: "192.168.10.99",
          ssh_port: 22,
          ssh_username: "deployer",
          expected_host_key_fingerprint: pinnedFp,
          runtime_mode: "container",
          host_port: 18220,
        },
      ],
      requires_inspection: true,
      nodes: [
        {
          deployment: "local",
          runner_id: "runner-r3-ui",
          endpoint_host: "127.0.0.1",
          hostname: "local",
          transport: "http",
          online: true,
          available: false,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18220],
          occupied_ports: [],
          free_ports: [18220],
          available_gpus: [],
          owned_installations: [disabledInstId],
          ssh_targets: [
            {
              installation_id: disabledInstId,
              pending_start_job_id: pendingRestartJobId,
              deployment: "local",
              remote_node_id: remoteNodeId,
              ssh_host: "192.168.10.99",
              ssh_port: 22,
              ssh_username: "deployer",
              expected_host_key_fingerprint: pinnedFp,
              runtime_mode: "container",
              host_port: 18220,
            },
          ],
          requires_inspection: true,
          last_seen_at: new Date().toISOString(),
        },
      ],
      jobs: [
        {
          id: pendingRestartJobId,
          deployment: "local",
          action: "manage_inference_ssh",
          status: "failed",
          phase: "activating",
          requires_inspection: true,
          created_at: "2026-12-19T00:00:00Z",
          updated_at: "2026-12-19T00:00:05Z",
          request_summary: {
            installation_id: operation === "foreign" ? "another-installation" : disabledInstId,
            expected_host_key_fingerprint: pinnedFp,
            ssh_host: "192.168.10.99",
            ssh_port: 22,
            runtime_mode: "container",
            operation: "restart",
          },
          events: [],
        },
      ],
    } as never);
    const completedJob = {
      id: "new-reconcile-job-1",
      deployment: "local",
      action: "manage_inference_ssh",
      status: "succeeded",
      phase: "complete",
      created_at: "2026-12-19T00:01:00Z",
      updated_at: "2026-12-19T00:01:00Z",
      events: [],
      requires_inspection: false,
    };
    const submitSpy = vi
      .spyOn(adminPluginDeploymentsApi, "submitJob")
      .mockResolvedValue(completedJob as never);
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue(completedJob as never);

    if (operation === "detail") {
      renderMarket(`/plugins?tab=governance&detail=inference:${disabledInstId}`);
      const section = await screen.findByRole("region", { name: "SSH 启动结果未决" });
      expect(section).toHaveTextContent(pendingRestartJobId.slice(0, 8));
      expect(within(section).getByRole("button", { name: "卸载远程实例" })).toBeEnabled();
      expect(submitSpy).not.toHaveBeenCalled();
      await user.click(within(section).getByRole("button", { name: menu }));
      await waitFor(() => expect(submitSpy).toHaveBeenCalledOnce());
      expect(submitSpy.mock.calls[0][0].manage_ssh).toMatchObject({
        installation_id: disabledInstId,
        operation: "recover",
        reconcile_job_id: pendingRestartJobId,
      });
      return;
    }
    renderMarket("/plugins?tab=governance");
    expect(await screen.findByText("RapidOCR 重启失联实例")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "更多操作：RapidOCR 重启失联实例" }));
    if (operation === "foreign") {
      expect(screen.queryByRole("menuitem", { name: /恢复并启用/ })).not.toBeInTheDocument();
      await user.click(screen.getByRole("menuitem", { name: menu }));
      expect(submitSpy).not.toHaveBeenCalled();
      return;
    }
    await user.click(screen.getByRole("menuitem", { name: menu }));
    await waitFor(() => expect(submitSpy).toHaveBeenCalledOnce());
    const request = submitSpy.mock.calls[0][0].manage_ssh;
    expect(request).toMatchObject({
      installation_id: disabledInstId,
      operation,
      expected_revision: 4,
      remote_node_id: remoteNodeId,
    });
    if (operation === "recover") expect(request?.reconcile_job_id).toBe(pendingRestartJobId);
    else expect(request).not.toHaveProperty("reconcile_job_id");
  });

  it("does not mount or poll remote inference data channels on /plugins catalog or enabled views", async () => {
    useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
    const listSpy = vi.spyOn(adminInferenceDataChannelsApi, "listChannels");
    const getSpy = vi.spyOn(adminInferenceDataChannelsApi, "getChannel");

    renderMarket("/plugins");
    expect(await screen.findByRole("heading", { name: "插件市场" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "样本回程诊断" })).not.toBeInTheDocument();
    expect(listSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();

    cleanup();
    renderMarket("/plugins?view=enabled");
    expect(await screen.findByRole("heading", { name: "插件市场" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "样本回程诊断" })).not.toBeInTheDocument();
    expect(listSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("orders domains by role (!isManager prioritizes personal domains; super_admin & project_admin keep manager order)", async () => {
    vi.spyOn(pluginsApi, "listManageableInstances").mockResolvedValue([]);
    for (const [role, expectedOrder] of [
      ["super_admin", ["AI 推理与训练", "数据与格式扩展", "通知与协作", "外观与工作台预设"]],
      ["project_admin", ["AI 推理与训练", "数据与格式扩展", "通知与协作", "外观与工作台预设"]],
      ["employee", ["外观与工作台预设", "通知与协作", "数据与格式扩展", "AI 推理与训练"]],
      ["viewer", ["外观与工作台预设", "通知与协作", "数据与格式扩展", "AI 推理与训练"]],
    ] as const) {
      useAuthStore.setState({
        user: {
          id: `u-${role}`,
          username: role,
          display_name: role,
          email: `${role}@example.com`,
          role,
          is_active: true,
          permissions: [],
        } as never,
      });

      const { unmount } = renderMarket("/plugins");
      await screen.findByRole("heading", { name: expectedOrder[0] });
      const headings = screen
        .getAllByRole("heading", { level: 2 })
        .map((h) => h.textContent?.trim());
      expect(headings).toEqual([...expectedOrder]);
      unmount();
    }
  });

  it("fires zero ml-integrations and settings/plugins queries during super_admin cold catalog and README browse", async () => {
    useAuthStore.setState({
      user: {
        id: "u-admin-cold",
        username: "admin",
        display_name: "超级管理员",
        email: "admin@example.com",
        role: "super_admin",
        is_active: true,
        permissions: [],
      } as never,
    });
    const infListSpy = vi.spyOn(adminInferencePluginsApi, "list");
    const topologySpy = vi.spyOn(adminMlIntegrationsApi, "topology");
    const listAllSpy = vi.spyOn(adminMlIntegrationsApi, "listAll");
    const gpuSpy = vi.spyOn(adminMlIntegrationsApi, "gpuResources");
    const overviewSpy = vi.spyOn(adminMlIntegrationsApi, "overview");
    const snapshotSpy = vi.spyOn(adminMlIntegrationsApi, "runtimeSnapshot");
    const settingsSpy = vi.spyOn(pluginSettingsApi, "get");

    renderMarket("/plugins");
    expect(await screen.findByRole("heading", { name: "AI 推理与训练" })).toBeInTheDocument();
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "详情：Ultralytics YOLO" }));
    expect(await screen.findByRole("tab", { name: "概览" })).toBeInTheDocument();

    expect(infListSpy).not.toHaveBeenCalled();
    expect(topologySpy).not.toHaveBeenCalled();
    expect(listAllSpy).not.toHaveBeenCalled();
    expect(gpuSpy).not.toHaveBeenCalled();
    expect(overviewSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(settingsSpy).not.toHaveBeenCalled();
  });

  it("keeps ActiveThemePluginHost as sole theme injector across route switches without clearing style", async () => {
    useAuthStore.setState({
      token: "tok",
      user: {
        id: "u-emp-theme",
        username: "emp",
        display_name: "标注员",
        email: "emp@example.com",
        role: "employee",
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

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        { path: "/plugins", element: <PluginMarketPage /> },
        { path: "/overview", element: <div>Overview Page</div> },
      ],
      { initialEntries: ["/plugins"] },
    );

    render(
      <QueryClientProvider client={qc}>
        <ActiveThemePluginHost />
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const githubSwitch = await screen.findByRole("switch", { name: "开关：GitHub" });
    fireEvent.click(githubSwitch);

    await waitFor(() => {
      expect(document.getElementById("yoao-active-theme-plugin")?.textContent).toContain("#ffffff");
    });

    await router.navigate("/overview");
    expect(await screen.findByText("Overview Page")).toBeInTheDocument();
    expect(document.getElementById("yoao-active-theme-plugin")?.textContent).toContain("#ffffff");
  });

  it("fixes /models dead links to /model-market?tab=registry&registry_view=projects for URL and manual inference entries", async () => {
    const { toCatalogManifestFromUrl } = await import("./UrlPluginInstallModal");
    const fromUrl = toCatalogManifestFromUrl({
      ok: true,
      source_url: "https://github.com/acme/inf-v2",
      normalized_source: "github:acme/inf-v2@main",
      needs_approval: true,
      grants: [],
      files: [],
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        plugin_id: "acme.inf",
        display_name: "Acme Inf",
        version: "1.0.0",
        extension_point: "inference",
        protocol_version: "yoao-inference/v2",
        capabilities: ["detection"],
        publisher: "Acme",
        license: "MIT",
        description: "Acme inference plugin",
      },
      raw_manifest_json: "{}",
    });
    expect(fromUrl?.category).toBe("inference");
    if (fromUrl?.category === "inference") {
      expect(fromUrl.backendBinding.projectActionHref).toBe(
        "/model-market?tab=registry&registry_view=projects",
      );
    }
  });

  it("persists selected projects across deployment modal close and reopen until job finishes", async () => {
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
    vi.spyOn(pluginsApi, "listManageableProjects").mockResolvedValue({
      edition: "team",
      items: [
        {
          id: "proj-keep-1",
          name: "检测项目甲",
          data_type: "image",
          compatible: true,
          incompatible_reason: null,
        },
      ],
    });
    const enableSpy = vi.spyOn(adminPluginDeploymentsApi, "enableJobProjects").mockResolvedValue({
      id: "job-persist-1",
      action: "deploy_inference_container",
      status: "succeeded",
      phase: "complete",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:06Z",
      deployment: "local-host",
      request_summary: { catalog_id: "libreyolo" },
      events: [],
      error: null,
      result: {
        installation_id: "inst-1",
        registry_id: "reg-1",
        pool_id: "pool-1",
        status: "active",
      },
      project_authorization_scope: {
        target_project_ids: ["proj-keep-1"],
        installation_id: "inst-1",
        pool_id: "pool-1",
        items: [{ project_id: "proj-keep-1", status: "succeeded", error: null }],
      },
      requires_inspection: false,
    });
    const digestImage = `ghcr.io/yoao-labs/libreyolo@sha256:${"a".repeat(64)}`;
    vi.spyOn(adminPluginDeploymentsApi, "resolveTarget").mockResolvedValue({
      plugin_id: "libreyolo",
      license: "MIT",
      execution_mode: "container",
      target: { os: "linux", arch: "amd64", device: "cpu" },
      supported_targets: [],
      resolved_image: digestImage,
      digest: `sha256:${"a".repeat(64)}`,
      weights: [],
      suggested_host_port: 18100,
      selected_deployment: "local-host",
      single_target_auto: true,
    });
    let jobSubmitted = false;
    let jobFinished = false;
    const makeJobSnapshot = () => ({
      id: "job-persist-1",
      action: "deploy_inference_container" as const,
      status: (jobFinished ? "succeeded" : "running") as "succeeded" | "running",
      phase: (jobFinished ? "complete" : "pulling") as "complete" | "pulling",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:05Z",
      deployment: "local-host",
      request_summary: { catalog_id: "libreyolo" },
      events: [],
      error: null,
      result: jobFinished
        ? { installation_id: "inst-1", registry_id: "reg-1", pool_id: "pool-1", status: "active" }
        : null,
      project_authorization_scope: {
        target_project_ids: ["proj-keep-1"],
        installation_id: jobFinished ? "inst-1" : null,
        pool_id: jobFinished ? "pool-1" : null,
        items: [{ project_id: "proj-keep-1", status: "pending" as const, error: null }],
      },
      requires_inspection: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockImplementation(async () => ({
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
      nodes: [
        {
          deployment: "local-host",
          runner_id: "runner-42",
          endpoint_host: "127.0.0.1",
          hostname: "local",
          host_os: "linux",
          host_arch: "amd64",
          transport: "local",
          online: true,
          available: true,
          allowed_image_hosts: ["ghcr.io"],
          docker_network: "yoao-plugins",
          allowed_ports: [18100],
          occupied_ports: [],
          free_ports: [18100],
          available_gpus: [],
          owned_installations: [],
          catalog_images: [],
          requires_inspection: false,
          last_seen_at: "2026-12-14T10:00:00Z",
        },
      ],
      jobs: jobSubmitted ? [makeJobSnapshot()] : [],
    }));
    vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockImplementation(async () => {
      jobSubmitted = true;
      return makeJobSnapshot();
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockImplementation(async () =>
      makeJobSnapshot(),
    );

    const first = renderMarket("/plugins?plugin=libreyolo&pTab=setup");
    fireEvent.click(await screen.findByRole("button", { name: /部署推理服务（uv 或容器）/ }));
    expect(await screen.findByText("部署器在线")).toBeInTheDocument();
    fireEvent.click(await screen.findByLabelText(/检测项目甲/));
    await waitFor(() => expect(adminPluginDeploymentsApi.resolveTarget).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "一键安装容器" }));
    await waitFor(() =>
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({ target_project_ids: ["proj-keep-1"] }),
      ),
    );
    first.unmount();

    window.sessionStorage.clear();
    jobFinished = true;
    renderMarket("/plugins?plugin=libreyolo&pTab=setup");
    fireEvent.click(await screen.findByRole("button", { name: /部署推理服务（uv 或容器）/ }));
    await waitFor(() => {
      expect(enableSpy).toHaveBeenCalledWith("job-persist-1");
    });
  });

  it("shows recovery backoff and lets an admin acknowledge the matching inspection", async () => {
    const user = userEvent.setup();
    useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
    const installation = buildInstallation("gpu-1", 3, "disabled");
    installation.installation.desired_state = "running";
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([installation]);
    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      total: 0,
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({ items: [] });
    const queued = buildJob({
      action: "recover_inference_container",
      request_summary: { installation_id: "gpu-1" },
      attempt_count: 2,
      max_attempts: 5,
      next_attempt_at: "2026-12-22T10:05:00Z",
    });
    const blocked = buildJob({
      ...queued,
      status: "failed",
      requires_inspection: true,
      next_attempt_at: null,
      blocker_code: "evidence_conflict",
    });
    const status = {
      available: true,
      allowed_image_hosts: [],
      allowed_ports: [],
      available_gpus: [],
      owned_installations: ["gpu-1"],
      requires_inspection: false,
      jobs: [queued],
    };
    const getStatus = vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue(status);
    const acknowledge = vi
      .spyOn(adminPluginDeploymentsApi, "acknowledgeJob")
      .mockResolvedValue({ ...blocked, requires_inspection: false });

    renderMarket("/plugins?tab=governance");
    expect(await screen.findByText("退避等待（2/5）")).toBeInTheDocument();
    expect(screen.getByText("期望运行")).toBeInTheDocument();

    getStatus.mockResolvedValue({
      ...status,
      jobs: [
        buildJob({ ...blocked, id: "other", request_summary: { installation_id: "gpu-2" } }),
        blocked,
      ],
    });
    await user.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("阻塞：需人工核查")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "RapidOCR gpu-1" }));
    const section = await screen.findByRole("region", { name: "三态治理与异常恢复" });
    expect(within(section).getByText("离线终止或镜像证据冲突，需人工核查")).toBeInTheDocument();
    await user.click(within(section).getByRole("button", { name: "确认已核查并解除阻塞" }));
    await waitFor(() => expect(acknowledge).toHaveBeenCalledWith(blocked.id));
  });

  it("supports single-confirmation async removal with 正在移除 and 继续核对 for uncertain jobs", async () => {
    const user = userEvent.setup();
    useAuthStore.setState({
      user: {
        id: "u-admin-remove",
        username: "admin",
        display_name: "超级管理员",
        email: "admin@example.com",
        role: "super_admin",
        is_active: true,
        permissions: [],
      } as never,
    });

    const instId = "cccccccc-1111-2222-3333-444444444444";
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([
      {
        registry_id: instId,
        installation: {
          installation_id: instId,
          execution_mode: "direct",
          source_tier: "third_party",
          status: "active",
          revision: 2,
          manifest: {
            plugin_id: "external.det",
            version: "1.0.0",
            display_name: "外部检测服务",
            publisher: "External",
            license: "MIT",
            execution_mode: "direct",
            artifact: null,
            capabilities: ["inference"],
            models: [
              {
                id: "det-v1",
                task: "detect",
                is_interactive: false,
                supported_prompts: ["auto"],
                supported_inputs: ["image"],
                supported_geometric_outputs: ["bbox"],
              },
            ],
            pools: {},
            resource: { device: "cpu", memory_mb: 512, gpu_memory_mb: 0 },
            allowed_asset_sources: [],
            managed_model_compatibility: [],
          },
          resource: {
            gpu_resource_id: null,
            physical_gpu_uuid: null,
            logical_device: "cpu",
          },
        },
        summary: {
          extension_point: "inference",
          plugin_id: "external.det",
          version: "1.0.0",
          display_name: "外部检测服务",
          source_tier: "third_party",
          execution_mode: "direct",
          status: "active",
          device: "cpu",
          locally_arbitrated_gpu: false,
        },
      },
    ] as never);

    let removalJobStatus: "none" | "removing" | "uncertain" | "succeeded" = "none";
    vi.spyOn(adminInferencePluginsApi, "listRemovalJobs").mockImplementation(async () => ({
      items:
        removalJobStatus === "none"
          ? []
          : [
              {
                id: "rem-job-1",
                installation_id: instId,
                registry_id: instId,
                removal_kind: "disconnect",
                execution_mode: "direct",
                status: removalJobStatus,
                error_message: removalJobStatus === "uncertain" ? "端点超时，需继续核对" : null,
              },
            ],
    }));

    const removeSpy = vi
      .spyOn(adminInferencePluginsApi, "removeInstallation")
      .mockImplementation(async () => {
        removalJobStatus = "uncertain";
        return {
          id: "rem-job-1",
          installation_id: instId,
          registry_id: instId,
          removal_kind: "disconnect",
          execution_mode: "direct",
          status: "uncertain",
          deduplicated: false,
        };
      });
    const recheckSpy = vi
      .spyOn(adminInferencePluginsApi, "recheckRemovalJob")
      .mockImplementation(async () => {
        removalJobStatus = "succeeded";
        return {
          id: "rem-job-1",
          installation_id: instId,
          registry_id: instId,
          removal_kind: "disconnect",
          execution_mode: "direct",
          status: "succeeded",
        };
      });

    renderMarket("/plugins?tab=governance");
    expect(await screen.findByText("外部检测服务")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "更多操作：外部检测服务" }));
    await user.click(screen.getByRole("menuitem", { name: "断开" }));

    const confirmDialog = await screen.findByRole("alertdialog");
    expect(within(confirmDialog).getByText(/确认断开「外部检测服务」/)).toBeInTheDocument();
    expect(within(confirmDialog).queryByText(/第 1 步/)).toBeNull();
    await user.click(within(confirmDialog).getByRole("button", { name: "断开" }));

    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(instId));
    const recheckBtn = await screen.findByRole("button", { name: "继续核对" });
    await user.click(recheckBtn);
    await waitFor(() => expect(recheckSpy).toHaveBeenCalledWith("rem-job-1"));
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it("matches platform custom format_adapter card to active catalog status when catalog_id differs from runtime_format_id", async () => {
    vi.spyOn(pluginsApi, "listCustomCatalog").mockResolvedValue([
      {
        id: "entry-diff-1",
        catalog_id: "acme.format.voc-custom",
        extension_point: "format_adapter",
        source_type: "url",
        source_url: "https://github.com/acme/voc-custom",
        normalized_source: "github:acme/voc-custom@main",
        pinned_ref: "main",
        source_tier: "third_party",
        display_name: "ACME VOC Custom",
        version: "1.0.0",
        publisher: "ACME",
        license: "MIT",
        summary: "Custom VOC format",
        homepage: "https://github.com/acme/voc-custom",
        capabilities: ["import", "export"],
        match_plugin_ids: ["acme-voc", "acme.format.voc-custom"],
        manifest_plugin_id: "acme.format.voc-custom",
        runtime_format_id: "acme-voc",
        protocol_version: "yoao-format-adapter/v2",
        artifact: null,
        icon_url: null,
        readme_markdown: "# ACME VOC",
        readme_markdown_zh_cn: null,
        readme_markdown_en: null,
        install_markdown: null,
        install_markdown_zh_cn: null,
        install_markdown_en: null,
        projected_manifest: null,
        files: [],
        content_hash: "d".repeat(64),
        has_valid_manifest: true,
        install_eligible: true,
        revision: 1,
        created_by_id: null,
        updated_by_id: null,
        created_at: "2026-12-22T00:00:00Z",
        updated_at: "2026-12-22T00:00:00Z",
      },
    ]);
    vi.spyOn(pluginsApi, "getCatalogStatus").mockResolvedValue([
      {
        extension_point: "format_adapter",
        plugin_id: "acme-voc",
        version: "1.0.0",
        display_name: "ACME VOC Runtime",
        description: null,
        homepage: null,
        source_tier: "third_party",
        status: "active",
        capabilities: ["import", "export"],
        media_types: ["image"],
      },
    ]);

    renderMarket("/plugins?view=enabled");

    expect(await screen.findByText("ACME VOC Custom")).toBeInTheDocument();
  });

  it("shows 可更新 badge and 一键更新 button on catalog card and chains instance update check on top 更新", async () => {
    useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
    const baseInst = buildInstallation("inst-yolo-upd", 1, "active");
    const inst = {
      ...baseInst,
      installation: {
        ...baseInst.installation,
        plugin_id: "ultralytics-yolo",
        display_name: "Ultralytics YOLO",
        version: "0.1.0",
        manifest: {
          ...baseInst.installation.manifest,
          plugin_id: "ultralytics-yolo",
          display_name: "Ultralytics YOLO",
          version: "0.1.0",
          resource: { ...baseInst.installation.manifest.resource, device: "cpu" as const },
        },
      },
    };
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([inst]);
    vi.spyOn(pluginsApi, "getCatalogStatus").mockResolvedValue([
      {
        extension_point: "inference",
        plugin_id: "ultralytics-yolo",
        version: "0.1.0",
        display_name: "Ultralytics YOLO",
        description: null,
        homepage: null,
        source_tier: "official",
        status: "active",
        capabilities: ["detect"],
      },
    ]);
    const updateItem = buildStatus({
      installation_id: "inst-yolo-upd",
      plugin_id: "ultralytics-yolo",
      execution_mode: "container",
      installed_version: "0.1.0",
      running_version: "0.1.0",
      upstream_available_version: "0.2.0",
      update_available: true,
      change_classification: "new_version",
      compatible: true,
      requires_reconfirmation: false,
      requires_approval: false,
      can_platform_update: true,
      recommended_strategy: "blue_green",
      interruption_expected: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      total: 0,
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: [updateItem],
      checked_at: "2026-12-28T08:00:00Z",
    });
    const checkSpy = vi.spyOn(adminPluginDeploymentsApi, "checkUpstreamUpdates").mockResolvedValue({
      items: [updateItem],
      checked_at: "2026-12-28T08:05:00Z",
    });
    vi.spyOn(pluginsApi, "syncRemoteCatalog").mockResolvedValue({
      source_repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      commit_sha: "abcdef1234567890",
      synced_at: "2026-12-28T08:05:00Z",
      cached: false,
      items: [],
      warnings: [],
      added_ids: [],
      updated_ids: ["ultralytics-yolo"],
      removed_ids: [],
      unchanged_count: 0,
    });
    const applySpy = vi.spyOn(adminPluginDeploymentsApi, "applyUpdate").mockResolvedValue({
      id: "job-upd-1",
      action: "update_inference_plugin",
      deployment: "ultralytics-yolo",
      status: "queued",
      phase: "queued",
      created_at: "2026-12-28T08:06:00Z",
      updated_at: "2026-12-28T08:06:00Z",
      log_tail: "",
    } as never);

    renderMarket("/plugins");

    expect(await screen.findByText("可更新")).toBeInTheDocument();
    const oneClickBtn = screen.getByRole("button", { name: /^一键更新：Ultralytics YOLO/ });
    expect(oneClickBtn).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: /^更新$/ }));
    await waitFor(() => expect(checkSpy).toHaveBeenCalledWith({ sync_catalog: false }));
    expect(await screen.findByText(/发现 1 个运行实例可更新/)).toBeInTheDocument();

    fireEvent.click(oneClickBtn);
    await waitFor(() =>
      expect(applySpy).toHaveBeenCalledWith(
        "inst-yolo-upd",
        expect.objectContaining({
          cutover_strategy: "blue_green",
          defer_when_busy: true,
        }),
      ),
    );
  });

  it.each(["during polling", "before the first poll", "on submission"])(
    "replaces the retired instance row when a quick update finishes %s",
    async (completion) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
      const list = vi
        .mocked(adminInferencePluginsApi.list)
        .mockResolvedValueOnce([buildInstallation("A", 1)])
        .mockResolvedValue([buildInstallation("A", 1, "retired"), buildInstallation("B", 2)]);
      const job =
        completion === "on submission"
          ? buildJob({ status: "succeeded", phase: "complete" })
          : buildJob();
      vi.spyOn(adminPluginDeploymentsApi, "applyUpdate").mockResolvedValue(job);
      const current = buildStatus({ installation_id: "A", upstream_available_version: "2.0.0" });
      const statuses = vi
        .mocked(adminPluginDeploymentsApi.getUpdateStatuses)
        .mockResolvedValueOnce({ items: [current] });
      if (completion === "during polling") {
        statuses.mockResolvedValueOnce({
          items: [{ ...current, active_job: { ...job, status: "running", trigger: "manual" } }],
        });
      }
      statuses.mockResolvedValue({
        items: [
          buildStatus({
            installation_id: "B",
            supersedes_installation_id: "A",
            installed_version: "2.0.0",
            update_available: false,
          }),
        ],
      });

      renderMarket("/plugins?tab=instances");
      const original = await screen.findByRole("row", { name: /RapidOCR A/ });
      expect(original).toHaveTextContent("rapidocr · v1.0.0 · r1");
      fireEvent.click(within(original).getByRole("button", { name: "一键更新：RapidOCR A" }));
      if (completion === "during polling") {
        expect(await screen.findByText("更新中")).toBeInTheDocument();
        expect(list).toHaveBeenCalledTimes(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2600);
        });
      }

      const successor = await screen.findByRole("row", { name: /RapidOCR B/ });
      expect(successor).toHaveTextContent("rapidocr · v2.0.0 · r2");
      expect(within(successor).getByRole("switch")).toBeChecked();
      expect(screen.queryByRole("row", { name: /RapidOCR A/ })).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100);
      });
      expect(statuses).toHaveBeenCalledTimes(completion === "during polling" ? 3 : 2);
      expect(list).toHaveBeenCalledTimes(2);
      expect(pluginsApi.getCatalogStatus).toHaveBeenCalledTimes(2);
      expect(adminPluginDeploymentsApi.getStatus).toHaveBeenCalledTimes(2);
    },
  );

  it("only offers direct source updates for checked official candidates on the instances table", async () => {
    useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
    const ids = ["managed", "custom", "unchecked"];
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue(
      ids.map((id) => {
        const entry = buildInstallation(id, 1);
        entry.installation.execution_mode = "uv_venv";
        if (id === "custom") entry.installation.source_tier = "third_party";
        return entry;
      }),
    );
    const git = {
      repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      subdir: "plugins/inference/rapidocr",
      commit_sha: "a".repeat(40),
    };
    const checkedAt = "2026-12-18T10:07:00Z";
    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      total: 0,
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: ids.map((id) =>
        buildStatus({
          installation_id: id,
          execution_mode: "uv_venv",
          upstream_available_version: "1.0.0",
          change_classification: "tag_digest_drift",
          installed_commit_sha: git.commit_sha,
          upstream_commit_sha: "b".repeat(40),
          installed_source_tree_sha256: "c".repeat(64),
          upstream_source_tree_sha256: "d".repeat(64),
          tracked_source: {
            source_tier: id === "custom" ? "third_party" : "official",
            git_source: git,
          },
          candidate_git_source: { ...git, commit_sha: "b".repeat(40) },
          last_checked_at: id === "unchecked" ? null : checkedAt,
        }),
      ),
    });
    const apply = vi.spyOn(adminPluginDeploymentsApi, "applyUpdate").mockResolvedValue(buildJob());
    renderMarket("/plugins?tab=instances");

    const direct = await screen.findByRole("button", { name: "一键更新：RapidOCR managed" });
    expect(screen.getByRole("button", { name: "更新：RapidOCR custom" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "更新：RapidOCR unchecked" })).toBeInTheDocument();
    expect(screen.getAllByText("新源码快照")).toHaveLength(3);
    fireEvent.click(direct);
    await waitFor(() =>
      expect(apply).toHaveBeenCalledWith(
        "managed",
        expect.objectContaining({
          checked_at: checkedAt,
          cutover_strategy: "blue_green",
        }),
      ),
    );
    expect(apply.mock.calls[0][1]).not.toHaveProperty("approved_source_snapshot");
  });

  it("shows 可更新 badge, 检查上游更新 button, and row-level 一键更新 on installed instances table", async () => {
    useAuthStore.setState(({ user }) => ({ user: user && { ...user, role: "super_admin" } }));
    const baseInst = buildInstallation("inst-yolo-gov", 1, "active");
    const inst = {
      ...baseInst,
      installation: {
        ...baseInst.installation,
        plugin_id: "ultralytics-yolo",
        display_name: "Ultralytics YOLO Gov",
        version: "0.1.0",
        manifest: {
          ...baseInst.installation.manifest,
          plugin_id: "ultralytics-yolo",
          display_name: "Ultralytics YOLO Gov",
          version: "0.1.0",
          resource: { ...baseInst.installation.manifest.resource, device: "cpu" as const },
        },
      },
    };
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([inst]);
    const updateItem = buildStatus({
      installation_id: "inst-yolo-gov",
      plugin_id: "ultralytics-yolo",
      execution_mode: "container",
      installed_version: "0.1.0",
      running_version: "0.1.0",
      upstream_available_version: "0.2.0",
      update_available: true,
      change_classification: "new_version",
      compatible: true,
      requires_reconfirmation: false,
      requires_approval: false,
      can_platform_update: true,
      recommended_strategy: "blue_green",
      interruption_expected: false,
    });
    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      total: 0,
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: [updateItem],
      checked_at: "2026-12-28T08:00:00Z",
    });
    const checkSpy = vi.spyOn(adminPluginDeploymentsApi, "checkUpstreamUpdates").mockResolvedValue({
      items: [updateItem],
      checked_at: "2026-12-28T08:05:00Z",
    });

    renderMarket("/plugins?tab=instances");

    expect(await screen.findByText("Ultralytics YOLO Gov")).toBeInTheDocument();
    expect(screen.getByText("v0.2.0")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^一键更新：Ultralytics YOLO Gov/ })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "检查上游更新" }));
    await waitFor(() => expect(checkSpy).toHaveBeenCalledWith({ sync_catalog: true }));
  });
});
