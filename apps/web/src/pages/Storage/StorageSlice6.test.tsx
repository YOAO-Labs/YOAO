import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { ReactElement } from "react";
import { StorageLocationsConsole } from "@/components/connections/StorageLocationsConsole";
import { apiClient } from "@/api/client";
import { storageConnectionsApi } from "@/api/storageConnections";
import { DecisionDialogHost } from "@/components/ui/DecisionDialogHost";
import { useToastStore } from "@/components/ui/Toast";
import { DatasetsPage } from "@/pages/Datasets/DatasetsPage";
import { useAuthStore } from "@/stores/authStore";

const mocks = vi.hoisted(() => ({
  locationPage: vi.fn(),
  location: vi.fn(),
  bindings: vi.fn(),
  probes: vi.fn(),
  datasetsList: vi.fn(),
}));

vi.mock("@/api/datasetSources", () => ({
  datasetSourcesApi: {
    locationPage: (...args: unknown[]) => mocks.locationPage(...args),
    location: (...args: unknown[]) => mocks.location(...args),
    probe: vi.fn(),
  },
}));

vi.mock("@/api/storage", () => ({
  storageApi: {
    bindings: (...args: unknown[]) => mocks.bindings(...args),
    probes: (...args: unknown[]) => mocks.probes(...args),
  },
}));

vi.mock("@/api/datasets", () => ({
  datasetsApi: {
    list: (...args: unknown[]) => mocks.datasetsList(...args),
  },
}));

vi.mock("@/components/connections/StorageLocationSourceSummary", () => ({
  StorageLocationSourceSummary: () => null,
}));

function StorageRoute() {
  const { search } = useLocation();
  return (
    <>
      <StorageLocationsConsole />
      <DecisionDialogHost />
      <output aria-label="当前查询参数">{search}</output>
    </>
  );
}

vi.mock("@/components/storage/SiteAgentsPanel", () => ({
  SiteAgentsPanel: () => <div data-testid="site-agents-panel">SiteAgentsPanel</div>,
}));

vi.mock("@/components/connections/MigrationInventoryPanel", () => ({
  MigrationInventoryPanel: () => <div data-testid="migration-panel">MigrationInventoryPanel</div>,
}));

function renderWithProviders(ui: ReactElement, initialEntry: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: true }}>
        <Routes>
          <Route path="/storage" element={ui} />
          <Route path="/datasets" element={ui} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Slice 6: Storage role layering & DatasetsPage location filter chip", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.datasetsList.mockResolvedValue({
      items: [],
      total: 0,
      has_more: false,
      next_cursor: null,
    });
    useAuthStore.setState({
      sessionId: "sess-1",
      user: {
        id: "user-pa",
        username: "pa",
        email: "pa@example.com",
        role: "project_admin",
      } as never,
    });
  });

  it.each([
    ["bindings", "全局用途映射仅超级管理员可查看"],
    ["migration", "底层存储迁移准备仅超级管理员可查看"],
    ["agents", "站点与 Agent 管理仅超级管理员可查看"],
    ["usage", "平台对象占用仅超级管理员可查看"],
  ])(
    "blocks project_admin on direct URL ?tab=%s without issuing unauthorized queries",
    async (tab, expectedText) => {
      renderWithProviders(
        <StorageLocationsConsole
          usagePanel={<div data-testid="usage-panel">UsagePanel</div>}
          videoFailuresPanel={<div data-testid="video-panel">VideoPanel</div>}
        />,
        `/storage?tab=${tab}`,
      );

      expect(await screen.findByText(new RegExp(expectedText))).toBeInTheDocument();
      expect(screen.queryByTestId("site-agents-panel")).not.toBeInTheDocument();
      expect(screen.queryByTestId("migration-panel")).not.toBeInTheDocument();
      expect(screen.queryByTestId("usage-panel")).not.toBeInTheDocument();
      expect(mocks.bindings).not.toHaveBeenCalled();
      expect(mocks.locationPage).not.toHaveBeenCalled();
    },
  );

  it("keeps details after a failed delete and closes them without refetching after retry", async ({
    onTestFinished,
  }) => {
    const locationId = "11111111-1111-4111-8111-111111111111";
    const connection = {
      id: "22222222-2222-4222-8222-222222222222",
      location_id: locationId,
      name: "SFTP source",
      kind: "sftp",
      scope: "owner",
      config: { host: "sftp.example.test" },
      secret_set: true,
      revision: 1,
      created_by: "user-pa",
      project_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    } as const;
    mocks.locationPage.mockResolvedValue({ items: [], total: 0, has_more: false });
    mocks.probes.mockResolvedValue([]);
    mocks.location.mockResolvedValueOnce({
      id: locationId,
      name: connection.name,
      kind: connection.kind,
      connection_id: connection.id,
      config_revision: 1,
      enabled: true,
      allowed_actions: ["manage_connection"],
      declared_capabilities: { reference: false },
    });
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    vi.spyOn(storageConnectionsApi, "list")
      .mockResolvedValueOnce([connection])
      .mockResolvedValue([]);
    const remove = vi
      .spyOn(storageConnectionsApi, "delete")
      .mockRejectedValueOnce(new Error("连接器正忙"))
      .mockResolvedValueOnce(undefined);
    const toast = vi.spyOn(useToastStore.getState(), "push").mockImplementation(() => {});
    const query = "?tab=locations&returnTo=%2Fdatasets";
    renderWithProviders(<StorageRoute />, `/storage${query}&location=${locationId}`);

    const confirmDelete = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "删除" }));
      const dialog = await screen.findByRole("alertdialog", { name: "删除连接器" });
      fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    };
    await confirmDelete();
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ sub: "连接器正忙" })),
    );
    expect(screen.getByLabelText("当前查询参数")).toHaveTextContent(`location=${locationId}`);

    await confirmDelete();
    await waitFor(() => expect(screen.queryByText("存储位置详情")).not.toBeInTheDocument());
    expect(screen.getByLabelText("当前查询参数").textContent).toBe(query);
    expect(remove).toHaveBeenLastCalledWith(connection.id);
    expect(mocks.location).toHaveBeenCalledTimes(1);
  });

  it("allows project_admin to access video-failures tab directly", async () => {
    renderWithProviders(
      <StorageLocationsConsole
        usagePanel={<div data-testid="usage-panel">UsagePanel</div>}
        videoFailuresPanel={<div data-testid="video-panel">VideoPanel</div>}
      />,
      "/storage?tab=video-failures",
    );

    expect(await screen.findByTestId("video-panel")).toBeInTheDocument();
    expect(mocks.bindings).not.toHaveBeenCalled();
  });

  it("resolves real location name on DatasetsPage ActiveFilterChip and falls back when unauthorized", async () => {
    const locId = "11111111-1111-4111-8111-111111111111";
    mocks.location.mockResolvedValueOnce({
      id: locId,
      name: "生产数据 S3 桶",
      kind: "s3",
      enabled: true,
    });

    renderWithProviders(<DatasetsPage />, `/datasets?location_id=${locId}`);

    await waitFor(() => {
      expect(screen.getByTitle("存储位置：生产数据 S3 桶")).toBeInTheDocument();
    });
    expect(mocks.location).toHaveBeenCalledWith(locId, expect.any(AbortSignal));

    mocks.location.mockRejectedValueOnce(new Error("Forbidden"));
    useAuthStore.setState({
      sessionId: "sess-2",
      user: {
        id: "user-pa-2",
        username: "pa2",
        email: "pa2@example.com",
        role: "project_admin",
      } as never,
    });

    await waitFor(() => {
      expect(screen.getByTitle("存储位置：指定位置")).toBeInTheDocument();
    });
  });

  it("organizes super_admin location detail modal into tabs and defers maintenance-impact fetch until tab selection", async ({
    onTestFinished,
  }) => {
    const locationId = "4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7";
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    useAuthStore.setState({
      sessionId: "sess-sa",
      user: {
        id: "user-sa",
        username: "admin",
        email: "admin@example.com",
        role: "super_admin",
      } as never,
    });
    mocks.locationPage.mockResolvedValue({ items: [], total: 0, has_more: false });
    mocks.probes.mockResolvedValue([]);
    mocks.location.mockResolvedValueOnce({
      id: locationId,
      name: "legacy-platform-s3",
      kind: "s3",
      config_revision: 1,
      enabled: true,
      allowed_actions: ["read"],
      declared_capabilities: {
        list: true,
        read: true,
        write: false,
        reference: false,
      },
    });
    const getSpy = vi.spyOn(apiClient, "get").mockResolvedValue({
      location_id: locationId,
      config_revision: 1,
      measured_at: "2026-12-22T04:00:00Z",
      counts: {
        target_records: 42,
        target_related_datasets: 2,
        target_related_projects: 1,
        target_related_tasks: 10,
        target_versions: 0,
        target_runs: 0,
        current_bindings: 9,
        target_annotations: 5,
        target_datasets: 10,
        target_training: 0,
        target_media_cache: 27,
        target_audit_archive: 0,
        target_import: 0,
        target_export: 0,
        target_avatars: 0,
        target_bug_reports: 0,
        unlocated_targets: 0,
        sources: 0,
        enabled_sources: 0,
        unregistered_sources: 0,
        datasets: 0,
        projects: 0,
        items: 0,
        reference_items: 0,
        tasks: 0,
        annotations: 0,
        active_scans: 0,
        active_registrations: 0,
        enabled_schedules: 0,
        ready_previews: 0,
        failed_previews: 0,
        preview_bytes: 0,
        cache_entries: 0,
        cache_bytes: 0,
        active_cache_read_leases: 0,
        active_input_leases: 0,
        cleanup_input_leases: 0,
        ready_lineage_versions: 0,
        unfinished_lineage_versions: 0,
      },
    });

    renderWithProviders(<StorageRoute />, `/storage?location=${locationId}`);

    const dialog = await screen.findByRole("dialog", { name: "存储位置详情" });
    expect(await within(dialog).findByText("legacy-platform-s3")).toBeInTheDocument();
    expect(within(dialog).getByText("列举")).toBeInTheDocument();
    expect(within(dialog).getByText("读取")).toBeInTheDocument();
    expect(within(dialog).getByText(/未支持：写入、原地引用/)).toBeInTheDocument();
    expect(within(dialog).getByRole("tab", { name: "概览与诊断" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(getSpy).not.toHaveBeenCalledWith(
      `/storage-locations/${locationId}/maintenance-impact`,
      expect.anything(),
    );

    fireEvent.click(within(dialog).getByRole("tab", { name: "维护与影响" }));
    expect(await within(dialog).findByText("42 条")).toBeInTheDocument();
    expect(getSpy).toHaveBeenCalledWith(
      `/storage-locations/${locationId}/maintenance-impact`,
      expect.anything(),
    );
  });
});
