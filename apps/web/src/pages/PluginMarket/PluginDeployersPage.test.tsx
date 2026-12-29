import { execFileSync } from "node:child_process";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerStatusOut,
  type PluginDeployJobsPageOut,
  type PluginDeployNodeRecordOut,
} from "@/api/adminPluginDeployments";
import { PluginDeployersPage } from "./PluginDeployersPage";
import { PluginMarketActorContext, type PluginMarketActor } from "./pluginMarketTypes";

function renderPage(actor: PluginMarketActor, initialEntry = "/plugins/deployers") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <PluginMarketActorContext.Provider value={actor}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/plugins" element={<div>PLUGIN_MARKET_HOME</div>} />
            <Route path="/plugins/deployers" element={<PluginDeployersPage />} />
            <Route path="/admin/health" element={<div>HEALTH_PAGE</div>} />
          </Routes>
        </MemoryRouter>
      </PluginMarketActorContext.Provider>
    </QueryClientProvider>,
  );
}

const admin: PluginMarketActor = {
  role: "super_admin",
  userId: "u-sa",
  userName: "admin",
  edition: "team",
};

const sampleStatus = {
  available: true,
  allowed_image_hosts: ["ghcr.io"],
  allowed_ports: [18100, 18101],
  available_gpus: [],
  owned_installations: ["inst-1"],
  requires_inspection: false,
  queued_jobs_count: 1,
  running_jobs_count: 2,
  in_progress_jobs_count: 3,
  requires_inspection_jobs_count: 1,
  nodes: [
    {
      deployment: "gpu-node-1",
      node_id: "11111111-1111-4111-8111-111111111111",
      runner_id: "runner-1",
      endpoint_host: "10.0.0.10",
      hostname: "gpu-box-1",
      transport: "http",
      online: true,
      available: true,
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18100, 18101],
      occupied_ports: [18100],
      free_ports: [18101],
      available_gpus: [{ gpu_resource_id: "gpu-0", physical_gpu_uuid: "GPU-0" }],
      owned_installations: ["inst-1"],
      docker_available: true,
      uv_available: true,
      execution_modes: ["container", "uv_venv"],
      build_enabled: true,
      requires_inspection: false,
      active_job_id: null,
      last_seen_at: "2026-12-29T12:00:00Z",
    },
  ],
  jobs: [],
} satisfies PluginDeployerStatusOut;

const sampleRecords: PluginDeployNodeRecordOut[] = [
  {
    node_id: "11111111-1111-4111-8111-111111111111",
    deployment: "gpu-node-1",
    status: "active",
    hostname: "gpu-box-1",
    endpoint_host: "10.0.0.10",
    created_at: "2026-12-28T10:00:00Z",
    updated_at: "2026-12-29T12:00:00Z",
    last_seen_at: "2026-12-29T12:00:00Z",
    revoked_at: null,
  },
  {
    node_id: "22222222-2222-4222-8222-222222222222",
    deployment: "retired-node",
    status: "revoked",
    hostname: "old-box",
    endpoint_host: "10.0.0.99",
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
    last_seen_at: "2026-12-24T10:00:00Z",
    revoked_at: "2026-12-25T10:00:00Z",
  },
];

const sampleJobsPage: PluginDeployJobsPageOut = {
  total: 2,
  has_more: false,
  next_cursor: null,
  items: [
    {
      id: "aaaa1111-1111-4111-8111-111111111111",
      action: "deploy_inference_container",
      status: "succeeded",
      phase: "complete",
      created_at: "2026-12-29T12:00:00Z",
      updated_at: "2026-12-29T12:01:00Z",
      deployment: "gpu-node-1",
      request_summary: { name: "rapidocr-1", catalog_id: "rapidocr" },
      requires_inspection: false,
      inspection_kind: null,
      can_acknowledge: false,
      can_delete: true,
      catalog_id: "rapidocr",
    },
    {
      id: "bbbb2222-2222-4222-8222-222222222222",
      action: "deploy_inference_ssh",
      status: "interrupted",
      phase: "activating",
      created_at: "2026-12-29T11:55:00Z",
      updated_at: "2026-12-29T11:56:00Z",
      deployment: "gpu-node-1",
      request_summary: { name: "ssh-job" },
      installation_id: "inst-1",
      requires_inspection: true,
      inspection_kind: "ssh_launch_pending",
      can_acknowledge: false,
      can_delete: false,
    },
  ],
};

describe("PluginDeployersPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("redirects non-super_admin without issuing admin deployer queries", async () => {
    const statusSpy = vi.spyOn(adminPluginDeploymentsApi, "getStatus");
    const nodesSpy = vi.spyOn(adminPluginDeploymentsApi, "listNodes");

    renderPage({ role: "project_admin", userId: "u-pa", userName: "pa", edition: "team" });
    expect(await screen.findByText("PLUGIN_MARKET_HOME")).toBeInTheDocument();
    expect(statusSpy).not.toHaveBeenCalled();
    expect(nodesSpy).not.toHaveBeenCalled();
  });

  it("keeps the selected identity when a heartbeat conflicts with a ledger record", async () => {
    const heartbeat = { ...sampleStatus.nodes[0], node_id: "33333333-3333-4333-8333-333333333333" };
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      ...sampleStatus,
      nodes: [heartbeat],
    });
    vi.spyOn(adminPluginDeploymentsApi, "listNodes").mockResolvedValue(sampleRecords);
    const user = userEvent.setup();
    renderPage(admin, "/plugins/deployers?action=pair");

    await user.type(await screen.findByLabelText(/部署器标识/), "gpu-node-1");
    const view = await screen.findByRole("button", { name: "查看节点" });
    expect(screen.queryByRole("button", { name: "轮换凭据" })).not.toBeInTheDocument();
    await user.click(view);
    const detail = await screen.findByRole("dialog", { name: /部署器详情/ });
    expect(within(detail).getByText(sampleRecords[0].node_id)).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "配对新部署器" })).not.toBeInTheDocument();
    await user.click(within(detail).getByText("关闭"));
    await user.click(await screen.findByRole("button", { name: "详情" }));
    const other = await screen.findByRole("dialog", { name: /部署器详情/ });
    expect(within(other).getByText(heartbeat.node_id)).toBeInTheDocument();
    expect(within(other).getByRole("button", { name: "运行自检" })).toBeDisabled();
  });

  it("requires a fresh post-rotation heartbeat before leaving the pairing deep link for self-check", async () => {
    const heartbeat = { ...sampleStatus.nodes[0], last_seen_at: "2099-01-01T00:00:01Z" };
    const status = vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      ...sampleStatus,
      nodes: [heartbeat],
    });
    vi.spyOn(adminPluginDeploymentsApi, "listNodes").mockResolvedValue(sampleRecords);
    const pair = vi.spyOn(adminPluginDeploymentsApi, "pairNode").mockResolvedValue({
      ...sampleRecords[0],
      token: "rotated-token",
      updated_at: "2099-01-01T00:00:02Z",
    });
    const check = vi.spyOn(adminPluginDeploymentsApi, "checkNode").mockResolvedValue({
      deployment: "gpu-node-1",
      online: true,
      overall_status: "ready",
      can_auto_onboard: false,
      checks: [],
      active_db_ports: [],
      occupied_ports: [],
      free_ports: [18101],
    });
    const user = userEvent.setup();
    renderPage(admin, "/plugins/deployers?action=pair");
    await user.type(await screen.findByLabelText(/部署器标识/), "gpu-node-1");
    await user.click(await screen.findByRole("button", { name: "轮换凭据" }));
    await user.click(screen.getByRole("button", { name: "确认轮换凭据" }));
    expect(await screen.findByText("rotated-token")).toBeInTheDocument();
    expect(pair).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "rotate",
        expected_node_id: sampleRecords[0].node_id,
      }),
    );
    expect(screen.queryByRole("button", { name: "运行首次自检" })).not.toBeInTheDocument();
    status.mockResolvedValue({
      ...sampleStatus,
      nodes: [{ ...heartbeat, last_seen_at: "2099-01-01T00:00:03Z" }],
    });
    await user.click(screen.getByRole("button", { name: "立即检测" }));
    await user.click(await screen.findByRole("button", { name: "运行首次自检" }));
    expect(await screen.findByText("全部就绪")).toBeInTheDocument();
    expect(check).toHaveBeenCalledWith("gpu-node-1");
    expect(screen.queryByRole("dialog", { name: "配对新部署器" })).not.toBeInTheDocument();
  });

  it("reads the ledger after a lost rotation response without offering a blind retry", async () => {
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue(sampleStatus);
    const ledger = vi
      .spyOn(adminPluginDeploymentsApi, "listNodes")
      .mockResolvedValue(sampleRecords);
    const pair = vi
      .spyOn(adminPluginDeploymentsApi, "pairNode")
      .mockRejectedValue(new TypeError("timeout"));
    const user = userEvent.setup();
    renderPage(admin, "/plugins/deployers?node=gpu-node-1");
    await user.click(await screen.findByRole("button", { name: "轮换凭据" }));
    const refresh = Promise.withResolvers<PluginDeployNodeRecordOut[]>();
    ledger.mockImplementationOnce(() => refresh.promise);
    await user.click(screen.getByRole("button", { name: "确认轮换凭据" }));
    await waitFor(() => expect(ledger).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "轮换中…" })).toBeDisabled();
    refresh.resolve([{ ...sampleRecords[0], updated_at: "2026-12-29T12:01:00Z" }]);
    await user.click(await screen.findByRole("button", { name: "查看节点" }));
    expect(await screen.findByRole("dialog", { name: /部署器详情/ })).toBeInTheDocument();
    expect(pair).toHaveBeenCalledTimes(1);
  });

  it("honors a revocation recorded despite a lost response", async () => {
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue(sampleStatus);
    const ledger = vi
      .spyOn(adminPluginDeploymentsApi, "listNodes")
      .mockResolvedValue(sampleRecords);
    const revoke = vi
      .spyOn(adminPluginDeploymentsApi, "revokeNode")
      .mockRejectedValue(new TypeError("timeout"));
    const user = userEvent.setup();
    renderPage(admin, "/plugins/deployers?node=gpu-node-1");
    await user.click(await screen.findByRole("button", { name: "吊销凭据" }));
    ledger.mockResolvedValue([{ ...sampleRecords[0], status: "revoked" }]);
    const dialog = await screen.findByRole("dialog", { name: /吊销部署器凭据/ });
    await user.click(within(dialog).getByRole("button", { name: "吊销凭据" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(screen.queryByText("gpu-node-1")).not.toBeInTheDocument();
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform === "win32")(
    "keeps heartbeat fields literal in both shell commands",
    async () => {
      const host = "registry.'ab'; printf unexpected; echo '$(printf bad)";
      vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
        ...sampleStatus,
        nodes: [{ ...sampleStatus.nodes[0], allowed_image_hosts: [host] }],
      });
      vi.spyOn(adminPluginDeploymentsApi, "listNodes").mockResolvedValue(sampleRecords);
      const user = userEvent.setup();
      renderPage(admin, "/plugins/deployers?node=gpu-node-1");
      const detail = await screen.findByRole("dialog", { name: /部署器详情/ });
      for (const mode of ["一键引导脚本", "手动 Runner 命令"]) {
        await user.click(within(detail).getByRole("button", { name: mode }));
        const command = within(detail).getByText(/--allowed-image-hosts/).textContent;
        const args = execFileSync("bash", ["-c", `set -- ${command}; printf '%s\\0' "$@"`], {
          encoding: "utf8",
        }).split("\0");
        expect(args).toContain(host);
        expect(args).toContain("gpu-node-1");
      }
    },
  );

  it("renders nodes, hides revoked by default, pairs create_only, and scopes job pruning to selected items", async () => {
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue(sampleStatus);
    vi.spyOn(adminPluginDeploymentsApi, "listNodes").mockResolvedValue(sampleRecords);
    const pairSpy = vi.spyOn(adminPluginDeploymentsApi, "pairNode").mockResolvedValue({
      node_id: "33333333-3333-4333-8333-333333333333",
      deployment: "gpu-node-2",
      status: "active",
      hostname: "box-2",
      endpoint_host: "10.0.0.20",
      token: "secret-one-time-token-xyz",
      updated_at: "2026-12-29T12:01:00Z",
    });
    vi.spyOn(adminPluginDeploymentsApi, "listJobs").mockResolvedValue(sampleJobsPage);
    const pruneSpy = vi.spyOn(adminPluginDeploymentsApi, "pruneJobs").mockResolvedValue({
      deleted_count: 1,
      deleted_ids: ["aaaa1111-1111-4111-8111-111111111111"],
      skipped_count: 0,
    });

    const user = userEvent.setup();
    renderPage(admin);

    expect(await screen.findByRole("heading", { name: "部署器" })).toBeInTheDocument();
    expect(await screen.findByText("gpu-node-1")).toBeInTheDocument();
    expect(screen.queryByText("retired-node")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /配对部署器/ }));
    await user.type(screen.getByLabelText(/部署器标识/), "gpu-node-2");
    await user.click(screen.getByRole("button", { name: "登记并签发凭据" }));

    await waitFor(() => {
      expect(pairSpy).toHaveBeenCalledWith({
        deployment: "gpu-node-2",
        hostname: null,
        endpoint_host: null,
        mode: "create_only",
      });
    });
    expect(await screen.findByText("secret-one-time-token-xyz")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "我已保存凭据，完成" }));

    await user.click(screen.getByRole("radio", { name: "部署任务" }));
    expect(await screen.findByText("共 2 条")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: "已核实，解除锁定" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "前往实例治理" })).toBeInTheDocument();

    const pruneBtn = screen.getByRole("button", { name: /清理已选记录/ });
    expect(pruneBtn).toBeDisabled();

    await user.click(screen.getByLabelText("选择任务 aaaa1111"));
    expect(pruneBtn).not.toBeDisabled();
    await user.click(pruneBtn);
    await user.click(screen.getByRole("button", { name: "确认删除记录" }));

    await waitFor(() => {
      expect(pruneSpy).toHaveBeenCalledWith({
        statuses: ["succeeded"],
        job_ids: ["aaaa1111-1111-4111-8111-111111111111"],
      });
    });
  });
});
