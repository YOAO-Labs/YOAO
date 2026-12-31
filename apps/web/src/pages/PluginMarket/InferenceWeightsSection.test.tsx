import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminInferencePluginsApi,
  type PluginAssetApprovalUpdate,
} from "@/api/adminInferencePlugins";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import {
  adminPluginDeploymentsApi,
  type PluginDeployerNodeOut,
} from "@/api/adminPluginDeployments";
import { adminRemoteNodesApi } from "@/api/adminRemoteNodes";
import { apiClient } from "@/api/client";
import { buildInstallation, buildJob, buildStatus } from "./inferenceUpdateFixtures";
import type { WeightPlan } from "./inferenceWeights";
import { GovernanceInstanceDetailModal } from "./PluginGovernanceDetailModal";
import { normalizeInstalledPlugins } from "./pluginMarketTypes";

const shared = { path: "models/det.onnx", sha256: "a".repeat(64), size_bytes: 4096 };
const small = { path: "models/small.onnx", sha256: "b".repeat(64), size_bytes: 1024 };
const large = { path: "models/large.onnx", sha256: "c".repeat(64), size_bytes: 2048 };
const compact = { model_id: "ocr", variants: { size: "small", lang: "zh" } };
const full = { model_id: "ocr", variants: { size: "large", lang: "zh" } };
const plan: WeightPlan = {
  weights: [shared, small, large].map((file) => ({
    ...file,
    id: file.path.slice(7),
    source_url: `https://example.org/${file.path}`,
    ...(file === large
      ? {
          license: "AGPL-3.0-only",
          auth_scope: "license:agpl-3.0",
          redistributable: false,
          license_terms: "须核实授权范围",
        }
      : {
          license: "Apache-2.0",
          auth_scope: "public",
          redistributable: true,
          license_terms: "https://example.org/license",
        }),
  })),
  selections: [
    { ...compact, assets: [shared, small], asset_free: false },
    { ...full, assets: [shared, large], asset_free: false },
  ],
};
const decision: PluginAssetApprovalUpdate = {
  expected_revision: 5,
  expected_installation_revision: 2,
  descriptor: {
    plugin_id: "rapidocr",
    plugin_version: "2.0.0",
    artifact: null,
    schema_version: 1,
    asset_manifest_sha256: "d".repeat(64),
    selections: plan.selections,
  },
  descriptor_sha256: "e".repeat(64),
  approved: [],
  inventory: [shared],
  runtime_instance_id: "boot-7",
};
const owner: PluginDeployerNodeOut = {
  deployment: "east",
  runner_id: "east-uv",
  transport: "http",
  online: true,
  available: true,
  allowed_image_hosts: [],
  allowed_ports: [],
  available_gpus: [],
  docker_network: "default",
  owned_installations: ["A", "B"],
  requires_inspection: false,
  last_seen_at: "2026-12-18T10:00:00Z",
};
const other = { ...owner, deployment: "west", runner_id: "west-uv", owned_installations: ["C"] };
const job = buildJob({ action: "prepare_inference_weights", deployment: owner.deployment });
const agent = createAgent();

function renderDetail({
  nodes = [other, owner],
  weightPlan = plan,
  status = "active",
}: {
  nodes?: PluginDeployerNodeOut[];
  weightPlan?: WeightPlan | null;
  status?: "active" | "disabled";
} = {}) {
  vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({ ...other, nodes, jobs: [] });
  const inference = ["A", "B"].map((id) => {
    const item = buildInstallation(id, 2, status);
    item.installation.execution_mode = weightPlan ? "uv_venv" : "container";
    item.installation.manifest.asset_manifest_sha256 = decision.descriptor.asset_manifest_sha256;
    item.installation.manifest.weight_plan = weightPlan;
    return item;
  });
  const entries = normalizeInstalledPlugins({ inference, trainers: [], formats: [], channels: [] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const approve = vi.fn();
  const detail = (id: string) => (
    <QueryClientProvider client={client}>
      <GovernanceInstanceDetailModal
        open
        entry={entries.find((entry) => entry.primaryId === id) ?? null}
        onClose={vi.fn()}
        onApproveInferenceAssets={approve}
        onEnableEntry={vi.fn()}
        onUpdateChannel={vi.fn()}
        onProbe={vi.fn()}
        probing={false}
        probeMessage={null}
      />
    </QueryClientProvider>
  );
  const view = render(detail("A"));
  return { approve, switchInstance: () => view.rerender(detail("B")) };
}

describe("managed uv model weights", () => {
  beforeEach(() => {
    vi.spyOn(adminMlIntegrationsApi, "inferenceReadiness").mockResolvedValue({
      gpu_arbiter_global_mode: "enforce",
      gpu_arbiter_rollout_enabled: true,
      items: [],
    });
    vi.spyOn(adminPluginDeploymentsApi, "getUpdateStatuses").mockResolvedValue({
      items: ["A", "B"].map((installation_id) =>
        buildStatus({ installation_id, execution_mode: "uv_venv" }),
      ),
    });
    vi.spyOn(adminInferencePluginsApi, "getAssets").mockResolvedValue({ revision: 6, decision });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requires fresh consent, deduplicates files and submits only exact combinations to the owning runner", async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(apiClient, "silentPost").mockResolvedValue(job);
    const { approve } = renderDetail();
    const checkbox = await screen.findByRole("checkbox", { name: /size=small/ });
    expect(checkbox).not.toBeChecked();
    expect(screen.queryByRole("checkbox", { name: /我已阅读/ })).toBeNull();
    checkbox.focus();
    await user.keyboard(" ");
    const consent = screen.getByRole("checkbox", { name: /我已阅读.*Apache-2.0/ });
    expect(agent.snapshot().some((control) => control.label?.includes("我已阅读"))).toBe(true);
    const attempt = await agent.act({
      steps: [{ ref: "我已阅读", action: "setChecked", args: [true] }],
    });
    expect(attempt.ok).toBe(false);
    expect(consent).not.toBeChecked();
    expect(screen.getByRole("button", { name: "下载并授权" })).toBeDisabled();
    await user.click(consent);
    await user.click(screen.getByRole("checkbox", { name: /size=large/ }));
    expect(consent).not.toBeChecked();
    expect(screen.getByText(/目标节点：east/)).toBeInTheDocument();
    expect(screen.getByText(/预计下载 2 个（3.0 KB）.*已有 1 个（4.0 KB）/)).toBeInTheDocument();
    expect(screen.getByText(/包含不可再分发/)).toBeInTheDocument();
    expect(screen.getByText(/须核实授权范围/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "https://example.org/license" })).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /我已阅读.*AGPL-3.0-only/ }));
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue({
      ...job,
      status: "succeeded",
      phase: "complete",
      result: { asset_revision: 7, downloaded: 0, cache_hits: 3 },
    });
    vi.mocked(adminInferencePluginsApi.getAssets).mockResolvedValue({
      revision: 7,
      decision: {
        ...decision,
        approved: [compact, full],
        inventory: [shared, small, large],
        weight_job_id: job.id,
      },
    });
    await user.click(screen.getByRole("button", { name: "下载并授权" }));
    expect(post).toHaveBeenCalledWith("/admin/plugin-deployments/jobs", {
      action: "prepare_inference_weights",
      expected_deployment: "east",
      expected_runner_id: "east-uv",
      manage_inference: {
        installation_id: "A",
        expected_revision: 2,
        weights: {
          expected_asset_revision: 6,
          descriptor_sha256: "e".repeat(64),
          approved: [compact, full],
          accepted_licenses: ["Apache-2.0", "AGPL-3.0-only"],
        },
      },
    });
    expect(await screen.findByText(/已有 3 个（7.0 KB）/)).toBeInTheDocument();
    expect(screen.getByText(/新下载 0 个文件，复用缓存 3 个/)).toHaveAttribute("role", "status");
    expect(screen.getByRole("checkbox", { name: /我已阅读/ })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "清空选择" }));
    post.mockRejectedValueOnce(new Error("修订版本冲突"));
    await user.click(screen.getByRole("button", { name: "撤销全部授权" }));
    expect(post).toHaveBeenLastCalledWith(
      "/admin/plugin-deployments/jobs",
      expect.objectContaining({
        manage_inference: {
          installation_id: "A",
          expected_revision: 2,
          weights: {
            expected_asset_revision: 7,
            descriptor_sha256: "e".repeat(64),
            approved: [],
            accepted_licenses: [],
          },
        },
      }),
    );
    expect(await screen.findByText(/修订版本冲突/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "撤销全部授权" })).toBeNull();
    expect(approve).not.toHaveBeenCalled();
  });

  it("requires explicit SAM consent and offers local verification, not a download", async () => {
    const file = { ...small, path: "models/sam3.pt" };
    const selections = [{ ...compact, assets: [file], asset_free: false }];
    vi.mocked(adminInferencePluginsApi.getAssets).mockResolvedValue({
      revision: 6,
      decision: {
        ...decision,
        descriptor: { ...decision.descriptor, plugin_id: "sam3", selections },
      },
    });
    renderDetail({
      weightPlan: {
        selections,
        weights: [
          {
            ...file,
            id: "sam3.pt",
            license: "SAM License",
            auth_scope: "gated:huggingface",
            source_url: `https://huggingface.co/facebook/sam3/blob/${"a".repeat(40)}/sam3.pt`,
            license_terms: "https://huggingface.co/facebook/sam3/blob/main/LICENSE",
            redistributable: false,
          },
        ],
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("checkbox", { name: /size=small/ }));
    const grant = screen.getByRole("button", { name: "核验并授权" });
    expect(grant).toBeDisabled();
    expect(screen.getByText(/不会自动下载/)).toBeInTheDocument();
    expect(screen.queryByText(/预计下载/)).toBeNull();
    const consent = screen.getByRole("checkbox", { name: /我已阅读.*SAM License/ });
    consent.focus();
    await user.keyboard(" ");
    expect(grant).toBeEnabled();
  });

  it("does not carry consent to another installation with identical approved choices", async () => {
    vi.mocked(adminInferencePluginsApi.getAssets).mockResolvedValue({
      revision: 6,
      decision: {
        ...decision,
        approved: [{ model_id: "ocr", variants: { lang: "zh", size: "small" } }],
      },
    });
    const { switchInstance } = renderDetail();
    const consent = await screen.findByRole("checkbox", { name: /我已阅读/ });
    fireEvent.click(consent);
    expect(consent).toBeChecked();
    switchInstance();
    expect(await screen.findByRole("checkbox", { name: /我已阅读/ })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "下载并授权" })).toBeDisabled();
  });

  it.each([
    ["public", "AGPL-3.0-only"],
    ["license:agpl-3.0", "Apache-2.0"],
    ["public", "MIT"],
    ["private", "Apache-2.0"],
    ["license:agpl-3.0", "AGPL-3.0-only"],
  ])("blocks an unsupported grant %s / %s", async (auth_scope, license) => {
    renderDetail({
      weightPlan: {
        ...plan,
        weights: plan.weights.map((weight) => ({ ...weight, auth_scope, license })),
      },
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: /size=small/ }));
    expect(screen.getByText(/许可范围不受支持/)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /我已阅读/ })).toBeNull();
    expect(screen.getByRole("button", { name: "下载并授权" })).toBeDisabled();
  });

  it("submits paired remote_node_id directly for SSH weights without credential prompts and does not present a failed job as an approval", async () => {
    const remoteNodeId = "11111111-2222-4333-8444-555555555555";
    const ssh = {
      installation_id: "A",
      ssh_host: "node.example",
      ssh_port: 22,
      ssh_username: "deploy",
      host_port: 18765,
      runtime_mode: "uv_venv" as const,
      expected_host_key_fingerprint: `SHA256:${"g".repeat(43)}`,
    };
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({
      items: [
        {
          id: remoteNodeId,
          name: "remote-gpu",
          ssh_host: "node.example",
          ssh_port: 22,
          ssh_username: "deploy",
          host_key_fingerprint: ssh.expected_host_key_fingerprint,
          host_key_type: "ssh-ed25519",
          ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest",
          ssh_key_fingerprint: "SHA256:keyfp",
          ssh_key_comment: "yoao",
          key_generation: 1,
          status: "paired",
          remote_cleanup_status: "none",
          created_at: "2026-12-18T10:00:00Z",
          updated_at: "2026-12-18T10:00:00Z",
          has_private_key: true,
        },
      ],
    });
    const sshJob = { ...job, action: "manage_inference_ssh" as const };
    const post = vi.spyOn(apiClient, "silentPost").mockResolvedValue(sshJob);
    vi.spyOn(adminPluginDeploymentsApi, "readJob").mockResolvedValue({
      ...sshJob,
      status: "failed",
      error: "权重校验失败",
    });
    renderDetail({ nodes: [other, { ...owner, ssh_targets: [ssh] }] });
    const smallBox = await screen.findByRole("checkbox", { name: /size=small/ });
    await waitFor(() => expect(smallBox).toBeEnabled());
    fireEvent.click(smallBox);
    fireEvent.click(screen.getByRole("checkbox", { name: /我已阅读/ }));
    fireEvent.click(screen.getByRole("button", { name: "下载并授权" }));
    expect(screen.queryByLabelText("临时 SSH 密码")).toBeNull();
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith("/admin/plugin-deployments/jobs", {
        action: "manage_inference_ssh",
        expected_deployment: "east",
        expected_runner_id: "east-uv",
        manage_ssh: {
          installation_id: "A",
          expected_revision: 2,
          operation: "prepare_weights",
          runtime_mode: "uv_venv",
          remote_node_id: remoteNodeId,
          weights: {
            expected_asset_revision: 6,
            descriptor_sha256: "e".repeat(64),
            approved: [compact],
            accepted_licenses: ["Apache-2.0"],
          },
        },
      }),
    );
    expect(await screen.findByText(/权重校验失败/)).toBeInTheDocument();
    expect(screen.queryByText(/新下载|已撤销全部模型授权/)).toBeNull();
    expect(screen.queryByRole("button", { name: "下载并授权" })).toBeNull();
  });

  it("tracks progress and refuses a stale asset revision even after a successful job", async () => {
    const user = userEvent.setup();
    vi.spyOn(adminPluginDeploymentsApi, "submitJob").mockResolvedValue(job);
    vi.spyOn(adminPluginDeploymentsApi, "readJob")
      .mockResolvedValueOnce({
        ...job,
        status: "running",
        phase: "preparing",
        events: [{ at: job.updated_at, message: "正在核验 2 个权重文件", kind: "info" }],
      })
      .mockResolvedValue({
        ...job,
        status: "succeeded",
        phase: "complete",
        result: { asset_revision: 7, downloaded: 1, cache_hits: 1 },
      });
    renderDetail();
    await user.click(await screen.findByRole("checkbox", { name: /size=small/ }));
    await user.click(screen.getByRole("checkbox", { name: /我已阅读/ }));
    await user.click(screen.getByRole("button", { name: "下载并授权" }));
    expect(await screen.findByText(/正在核验 2 个权重文件/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "下载并授权" })).toBeNull();
    expect(await screen.findByText(/尚无匹配的权重清单/)).toBeInTheDocument();
    expect(screen.queryByText(/新下载|已撤销全部模型授权/)).toBeNull();
  });

  it("does not route to a different available runner if the owner is offline", async () => {
    renderDetail({ nodes: [other, { ...owner, online: false }] });
    expect(await screen.findByRole("checkbox", { name: /size=small/ })).toBeDisabled();
    expect(screen.getByText(/在线管理节点/)).toBeInTheDocument();
  });

  it("directs a stopped service to managed restart instead of direct activation or approval", async () => {
    renderDetail({ status: "disabled" });
    expect(await screen.findByText(/请先在实例列表中启动服务/)).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /size=small/ })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "立即启用" })).toBeNull();
    expect(screen.queryByText("待资产审批")).toBeNull();
  });

  it("keeps the existing direct approval for a container without a weight plan", async () => {
    const { approve } = renderDetail({ weightPlan: null });
    const button = await screen.findByRole("button", { name: /更新资产审批/ });
    await userEvent.setup().click(button);
    expect(approve).toHaveBeenCalledWith("A", [compact, full], { revision: 6, decision });
  });
});
