import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOY_JOBS_QUERY_KEY,
  PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
  type PluginDeployerStatusOut,
  type PluginDeployJobsPageOut,
  type PluginDeployJobSummaryOut,
} from "@/api/adminPluginDeployments";
import { ApiError } from "@/api/client";

import { DeployerJobsSection } from "./DeployerJobsSection";
import { buildJob } from "./inferenceUpdateFixtures";
import { DeployJobProgressPanel } from "./PluginDeployJobViews";

const first: PluginDeployJobSummaryOut = {
  ...buildJob({ id: "first-id", status: "succeeded", phase: "complete" }),
  can_acknowledge: false,
  can_delete: true,
};
const second: PluginDeployJobSummaryOut = { ...first, id: "other-id", status: "failed" };
const firstPage = { items: [first], total: 51, has_more: true, next_cursor: "after-page-one" };
const lastPage = { items: [second], total: 51, has_more: false };

function jobTable(client: QueryClient, catalog = "") {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DeployerJobsSection
          deploymentFilter=""
          statusFilter=""
          requiresInspectionOnly={false}
          catalogIdFilter={catalog}
          availableDeployments={[]}
          autoRefreshEnabled={false}
          onChangeFilters={vi.fn()}
          onOpenJob={vi.fn()}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("deployment job actions", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("does not offer the previous page's actions or cursor while loading, and resets on a new filter with the same total", async () => {
    const user = userEvent.setup();
    const client = new QueryClient();
    const next = Promise.withResolvers<PluginDeployJobsPageOut>();
    const filtered = Promise.withResolvers<PluginDeployJobsPageOut>();
    const list = vi
      .spyOn(adminPluginDeploymentsApi, "listJobs")
      .mockResolvedValueOnce(firstPage)
      .mockReturnValueOnce(next.promise)
      .mockReturnValueOnce(filtered.promise);
    const { rerender } = render(jobTable(client));
    await user.click(await screen.findByRole("button", { name: "下一页" }));
    expect(screen.queryByLabelText("选择任务 first-id")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("删除任务 first-id")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
    next.resolve(lastPage);
    await user.click(await screen.findByLabelText("选择任务 other-id"));
    rerender(jobTable(client, "rapidocr"));
    expect(screen.queryByLabelText("删除任务 other-id")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /清理已选记录/ })).toBeDisabled();
    filtered.resolve(lastPage);
    expect(await screen.findByText("共 51 条")).toBeInTheDocument();
    expect(screen.getByLabelText("选择任务 other-id")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
    expect(list.mock.calls.map(([params]) => [params?.catalog_id, params?.cursor])).toEqual([
      [undefined, undefined],
      [undefined, "after-page-one"],
      ["rapidocr", undefined],
    ]);
  });

  it("keeps Previous and fetches the filtered total when the last record is deleted", async () => {
    const user = userEvent.setup();
    const list = vi
      .spyOn(adminPluginDeploymentsApi, "listJobs")
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(lastPage)
      .mockResolvedValueOnce({ items: [], total: 50, has_more: false })
      .mockResolvedValue({ items: [first], total: 50, has_more: false });
    const remove = vi
      .spyOn(adminPluginDeploymentsApi, "deleteJob")
      .mockResolvedValue({ deleted: true, job_id: second.id });
    render(jobTable(new QueryClient(), "rapidocr"));
    await user.click(await screen.findByRole("button", { name: "下一页" }));
    await user.click(await screen.findByLabelText("删除任务 other-id"));
    expect(remove).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "删除任务记录" }));
    expect(await screen.findByText("共 50 条")).toBeInTheDocument();
    expect(remove).toHaveBeenCalledWith(second.id);
    expect(list).toHaveBeenLastCalledWith(
      expect.objectContaining({
        catalog_id: "rapidocr",
        cursor: "after-page-one",
        include_total: true,
      }),
      expect.anything(),
    );
    await user.click(screen.getByRole("button", { name: "上一页" }));
    expect(await screen.findByLabelText("选择任务 first-id")).toBeInTheDocument();
    expect(await screen.findByText("共 50 条")).toBeInTheDocument();
  });

  it("submits the exact IDs and terminal states shown at confirmation despite an in-flight refresh", async () => {
    const user = userEvent.setup();
    const client = new QueryClient();
    const refresh = Promise.withResolvers<PluginDeployJobsPageOut>();
    const replacement = { ...first, id: "newer-id" };
    const updated = { items: [replacement], total: 1, has_more: false };
    vi.spyOn(adminPluginDeploymentsApi, "listJobs")
      .mockResolvedValueOnce({ items: [first, second], total: 2, has_more: false })
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValue(updated);
    const prune = vi.spyOn(adminPluginDeploymentsApi, "pruneJobs").mockResolvedValue({
      deleted_count: 0,
      deleted_ids: [],
      skipped_count: 2,
    });
    render(jobTable(client));
    await user.click(await screen.findByLabelText("全选本页可清理记录"));
    const running = client.invalidateQueries({ queryKey: PLUGIN_DEPLOY_JOBS_QUERY_KEY });
    await user.click(screen.getByRole("button", { name: /清理已选记录/ }));
    await act(async () => {
      refresh.resolve(updated);
      await running;
    });
    expect(await screen.findByLabelText("选择任务 newer-id")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "清理 2 条历史任务记录" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "确认删除记录" }));
    expect(prune).toHaveBeenCalledOnce();
    expect(prune).toHaveBeenCalledWith({
      statuses: ["succeeded", "failed"],
      job_ids: [first.id, second.id],
    });
  });

  it("acknowledges only the manually verifiable task once and links recovery to its own instance", async () => {
    const user = userEvent.setup();
    const manual: PluginDeployJobSummaryOut = {
      ...first,
      status: "interrupted",
      requires_inspection: true,
      inspection_kind: "manual_acknowledge",
      can_acknowledge: true,
      can_delete: false,
    };
    const recovery: PluginDeployJobSummaryOut = {
      ...manual,
      id: "recover-id",
      action: "recover_inference_container",
      inspection_kind: "recovery_governance",
      installation_id: "inst-2",
      can_acknowledge: false,
    };
    vi.spyOn(adminPluginDeploymentsApi, "listJobs")
      .mockResolvedValueOnce({ items: [manual, recovery], total: 2, has_more: false })
      .mockResolvedValue({ items: [recovery], total: 1, has_more: false });
    const acknowledge = vi
      .spyOn(adminPluginDeploymentsApi, "acknowledgeJob")
      .mockResolvedValue(buildJob({ ...manual, requires_inspection: false }));
    render(jobTable(new QueryClient()));
    await user.click(await screen.findByRole("button", { name: "已核实，解除锁定" }));
    expect(await screen.findByText("共 1 条")).toBeInTheDocument();
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(acknowledge).toHaveBeenCalledWith(manual.id);
    expect(screen.getByRole("link", { name: "前往实例治理" })).toHaveAttribute(
      "href",
      "/plugins?tab=governance&detail=inference:inst-2",
    );
    expect(screen.queryByText("已核实，解除锁定")).toBeNull();
  });

  it("refreshes terminal progress after a conflict and resolves a pending SSH target by the original job", async () => {
    const user = userEvent.setup();
    const client = new QueryClient();
    const job = buildJob({
      id: "blocked-id",
      action: "deploy_inference_ssh",
      status: "interrupted",
      request_summary: { name: "blocked" },
      requires_inspection: true,
      inspection_kind: "manual_acknowledge",
      can_acknowledge: true,
    });
    vi.spyOn(adminPluginDeploymentsApi, "readJob")
      .mockResolvedValueOnce(job)
      .mockResolvedValue({ ...job, inspection_kind: "ssh_launch_pending", can_acknowledge: false });
    const acknowledge = vi
      .spyOn(adminPluginDeploymentsApi, "acknowledgeJob")
      .mockRejectedValue(new ApiError(409, "SSH launch pending"));
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <DeployJobProgressPanel
            open
            jobId={job.id}
            onClose={vi.fn()}
            onRetryJob={vi.fn()}
            onJobCompleted={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await user.click(await screen.findByRole("button", { name: "已核实，解除锁定" }));
    expect(await screen.findByText(/SSH 启动结果未决/)).toBeInTheDocument();
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(screen.queryByText("已核实，解除锁定")).toBeNull();
    expect(screen.queryByText("修改参数并重试")).toBeNull();
    const target = {
      deployment: job.deployment,
      ssh_host: "remote",
      ssh_port: 22,
      ssh_username: "service",
      expected_host_key_fingerprint: "fingerprint",
      host_port: 8080,
    };
    client.setQueryData<PluginDeployerStatusOut>(PLUGIN_DEPLOYER_STATUS_QUERY_KEY, {
      available: false,
      allowed_image_hosts: [],
      allowed_ports: [],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: true,
      jobs: [job],
      ssh_targets: [
        {
          ...target,
          runtime_mode: "container",
          pending_start_job_id: "other-id",
          installation_id: "other",
        },
        {
          ...target,
          runtime_mode: "container",
          pending_start_job_id: job.id,
          installation_id: "ssh-1",
        },
      ],
    });
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "前往实例治理" })).toHaveAttribute(
        "href",
        "/plugins?tab=governance&detail=inference:ssh-1",
      ),
    );
  });
});
