import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ReactElement } from "react";
import { StorageLocationsConsole } from "@/components/connections/StorageLocationsConsole";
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
      <MemoryRouter initialEntries={[initialEntry]}>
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
});
