import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FormatAdapterPluginRecord } from "@/api/adminFormatAdapters";
import type { PluginInstallationResponse } from "@/api/adminInferencePlugins";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { adminPluginDeploymentsApi } from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import type { CustomThemePluginPreference } from "@/api/auth";
import {
  pluginsApi,
  type CustomPluginCatalogEntryOut,
  type ManageablePluginInstanceOut,
  type RemotePluginCatalogResponse,
} from "@/api/plugins";

import { customPrefToCatalogItem } from "./ActiveThemePluginHost";
import { CatalogPluginCard } from "./CatalogPluginCard";
import {
  OFFICIAL_PLUGIN_CATALOG,
  resolveBuiltinNotificationIconSrc,
} from "./officialPluginCatalog";
import { PluginBrandMark } from "./PluginBrandMark";
import { PluginCatalogView } from "./PluginCatalogView";
import { PluginDetailView, type PluginPowerSwitchState } from "./PluginDetailView";
import { GovernanceInstanceDetailModal } from "./PluginGovernanceDetailModal";
import { PluginGovernanceTable } from "./PluginGovernanceTable";
import {
  normalizeInstalledPlugins,
  type NotificationChannelAdminRecord,
  type PublicBackendPluginStatusItem,
  type TrainerPluginRecord,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";
import { ProjectAdminInstancesTab } from "./ProjectAdminInstancesTab";
import { customCatalogEntryToManifest, mergeRemoteAndStaticCatalog } from "./remoteCatalogMerge";
import { UrlPluginInstallModal } from "./UrlPluginInstallModal";

const ICON_A = `/api/v1/plugins/icons/${"a".repeat(64)}.svg`;
const ICON_B = `/api/v1/plugins/icons/${"b".repeat(64)}.png`;
const ICON_C = `/api/v1/plugins/icons/${"c".repeat(64)}.webp`;
const ICON_D = `/api/v1/plugins/icons/${"d".repeat(64)}.png`;

const IDLE_SWITCH: PluginPowerSwitchState = {
  checked: false,
  disabled: false,
  label: "已关闭",
  title: "开启插件",
  onToggle: vi.fn(),
};

function makeInferenceInstallation(
  pluginId: string,
  iconUrl: string | null,
  version = "1.0.0",
): PluginInstallationResponse {
  return {
    installation: {
      installation_id: `inst-${pluginId}`,
      registry_id: `reg-${pluginId}`,
      status: "active",
      desired_state: "running",
      revision: 3,
      intent_revision: 1,
      source_tier: "official",
      execution_mode: "container",
      icon_url: iconUrl,
      manifest: {
        plugin_id: pluginId,
        version,
        display_name: `Installed ${pluginId}`,
        description: "Installed inference artifact",
        homepage: null,
        publisher: "YOAO Official",
        license: "MIT",
        protocol_version: "yoao-inference/v2",
        capabilities: ["detect"],
        artifact: `ghcr.io/yoao-labs/plugin-${pluginId}@sha256:${"1".repeat(64)}`,
        models: [],
        resource: { device: "cpu", cpu_cores: 2, memory_mb: 2048 },
      },
      resource: { gpu_resource_id: null },
    },
    summary: {
      extension_point: "inference",
      plugin_id: pluginId,
      version,
      display_name: `Installed ${pluginId}`,
      description: "Installed inference artifact",
      homepage: null,
      icon_url: iconUrl,
      source_tier: "official",
      execution_mode: "container",
      status: "active",
      device: "cpu",
      locally_arbitrated_gpu: false,
    },
  } as unknown as PluginInstallationResponse;
}

function makeTrainerRecord(pluginId: string, iconUrl: string | null): TrainerPluginRecord {
  return {
    id: `tr-${pluginId}`,
    plugin_id: pluginId,
    version: "1.2.0",
    extension_point: "trainer",
    framework_id: "custom-fw",
    display_name: "Pure Package Trainer",
    description: "Installed directly from local package",
    homepage: null,
    icon_url: iconUrl,
    publisher: "Acme ML",
    license: "MIT",
    source_tier: "third_party",
    execution_mode: "local_process",
    status: "enabled",
    revision: 2,
    protocol_version: "yoao-trainer/v1",
    artifact: `sha256:${"2".repeat(64)}`,
    entrypoint: ["python3", "run.py"],
    capabilities: ["train"],
    supported_tasks: ["detect"],
    architectures_count: 1,
    capabilities_digest: "3".repeat(64),
    qualification_report_sha256: "4".repeat(64),
    qualified_at: "2026-12-24T00:00:00Z",
    enabled_at: "2026-12-24T00:00:00Z",
    updated_at: "2026-12-24T00:00:00Z",
  };
}

function makeFormatRecord(formatId: string, iconUrl: string | null): FormatAdapterPluginRecord {
  return {
    id: `fmt-${formatId}`,
    format_id: formatId,
    adapter_version: "2.0.0",
    display_name: "Pure Package Format",
    description: "Installed from wheel bundle",
    homepage: null,
    icon_url: iconUrl,
    source_tier: "third_party",
    status: "active",
    revision: 1,
    protocol_version: "yoao-format-adapter/stdio-v1",
    capabilities: ["import", "export"],
    media_types: ["image"],
    artifact_sha256: "5".repeat(64),
  } as unknown as FormatAdapterPluginRecord;
}

function makeChannelAdminRecord(channelId: string): NotificationChannelAdminRecord {
  return {
    id: `ch-${channelId}`,
    channel_id: channelId,
    display_name: "Bark iOS",
    description: "Built-in Bark driver",
    homepage: null,
    source_tier: "official",
    mode: "builtin_personal",
    builtin_driver: "bark",
    status: "active",
    revision: 1,
    protocol_version: "yoao-notification/v1",
    capabilities: ["personal_push"],
    address_schema: { type: "object", properties: {} },
    rate_limit_per_minute: 20,
    consecutive_auth_errors: 0,
    updated_at: "2026-12-24T00:00:00Z",
  };
}

function renderWithProviders(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PluginIconRendering", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders hosted image in PluginBrandMark, falls back to category icon on load error, and recovers on new iconSrc", () => {
    const { container, rerender } = render(
      <PluginBrandMark category="inference" iconSrc={ICON_A} size="md" />,
    );

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(ICON_A);
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(container.querySelector("svg")).toBeNull();

    fireEvent.error(img!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();

    rerender(<PluginBrandMark category="inference" iconSrc={ICON_B} size="md" />);
    const recoveredImg = container.querySelector("img");
    expect(recoveredImg).not.toBeNull();
    expect(recoveredImg?.getAttribute("src")).toBe(ICON_B);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("ships zero /plugin-icons/ URLs on cold cache while retaining all 7 bundled W1b notification icons", () => {
    const mergedCold = mergeRemoteAndStaticCatalog(null, OFFICIAL_PLUGIN_CATALOG);
    for (const item of mergedCold) {
      expect(item.brandIconSrc ?? "").not.toMatch(/^\/plugin-icons\//);
      if (item.category === "notification_channel") {
        expect(item.brandIconSrc).toBeTruthy();
      } else {
        expect(item.brandIconSrc).toBeUndefined();
      }
    }

    const builtinIds = [
      "feishu_dm",
      "yoao-feishu-dm",
      "dingtalk_dm",
      "yoao-dingtalk-dm",
      "wecom_dm",
      "yoao-wecom-dm",
      "personal_feishu_webhook",
      "personal_dingtalk_webhook",
      "personal_wecom_webhook",
      "personal_wxpusher",
      "personal_serverchan",
      "personal_bark",
      "personal_slack_webhook",
      "personal_generic_webhook",
    ];
    for (const id of builtinIds) {
      const resolved = resolveBuiltinNotificationIconSrc(id);
      expect(resolved).toBeTruthy();
      expect(resolved).not.toMatch(/^\/plugin-icons\//);
      expect(resolveBuiltinNotificationIconSrc(id.toUpperCase())).toBe(resolved);
    }
    expect(resolveBuiltinNotificationIconSrc("unknown_channel")).toBeUndefined();

    const orphanBark: UserNotificationChannelRecord = {
      channel_id: "personal_bark",
      display_name: "Bark Orphan",
      description: null,
      homepage: null,
      source_tier: "official",
      mode: "builtin_personal",
      status: "active",
      capabilities: [],
      address_schema: { type: "object", properties: {} },
      bound: true,
      address: null,
      locale: "zh-CN",
      verified_at: "2026-12-24T00:00:00Z",
      updated_at: null,
      enabled_event_count: 2,
      total_event_count: 6,
    };

    const { container } = renderWithProviders(
      <PluginCatalogView
        pluginView="catalog"
        allCatalogCount={mergedCold.length}
        enabledPluginsCount={0}
        filteredCatalog={mergedCold}
        filteredOrphanBoundChannels={[orphanBark]}
        cat="all"
        tier="all"
        q=""
        filterOpen={false}
        onFilterOpenChange={vi.fn()}
        onViewChange={vi.fn()}
        onCatChange={vi.fn()}
        onTierChange={vi.fn()}
        onQueryChange={vi.fn()}
        onClearFilters={vi.fn()}
        isManager={false}
        isSuperAdmin={false}
        catalogStatusPending={false}
        catalogStatusError={false}
        catalogStatusErrorMessage={null}
        onRetryCatalogStatus={vi.fn()}
        remoteCatalog={undefined}
        activeThemePlugin={null}
        installedFrontendPlugins={[]}
        userChannels={[]}
        resolveBackendMatch={() => null}
        resolvePowerSwitch={() => IDLE_SWITCH}
        onOpenDetail={vi.fn()}
        onOpenBind={vi.fn()}
        onEnableOfficialFormatAdapter={vi.fn()}
        enablingOfficialFormatId={null}
        onInstallFormatAdapter={vi.fn()}
      />,
    );

    const renderedImages = Array.from(container.querySelectorAll("img"));
    expect(renderedImages.length).toBeGreaterThanOrEqual(12);
    for (const img of renderedImages) {
      expect(img.getAttribute("src") ?? "").not.toMatch(/^\/plugin-icons\//);
    }

    const yoloArticle = screen.getByRole("button", { name: "Ultralytics YOLO" }).closest("article");
    expect(yoloArticle?.querySelector("img")).toBeNull();
    expect(yoloArticle?.querySelector("svg")).not.toBeNull();

    const orphanHeading = screen.getByRole("heading", { name: "Bark Orphan" });
    const orphanCard = orphanHeading.closest("article");
    const orphanImg = orphanCard?.querySelector("img");
    expect(orphanImg?.getAttribute("src")).toBe(resolveBuiltinNotificationIconSrc("personal_bark"));
  });

  it("uses verified backendMatch.icon_url on cold cache when installed, and remote catalog icon_url after sync", () => {
    const yoloStatic = OFFICIAL_PLUGIN_CATALOG.find(
      (item) => item.catalogId === "ultralytics-yolo",
    )!;
    const backendMatch: PublicBackendPluginStatusItem = {
      extension_point: "inference",
      plugin_id: "ultralytics-yolo",
      version: "2.0.0",
      display_name: "Ultralytics YOLO",
      description: null,
      homepage: null,
      icon_url: ICON_A,
      source_tier: "official",
      status: "active",
      capabilities: ["detect"],
    };

    const { container, unmount } = renderWithProviders(
      <CatalogPluginCard
        item={yoloStatic}
        categoryLabel="推理模型"
        isManager
        isSuperAdmin
        backendMatch={backendMatch}
        powerSwitch={IDLE_SWITCH}
        isThemeActive={false}
        isPresetInstalled={false}
        userChannel={null}
        onOpenDetail={vi.fn()}
        onOpenBind={vi.fn()}
      />,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(ICON_A);
    unmount();

    const remoteCatalog: RemotePluginCatalogResponse = {
      source_repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      commit_sha: "abcdef1234567890",
      synced_at: "2026-12-24T00:00:00Z",
      cached: true,
      warnings: [],
      items: [
        {
          catalog_id: "ultralytics-yolo",
          category: "inference",
          extension_point: "inference",
          scope_tier: "project",
          display_name: "Ultralytics YOLO",
          version: "2.2.0",
          publisher: "YOAO Official",
          license: "AGPL-3.0-only",
          source_tier: "official",
          summary: "Synced YOLO",
          capabilities: ["detect"],
          homepage:
            "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/inference/ultralytics-yolo",
          source_url: "https://github.com/YOAO-Labs/YOAO-Plugins",
          repo_path: "plugins/inference/ultralytics-yolo",
          commit_sha: "abcdef1234567890",
          content_hash: "f".repeat(64),
          icon_url: ICON_B,
          readme_markdown: "# YOLO",
          raw_manifest_json: null,
          artifact: null,
          files: [],
          theme_tokens: null,
          match_plugin_ids: ["ultralytics-yolo", "yolo"],
        },
      ],
    };

    const merged = mergeRemoteAndStaticCatalog(remoteCatalog, OFFICIAL_PLUGIN_CATALOG);
    const mergedYolo = merged.find((item) => item.catalogId === "ultralytics-yolo")!;
    expect(mergedYolo.brandIconSrc).toBe(ICON_B);

    const { container: syncedContainer } = renderWithProviders(
      <CatalogPluginCard
        item={mergedYolo}
        categoryLabel="推理模型"
        isManager
        isSuperAdmin
        backendMatch={backendMatch}
        powerSwitch={IDLE_SWITCH}
        isThemeActive={false}
        isPresetInstalled={false}
        userChannel={null}
        onOpenDetail={vi.fn()}
        onOpenBind={vi.fn()}
      />,
    );
    expect(syncedContainer.querySelector("img")?.getAttribute("src")).toBe(ICON_B);
  });

  it("renders third-party custom catalog entry and personal theme icons across cards, detail header, and URL preview", async () => {
    const customEntry: CustomPluginCatalogEntryOut = {
      id: "cust-1",
      catalog_id: "acme.infer.defect",
      extension_point: "inference",
      source_type: "url",
      source_url: "https://github.com/acme/defect-plugin",
      normalized_source: "github:acme/defect-plugin@main",
      pinned_ref: "main",
      source_tier: "third_party",
      display_name: "ACME Defect Detector",
      version: "1.1.0",
      publisher: "ACME",
      license: "MIT",
      summary: "Custom detector",
      homepage: "https://github.com/acme/defect-plugin",
      capabilities: ["detect"],
      match_plugin_ids: ["acme.infer.defect"],
      manifest_plugin_id: "acme.infer.defect",
      runtime_format_id: null,
      protocol_version: "yoao-inference/v2",
      artifact: null,
      icon_url: ICON_C,
      readme_markdown: "# ACME",
      readme_markdown_zh_cn: null,
      readme_markdown_en: null,
      install_markdown: null,
      install_markdown_zh_cn: null,
      install_markdown_en: null,
      projected_manifest: null,
      files: [],
      content_hash: "c".repeat(64),
      has_valid_manifest: true,
      install_eligible: true,
      revision: 1,
      created_by_id: null,
      updated_by_id: null,
      created_at: "2026-12-24T00:00:00Z",
      updated_at: "2026-12-24T00:00:00Z",
    };

    const customManifest = customCatalogEntryToManifest(customEntry);
    expect(customManifest.brandIconSrc).toBe(ICON_C);

    const personalThemePref: CustomThemePluginPreference = {
      plugin_id: "acme.theme.solar",
      version: "1.0.0",
      display_name: "Solar Theme",
      description: "Custom URL theme",
      publisher: "ACME",
      license: "MIT",
      homepage: "https://github.com/acme/solar-theme",
      source_url: "https://github.com/acme/solar-theme",
      content_hash: "d".repeat(64),
      base_appearance: "dark",
      tokens: {
        dark: {
          "--sc-background": "#121720",
          "--sc-card": "#18202c",
          "--sc-popover": "#18202c",
          "--sc-foreground": "#eceff4",
          "--sc-body": "#d8dee9",
          "--sc-secondary": "#222d3d",
          "--sc-muted-foreground": "#9aa8bc",
          "--sc-accent": "#273447",
          "--sc-border": "#2a384c",
          "--sc-border-strong": "#3d506b",
          "--sc-input": "#74869e",
          "--sc-ring": "#88c0d0",
        },
      },
      readme_markdown: "# Solar",
      icon_url: ICON_D,
    };
    const themeManifest = customPrefToCatalogItem(personalThemePref);
    expect(themeManifest.brandIconSrc).toBe(ICON_D);

    const { container: cardContainer, unmount: unmountCards } = renderWithProviders(
      <>
        <CatalogPluginCard
          item={customManifest}
          categoryLabel="推理模型"
          isManager
          isSuperAdmin
          backendMatch={null}
          powerSwitch={IDLE_SWITCH}
          isThemeActive={false}
          isPresetInstalled={false}
          userChannel={null}
          onOpenDetail={vi.fn()}
          onOpenBind={vi.fn()}
        />
        <CatalogPluginCard
          item={themeManifest}
          categoryLabel="外观主题"
          isManager={false}
          isSuperAdmin={false}
          backendMatch={null}
          powerSwitch={IDLE_SWITCH}
          isThemeActive={false}
          isPresetInstalled={false}
          userChannel={null}
          onOpenDetail={vi.fn()}
          onOpenBind={vi.fn()}
        />
      </>,
    );
    const srcs = Array.from(cardContainer.querySelectorAll("img")).map((el) =>
      el.getAttribute("src"),
    );
    expect(srcs).toEqual([ICON_C, ICON_D]);
    unmountCards();

    vi.spyOn(pluginsApi, "inspectUrl").mockResolvedValueOnce({
      ok: true,
      source_url: "https://github.com/acme/solar-theme",
      normalized_source: "github:acme/solar-theme@main",
      content_hash: "d".repeat(64),
      needs_approval: false,
      grants: [],
      files: [],
      icon_url: ICON_D,
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        extension_point: "theme",
        plugin_id: "acme.theme.solar",
        version: "1.0.0",
        display_name: "Solar Theme",
        description: "Custom URL theme",
        homepage: "https://github.com/acme/solar-theme",
        publisher: "ACME",
        license: "MIT",
        protocol_version: "yoao-theme/v1",
        capabilities: ["dark"],
      },
      theme_tokens: { dark: { "--sc-background": "#121720" } },
      readme_markdown: "# Solar",
    });

    renderWithProviders(
      <UrlPluginInstallModal
        open
        initialSlugOrUrl="1"
        isSuperAdmin={false}
        onClose={vi.fn()}
        onInstallPersonalTheme={vi.fn()}
        onAddCatalogPlugin={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Git 仓库地址/), {
      target: { value: "https://github.com/acme/solar-theme" },
    });
    fireEvent.click(screen.getByRole("button", { name: /检测仓库清单/ }));

    expect(await screen.findByText("Solar Theme")).toBeInTheDocument();
    const previewImg = document.body.querySelector(`img[src="${ICON_D}"]`);
    expect(previewImg).not.toBeNull();
  });

  it("renders installation-owned icons for pure-package installs with zero catalog cards across super_admin, project_admin, and detail modal", async () => {
    const entries = normalizeInstalledPlugins({
      inference: [makeInferenceInstallation("local.pure.infer", ICON_A)],
      trainers: [makeTrainerRecord("local.pure.trainer", ICON_B)],
      formats: [makeFormatRecord("local-pure-format", ICON_C)],
      channels: [makeChannelAdminRecord("personal_bark")],
    });

    expect(entries.map((entry) => entry.iconUrl)).toEqual([
      ICON_A,
      ICON_B,
      ICON_C,
      resolveBuiltinNotificationIconSrc("personal_bark"),
    ]);

    const { container: govContainer, unmount: unmountGov } = renderWithProviders(
      <PluginGovernanceTable
        installedEntries={entries}
        filteredGovernance={entries}
        failedAdminSources={[]}
        governanceAllLoading={false}
        isRefreshing={false}
        ext="all"
        tier="all"
        mode="all"
        status="all"
        retired={false}
        q=""
        filterOpen={false}
        deployerStatus={null}
        ownedContainerIds={new Set()}
        sshTargetMap={new Map()}
        onFilterOpenChange={vi.fn()}
        onExtChange={vi.fn()}
        onTierChange={vi.fn()}
        onModeChange={vi.fn()}
        onStatusChange={vi.fn()}
        onRetiredChange={vi.fn()}
        onQueryChange={vi.fn()}
        onClearFilters={vi.fn()}
        onRefresh={vi.fn()}
        onOpenCatalog={vi.fn()}
        onOpenInstallUrl={vi.fn()}
        onOpenDetail={vi.fn()}
        onToggleEntry={vi.fn()}
        onContainerAction={vi.fn()}
        onSshManageAction={vi.fn()}
        onRequestConfirm={vi.fn()}
        onQuiesce={vi.fn()}
      />,
    );
    const govSrcs = Array.from(govContainer.querySelectorAll("img")).map((el) =>
      el.getAttribute("src"),
    );
    expect(govSrcs).toEqual([
      ICON_A,
      ICON_B,
      ICON_C,
      resolveBuiltinNotificationIconSrc("personal_bark"),
    ]);
    unmountGov();

    const manageableInstances: ManageablePluginInstanceOut[] = [
      {
        extension_point: "format_adapter",
        instance_id: "local-pure-format",
        plugin_id: "local-pure-format",
        version: "2.0.0",
        display_name: "Pure Package Format",
        description: null,
        homepage: null,
        icon_url: ICON_C,
        source_tier: "third_party",
        execution_mode: "stdio",
        status: "active",
        revision: 1,
        capabilities: ["import"],
        can_start: false,
        start_blocker_reason: null,
        requires_host_runner: false,
        runner_available: false,
      },
      {
        extension_point: "notification_channel",
        instance_id: "personal_bark",
        plugin_id: "personal_bark",
        version: "1.0.0",
        display_name: "Bark iOS",
        description: null,
        homepage: null,
        icon_url: null,
        source_tier: "official",
        execution_mode: "builtin",
        status: "active",
        revision: 1,
        capabilities: [],
        can_start: false,
        start_blocker_reason: null,
        requires_host_runner: false,
        runner_available: false,
      },
    ];

    const { container: projContainer, unmount: unmountProj } = renderWithProviders(
      <ProjectAdminInstancesTab
        instances={manageableInstances}
        isLoading={false}
        isError={false}
        errorMessage={null}
        isFetching={false}
        extFilter="all"
        searchQuery=""
        startingKey={null}
        onExtChange={vi.fn()}
        onSearchChange={vi.fn()}
        onRefresh={vi.fn()}
        onStartInstance={vi.fn()}
      />,
    );
    const projSrcs = Array.from(projContainer.querySelectorAll("img")).map((el) =>
      el.getAttribute("src"),
    );
    expect(projSrcs).toEqual([ICON_C, resolveBuiltinNotificationIconSrc("personal_bark")]);
    unmountProj();

    const trainerEntry = entries.find((entry) => entry.extensionPoint === "trainer")!;
    if (trainerEntry.extensionPoint !== "trainer") {
      throw new Error("expected trainer entry");
    }
    const getTrainerSpy = vi.spyOn(adminTrainerPluginsApi, "get").mockResolvedValue({
      id: trainerEntry.raw.id,
      plugin_id: trainerEntry.raw.plugin_id,
      version: trainerEntry.raw.version,
      extension_point: "trainer",
      framework_id: trainerEntry.raw.framework_id,
      display_name: trainerEntry.raw.display_name,
      description: trainerEntry.raw.description,
      homepage: trainerEntry.raw.homepage,
      icon_url: trainerEntry.raw.icon_url,
      publisher: trainerEntry.raw.publisher,
      license: trainerEntry.raw.license,
      source_tier: trainerEntry.raw.source_tier,
      execution_mode: trainerEntry.raw.execution_mode,
      status: trainerEntry.raw.status,
      revision: trainerEntry.raw.revision,
      protocol_version: trainerEntry.raw.protocol_version,
      artifact: trainerEntry.raw.artifact,
      entrypoint: [...trainerEntry.raw.entrypoint],
      capabilities: [...trainerEntry.raw.capabilities],
      capabilities_digest: trainerEntry.raw.capabilities_digest,
      capabilities_snapshot: {},
      qualification_report_sha256: trainerEntry.raw.qualification_report_sha256,
      qualified_at: trainerEntry.raw.qualified_at,
      enabled_at: trainerEntry.raw.enabled_at,
      created_at: "2026-12-24T00:00:00Z",
      updated_at: trainerEntry.raw.updated_at,
      manifest: {},
    });
    renderWithProviders(
      <GovernanceInstanceDetailModal
        entry={trainerEntry}
        open
        isSuperAdmin
        onClose={vi.fn()}
        onApproveInferenceAssets={vi.fn()}
        onUpdateChannel={vi.fn()}
        onProbe={vi.fn()}
        probing={false}
        probeMessage={null}
      />,
    );
    expect(screen.getByText("训练器详情 · Pure Package Trainer")).toBeInTheDocument();
    expect(document.body.querySelector(`img[src="${ICON_B}"]`)).not.toBeNull();
    await waitFor(() => expect(getTrainerSpy).toHaveBeenCalledWith("local.pure.trainer"));
  });

  it("keeps installed artifact icon A distinct from upgraded remote catalog icon B for the same plugin_id", async () => {
    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      total: 0,
    });
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      ready: true,
      mode: "ready",
      service_url: "http://127.0.0.1:8088",
      checked_at: "2026-12-24T00:00:00Z",
      issues: [],
    } as never);
    vi.spyOn(adminMlIntegrationsApi, "listAll").mockResolvedValue({
      registries: [],
      pools: [],
    } as never);
    vi.spyOn(adminMlIntegrationsApi, "topology").mockResolvedValue({
      registries: [],
      pools: [],
      members: [],
    } as never);

    const remoteCatalog: RemotePluginCatalogResponse = {
      source_repo: "YOAO-Labs/YOAO-Plugins",
      ref: "main",
      commit_sha: "1122334455667788",
      synced_at: "2026-12-24T00:00:00Z",
      cached: true,
      warnings: [],
      items: [
        {
          catalog_id: "ultralytics-yolo",
          category: "inference",
          extension_point: "inference",
          scope_tier: "project",
          display_name: "Ultralytics YOLO",
          version: "3.0.0",
          publisher: "YOAO Official",
          license: "AGPL-3.0-only",
          source_tier: "official",
          summary: "Upgraded catalog YOLO",
          capabilities: ["detect"],
          homepage:
            "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/inference/ultralytics-yolo",
          source_url: "https://github.com/YOAO-Labs/YOAO-Plugins",
          repo_path: "plugins/inference/ultralytics-yolo",
          commit_sha: "1122334455667788",
          content_hash: "e".repeat(64),
          icon_url: ICON_B,
          readme_markdown: "# YOLO 3.0",
          raw_manifest_json: null,
          artifact: null,
          files: [],
          theme_tokens: null,
          match_plugin_ids: ["ultralytics-yolo", "yolo"],
        },
      ],
    };

    const upgradedCatalogItem = mergeRemoteAndStaticCatalog(
      remoteCatalog,
      OFFICIAL_PLUGIN_CATALOG,
    ).find((item) => item.catalogId === "ultralytics-yolo")!;

    const installedAdminEntries = normalizeInstalledPlugins({
      inference: [makeInferenceInstallation("yolo", ICON_A, "2.0.0")],
      trainers: [],
      formats: [],
      channels: [],
    });

    const manageableInstances: ManageablePluginInstanceOut[] = [
      {
        extension_point: "inference",
        instance_id: "inst-yolo",
        plugin_id: "yolo",
        version: "2.0.0",
        display_name: "Installed yolo",
        description: null,
        homepage: null,
        icon_url: ICON_A,
        source_tier: "official",
        execution_mode: "container",
        status: "active",
        revision: 3,
        capabilities: ["detect"],
        can_start: false,
        start_blocker_reason: null,
        requires_host_runner: true,
        runner_available: true,
      },
    ];

    const { container: superDetailContainer, unmount: unmountSuperDetail } = renderWithProviders(
      <PluginDetailView
        item={upgradedCatalogItem}
        activeTab="configure"
        returnTabLabel="插件目录"
        isManager
        isSuperAdmin
        backendMatch={{
          extension_point: "inference",
          plugin_id: "yolo",
          version: "2.0.0",
          display_name: "Installed yolo",
          description: null,
          homepage: null,
          icon_url: ICON_A,
          source_tier: "official",
          status: "active",
          capabilities: ["detect"],
        }}
        powerSwitch={IDLE_SWITCH}
        matchingAdminEntries={installedAdminEntries}
        matchingManageableInstances={[]}
        deployerStatus={null}
        isThemeActive={false}
        isPresetInstalled={false}
        userChannel={null}
        onBack={vi.fn()}
        onTabChange={vi.fn()}
        onOpenGovernance={vi.fn()}
        onOpenRegister={vi.fn()}
        onOpenBind={vi.fn()}
      />,
    );

    const headerSection = superDetailContainer.querySelector("section");
    expect(headerSection?.querySelector("img")?.getAttribute("src")).toBe(ICON_B);

    const superRow = superDetailContainer.querySelector("table tbody tr");
    expect(superRow).not.toBeNull();
    expect(superRow?.textContent).toContain("Installed yolo");
    expect(superRow?.querySelector("img")?.getAttribute("src")).toBe(ICON_A);
    unmountSuperDetail();

    const { container: projDetailContainer } = renderWithProviders(
      <PluginDetailView
        item={upgradedCatalogItem}
        activeTab="configure"
        returnTabLabel="插件目录"
        isManager
        isSuperAdmin={false}
        backendMatch={{
          extension_point: "inference",
          plugin_id: "yolo",
          version: "2.0.0",
          display_name: "Installed yolo",
          description: null,
          homepage: null,
          icon_url: ICON_A,
          source_tier: "official",
          status: "active",
          capabilities: ["detect"],
        }}
        powerSwitch={IDLE_SWITCH}
        matchingAdminEntries={[]}
        matchingManageableInstances={manageableInstances}
        deployerStatus={null}
        isThemeActive={false}
        isPresetInstalled={false}
        userChannel={null}
        onBack={vi.fn()}
        onTabChange={vi.fn()}
        onOpenGovernance={vi.fn()}
        onOpenRegister={vi.fn()}
        onOpenBind={vi.fn()}
      />,
    );

    expect(
      projDetailContainer.querySelector("section")?.querySelector("img")?.getAttribute("src"),
    ).toBe(ICON_B);
    const projRow = screen.getByText("Installed yolo").closest("tr");
    expect(projRow).not.toBeNull();
    expect(projRow?.querySelector("img")?.getAttribute("src")).toBe(ICON_A);
    await waitFor(() => expect(adminMlIntegrationsApi.topology).toHaveBeenCalled());
  });
});
