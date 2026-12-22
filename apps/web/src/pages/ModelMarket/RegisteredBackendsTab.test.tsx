import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it } from "vitest";

import type {
  GPUArbiterResourceItem,
  GPUArbiterResourcesResponse,
  GlobalBackendItem,
  MLIntegrationsOverview,
  RuntimeSnapshotResponse,
  TopologyResponse,
} from "@/api/adminMlIntegrations";
import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";

import { RegisteredBackendsTab } from "./RegisteredBackendsTab";
import {
  formatRoutingModeDiff,
  formatShortGpuId,
  formatTrafficState,
  resolvePluginCatalogIdForBackend,
} from "./registry/registryModel";

const TIMESTAMP = "2026-07-20T02:45:00Z";

function makeBackend(overrides: Partial<GlobalBackendItem> = {}): GlobalBackendItem {
  return {
    id: "bk-yolo-1",
    name: "yolo",
    url: "http://127.0.0.1:8003",
    state: "connected",
    is_interactive: true,
    auth_method: "none",
    extra_params: {
      plugin: {
        manifest: {
          plugin_id: "yolo",
        },
      },
    },
    gpu_resource_id: "gpu-node-a/index:0",
    vram_budget_mb: 6000,
    eviction_priority: 0,
    gpu_config: {
      allocatable_mb: 18000,
      desired_mode: "observe",
      effective_mode: "observe",
    },
    health_meta: null,
    source_project_id: "",
    source_project_name: "",
    last_checked_at: TIMESTAMP,
    ...overrides,
  };
}

function makeTopology(overrides: Partial<TopologyResponse> = {}): TopologyResponse {
  return {
    schema_version: "topology.v1",
    generated_at: TIMESTAMP,
    router_mode: "off",
    pools: [
      {
        id: "pool-yolo",
        name: "yolo",
        enabled: true,
        routing_policy: "smooth_weighted_round_robin",
        legacy_instance_id: null,
        routing_generation: 1,
        capability_fingerprint: "fp-yolo",
        member_count: 1,
        routable_instances: 1,
        status: "healthy",
        status_reason_codes: [],
        members: [
          {
            registry_id: "bk-yolo-1",
            name: "yolo",
            traffic_state: "active",
            weight: 1,
            state: "connected",
            last_checked_at: TIMESTAMP,
            gpu_resource_id: "gpu-node-a/index:0",
          },
        ],
      },
      {
        id: "pool-sam3",
        name: "sam3",
        enabled: true,
        routing_policy: "smooth_weighted_round_robin",
        legacy_instance_id: null,
        routing_generation: 1,
        capability_fingerprint: "fp-sam3",
        member_count: 1,
        routable_instances: 1,
        status: "healthy",
        status_reason_codes: [],
        members: [
          {
            registry_id: "bk-sam3-1",
            name: "sam3",
            traffic_state: "active",
            weight: 1,
            state: "connected",
            last_checked_at: TIMESTAMP,
            gpu_resource_id: "gpu-node-a/index:0",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<RuntimeSnapshotResponse> = {}): RuntimeSnapshotResponse {
  return {
    schema_version: "runtime_snapshot.v1",
    observed_at: TIMESTAMP,
    router_mode: "off",
    partial: false,
    partial_reason: null,
    sources: [
      { name: "topology", updated_at: TIMESTAMP, stale: false },
      { name: "router_ledger", updated_at: TIMESTAMP, stale: false },
      { name: "health", updated_at: TIMESTAMP, stale: false },
    ],
    pools: [
      {
        id: "pool-yolo",
        name: "yolo",
        enabled: true,
        routing_generation: 1,
        members: [
          {
            registry_id: "bk-yolo-1",
            name: "yolo",
            traffic_state: "active",
            weight: 1,
            registry_state: "connected",
            health_fresh: true,
            last_checked_at: TIMESTAMP,
            route_inflight: 0,
            circuit_open: false,
            gpu_resource_id: "gpu-node-a/index:0",
          },
        ],
      },
      {
        id: "pool-sam3",
        name: "sam3",
        enabled: true,
        routing_generation: 1,
        members: [
          {
            registry_id: "bk-sam3-1",
            name: "sam3",
            traffic_state: "active",
            weight: 1,
            registry_state: "connected",
            health_fresh: true,
            last_checked_at: TIMESTAMP,
            route_inflight: 0,
            circuit_open: false,
            gpu_resource_id: "gpu-node-a/index:0",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeGpuResource(overrides: Partial<GPUArbiterResourceItem> = {}): GPUArbiterResourceItem {
  return {
    gpu_resource_id: "gpu-node-a/index:0",
    node_id: "gpu-node-a",
    physical_device_token: "index:0",
    allocatable_mb: 18000,
    configured_mode: "observe",
    desired_mode: "observe",
    effective_mode: "observe",
    claimed_budget_mb: 6000,
    claimed_backend_count: 2,
    status: "ok",
    diagnostics: [],
    rollout: {
      enabled: false,
      state: "disabled",
      effective_mode: "observe",
      dispatch_blocked: false,
    },
    runtime: {
      status: "ready",
      reason: "",
      ready: true,
      committed_mb: null,
      backend_count: 2,
      active_backend_count: 2,
      membership_state_counts: {},
      allocation_state_counts: {},
      lease_count: null,
      card_queue_count: null,
      backend_queue_count: null,
      transition_present: false,
    },
    ...overrides,
  };
}

function makeGpuResourcesResponse(
  overrides: Partial<GPUArbiterResourcesResponse> = {},
): GPUArbiterResourcesResponse {
  return {
    global_desired_mode: "observe",
    rollout_enabled: false,
    runtime_ready: true,
    observe_runtime_ready: true,
    enforce_runtime_ready: false,
    resources: [makeGpuResource()],
    diagnostics: [],
    ...overrides,
  };
}

function makeOverview(overrides: Partial<MLIntegrationsOverview> = {}): MLIntegrationsOverview {
  return {
    storage: { items: [], total_object_count: 0, total_size_bytes: 0 },
    projects: [
      {
        project_id: "proj-coco8",
        project_name: "COCO8 在线训练 (dev)",
        backends: [
          {
            id: "bk-yolo-1",
            project_id: "proj-coco8",
            name: "yolo",
            url: "http://127.0.0.1:8003",
            state: "connected",
            is_interactive: true,
            auth_method: "none",
            extra_params: {},
            error_message: null,
            last_checked_at: TIMESTAMP,
            created_at: TIMESTAMP,
            updated_at: TIMESTAMP,
          },
        ],
      },
    ],
    total_backends: 2,
    connected_backends: 2,
    ...overrides,
  };
}

interface MockRegistryFixtures {
  topology?: TopologyResponse;
  snapshot?: RuntimeSnapshotResponse;
  gpuResources?: GPUArbiterResourcesResponse;
  overview?: MLIntegrationsOverview;
  backends?: GlobalBackendItem[];
  primaryPoolCounts?: Partial<Record<string, number>>;
}

function registerRegistryHandlers(fixtures: MockRegistryFixtures = {}): void {
  const defaultBackends: GlobalBackendItem[] = [
    makeBackend(),
    makeBackend({
      id: "bk-sam3-1",
      name: "sam3",
      url: "http://127.0.0.1:8002",
      extra_params: { plugin: { manifest: { plugin_id: "yoao.sam3" } } },
    }),
  ];

  server.use(
    http.get("*/api/v1/admin/ml-integrations/topology", () =>
      HttpResponse.json(fixtures.topology ?? makeTopology()),
    ),
    http.get("*/api/v1/admin/ml-integrations/primary-pool-project-counts", () =>
      HttpResponse.json({
        counts: fixtures.primaryPoolCounts ?? { "pool-yolo": 0, "pool-sam3": 0 },
      }),
    ),
    http.get("*/api/v1/admin/ml-integrations/runtime-snapshot", () =>
      HttpResponse.json(fixtures.snapshot ?? makeSnapshot()),
    ),
    http.get("*/api/v1/admin/ml-integrations/gpu-resources", () =>
      HttpResponse.json(fixtures.gpuResources ?? makeGpuResourcesResponse()),
    ),
    http.get("*/api/v1/admin/ml-integrations/overview", () =>
      HttpResponse.json(fixtures.overview ?? makeOverview()),
    ),
    http.get("*/api/v1/admin/ml-integrations/all", () =>
      HttpResponse.json({ items: fixtures.backends ?? defaultBackends }),
    ),
  );
}

afterEach(() => {
  cleanup();
  resetAuthUser();
  localStorage.removeItem("token");
});

describe("registryModel helpers", () => {
  it("resolves official inference plugin catalog IDs from manifest plugin_id or fallback name", () => {
    expect(
      resolvePluginCatalogIdForBackend(
        makeBackend({
          name: "custom-alias",
          extra_params: { plugin: { manifest: { plugin_id: "YOLO-BACKEND" } } },
        }),
      ),
    ).toBe("yolo");

    expect(
      resolvePluginCatalogIdForBackend(makeBackend({ name: "RapidOCR", extra_params: {} })),
    ).toBe("rapidocr");

    expect(resolvePluginCatalogIdForBackend(null, "yoao.sam3")).toBe("sam3");
    expect(
      resolvePluginCatalogIdForBackend(
        makeBackend({ name: "custom-http-model", extra_params: {} }),
      ),
    ).toBeNull();
  });

  it("formats traffic states, short GPU IDs, and routing mode diffs concisely", () => {
    expect(formatTrafficState("active")).toBe("接流");
    expect(formatTrafficState("draining")).toBe("停流中");
    expect(formatTrafficState("disabled")).toBe("已禁用");
    expect(formatShortGpuId("gpu-node-a/index:0")).toBe("index:0");
    expect(formatRoutingModeDiff("observe", "observe")).toBe("observe");
    expect(formatRoutingModeDiff("observe", "enforce")).toBe("observe → enforce");
  });
});

describe("RegisteredBackendsTab consolidated view", () => {
  it("shows 3 tabs for healthy super_admin with global router mode and zero per-row clutter", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers();

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry"],
    });

    const summary = await screen.findByTestId("registry-summary");
    expect(within(summary).getByText("显存调度")).toBeVisible();
    expect(within(summary).getByText("已关闭")).toBeVisible();
    expect(within(summary).getByRole("button", { name: /待处理问题/ })).toBeVisible();

    const poolTable = await screen.findByRole("table", { name: "服务池与实例" });
    expect(await within(poolTable).findByText("COCO8 在线训练 (dev)")).toBeVisible();

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      expect.stringContaining("服务池与实例"),
      expect.stringContaining("项目绑定"),
      expect.stringContaining("GPU 资源"),
      expect.stringContaining("远端数据通道"),
    ]);
    expect(screen.queryByRole("tab", { name: /^实例/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /问题中心/ })).not.toBeInTheDocument();

    expect(within(poolTable).queryByText(/mode · off/)).not.toBeInTheDocument();
    expect(within(poolTable).queryByText("健康: 健康")).not.toBeInTheDocument();
    expect(within(poolTable).queryByText("路由: 可路由")).not.toBeInTheDocument();
    expect(within(poolTable).queryByText("暂无路由指标")).not.toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "未加入服务池的实例" })).not.toBeInTheDocument();
  });

  it("shows consistent bound projects and direct plugin detail links on pool rows", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers();

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry"],
    });

    const poolTable = await screen.findByRole("table", { name: "服务池与实例" });
    const yoloRow = poolTable.querySelector<HTMLElement>('[data-pool-row="pool-yolo"]');
    expect(yoloRow).not.toBeNull();

    expect(await within(yoloRow!).findByText("COCO8 在线训练 (dev)")).toBeVisible();
    expect(await within(yoloRow!).findByText("gpu-node-a · 6,000/18,000 MiB")).toBeVisible();

    const pluginLink = await within(yoloRow!).findByRole("link", { name: "插件详情" });
    expect(pluginLink).toHaveAttribute("href", "/plugins?plugin=yolo&pTab=setup");
  });

  it("reveals Issue Center tab automatically when diagnostics exist", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers({
      topology: makeTopology({
        pools: [
          {
            ...makeTopology().pools![0],
            routable_instances: 0,
            status: "offline",
            members: [
              {
                ...makeTopology().pools![0].members![0],
                traffic_state: "disabled",
              },
            ],
          },
        ],
      }),
    });

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry"],
    });

    const issuesTab = await screen.findByRole("tab", { name: /问题中心/ });
    expect(issuesTab).toBeVisible();
  });

  it("opens Issue Center from summary button or ?registry_view=issues even with zero diagnostics", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers();
    const user = userEvent.setup();

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry"],
    });

    const summary = await screen.findByTestId("registry-summary");
    expect(screen.queryByRole("tab", { name: /问题中心/ })).not.toBeInTheDocument();

    await user.click(within(summary).getByRole("button", { name: /待处理问题/ }));
    expect(await screen.findByRole("tab", { name: /问题中心/ })).toBeVisible();
    expect(await screen.findByText("当前没有诊断告警")).toBeVisible();
  });

  it("maps legacy ?registry_view=instances&instance_id deep-links to the unified view and opens detail sheet", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers();

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry&registry_view=instances&instance_id=bk-yolo-1"],
    });

    const detailLink = await screen.findByRole("link", { name: /在插件详情页查看完整运维/ });
    expect(detailLink).toHaveAttribute("href", "/plugins?plugin=yolo&pTab=setup");
    expect(screen.queryByText(/接流 · 接流/)).not.toBeInTheDocument();

    await waitFor(() => {
      const yoloRow = document.querySelector<HTMLElement>('[data-pool-row="pool-yolo"]');
      expect(yoloRow).not.toBeNull();
      expect(within(yoloRow!).getByRole("button", { name: "折叠成员" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    });
  });

  it("renders unassigned instances section only when unassigned backends exist", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers({
      backends: [
        makeBackend(),
        makeBackend({
          id: "bk-sam3-1",
          name: "sam3",
          url: "http://127.0.0.1:8002",
          extra_params: { plugin: { manifest: { plugin_id: "sam3" } } },
        }),
        makeBackend({
          id: "bk-ocr-unassigned",
          name: "rapidocr",
          url: "http://127.0.0.1:8005",
          gpu_resource_id: null,
          vram_budget_mb: null,
          extra_params: { plugin: { manifest: { plugin_id: "rapidocr" } } },
        }),
      ],
    });

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry"],
    });

    const unassignedTable = await screen.findByRole("table", { name: "未加入服务池的实例" });
    expect(within(unassignedTable).getByText("rapidocr")).toBeVisible();
    expect(within(unassignedTable).getByRole("link", { name: "插件详情" })).toHaveAttribute(
      "href",
      "/plugins?plugin=rapidocr&pTab=setup",
    );

    const poolsTab = screen.getByRole("tab", { name: /服务池与实例/ });
    expect(poolsTab).toHaveTextContent("2+1");
  });

  it("renders ProjectBindingsSection without the duplicate by-pool toggle and navigates back to pools", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers();
    const user = userEvent.setup();

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry&registry_view=projects"],
    });

    const table = await screen.findByRole("table", { name: "按项目查看绑定" });
    expect(within(table).getByText("COCO8 在线训练 (dev)")).toBeVisible();
    expect(screen.queryByText("按服务池")).not.toBeInTheDocument();

    await user.click(within(table).getByRole("button", { name: "yolo" }));
    expect(await screen.findByRole("table", { name: "服务池与实例" })).toBeVisible();
  });

  it("collapses duplicate observe modes and empty runtime cells in GPUResourcesSection and links plugin instances", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers({
      gpuResources: makeGpuResourcesResponse({
        resources: [
          makeGpuResource(),
          makeGpuResource({
            gpu_resource_id: "gpu-node-b/index:1",
            node_id: "gpu-node-b",
            physical_device_token: "index:1",
            desired_mode: "observe",
            effective_mode: "enforce",
            claimed_budget_mb: 4000,
            claimed_backend_count: 0,
          }),
        ],
      }),
    });
    const user = userEvent.setup();

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry&registry_view=gpu"],
    });

    const table = await screen.findByRole("table", { name: "GPU 资源" });
    expect(within(table).queryByText(/配置 · observe/)).not.toBeInTheDocument();
    expect(within(table).queryByText(/observe → observe/)).not.toBeInTheDocument();
    expect(within(table).queryByText("最高诊断")).not.toBeInTheDocument();

    const rowA = table.querySelector<HTMLElement>('[data-gpu-row="gpu-node-a/index:0"]');
    const rowB = table.querySelector<HTMLElement>('[data-gpu-row="gpu-node-b/index:1"]');
    expect(rowA).not.toBeNull();
    expect(rowB).not.toBeNull();

    expect(within(rowA!).getByText("未上报")).toBeVisible();
    expect(within(rowA!).getByText("observe")).toBeVisible();
    expect(within(rowB!).getByText("observe → enforce")).toBeVisible();

    await user.click(within(rowA!).getByRole("button", { name: "展开受影响实例" }));
    const pluginLinks = await within(table).findAllByRole("link", { name: /插件详情/ });
    expect(pluginLinks.map((link) => link.getAttribute("href"))).toEqual([
      "/plugins?plugin=yolo&pTab=setup",
      "/plugins?plugin=sam3&pTab=setup",
    ]);
  });

  it("renders unified pools directly without tab bar clutter for project_admin", async () => {
    seedAuthUser(createTestUser({ role: "project_admin" }));
    registerRegistryHandlers({
      primaryPoolCounts: { "pool-yolo": 2, "pool-sam3": 0 },
    });

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry"],
    });

    const poolTable = await screen.findByRole("table", { name: "服务池与实例" });
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    const yoloRow = poolTable.querySelector<HTMLElement>('[data-pool-row="pool-yolo"]');
    expect(yoloRow).not.toBeNull();
    expect(await within(yoloRow!).findByText("2")).toBeVisible();
  });

  it("does not expose raw instance creation in Model Market and points super_admin to Plugin Market", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers({
      topology: makeTopology({ pools: [] }),
      backends: [],
      overview: makeOverview({ projects: [], total_backends: 0, connected_backends: 0 }),
    });

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry"],
    });

    const summary = await screen.findByTestId("registry-summary");
    const pluginMarketLink = within(summary).getByRole("link", {
      name: /前往插件市场管理推理实例与就绪检查/,
    });
    expect(pluginMarketLink).toHaveAttribute("href", "/plugins?tab=governance");
    expect(screen.queryByRole("button", { name: /注册实例/ })).not.toBeInTheDocument();
    expect(await screen.findByText(/请前往「插件市场」安装或连接推理服务/)).toBeVisible();
  });

  it("loads remote data channels overview only on ?registry_view=channels for super_admin and refreshes with top button", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    registerRegistryHandlers();
    let listCalls = 0;
    server.use(
      http.get("*/api/v1/admin/inference-data-channels", () => {
        listCalls += 1;
        return HttpResponse.json({
          items: [
            {
              registry_id: "bk-yolo-1",
              name: "remote-yolo",
              endpoint_url: "http://10.0.4.11:8003",
              is_remote: true,
              has_ssh_target: false,
              installation_id: null,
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
            },
          ],
        });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry&registry_view=channels"],
    });

    expect(await screen.findByRole("region", { name: "远端推理数据通道" })).toBeVisible();
    expect(await screen.findByText("remote-yolo")).toBeVisible();
    expect(listCalls).toBe(1);

    await user.click(
      within(screen.getByTestId("registry-summary")).getByRole("button", { name: "刷新" }),
    );
    await waitFor(() => {
      expect(listCalls).toBeGreaterThanOrEqual(2);
    });
  });

  it("mounts single-instance channel inside InstanceDetailSheet only for super_admin and skips retired backends", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    let listCalls = 0;
    const detailCalls: string[] = [];
    registerRegistryHandlers();
    server.use(
      http.get("*/api/v1/admin/inference-data-channels", () => {
        listCalls += 1;
        return HttpResponse.json({ items: [] });
      }),
      http.get("*/api/v1/admin/inference-data-channels/:registryId", ({ params }) => {
        detailCalls.push(String(params.registryId));
        return HttpResponse.json({
          registry_id: String(params.registryId),
          name: "yolo",
          endpoint_url: "http://10.0.4.11:8003",
          is_remote: true,
          has_ssh_target: false,
          installation_id: null,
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
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry&registry_view=instances&instance_id=bk-yolo-1"],
    });

    const channelRegion = await screen.findByRole("region", { name: "远端推理数据通道" });
    expect(detailCalls).toEqual([]);
    expect(listCalls).toBe(0);

    await user.click(within(channelRegion).getByRole("button", { name: "查看通道状态" }));
    await waitFor(() => {
      expect(detailCalls).toEqual(["bk-yolo-1"]);
    });
    expect(listCalls).toBe(0);
  });

  it("redirects project_admin away from ?registry_view=channels before mounting or firing any channel query", async () => {
    seedAuthUser(createTestUser({ role: "project_admin" }));
    let anyChannelCalls = 0;
    registerRegistryHandlers();
    server.use(
      http.get("*/api/v1/admin/inference-data-channels", () => {
        anyChannelCalls += 1;
        return HttpResponse.json({ items: [] });
      }),
      http.get("*/api/v1/admin/inference-data-channels/:registryId", () => {
        anyChannelCalls += 1;
        return HttpResponse.json({ detail: "forbidden" }, { status: 403 });
      }),
    );

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry&registry_view=channels&instance_id=bk-yolo-1"],
    });

    expect(await screen.findByRole("table", { name: "服务池与实例" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: /远端数据通道/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "远端推理数据通道" })).not.toBeInTheDocument();
    expect(anyChannelCalls).toBe(0);
  });

  it("hides remote data channel section in InstanceDetailSheet for retired plugin backends", async () => {
    seedAuthUser(createTestUser({ role: "super_admin" }));
    let anyChannelCalls = 0;
    registerRegistryHandlers({
      backends: [
        makeBackend({
          id: "bk-yolo-1",
          extra_params: { plugin: { status: "retired", manifest: { plugin_id: "yolo" } } },
        }),
      ],
    });
    server.use(
      http.get("*/api/v1/admin/inference-data-channels/:registryId", () => {
        anyChannelCalls += 1;
        return HttpResponse.json({ detail: "not found" }, { status: 404 });
      }),
    );

    renderWithProviders(<RegisteredBackendsTab />, {
      initialEntries: ["/model-market?tab=registry&registry_view=instances&instance_id=bk-yolo-1"],
    });

    expect(await screen.findByRole("link", { name: /在插件详情页查看完整运维/ })).toBeVisible();
    expect(screen.queryByRole("region", { name: "远端推理数据通道" })).not.toBeInTheDocument();
    expect(anyChannelCalls).toBe(0);
  });
});
