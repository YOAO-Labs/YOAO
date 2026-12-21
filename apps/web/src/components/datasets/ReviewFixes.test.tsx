import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { useState, type ReactNode } from "react";
import { datasetSourcesApi } from "@/api/datasetSources";
import { storageConnectionsApi } from "@/api/storageConnections";
import { useAuthStore } from "@/stores/authStore";
import { createInitialSourceDraft, DatasetSourceConfigForm } from "./DatasetSourceConfigForm";
import { DirectoryReferencePanel } from "./DirectoryReferencePanel";
import { DirectoryRegistrationProgress } from "./DirectoryRegistrationProgress";
import { ScanNodeSelector } from "./ScanNodeSelector";
import { splitBreadcrumbs } from "./StorageLocationDirectoryBrowser";

function wrap(ui: ReactNode, initialEntry = "/datasets/ds-1/sources") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/datasets/:id/sources" element={ui} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("Review fixes: P1 #8 inline modal submit isolation & P2 #1/#2/#4 UI regressions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuthStore.setState({
      sessionId: "sess-rev",
      user: { id: "u-rev", name: "admin", email: "a@b.c", role: "project_admin" } as never,
    });
  });

  it("P1 #8: submitting inner InlineCreateStorageLocationModal form NEVER submits outer source form", async () => {
    vi.spyOn(datasetSourcesApi, "capabilities").mockResolvedValue({
      modalities: [],
      bin_point_layouts: [],
    } as never);
    vi.spyOn(datasetSourcesApi, "locations").mockResolvedValue({
      items: [
        {
          id: "loc-1",
          name: "existing-s3",
          kind: "s3",
          enabled: true,
          declared_capabilities: { reference: true, browse: true, list: true, read: true },
        },
      ],
      has_more: false,
      total: 1,
    } as never);
    vi.spyOn(datasetSourcesApi, "scanNodes").mockResolvedValue({
      location_id: "loc-1",
      location_kind: "s3",
      status: "ready",
      candidates: [{ node_id: "celery@w1", online: true, probe_ok: true }],
    } as never);
    vi.spyOn(datasetSourcesApi, "browse").mockResolvedValue({
      entries: [],
      has_more: false,
      next_cursor: null,
    } as never);
    const createConnSpy = vi.spyOn(storageConnectionsApi, "create").mockResolvedValue({
      id: "conn-new",
      name: "my-s3",
      kind: "s3",
      scope: "owner",
      location_id: "loc-new",
    } as never);
    vi.spyOn(datasetSourcesApi, "location").mockResolvedValue({
      id: "loc-new",
      name: "my-s3",
      kind: "s3",
      connection_id: "conn-new",
      enabled: true,
      declared_capabilities: { reference: true, browse: true, list: true, read: true },
    } as never);

    const outerSubmitSpy = vi.fn((e: React.FormEvent) => e.preventDefault());
    const draft = {
      ...createInitialSourceDraft("image"),
      locationId: "loc-1",
      nodeId: "celery@w1",
    };

    render(
      wrap(
        <form onSubmit={outerSubmitSpy}>
          <DatasetSourceConfigForm dataType="image" value={draft} onChange={vi.fn()} />
          <button type="submit">保存并扫描</button>
        </form>,
      ),
    );

    const openInlineBtn = await screen.findByRole("button", { name: /新建/ });
    fireEvent.click(openInlineBtn);

    const nameInput = await screen.findByPlaceholderText("external-data");
    fireEvent.change(nameInput, { target: { value: "my-s3" } });
    const dialog = nameInput.closest("form")!;
    const inputs = Array.from(dialog.querySelectorAll("input"));
    for (const input of inputs) {
      if (input.type === "checkbox") continue;
      if (!input.value) {
        fireEvent.change(input, {
          target: {
            value: input.placeholder.includes("http") ? "https://minio.local:9000" : "test-val",
          },
        });
      }
    }

    fireEvent.click(screen.getByRole("button", { name: "创建并选中" }));

    await waitFor(() => expect(createConnSpy).toHaveBeenCalledTimes(1));
    expect(outerSubmitSpy).not.toHaveBeenCalled();
  });

  it("P2 #4: DirectoryRegistrationProgress does NOT treat scan with excluded files as pure-addition", async () => {
    vi.spyOn(datasetSourcesApi, "registration").mockResolvedValue({
      id: "reg-excl",
      scan_run_id: "scan-excl",
      source_id: "src-1",
      async_job_id: "job-1",
      phase: "preflight",
      status: "completed",
      generation: 1,
      error_code: null,
      counts: { indexed_count: 3, ready_count: 2, error_count: 0 },
      created_at: "2026-12-21T00:00:00Z",
      completed_at: "2026-12-21T00:01:00Z",
      ownership_mode: "reference",
      cache_policy: "none",
      source_revision: 1,
      comparison_available: true,
      comparison_complete: true,
      registration_scope: "all_safe",
    });
    vi.spyOn(datasetSourcesApi, "registrationEntries").mockResolvedValue({
      items: [],
      has_more: false,
      total: 0,
    });
    vi.spyOn(datasetSourcesApi, "changes").mockResolvedValue({
      complete: true,
      remaining_added_count: 2,
      counts: { added: 2, unchanged: 0, changed: 0, not_seen: 0, unreadable: 0, excluded: 1 },
      items: [],
      has_more: false,
      total: 3,
    } as never);

    render(
      wrap(
        <DirectoryRegistrationProgress
          scanId="scan-excl"
          datasetId="ds-1"
          owner="u-rev/sess-rev/ds-1"
          sourceRevision={1}
        />,
      ),
    );

    await waitFor(() => expect(datasetSourcesApi.changes).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /确认入库（2 项）/ })).toBeNull();
  });

  it("P2 #1 & #2: DirectoryReferencePanel opens sync tab for initialAutoPreflightScanId AND can switch from history back to sync when ?scan= is present", async () => {
    const mockSource = {
      id: "src-1",
      dataset_id: "ds-1",
      location_id: "loc-1",
      name: "src-1",
      config_revision: 1,
      enabled: true,
      mode: "inventory",
      relative_path: "",
      node_id: "celery@w1",
      recursive: true,
      include_globs: ["*.jpg"],
      exclude_globs: [],
      ownership_mode: "reference",
      cache_policy: "none",
      effective_cache_policy: "none",
      location_cache_policy: "none",
      policy_revision: 1,
      unregistered_at: null,
    };
    const mockScan = {
      id: "scan-1",
      source_id: "src-1",
      source_revision: 1,
      async_job_id: "job-1",
      status: "completed",
      phase: "validating",
      complete: true,
      generation: 1,
      error_code: null,
      counts: { observed_count: 2 },
      created_at: "2026-12-21T00:00:00Z",
      completed_at: "2026-12-21T00:01:00Z",
      initiator: "manual",
      created: true,
    };

    vi.spyOn(datasetSourcesApi, "sources").mockResolvedValue({
      items: [mockSource],
      has_more: false,
      total: 1,
    } as never);
    vi.spyOn(datasetSourcesApi, "source").mockResolvedValue(mockSource as never);
    vi.spyOn(datasetSourcesApi, "locations").mockResolvedValue({
      items: [],
      has_more: false,
      total: 0,
    } as never);
    vi.spyOn(datasetSourcesApi, "scans").mockImplementation((async (
      _sourceId: string,
      _signal?: AbortSignal,
      options?: { active_only?: boolean; complete?: boolean },
    ) => ({
      items: options?.active_only ? [] : [mockScan],
      has_more: false,
      total: options?.active_only ? 0 : 1,
    })) as never);
    vi.spyOn(datasetSourcesApi, "scan").mockResolvedValue(mockScan as never);
    vi.spyOn(datasetSourcesApi, "entries").mockResolvedValue({
      items: [],
      has_more: false,
      total: 0,
    } as never);
    vi.spyOn(datasetSourcesApi, "syncSchedule").mockResolvedValue(null);
    vi.spyOn(datasetSourcesApi, "activeRegistration").mockResolvedValue(null);
    vi.spyOn(datasetSourcesApi, "registration").mockResolvedValue(null);
    const preflightSpy = vi.spyOn(datasetSourcesApi, "preflight").mockResolvedValue({
      id: "reg-auto",
      scan_run_id: "scan-1",
      source_id: "src-1",
      async_job_id: "job-2",
      phase: "preflight",
      status: "pending",
      generation: 1,
      error_code: null,
      counts: { indexed_count: 2, ready_count: 0, error_count: 0 },
      created_at: "2026-12-21T00:01:00Z",
      completed_at: null,
      ownership_mode: "reference",
      cache_policy: "none",
      source_revision: 1,
      comparison_available: true,
      comparison_complete: false,
      registration_scope: "all_safe",
    } as never);

    const { unmount } = render(
      wrap(
        <DirectoryReferencePanel
          datasetId="ds-1"
          embedded
          initialSourceId="src-1"
          initialScanId="scan-1"
          initialAutoPreflightScanId="scan-1"
        />,
      ),
    );
    await waitFor(() => expect(preflightSpy).toHaveBeenCalledWith("scan-1"));
    unmount();

    preflightSpy.mockClear();
    render(
      wrap(
        <DirectoryReferencePanel
          datasetId="ds-1"
          persistUrl
          initialSourceId="src-1"
          initialScanId="scan-1"
        />,
        "/datasets/ds-1/sources?source=src-1&scan=scan-1",
      ),
    );

    const historyTab = await screen.findByRole("tab", { name: /扫描历史/ });
    expect(historyTab.getAttribute("aria-selected")).toBe("true");

    const syncTab = screen.getByRole("tab", { name: "预检与同步" });
    fireEvent.click(syncTab);

    await waitFor(() => expect(syncTab.getAttribute("aria-selected")).toBe("true"));
    expect(preflightSpy).not.toHaveBeenCalled();
  });

  it("Codex P2 #3: ScanNodeSelector suspends automatic default replacement while manual entry is open", async () => {
    vi.spyOn(datasetSourcesApi, "scanNodes").mockResolvedValue({
      location_id: "loc-1",
      location_kind: "filesystem",
      status: "ready",
      default_node_id: "celery@worker-1",
      nodes: [
        {
          node_id: "celery@worker-1",
          online: true,
          usable: true,
          verified: true,
          needs_probe: false,
          probe_status: "verified",
          probe_ok: true,
        },
      ],
    } as never);

    function Harness() {
      const [nodeId, setNodeId] = useState("");
      return <ScanNodeSelector locationId="loc-1" value={nodeId} onChange={setNodeId} />;
    }

    render(wrap(<Harness />));
    await waitFor(() => expect(screen.getByTestId("scan-node-auto-bound")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "手动指定" }));
    const input = screen.getByLabelText(/手动指定扫描节点/) as HTMLInputElement;
    expect(input.value).toBe("celery@worker-1");

    fireEvent.change(input, { target: { value: "celery@worker-2" } });
    await waitFor(() => expect(input.value).toBe("celery@worker-2"));
  });

  it("Codex P2 #5: splitBreadcrumbs preserves exact S3 leading and consecutive slashes", () => {
    expect(splitBreadcrumbs("/foo/bar/", true)).toEqual([
      { label: "/", path: "/" },
      { label: "foo", path: "/foo/" },
      { label: "bar", path: "/foo/bar/" },
    ]);
    expect(splitBreadcrumbs("foo//bar/", true)).toEqual([
      { label: "foo", path: "foo/" },
      { label: "/", path: "foo//" },
      { label: "bar", path: "foo//bar/" },
    ]);
    expect(splitBreadcrumbs("foo//bar", true)).toEqual([
      { label: "foo", path: "foo/" },
      { label: "/", path: "foo//" },
      { label: "bar", path: "foo//bar" },
    ]);
    expect(splitBreadcrumbs("/foo//bar/", false)).toEqual([
      { label: "foo", path: "foo" },
      { label: "bar", path: "foo/bar" },
    ]);
  });
});
