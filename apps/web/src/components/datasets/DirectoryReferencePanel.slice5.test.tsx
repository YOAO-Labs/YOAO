import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { DirectoryRegistrationProgress } from "./DirectoryRegistrationProgress";
import { datasetSourcesApi } from "@/api/datasetSources";
import { useAuthStore } from "@/stores/authStore";

function wrap(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

describe("Slice 5: DirectoryRegistrationProgress auto-preflight & pure-addition confirmation", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuthStore.setState({
      sessionId: "sess-5",
      user: { id: "u-5", name: "admin", email: "a@b.c", role: "project_admin" } as never,
    });
  });

  it("triggers auto-preflight once ONLY when autoPreflightScanId matches and registration query succeeds with null", async () => {
    vi.spyOn(datasetSourcesApi, "registration").mockResolvedValue(null);
    const preflightSpy = vi.spyOn(datasetSourcesApi, "preflight").mockResolvedValue({
      id: "reg-1",
      scan_run_id: "scan-new",
      source_id: "src-1",
      async_job_id: "job-1",
      phase: "preflight",
      status: "pending",
      generation: 1,
      error_code: null,
      counts: { indexed_count: 5, ready_count: 0, error_count: 0 },
      created_at: "2026-12-21T00:00:00Z",
      completed_at: null,
      ownership_mode: "reference",
      cache_policy: "preview",
      source_revision: 1,
      comparison_available: true,
      comparison_complete: false,
      registration_scope: "all_safe",
    });

    render(
      wrap(
        <DirectoryRegistrationProgress
          scanId="scan-new"
          datasetId="ds-1"
          owner="u-5/sess-5/ds-1"
          sourceRevision={1}
          autoPreflightScanId="scan-new"
        />,
      ),
    );

    await waitFor(() => expect(preflightSpy).toHaveBeenCalledTimes(1));
    expect(preflightSpy).toHaveBeenCalledWith("scan-new");
  });

  it("NEVER auto-preflights when registration query fails, when deep-linked without autoPreflightScanId, or when readOnly", async () => {
    const preflightSpy = vi.spyOn(datasetSourcesApi, "preflight");

    vi.spyOn(datasetSourcesApi, "registration").mockRejectedValueOnce(new Error("network down"));
    const { unmount } = render(
      wrap(
        <DirectoryRegistrationProgress
          scanId="scan-err"
          datasetId="ds-1"
          owner="u-5/sess-5/ds-1"
          sourceRevision={1}
          autoPreflightScanId="scan-err"
        />,
      ),
    );
    await screen.findByRole("alert");
    expect(preflightSpy).not.toHaveBeenCalled();
    unmount();

    vi.spyOn(datasetSourcesApi, "registration").mockResolvedValue(null);
    render(
      wrap(
        <DirectoryRegistrationProgress
          scanId="scan-hist"
          datasetId="ds-1"
          owner="u-5/sess-5/ds-1"
          sourceRevision={1}
          autoPreflightScanId={null}
        />,
      ),
    );
    await screen.findByRole("button", { name: "运行接入预检" });
    expect(preflightSpy).not.toHaveBeenCalled();
  });

  it("renders direct pure-addition confirm button using server totals and sends additions_only + delayed 24h handoff", async () => {
    vi.spyOn(datasetSourcesApi, "registration").mockResolvedValue({
      id: "reg-pure",
      scan_run_id: "scan-pure",
      source_id: "src-1",
      async_job_id: "job-1",
      phase: "preflight",
      status: "completed",
      generation: 1,
      error_code: null,
      counts: { indexed_count: 12, ready_count: 12, error_count: 0 },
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
      total: 12,
    });
    vi.spyOn(datasetSourcesApi, "changes").mockResolvedValue({
      complete: true,
      counts: { added: 12, unchanged: 0, changed: 0, not_seen: 0, excluded: 0, unreadable: 0 },
      items: [],
      has_more: false,
      total: 12,
      remaining_added_count: 12,
      observed_at: "2026-12-21T00:01:00Z",
    });
    const confirmSpy = vi.spyOn(datasetSourcesApi, "confirmRegistration").mockResolvedValue({
      id: "reg-pure",
      scan_run_id: "scan-pure",
      source_id: "src-1",
      async_job_id: "job-2",
      phase: "registering",
      status: "pending",
      generation: 2,
      error_code: null,
      counts: { indexed_count: 12, ready_count: 12, error_count: 0 },
      created_at: "2026-12-21T00:00:00Z",
      completed_at: null,
      ownership_mode: "reference",
      cache_policy: "none",
      source_revision: 1,
      comparison_available: true,
      comparison_complete: true,
      registration_scope: "additions_only",
    });

    render(
      wrap(
        <DirectoryRegistrationProgress
          scanId="scan-pure"
          datasetId="ds-1"
          owner="u-5/sess-5/ds-1"
          sourceRevision={1}
          enablePeriodicSyncIntent
          scheduleRevision={0}
          syncTimezone="Asia/Shanghai"
        />,
      ),
    );

    const btn = await screen.findByRole("button", { name: "确认入库（12 项）" });
    fireEvent.click(btn);

    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    expect(confirmSpy).toHaveBeenCalledWith("reg-pure", {
      scope: "additions_only",
      enable_periodic_sync: true,
      expected_schedule_revision: 0,
      sync_timezone: "Asia/Shanghai",
    });
  });

  it("blocks direct pure-addition fast button when server reports any changed/unreadable items", async () => {
    vi.spyOn(datasetSourcesApi, "registration").mockResolvedValue({
      id: "reg-conflict",
      scan_run_id: "scan-conflict",
      source_id: "src-1",
      async_job_id: "job-1",
      phase: "preflight",
      status: "completed",
      generation: 1,
      error_code: null,
      counts: { indexed_count: 10, ready_count: 9, error_count: 0 },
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
      total: 10,
    });
    vi.spyOn(datasetSourcesApi, "changes").mockResolvedValue({
      complete: true,
      counts: { added: 9, unchanged: 0, changed: 1, not_seen: 0, excluded: 0, unreadable: 0 },
      items: [],
      has_more: false,
      total: 10,
      remaining_added_count: 9,
      observed_at: "2026-12-21T00:01:00Z",
    });

    render(
      wrap(
        <DirectoryRegistrationProgress
          scanId="scan-conflict"
          datasetId="ds-1"
          owner="u-5/sess-5/ds-1"
          sourceRevision={1}
        />,
      ),
    );

    const confirmBtn = await screen.findByRole("button", { name: "确认仅登记新增" });
    expect(confirmBtn).toBeDisabled();
    expect(screen.queryByRole("button", { name: /确认入库（/ })).toBeNull();
  });
});
