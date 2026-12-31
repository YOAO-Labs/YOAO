/// <reference lib="esnext.promise" />

import { File } from "node:buffer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  type InspectPluginSourceOut,
  type PluginDeployerNodeOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type ResolvePluginTargetOut,
} from "@/api/adminPluginDeployments";
import { adminRemoteNodesApi, type RemoteComputeNodeOut } from "@/api/adminRemoteNodes";
import { pluginsApi } from "@/api/plugins";
import { InferenceContainerDeployModal } from "./InferenceContainerDeployModal";

vi.mock("@/api/adminPluginDeployments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminPluginDeployments")>();
  return {
    ...actual,
    adminPluginDeploymentsApi: {
      ...actual.adminPluginDeploymentsApi,
      listNodes: vi.fn(),
      submitJob: vi.fn(),
      readJob: vi.fn(),
      enableJobProjects: vi.fn(),
      resolveImage: vi.fn(),
      resolveTarget: vi.fn(),
      inspectSource: vi.fn(),
      preflightPanel: vi.fn(),
    },
  };
});

function buildPairedRemoteNode(
  overrides: Partial<RemoteComputeNodeOut> = {},
): RemoteComputeNodeOut {
  return {
    id: "11111111-2222-4333-8444-555555555555",
    name: "remote-gpu-1",
    ssh_host: "remote.example",
    ssh_port: 22,
    ssh_username: "deployer",
    host_key_fingerprint: `SHA256:${"A".repeat(43)}`,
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
    ...overrides,
  };
}

function uvNode(overrides: Partial<PluginDeployerNodeOut> = {}): PluginDeployerNodeOut {
  return {
    deployment: "bare-uv",
    runner_id: "runner-uv",
    endpoint_host: "127.0.0.1",
    host_os: "linux",
    host_arch: "amd64",
    python_version: "3.12.3",
    transport: "http",
    online: true,
    available: true,
    allowed_image_hosts: ["ghcr.io"],
    docker_network: "yoao-plugins",
    allowed_ports: [18105],
    free_ports: [18105],
    available_gpus: [],
    owned_installations: [],
    docker_available: false,
    uv_available: true,
    execution_modes: ["uv_venv"],
    allowed_build_roots: [],
    requires_inspection: false,
    last_seen_at: "2026-12-18T10:00:00Z",
    ...overrides,
  };
}

function uvStatus(first = uvNode(), ...others: PluginDeployerNodeOut[]): PluginDeployerStatusOut {
  return { ...first, nodes: [first, ...others], jobs: [] };
}

function officialSource(overrides: Partial<ResolvePluginTargetOut> = {}): ResolvePluginTargetOut {
  return {
    plugin_id: "rapidocr",
    license: "Apache-2.0",
    execution_mode: "uv_venv",
    target: { os: "linux", arch: "amd64", device: "cpu", python_version: "3.12.3" },
    supported_targets: [],
    weights: [],
    source_tree_sha256: "b".repeat(64),
    git_source: {
      repo: "https://github.com/YOAO-Labs/YOAO-Plugins.git",
      ref: "main",
      subdir: "plugins/inference/rapidocr",
      commit_sha: "a".repeat(40),
    },
    ...overrides,
  };
}

function localSnapshot(path: string, archiveDigest?: string): InspectPluginSourceOut {
  return {
    plugin_id: "rapidocr",
    version: "1.0.0",
    source_tree_sha256: "d".repeat(64),
    local_source: {
      path,
      source_tree_sha256: "d".repeat(64),
      ...(archiveDigest ? { offline_bundle_sha256: archiveDigest } : {}),
    },
  };
}

async function approveLocalSource(path: string) {
  vi.mocked(adminPluginDeploymentsApi.inspectSource).mockResolvedValueOnce(localSnapshot(path));
  fireEvent.click(screen.getByRole("button", { name: "检查源码快照" }));
  const approval = await screen.findByRole("checkbox", { name: /授权目标机构建并运行此源码快照/ });
  expect(approval).not.toBeChecked();
  expect(screen.getByText(`源码 SHA-256：${"d".repeat(64)}`)).toBeInTheDocument();
  fireEvent.click(approval);
}

function queueDeploy(action: PluginDeployJobOut["action"]) {
  const job: PluginDeployJobOut = {
    id: "cccccccc-cccc-4444-8888-cccccccccccc",
    action,
    status: "queued",
    phase: "queued",
    created_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:00:00Z",
    deployment: "bare-uv",
    events: [],
    logs: [],
    requires_inspection: false,
  };
  vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(job);
  vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(job);
  return job;
}

function choose(label: string, option: string | RegExp) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: option }));
}

async function renderModal(
  props: Partial<Parameters<typeof InferenceContainerDeployModal>[0]> = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const defaultStatus: PluginDeployerStatusOut = {
    available: true,
    deployment: "local",
    runner_id: "runner-local-1",
    endpoint_host: "127.0.0.1",
    allowed_image_hosts: ["ghcr.io"],
    docker_network: "yoao-plugins",
    allowed_ports: [18100, 18101],
    available_gpus: [],
    owned_installations: [],
    requires_inspection: false,
    jobs: [],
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
        allowed_ports: [18100, 18101],
        occupied_ports: [18100],
        free_ports: [18101],
        available_gpus: [],
        owned_installations: [],
        catalog_images: [],
        requires_inspection: false,
        last_seen_at: new Date().toISOString(),
      },
    ],
  };

  const view = render(
    <QueryClientProvider client={queryClient}>
      <InferenceContainerDeployModal
        open
        prefill={{
          catalogId: "rapidocr",
          displayName: "RapidOCR",
          image: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"a".repeat(64)}`,
          sourceTier: "official",
        }}
        deployerStatus={defaultStatus}
        statusLoading={false}
        onRefreshStatus={vi.fn()}
        onClose={vi.fn()}
        onJobCompleted={vi.fn()}
        {...props}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.queryByText(/正在检测部署器/)).toBeNull());
  return view;
}

describe("InferenceContainerDeployModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(adminPluginDeploymentsApi.listNodes).mockResolvedValue([]);
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockReset();
    vi.mocked(adminPluginDeploymentsApi.inspectSource).mockReset();
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockReset();
    vi.spyOn(pluginsApi, "listManageableProjects").mockResolvedValue({
      edition: "team",
      items: [],
    });
    window.sessionStorage.clear();
  });

  it("auto-selects free port and submits official container in one click", async () => {
    const fakeJob: PluginDeployJobOut = {
      id: "11111111-1111-1111-1111-111111111111",
      action: "deploy_inference_container",
      status: "queued",
      phase: "queued",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      endpoint_host: "127.0.0.1",
      events: [],
      logs: [],
      requires_inspection: false,
    };
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(fakeJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(fakeJob);

    await renderModal();

    expect(screen.getByText("18101")).toBeTruthy();
    const submitBtn = screen.getByRole("button", { name: "一键安装容器" });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_container",
          expected_deployment: "local",
          deploy_inference: expect.objectContaining({
            host_port: 18101,
            source_tier: "official",
          }),
        }),
      );
    });
    expect(window.sessionStorage.getItem("yoao:plugin-deploy-active-job:v1:rapidocr")).toBeNull();
  });

  it("blocks confirmation of a signed panel for another plugin or runtime", async () => {
    const response = (plugin_id: string, execution_mode: string) => ({
      preflight_digest: "a".repeat(64),
      confirmation: {
        headline: "安装第三方插件？",
        summary: "只读摘要",
        targets: ["web"],
        publisher: "sample",
        artifact: { execution_mode },
        technical_details: { plugin_id, version: "1.0.0", key_fingerprint: "demo", scripts: [] },
      },
    });
    vi.mocked(adminPluginDeploymentsApi.preflightPanel)
      .mockResolvedValueOnce(response("other", "container"))
      .mockResolvedValueOnce(response("rapidocr", "uv_venv"))
      .mockResolvedValueOnce(response("rapidocr", "container"));
    await renderModal();
    const submit = screen.getByRole("button", { name: "一键安装容器" }) as HTMLButtonElement;
    const input = screen.getByLabelText(/工作台签名面板包/);
    const choose = () =>
      fireEvent.change(input, { target: { files: [new File(["script"], "panel.zip")] } });
    choose();
    await screen.findByText(/面板包属于 other/);
    expect(submit.disabled).toBe(true);
    choose();
    await screen.findByText(/与当前部署方式不符/);
    expect(submit.disabled).toBe(true);
    choose();
    await screen.findByText("只读摘要");
    expect(submit.disabled).toBe(false);
  });

  it("refuses CUDA image on a node without GPUs instead of falling back to CPU", async () => {
    await renderModal({
      prefill: {
        catalogId: "rapidocr-gpu",
        displayName: "RapidOCR CUDA",
        image: `ghcr.io/yoao-labs/rapidocr-cuda@sha256:${"b".repeat(64)}`,
        sourceTier: "official",
      },
    });

    expect(screen.getByRole("alert").textContent).toContain("不会静默改为 CPU");
    const submitBtn = screen.getByRole("button", { name: "一键安装容器" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it("resumes an active deploy job after modal reopen or refresh from server deployer status", async () => {
    const jobId = "22222222-2222-2222-2222-222222222222";
    const runningJob: PluginDeployJobOut = {
      id: jobId,
      action: "deploy_inference_container",
      status: "running",
      phase: "pulling",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      endpoint_host: "127.0.0.1",
      request_summary: { catalog_id: "rapidocr" },
      events: [
        { at: new Date().toISOString(), phase: "pulling", message: "拉取镜像", kind: "info" },
      ],
      logs: [],
      requires_inspection: false,
    };
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(runningJob);

    await renderModal({
      deployerStatus: {
        available: true,
        deployment: "local",
        runner_id: "runner-local-1",
        endpoint_host: "127.0.0.1",
        allowed_image_hosts: ["ghcr.io"],
        docker_network: "yoao-plugins",
        allowed_ports: [18100, 18101],
        available_gpus: [],
        owned_installations: [],
        requires_inspection: false,
        jobs: [runningJob],
        nodes: [],
      },
    });

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.readJob).toHaveBeenCalledWith(jobId);
    });
    expect(screen.getByText("实时部署日志")).toBeTruthy();
  });

  it("submits the pinned official source without a manual path or approval", async () => {
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialSource());
    queueDeploy("deploy_inference_uv");

    await renderModal({ deployerStatus: uvStatus() });

    expect(screen.getByText(/当前节点未检测到 Docker/)).toBeTruthy();
    expect(await screen.findByText("已匹配官方源码快照")).toBeInTheDocument();
    expect(screen.getByText(`Git 提交：${"a".repeat(40)}`)).toBeInTheDocument();
    expect(screen.getByText(`源码 SHA-256：${"b".repeat(64)}`)).toBeInTheDocument();
    expect(screen.getByText(/只安装推理服务，不下载模型权重/)).toBeInTheDocument();
    expect(screen.getByText(/实例详情.*选择需要的模型和变体/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/受控源码目录/)).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /授权目标机/ })).toBeNull();
    fireEvent.change(screen.getByLabelText("实例名称"), { target: { value: "rapidocr-on-node" } });
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));

    await waitFor(() =>
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith({
        action: "deploy_inference_uv",
        expected_deployment: "bare-uv",
        expected_runner_id: "runner-uv",
        target_project_ids: [],
        deploy_uv: {
          catalog_id: "rapidocr",
          name: "rapidocr-on-node",
          device: "cpu",
          git_source: {
            repo: "https://github.com/YOAO-Labs/YOAO-Plugins.git",
            ref: "main",
            subdir: "plugins/inference/rapidocr",
            commit_sha: "a".repeat(40),
          },
          host_port: 18105,
          gpu_resource_id: null,
          physical_gpu_uuid: null,
          source_tier: "official",
        },
      }),
    );
  });

  it("requires approval of the exact inspected directory and drops catalog trust", async () => {
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialSource());
    queueDeploy("deploy_inference_uv");
    await renderModal({
      deployerStatus: uvStatus(uvNode({ allowed_build_roots: ["/opt/yoao-plugins/"] })),
    });
    await screen.findByText("已匹配官方源码快照");

    choose("源码来源", "目标机受控目录");
    const path = screen.getByLabelText(/受控源码目录/);
    const submit = screen.getByRole("button", { name: "一键安装独立 uv 环境" });
    expect(path).toBeRequired();
    expect(submit).toBeDisabled();
    for (const value of ["/opt/yoao-plugins-other/rapidocr", "/opt/yoao-plugins/../escape"]) {
      fireEvent.change(path, { target: { value } });
      expect(screen.getByRole("alert")).toHaveTextContent("受控源码根目录");
      expect(submit).toBeDisabled();
      fireEvent.click(submit);
    }
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
    fireEvent.change(path, { target: { value: "/opt/yoao-plugins/rapidocr" } });
    expect(submit).toBeDisabled();
    await approveLocalSource("/opt/yoao-plugins/rapidocr");
    expect(submit).toBeEnabled();
    fireEvent.change(path, { target: { value: "/opt/yoao-plugins/another" } });
    expect(submit).toBeDisabled();
    expect(screen.queryByRole("checkbox", { name: /授权目标机/ })).toBeNull();
    fireEvent.change(path, { target: { value: "/opt/yoao-plugins/rapidocr" } });
    expect(submit).toBeDisabled();
    await approveLocalSource("/opt/yoao-plugins/rapidocr");
    fireEvent.click(submit);

    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_uv;
    expect(payload).toMatchObject({
      catalog_id: "rapidocr",
      device: "cpu",
      source_tier: "third_party",
      local_source: { path: "/opt/yoao-plugins/rapidocr", source_tree_sha256: "d".repeat(64) },
      approved_source_snapshot: true,
    });
    expect(payload).not.toHaveProperty("package_url");
    expect(payload).not.toHaveProperty("package_sha256");
    expect(payload).not.toHaveProperty("package_path");
  });

  it.each([
    { invalid: { plugin_id: "other-plugin" }, reason: /不匹配/ },
    { invalid: { git_source: null }, reason: /commit_sha/ },
    {
      invalid: {
        git_source: {
          repo: "https://github.com/YOAO-Labs/YOAO-Plugins.git",
          ref: "main",
          subdir: "plugins/inference/rapidocr",
          commit_sha: "not-a-sha",
        },
      },
      reason: /commit_sha/,
    },
  ])("blocks an incomplete or mismatched catalog result $invalid", async ({ invalid, reason }) => {
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialSource(invalid));
    await renderModal({ deployerStatus: uvStatus() });
    expect(await screen.findByRole("alert")).toHaveTextContent(reason);
    expect(screen.getByRole("button", { name: "一键安装独立 uv 环境" })).toBeDisabled();
  });

  it("pins a custom branch after inspection and invalidates late results and approvals", async () => {
    const stale = Promise.withResolvers<InspectPluginSourceOut>();
    const git = {
      repo: "https://git.example.org/team/ocr.git",
      ref: "dev",
      subdir: "plugins/ocr",
      commit_sha: "c".repeat(40),
    };
    const snapshot = {
      plugin_id: "team.ocr",
      version: "1.0.0",
      git_source: git,
      source_tree_sha256: "d".repeat(64),
    };
    const inspect = vi
      .mocked(adminPluginDeploymentsApi.inspectSource)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue(snapshot);
    queueDeploy("deploy_inference_uv");
    await renderModal({
      prefill: { catalogId: "team.ocr", sourceTier: "third_party" },
      deployerStatus: uvStatus(
        uvNode({
          allowed_git_hosts: ["git.example.org"],
          available_gpus: [{ gpu_resource_id: "gpu-1", physical_gpu_uuid: "GPU-1" }],
        }),
      ),
    });
    const submit = screen.getByRole("button", { name: "一键安装独立 uv 环境" });
    const inspectButton = screen.getByRole("button", { name: "检查源码快照" });
    const repo = screen.getByLabelText("Git 仓库地址");
    const ref = screen.getByLabelText(/跟踪引用/);
    fireEvent.change(screen.getByLabelText("插件子目录"), { target: { value: git.subdir } });
    for (const value of [
      "file:///home/ocr",
      "https://user:secret@git.example.org/team/ocr.git",
      "https://git.example.org/team/ocr.git?token=secret",
      "https://github.com/team/ocr.git",
    ]) {
      fireEvent.change(repo, { target: { value } });
      expect(inspectButton).toBeDisabled();
      expect(screen.getByRole("alert")).not.toHaveTextContent("secret");
    }
    expect(JSON.stringify(window.sessionStorage)).not.toContain("secret");
    fireEvent.change(repo, { target: { value: git.repo } });
    fireEvent.click(inspectButton);
    expect(inspect).toHaveBeenCalledWith({
      expected_deployment: "bare-uv",
      expected_runner_id: "runner-uv",
      device: "cpu",
      git_source: { repo: git.repo, ref: "main", subdir: git.subdir },
    });
    fireEvent.change(ref, { target: { value: "dev" } });
    await act(async () => stale.resolve(snapshot));
    expect(screen.queryByRole("checkbox", { name: /授权目标机/ })).toBeNull();
    expect(submit).toBeDisabled();
    fireEvent.click(inspectButton);
    expect(await screen.findByText(`Git 提交：${git.commit_sha}`)).toBeInTheDocument();
    expect(screen.getByText(`源码 SHA-256：${snapshot.source_tree_sha256}`)).toBeInTheDocument();
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /授权目标机/ }));
    expect(submit).toBeEnabled();
    choose("运行设备", /gpu-1/);
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "检查源码快照" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /授权目标机/ }));
    fireEvent.click(submit);
    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_uv;
    expect(payload).toMatchObject({
      catalog_id: "team.ocr",
      device: "cuda",
      gpu_resource_id: "gpu-1",
      physical_gpu_uuid: "GPU-1",
      source_tier: "third_party",
      approved_source_snapshot: true,
      git_source: git,
    });
    expect(payload).not.toHaveProperty("local_source");
    expect(adminPluginDeploymentsApi.resolveTarget).not.toHaveBeenCalled();
  });

  it("retains custom Git and MPS on SSH retry without reusing approval", async () => {
    const node = buildPairedRemoteNode();
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [node] });
    const git = {
      repo: "https://github.com/example/ocr.git",
      ref: "main",
      subdir: "plugins/ocr",
      commit_sha: "e".repeat(40),
    };
    vi.mocked(adminPluginDeploymentsApi.inspectSource).mockResolvedValueOnce({
      plugin_id: "custom.ocr",
      version: "1.0.0",
      source_tree_sha256: "a".repeat(64),
      git_source: git,
    });
    queueDeploy("deploy_inference_ssh");
    await renderModal({
      deployerStatus: uvStatus(),
      prefill: {
        retryJob: {
          action: "deploy_inference_ssh",
          deployment: "bare-uv",
          request_summary: {
            name: "custom-ocr",
            catalog_id: "custom.ocr",
            runtime_mode: "uv_venv",
            source_tier: "third_party",
            approved_source_snapshot: true,
            remote_node_id: node.id,
            device: "mps",
            git_source: git,
          },
        },
      },
    });
    await screen.findByText(node.name);
    expect(screen.getByLabelText("Git 仓库地址")).toHaveValue(git.repo);
    expect(screen.getByLabelText(/固定提交号/)).toHaveValue(git.commit_sha);
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "检查源码快照" }));
    expect(adminPluginDeploymentsApi.inspectSource).toHaveBeenCalledWith({
      expected_deployment: "bare-uv",
      expected_runner_id: "runner-uv",
      device: "mps",
      remote_node_id: node.id,
      git_source: git,
    });
    const approval = await screen.findByRole("checkbox", { name: /授权目标机/ });
    expect(pluginsApi.listManageableProjects).toHaveBeenCalledWith({ plugin_id: "custom.ocr" });
    expect(approval).not.toBeChecked();
    expect(submit).toBeDisabled();
    fireEvent.click(approval);
    fireEvent.click(submit);
    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    expect(vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_ssh).toEqual({
      name: "custom-ocr",
      catalog_id: "custom.ocr",
      runtime_mode: "uv_venv",
      source_tier: "third_party",
      approved_source_snapshot: true,
      remote_node_id: node.id,
      device: "mps",
      git_source: git,
      gpu_uuid: null,
      host_port: 8005,
    });
  });

  it("rejects an unbound archive and approves the checked archive and tree digests together", async () => {
    const path = "/srv/plugins/ocr.tar.gz";
    const archive = "e".repeat(64);
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialSource());
    vi.mocked(adminPluginDeploymentsApi.inspectSource)
      .mockResolvedValueOnce(localSnapshot(path))
      .mockResolvedValueOnce(localSnapshot(path, archive));
    queueDeploy("deploy_inference_uv");
    await renderModal({
      deployerStatus: uvStatus(uvNode({ allowed_build_roots: ["/srv/plugins"] })),
    });
    await screen.findByText("已匹配官方源码快照");
    choose("源码来源", /目标机离线包/);
    fireEvent.change(screen.getByLabelText(/离线包路径/), { target: { value: path } });
    const submit = screen.getByRole("button", { name: "一键安装独立 uv 环境" });
    const inspect = screen.getByRole("button", { name: "检查源码快照" });
    fireEvent.click(inspect);
    expect(await screen.findByRole("alert")).toHaveTextContent(/完整摘要/);
    expect(submit).toBeDisabled();
    fireEvent.click(inspect);
    expect(adminPluginDeploymentsApi.inspectSource).toHaveBeenCalledWith({
      expected_deployment: "bare-uv",
      expected_runner_id: "runner-uv",
      device: "cpu",
      local_source: { path },
      offline_bundle: true,
    });
    expect(await screen.findByText(`离线包 SHA-256：${archive}`)).toBeInTheDocument();
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /授权目标机/ }));
    fireEvent.click(submit);
    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    expect(vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_uv).toMatchObject(
      {
        local_source: { path, source_tree_sha256: "d".repeat(64), offline_bundle_sha256: archive },
        source_tier: "third_party",
        approved_source_snapshot: true,
      },
    );
  });

  it("discards late CPU and CUDA matches after device and deployment changes", async () => {
    const cpu = Promise.withResolvers<ResolvePluginTargetOut>();
    const gpu = Promise.withResolvers<ResolvePluginTargetOut>();
    const other = Promise.withResolvers<ResolvePluginTargetOut>();
    const slot = { gpu_resource_id: "gpu-1", physical_gpu_uuid: "GPU-1" };
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockImplementation(
      ({ deployment, device }) =>
        deployment === "edge-arm" ? other.promise : device === "cuda" ? gpu.promise : cpu.promise,
    );
    queueDeploy("deploy_inference_uv");
    await renderModal({
      deployerStatus: uvStatus(
        uvNode({ available_gpus: [slot] }),
        uvNode({
          deployment: "edge-arm",
          runner_id: "runner-arm",
          host_arch: "arm64",
          available_gpus: [slot],
        }),
      ),
    });

    const submit = screen.getByRole("button", { name: "一键安装独立 uv 环境" });
    expect(submit).toBeDisabled();
    expect(adminPluginDeploymentsApi.resolveTarget).not.toHaveBeenCalled();
    choose("目标部署节点", /bare-uv/);
    choose("运行设备", /gpu-1/);
    expect(adminPluginDeploymentsApi.resolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        deployment: "bare-uv",
        device: "cuda",
      }),
    );
    await act(async () => cpu.resolve(officialSource()));
    expect(submit).toBeDisabled();
    choose("目标部署节点", /edge-arm/);
    await act(async () =>
      gpu.resolve(
        officialSource({
          target: { os: "linux", arch: "amd64", device: "cuda" },
        }),
      ),
    );
    expect(submit).toBeDisabled();
    expect(screen.queryByText("已匹配官方源码快照")).toBeNull();
    await act(async () =>
      other.resolve(
        officialSource({
          target: { os: "linux", arch: "arm64", device: "cuda" },
          git_source: {
            repo: "https://github.com/YOAO-Labs/YOAO-Plugins.git",
            ref: "main",
            subdir: "plugins/inference/rapidocr",
            commit_sha: "b".repeat(40),
          },
        }),
      ),
    );
    fireEvent.click(submit);
    await waitFor(() =>
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          expected_deployment: "edge-arm",
          expected_runner_id: "runner-arm",
          deploy_uv: expect.objectContaining({
            gpu_resource_id: "gpu-1",
            physical_gpu_uuid: "GPU-1",
            device: "cuda",
            git_source: expect.objectContaining({
              commit_sha: "b".repeat(40),
            }),
          }),
        }),
      ),
    );
  });

  it("uses the selected Apple MPS device and shows the runtime receipt from the node", async () => {
    const node = uvNode({ host_os: "darwin", host_arch: "arm64" });
    const cpu = officialSource({ target: { os: "darwin", arch: "arm64", device: "cpu" } });
    const mps = officialSource({ target: { os: "darwin", arch: "arm64", device: "mps" } });
    vi.mocked(adminPluginDeploymentsApi.resolveTarget)
      .mockResolvedValueOnce(cpu)
      .mockResolvedValueOnce(mps);
    const job = queueDeploy("deploy_inference_uv");
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue({
      ...job,
      status: "succeeded",
      phase: "complete",
      result: {
        installation_id: "installed-ocr",
        plugin_id: "rapidocr",
        source_kind: "git_source",
        source_tier: "official",
        git_source: mps.git_source,
        device: "mps",
        source_tree_sha256: "e".repeat(64),
        lockfile_sha256: "f".repeat(64),
        python_version: "3.11.9",
        selected_extras: ["mps"],
      },
    });
    await renderModal({ deployerStatus: uvStatus(node) });
    await screen.findByText("已匹配官方源码快照");
    choose("运行设备", "Apple MPS");
    await screen.findByText("已匹配官方源码快照");
    expect(adminPluginDeploymentsApi.resolveTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ target_os: "darwin", device: "mps" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));
    expect(await screen.findByText("安装完成")).toBeInTheDocument();
    expect(vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_uv).toMatchObject(
      {
        device: "mps",
        gpu_resource_id: null,
        physical_gpu_uuid: null,
        git_source: mps.git_source,
      },
    );
    expect(screen.getByText("运行设备：MPS")).toBeInTheDocument();
    expect(screen.getByText("Python 3.11.9")).toBeInTheDocument();
    expect(screen.getByText("可选依赖：mps")).toBeInTheDocument();
    expect(screen.getByText(`源码 SHA-256：${"e".repeat(64)}`)).toBeInTheDocument();
    expect(screen.getByText(`uv.lock SHA-256：${"f".repeat(64)}`)).toBeInTheDocument();
  });

  it("resolves the current official catalog snapshot again on retry", async () => {
    const job = queueDeploy("deploy_inference_uv");
    const failedJob: PluginDeployJobOut = {
      ...job,
      status: "failed",
      request_summary: {
        name: "retry-uv",
        catalog_id: "rapidocr",
        source_tier: "official",
        host_port: 18105,
        git_source: {
          repo: "https://github.com/YOAO-Labs/YOAO-Plugins.git",
          ref: "main",
          subdir: "plugins/inference/rapidocr",
          commit_sha: "d".repeat(40),
        },
      },
      error: "sync interrupted",
    };
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialSource());
    await renderModal({
      deployerStatus: uvStatus(),
      prefill: {
        catalogId: "rapidocr",
        displayName: "RapidOCR",
        sourceTier: "official",
        retryJob: failedJob,
      },
    });

    await screen.findByText("已匹配官方源码快照");
    expect(screen.queryByLabelText(/受控源码目录/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));
    await waitFor(() =>
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          deploy_uv: expect.objectContaining({
            name: "retry-uv",
            catalog_id: "rapidocr",
            git_source: expect.objectContaining({
              commit_sha: "a".repeat(40),
            }),
          }),
        }),
      ),
    );
  });

  it("preflights paired SSH node with remote_node_id, ignores a late local result, and rechecks when GPU changes", async () => {
    const local = Promise.withResolvers<ResolvePluginTargetOut>();
    const pairedNode = buildPairedRemoteNode();
    const gpu = "GPU-12345678-1234-1234-1234-123456789abc";
    const remote = officialSource({
      target: { os: "linux", arch: "arm64", device: "cuda", python_version: "3.11.7" },
      git_source: {
        repo: "https://github.com/YOAO-Labs/YOAO-Plugins.git",
        ref: "main",
        subdir: "plugins/inference/rapidocr",
        commit_sha: "c".repeat(40),
      },
    });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [pairedNode] });
    const resolve = vi
      .mocked(adminPluginDeploymentsApi.resolveTarget)
      .mockReturnValueOnce(local.promise)
      .mockResolvedValueOnce(officialSource())
      .mockResolvedValue(remote);
    queueDeploy("deploy_inference_ssh");
    await renderModal({ deployerStatus: uvStatus() });

    fireEvent.click(screen.getByRole("button", { name: /端口设置/ }));
    fireEvent.click(screen.getByRole("button", { name: "改为远程 SSH 安装" }));
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });

    expect(await screen.findByText("remote-gpu-1")).toBeInTheDocument();
    expect(screen.queryByLabelText("临时 SSH 密码")).toBeNull();
    await act(async () => local.resolve(officialSource()));

    await waitFor(() =>
      expect(resolve).toHaveBeenCalledWith({
        plugin_id: "rapidocr",
        deployment: "bare-uv",
        execution_mode: "uv_venv",
        device: "cpu",
        remote_node_id: pairedNode.id,
      }),
    );
    await screen.findByText("已匹配官方源码快照");
    expect(submit).toBeEnabled();

    fireEvent.change(screen.getByLabelText(/远端 GPU UUID/), { target: { value: gpu } });
    await screen.findByText("linux/arm64/cuda");
    expect(resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({
        device: "cuda",
        remote_node_id: pairedNode.id,
      }),
    );
    fireEvent.click(submit);

    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_ssh;
    expect(payload).toMatchObject({
      catalog_id: "rapidocr",
      runtime_mode: "uv_venv",
      remote_node_id: pairedNode.id,
      gpu_uuid: gpu,
      device: "cuda",
      git_source: expect.objectContaining({
        commit_sha: "c".repeat(40),
      }),
    });
    expect(payload).not.toHaveProperty("package_path");
    expect(payload).not.toHaveProperty("package_url");
    expect(payload).not.toHaveProperty("package_sha256");
    expect(payload).not.toHaveProperty("image");
    expect(payload).not.toHaveProperty("ssh_password");
  });

  it("restores SSH uv from the failed job using remote_node_id, reports a Python mismatch, and rechecks without credential prompts", async () => {
    const pairedNode = buildPairedRemoteNode({
      id: "22222222-3333-4444-8555-666666666666",
      name: "retry-node",
      ssh_host: "retry.example",
      ssh_port: 2222,
      ssh_username: "runner",
    });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [pairedNode] });
    const resolve = vi
      .mocked(adminPluginDeploymentsApi.resolveTarget)
      .mockRejectedValueOnce(
        Object.assign(new Error("插件不支持目标机 Python 3.9（要求：>=3.11）。"), {
          code: "plugin_target_unsupported",
          reason: "unsupported_python_version",
        }),
      )
      .mockResolvedValue(officialSource());
    queueDeploy("deploy_inference_ssh");
    window.sessionStorage.setItem(
      "yoao:plugin-deploy-draft:v1:rapidocr",
      JSON.stringify({
        installLocation: "local",
        remoteNodeId: "stale-id",
      }),
    );
    await renderModal({
      deployerStatus: uvStatus(),
      prefill: {
        retryJob: {
          action: "deploy_inference_ssh",
          deployment: "bare-uv",
          request_summary: {
            catalog_id: "rapidocr",
            name: "retry-remote",
            source_tier: "official",
            runtime_mode: "uv_venv",
            remote_node_id: pairedNode.id,
            git_source: {
              repo: "https://github.com/YOAO-Labs/YOAO-Plugins.git",
              ref: "main",
              subdir: "plugins/inference/rapidocr",
              commit_sha: "d".repeat(40),
            },
          },
        },
      },
    });

    expect(await screen.findByText("retry-node")).toBeInTheDocument();
    expect(screen.queryByLabelText(/受控源码目录/)).toBeNull();
    expect(screen.queryByLabelText(/一次性 SSH 私钥/)).toBeNull();
    expect(await screen.findByRole("alert")).toHaveTextContent("不支持目标机 Python 3.9");
    expect(resolve).toHaveBeenCalledWith({
      plugin_id: "rapidocr",
      execution_mode: "uv_venv",
      deployment: "bare-uv",
      device: "cpu",
      remote_node_id: pairedNode.id,
    });
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "重新预检远端并解析源码快照" }));
    await screen.findByText("已匹配官方源码快照");
    fireEvent.click(submit);
    await waitFor(() =>
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_ssh",
          deploy_ssh: expect.objectContaining({
            name: "retry-remote",
            remote_node_id: pairedNode.id,
            git_source: expect.objectContaining({
              commit_sha: "a".repeat(40),
            }),
          }),
        }),
      ),
    );
  });

  it("checks a controlled source on the paired SSH node and submits its approved digest", async () => {
    const pairedNode = buildPairedRemoteNode({
      id: "33333333-4444-4555-8666-777777777777",
      name: "manual-node",
    });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [pairedNode] });
    queueDeploy("deploy_inference_ssh");
    await renderModal({
      deployerStatus: uvStatus(uvNode({ allowed_build_roots: ["/srv/packages"] })),
      prefill: {
        retryJob: {
          action: "deploy_inference_ssh",
          deployment: "bare-uv",
          request_summary: {
            catalog_id: "rapidocr",
            name: "manual-remote",
            runtime_mode: "uv_venv",
            remote_node_id: pairedNode.id,
            local_source: { path: "/outside/rapidocr" },
          },
        },
      },
    });

    expect(await screen.findByText("manual-node")).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
    expect(submit).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("受控源码根目录");
    fireEvent.change(screen.getByLabelText(/受控源码目录/), {
      target: { value: "/srv/packages/rapidocr" },
    });
    await approveLocalSource("/srv/packages/rapidocr");
    expect(adminPluginDeploymentsApi.inspectSource).toHaveBeenCalledWith({
      expected_deployment: "bare-uv",
      expected_runner_id: "runner-uv",
      remote_node_id: pairedNode.id,
      device: "cpu",
      local_source: { path: "/srv/packages/rapidocr" },
    });
    fireEvent.click(submit);
    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_ssh;
    expect(payload).toMatchObject({
      catalog_id: "rapidocr",
      remote_node_id: pairedNode.id,
      source_tier: "third_party",
      device: "cpu",
      local_source: { path: "/srv/packages/rapidocr", source_tree_sha256: "d".repeat(64) },
      approved_source_snapshot: true,
      runtime_mode: "uv_venv",
    });
    expect(payload).not.toHaveProperty("package_url");
    expect(payload).not.toHaveProperty("package_sha256");
    expect(payload).not.toHaveProperty("package_path");
  });

  it("deploys via paired remote_node_id in <= 2 clicks without SSH password re-entry", async () => {
    const pairedNode = buildPairedRemoteNode({
      id: "44444444-5555-4666-8777-888888888888",
      name: "paired-gpu-88",
      ssh_host: "192.168.1.88",
      ssh_username: "ubuntu",
    });
    const fakeJob: PluginDeployJobOut = {
      id: "44444444-4444-4444-4444-444444444444",
      action: "deploy_inference_ssh",
      status: "queued",
      phase: "queued",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      endpoint_host: "127.0.0.1",
      events: [],
      logs: [],
      requires_inspection: false,
    };
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [pairedNode] });
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(fakeJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(fakeJob);

    await renderModal();

    fireEvent.click(screen.getByRole("button", { name: /端口、镜像与高级设置/ }));
    fireEvent.click(screen.getByRole("button", { name: "改为远程 SSH 安装" }));

    expect(await screen.findByText("paired-gpu-88")).toBeInTheDocument();
    expect(screen.queryByLabelText("临时 SSH 密码")).toBeNull();
    expect(screen.queryByLabelText("一次性引导密码")).toBeNull();

    const submitBtn = screen.getByRole("button", {
      name: "通过 SSH 远程安装",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_ssh",
          deploy_ssh: expect.objectContaining({
            remote_node_id: pairedNode.id,
            runtime_mode: "container",
            prepare_assets: true,
          }),
        }),
      );
    });
  });

  it("propagates prepare_assets=false on SSH container deploy and restores it from retry summary", async () => {
    const pairedNode = buildPairedRemoteNode({
      id: "44444444-5555-4666-8777-888888888899",
      name: "paired-gpu-99",
      ssh_host: "192.168.1.99",
      ssh_username: "ubuntu",
    });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [pairedNode] });
    queueDeploy("deploy_inference_ssh");

    await renderModal({
      prefill: {
        retryJob: {
          action: "deploy_inference_ssh",
          deployment: "local",
          request_summary: {
            catalog_id: "rapidocr",
            name: "retry-ssh-no-prep",
            runtime_mode: "container",
            remote_node_id: pairedNode.id,
            image: `ghcr.io/yoao-labs/rapidocr-cuda@sha256:${"e".repeat(64)}`,
            host_port: 8005,
            prepare_assets: false,
          },
        },
      },
    });

    expect(await screen.findByText("paired-gpu-99")).toBeInTheDocument();
    const prepCheckbox = screen.getByRole("checkbox", {
      name: "镜像声明了权重准备命令时自动执行资产准备",
    });
    expect(prepCheckbox).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "通过 SSH 远程安装" }));
    await waitFor(() => {
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_ssh",
          deploy_ssh: expect.objectContaining({
            remote_node_id: pairedNode.id,
            runtime_mode: "container",
            prepare_assets: false,
          }),
        }),
      );
    });
  });

  it("does not submit a restored port or GPU slot after the resources change", async () => {
    const node = uvNode({
      deployment: "gpu-box",
      runner_id: "runner-gpu",
      docker_available: true,
      execution_modes: ["container"],
      allowed_ports: [18105, 18106],
      occupied_ports: [18105],
      free_ports: [18106],
      available_gpus: [{ gpu_resource_id: "slot", physical_gpu_uuid: "replacement" }],
    });
    window.sessionStorage.setItem(
      "yoao:plugin-deploy-draft:v1:rapidocr",
      JSON.stringify({
        deployment: "gpu-box",
        hostPort: "18105",
        gpuChoice: "slot",
        gpuUuid: "old-device",
      }),
    );
    await renderModal({ deployerStatus: uvStatus(node) });
    const submit = screen.getByRole("button", { name: "一键安装容器" });
    expect(submit).toBeDisabled();
    expect(screen.getByText(/原选端口 18105/)).toBeInTheDocument();
    expect(screen.getByText(/所选 GPU 不可用/)).toBeInTheDocument();
    choose("运行设备", /slot/);
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /端口、镜像与高级设置/ }));
    choose("目标机发布端口", /18106/);
    expect(submit).toBeEnabled();
    queueDeploy("deploy_inference_container");
    fireEvent.click(submit);
    expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
      expect.objectContaining({
        deploy_inference: expect.objectContaining({
          physical_gpu_uuid: "replacement",
          host_port: 18106,
        }),
      }),
    );
  });

  it.each(["removed", undefined])(
    "does not replace a missing SSH retry target (%s)",
    async (id) => {
      const paired = buildPairedRemoteNode();
      vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [paired] });
      await renderModal({
        prefill: {
          retryJob: {
            action: "deploy_inference_ssh",
            deployment: "local",
            request_summary: {
              remote_node_id: id,
              name: "retry",
              runtime_mode: "container",
              image: `ghcr.io/team/plugin@sha256:${"c".repeat(64)}`,
            },
          },
        },
      });
      await screen.findByText("1 台已配对节点可选");
      const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
      expect(submit).toBeDisabled();
      if (id) expect(screen.getByRole("alert")).toHaveTextContent(id);
      else expect(screen.queryByText(/原选 SSH 节点/)).toBeNull();
      choose("安装到的远端节点（SSH）", /remote-gpu-1/);
      expect(submit).toBeEnabled();
    },
  );

  it("keeps a missing retry target until the user explicitly chooses another runner", async () => {
    const other = uvNode({ deployment: "other", runner_id: "runner-other" });
    queueDeploy("deploy_inference_uv");
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialSource());
    await renderModal({
      deployerStatus: uvStatus(other),
      prefill: {
        retryJob: {
          deployment: "removed",
          action: "deploy_inference_uv",
          request_summary: { catalog_id: "rapidocr", name: "retry", source_tier: "official" },
        },
      },
    });
    expect(screen.getByRole("alert")).toHaveTextContent("原选部署器 removed");
    const submit = screen.getByRole("button", { name: "一键安装独立 uv 环境" });
    expect(submit).toBeDisabled();
    expect(adminPluginDeploymentsApi.resolveTarget).not.toHaveBeenCalled();
    choose("目标部署节点", /other/);
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
      expect.objectContaining({ expected_deployment: "other", expected_runner_id: "runner-other" }),
    );
  });

  it("invalidates an auto-selected runner on revocation and fails closed on a ledger error", async () => {
    const ledger = vi.mocked(adminPluginDeploymentsApi.listNodes);
    await renderModal();
    const submit = screen.getByRole("button", { name: "一键安装容器" });
    expect(submit).toBeEnabled();
    ledger.mockRejectedValueOnce(new Error("unavailable"));
    fireEvent.focus(window);
    expect(await screen.findByRole("alert")).toHaveTextContent("台账未刷新");
    expect(submit).toBeDisabled();
    expect(screen.queryByText("配对部署器")).toBeNull();

    ledger.mockResolvedValue([{ deployment: "local", node_id: "id-1", status: "revoked" }]);
    fireEvent.focus(window);
    expect(await screen.findByText(/独立凭据已吊销/)).toBeInTheDocument();
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest("form")!);
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
  });

  it("prevents SSH submission when the execution host conflicts with the ledger", async () => {
    const remote = buildPairedRemoteNode();
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [remote] });
    vi.mocked(adminPluginDeploymentsApi.listNodes).mockResolvedValue([
      { deployment: "bare-uv", node_id: "id-old", status: "active" },
    ]);
    await renderModal({
      deployerStatus: uvStatus(uvNode({ node_id: "id-new" })),
      prefill: {
        retryJob: {
          action: "deploy_inference_ssh",
          deployment: "bare-uv",
          request_summary: { name: "retry", remote_node_id: remote.id, runtime_mode: "container" },
        },
      },
    });
    await screen.findByText(remote.name);
    expect(screen.getByRole("alert")).toHaveTextContent("身份冲突");
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest("form")!);
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
  });

  it("preserves an invalid SSH id across refreshes even with one paired alternative", async () => {
    const remote = buildPairedRemoteNode();
    const other = buildPairedRemoteNode({ id: "other", name: "other", ssh_host: "other.example" });
    const ledger = vi
      .spyOn(adminRemoteNodesApi, "listNodes")
      .mockResolvedValue({ items: [remote] });
    await renderModal();
    fireEvent.click(screen.getByRole("button", { name: /端口、镜像与高级设置/ }));
    fireEvent.click(screen.getByRole("button", { name: "改为远程 SSH 安装" }));
    await screen.findByText(remote.name);
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
    expect(submit).toBeEnabled();

    ledger.mockResolvedValue({ items: [{ ...remote, status: "fingerprint_mismatch" }, other] });
    fireEvent.focus(window);
    await screen.findByText(/指纹已变化/);
    expect(submit).toBeDisabled();
    ledger.mockResolvedValue({ items: [other] });
    fireEvent.focus(window);
    expect(await screen.findByText(/原选 SSH 节点/)).toHaveTextContent(remote.id);
    expect(submit).toBeDisabled();
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();

    choose("安装到的远端节点（SSH）", /other\.example/);
    await waitFor(() => expect(submit).toBeEnabled());
    queueDeploy("deploy_inference_ssh");
    fireEvent.click(submit);
    expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
      expect.objectContaining({
        expected_deployment: "local",
        expected_runner_id: "runner-local-1",
        deploy_ssh: expect.objectContaining({ remote_node_id: "other" }),
      }),
    );
  });

  it("requires an explicit choice between online nodes regardless of heartbeat age", async () => {
    const onRefreshStatus = vi.fn();
    const fakeJob: PluginDeployJobOut = {
      id: "55555555-5555-5555-5555-555555555555",
      action: "deploy_inference_container",
      status: "queued",
      phase: "queued",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "fresh-node",
      endpoint_host: "172.26.1.20",
      events: [],
      logs: [],
      requires_inspection: false,
    };
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(fakeJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(fakeJob);

    await renderModal({
      onRefreshStatus,
      deployerStatus: {
        available: true,
        deployment: "stale-offline",
        runner_id: "runner-offline",
        endpoint_host: "127.0.0.1",
        allowed_image_hosts: ["ghcr.io"],
        docker_network: "yoao-plugins",
        allowed_ports: [18100],
        available_gpus: [],
        owned_installations: [],
        requires_inspection: false,
        jobs: [],
        nodes: [
          {
            deployment: "stale-offline",
            runner_id: "runner-offline",
            endpoint_host: "127.0.0.1",
            hostname: "offline-box",
            transport: "http",
            online: false,
            available: false,
            allowed_image_hosts: ["ghcr.io"],
            docker_network: "yoao-plugins",
            allowed_ports: [18100],
            occupied_ports: [],
            free_ports: [18100],
            available_gpus: [],
            owned_installations: [],
            catalog_images: [],
            requires_inspection: false,
            last_seen_at: "2026-12-18T10:00:00Z",
          },
          {
            deployment: "older-online",
            runner_id: "runner-older",
            endpoint_host: "172.26.1.19",
            hostname: "older-box",
            transport: "http",
            online: true,
            available: true,
            allowed_image_hosts: ["ghcr.io"],
            docker_network: "yoao-plugins",
            allowed_ports: [18102],
            occupied_ports: [],
            free_ports: [18102],
            available_gpus: [],
            owned_installations: [],
            catalog_images: [],
            requires_inspection: false,
            last_seen_at: "2026-12-18T10:01:00Z",
          },
          {
            deployment: "fresh-node",
            runner_id: "runner-fresh",
            endpoint_host: "172.26.1.20",
            hostname: "fresh-box",
            transport: "http",
            online: true,
            available: true,
            allowed_image_hosts: ["ghcr.io"],
            docker_network: "yoao-plugins",
            allowed_ports: [18109],
            occupied_ports: [],
            free_ports: [18109],
            available_gpus: [],
            owned_installations: [],
            catalog_images: [],
            requires_inspection: false,
            last_seen_at: "2026-12-18T10:05:00Z",
          },
        ],
      },
    });

    expect(onRefreshStatus).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "一键安装容器" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "目标部署节点" })).toHaveTextContent(
      "选择执行部署的主机",
    );
    fireEvent.click(screen.getByRole("combobox", { name: "目标部署节点" }));
    expect(screen.queryByRole("option", { name: /stale-offline/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: /fresh-node/ }));
    expect(screen.getByText("18109")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "一键安装容器" }));
    await waitFor(() => {
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          expected_deployment: "fresh-node",
          expected_runner_id: "runner-fresh",
        }),
      );
    });
  });

  it("hides manual sha256 resolve button for official plugins and exposes image input for custom plugins", async () => {
    const fakeJob: PluginDeployJobOut = {
      id: "66666666-6666-6666-6666-666666666666",
      action: "deploy_inference_container",
      status: "queued",
      phase: "queued",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      endpoint_host: "127.0.0.1",
      events: [],
      logs: [],
      requires_inspection: false,
    };
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(fakeJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(fakeJob);

    const { unmount } = await renderModal();
    fireEvent.click(screen.getByRole("button", { name: /端口、镜像与高级设置/ }));
    expect(screen.queryByRole("combobox", { name: "来源层级" })).toBeNull();
    expect(screen.queryByRole("button", { name: /解析 @sha256/ })).toBeNull();
    expect(screen.getByText("官方认证（目录制品校验）")).toBeTruthy();
    unmount();

    const customImage = `ghcr.io/custom-org/unverified-ocr@sha256:${"c".repeat(64)}`;
    await renderModal({
      prefill: {
        catalogId: "custom.ocr",
        displayName: "Custom OCR",
        image: "",
        sourceTier: "third_party",
      },
    });
    fireEvent.change(screen.getByLabelText(/容器镜像/), {
      target: { value: customImage },
    });
    expect(screen.getByText("第三方 / 自建（需审批资产）")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "一键安装容器" }));
    await waitFor(() => {
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          deploy_inference: expect.objectContaining({
            image: customImage,
            source_tier: "third_party",
          }),
        }),
      );
    });
  });

  it("blocks retrying an interrupted job while requires_inspection remains true", async () => {
    const lockedJobId = "77777777-7777-7777-7777-777777777777";
    const lockedJob: PluginDeployJobOut = {
      id: lockedJobId,
      action: "deploy_inference_container",
      status: "interrupted",
      phase: "activating",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      endpoint_host: "127.0.0.1",
      request_summary: {
        catalog_id: "rapidocr",
        name: "rapidocr-local",
        image: `ghcr.io/yoao-labs/rapidocr-cpu@sha256:${"a".repeat(64)}`,
        host_port: 18101,
        cpus: 2,
      },
      events: [
        {
          at: new Date().toISOString(),
          phase: "activating",
          message: "Runner 重启中断",
          kind: "error",
        },
      ],
      logs: [],
      requires_inspection: true,
    };
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(lockedJob);

    await renderModal({
      deployerStatus: {
        available: true,
        deployment: "local",
        runner_id: "runner-local-1",
        endpoint_host: "127.0.0.1",
        allowed_image_hosts: ["ghcr.io"],
        docker_network: "yoao-plugins",
        allowed_ports: [18100, 18101],
        available_gpus: [],
        owned_installations: [],
        requires_inspection: false,
        jobs: [lockedJob],
        nodes: [],
      },
    });

    expect(await screen.findByText(/中断待核查/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /修改参数并重试/ })).toBeNull();
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
  });

  it("blocks uv_venv deployment when allowed_build_roots is empty or path escapes controlled root, and restores uv_venv on retry", async () => {
    const emptyRootsStatus = uvStatus(uvNode({ host_os: null, host_arch: null }));
    const { unmount } = await renderModal({
      deployerStatus: emptyRootsStatus,
      prefill: {
        catalogId: "rapidocr",
        displayName: "RapidOCR",
        sourceTier: "official",
      },
    });

    choose("源码来源", "目标机受控目录");
    expect(screen.getByRole("alert").textContent).toContain("未配置受控源码根目录");
    const blockedBtn = screen.getByRole("button", {
      name: "一键安装独立 uv 环境",
    }) as HTMLButtonElement;
    expect(blockedBtn.disabled).toBe(true);
    unmount();

    const failedUvJob: PluginDeployJobOut = {
      id: "88888888-8888-8888-8888-888888888888",
      action: "deploy_inference_uv",
      status: "failed",
      phase: "validating",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "uv-controlled",
      endpoint_host: "127.0.0.1",
      request_summary: {
        catalog_id: "rapidocr",
        name: "rapidocr-uv",
        local_source: { path: "/srv/yoao-packages/rapidocr" },
        host_port: 18105,
        source_tier: "official",
      },
      events: [],
      logs: [],
      error: "lockfile missing",
      requires_inspection: false,
    };

    await renderModal({
      deployerStatus: {
        ...emptyRootsStatus,
        deployment: "uv-controlled",
        runner_id: "runner-uv-ok",
        nodes: [
          {
            ...emptyRootsStatus.nodes![0],
            deployment: "uv-controlled",
            runner_id: "runner-uv-ok",
            allowed_build_roots: ["/srv/yoao-packages"],
          },
        ],
      },
      prefill: {
        catalogId: "rapidocr",
        displayName: "RapidOCR",
        sourceTier: "official",
        retryJob: failedUvJob,
      },
    });

    const directoryInput = (await screen.findByLabelText(/受控源码目录/)) as HTMLInputElement;
    expect(directoryInput.value).toBe("/srv/yoao-packages/rapidocr");

    fireEvent.change(directoryInput, { target: { value: "/tmp/untrusted/rapidocr" } });
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));
    expect((await screen.findByRole("alert")).textContent).toContain("受控源码根目录");
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
  });

  it("blocks SSH deployment when no paired remote node exists and links to remote nodes management", async () => {
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [] });

    await renderModal();

    fireEvent.click(screen.getByRole("button", { name: /端口、镜像与高级设置/ }));
    fireEvent.click(screen.getByRole("button", { name: "改为远程 SSH 安装" }));

    expect(await screen.findByRole("button", { name: "配对远端节点" })).toBeInTheDocument();
    const submitBtn = screen.getByRole("button", {
      name: "通过 SSH 远程安装",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
  });

  it("links an installed uv service to weight selection without offering a premature trial", async () => {
    const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const installationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const completedJob: PluginDeployJobOut = {
      id,
      action: "deploy_inference_uv",
      status: "succeeded",
      phase: "complete",
      created_at: "2026-12-18T10:05:00Z",
      updated_at: "2026-12-18T10:05:01Z",
      deployment: "bare-uv",
      events: [],
      requires_inspection: false,
      request_summary: { catalog_id: "rapidocr" },
      result: {
        installation_id: installationId,
        trial_ready: false,
        needs_asset_approval: true,
        python_version: "3.11.9",
        device: "cpu",
        source_tree_sha256: "b".repeat(64),
      },
    };
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce({
      ...completedJob,
      status: "running",
      phase: "pulling",
    });
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(completedJob);
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialSource());
    const onOpenInstallationDetail = vi.fn();
    await renderModal({ deployerStatus: uvStatus(), onOpenInstallationDetail });
    await screen.findByText("已匹配官方源码快照");
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));
    expect(await screen.findByText("Python 3.11.9")).toBeInTheDocument();
    expect(screen.getByText("运行设备：CPU")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /前往实例详情选择模型权重/ }));
    expect(onOpenInstallationDetail).toHaveBeenCalledWith(installationId);
    expect(screen.queryByText(/网络探测未完全就绪/)).toBeNull();
  });

  it.each([true, false])(
    "warns about an unreachable return route but keeps weight selection available for on-demand installs (%s)",
    async (needsWeights) => {
      const returnWarnJobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const completedWarnJob: PluginDeployJobOut = {
        id: returnWarnJobId,
        action: "deploy_inference_ssh",
        status: "succeeded",
        phase: "complete",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        deployment: "local",
        events: [],
        logs: [],
        request_summary: {
          catalog_id: "rapidocr",
          runtime_mode: needsWeights ? "uv_venv" : "container",
        },
        result: {
          installation_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          needs_asset_approval: needsWeights,
          trial_ready: false,
          failed_direction: "remote_to_platform",
          reachability: {
            message:
              "远端到平台数据回程不可达（failed_direction=remote_to_platform）：不能直接试跑",
          },
        },
        requires_inspection: false,
      };
      vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce({
        ...completedWarnJob,
        status: "running",
        phase: "activating",
      });
      vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(completedWarnJob);

      const onOpenDetailSpy = vi.fn();
      await renderModal({ onOpenInstallationDetail: onOpenDetailSpy });
      fireEvent.click(screen.getByRole("button", { name: "一键安装容器" }));

      expect(
        await screen.findByText(/远端到平台数据回程不可达（failed_direction=remote_to_platform）/),
      ).toBeTruthy();
      expect(screen.queryByRole("button", { name: /试跑/ })).toBeNull();
      expect(onOpenDetailSpy).not.toHaveBeenCalled();
      if (needsWeights) {
        fireEvent.click(screen.getByRole("button", { name: /前往实例详情选择模型权重/ }));
        expect(onOpenDetailSpy).toHaveBeenCalledWith("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
      }
    },
  );

  it("shows structured unsupported-target alert and hides local source directory input on unsupported arch", async () => {
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockRejectedValue(
      Object.assign(
        new Error("插件 yolo 不支持目标架构 linux/arm64（已发布目标：uv_venv:linux/amd64/cuda）。"),
        { code: "plugin_target_unsupported" },
      ),
    );

    await renderModal({
      prefill: {
        catalogId: "yolo",
        displayName: "Ultralytics YOLO",
        sourceTier: "official",
      },
      deployerStatus: {
        available: true,
        deployment: "edge-arm64",
        runner_id: "runner-arm64",
        endpoint_host: "10.0.0.20",
        allowed_image_hosts: ["ghcr.io"],
        docker_network: "yoao-plugins",
        allowed_ports: [18105],
        available_gpus: [],
        owned_installations: [],
        docker_available: false,
        uv_available: true,
        execution_modes: ["uv_venv"],
        allowed_build_roots: ["/opt/yoao-plugins"],
        requires_inspection: false,
        jobs: [],
        nodes: [
          {
            deployment: "edge-arm64",
            runner_id: "runner-arm64",
            endpoint_host: "10.0.0.20",
            hostname: "edge-arm64",
            host_os: "linux",
            host_arch: "arm64",
            python_version: "3.12.3",
            transport: "http",
            online: true,
            available: true,
            allowed_image_hosts: ["ghcr.io"],
            docker_network: "yoao-plugins",
            allowed_ports: [18105],
            occupied_ports: [],
            free_ports: [18105],
            available_gpus: [],
            owned_installations: [],
            docker_available: false,
            uv_available: true,
            execution_modes: ["uv_venv"],
            allowed_build_roots: ["/opt/yoao-plugins"],
            catalog_images: [],
            requires_inspection: false,
            last_seen_at: new Date().toISOString(),
          },
        ],
      },
    });

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.resolveTarget).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin_id: "yolo",
          deployment: "edge-arm64",
          target_os: "linux",
          target_arch: "arm64",
          execution_mode: "uv_venv",
        }),
      );
    });

    expect(await screen.findByText("当前目标机器暂不受此插件支持")).toBeTruthy();
    expect(screen.getByText(/不支持目标架构 linux\/arm64/)).toBeTruthy();
    expect(screen.queryByLabelText(/受控源码目录/)).toBeNull();
    const submitBtn = screen.getByRole("button", {
      name: "一键安装独立 uv 环境",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it("does not misclassify transient resolveTarget failures as unsupported target", async () => {
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockRejectedValue(
      Object.assign(new Error("镜像仓库暂时不可达"), {
        code: "plugin_image_resolve_failed",
      }),
    );

    await renderModal({
      prefill: {
        catalogId: "rapidocr",
        displayName: "RapidOCR",
        sourceTier: "official",
      },
      deployerStatus: {
        available: true,
        deployment: "uv-offline",
        runner_id: "runner-uv-offline",
        endpoint_host: "127.0.0.1",
        allowed_image_hosts: ["ghcr.io"],
        docker_network: "yoao-plugins",
        allowed_ports: [18105],
        available_gpus: [],
        owned_installations: [],
        docker_available: false,
        uv_available: true,
        execution_modes: ["uv_venv"],
        allowed_build_roots: ["/opt/yoao-plugins"],
        requires_inspection: false,
        jobs: [],
        nodes: [
          {
            deployment: "uv-offline",
            runner_id: "runner-uv-offline",
            endpoint_host: "127.0.0.1",
            hostname: "uv-offline",
            host_os: "linux",
            host_arch: "amd64",
            python_version: "3.12.3",
            transport: "http",
            online: true,
            available: true,
            allowed_image_hosts: ["ghcr.io"],
            docker_network: "yoao-plugins",
            allowed_ports: [18105],
            occupied_ports: [],
            free_ports: [18105],
            available_gpus: [],
            owned_installations: [],
            docker_available: false,
            uv_available: true,
            execution_modes: ["uv_venv"],
            allowed_build_roots: ["/opt/yoao-plugins"],
            catalog_images: [],
            requires_inspection: false,
            last_seen_at: new Date().toISOString(),
          },
        ],
      },
    });

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.resolveTarget).toHaveBeenCalled();
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("镜像仓库暂时不可达");
    expect(screen.queryByText("当前目标机器暂不受此插件支持")).toBeNull();
    choose("源码来源", "目标机受控目录");
    const directoryInput = screen.getByLabelText(/受控源码目录/) as HTMLInputElement;
    expect(directoryInput).toBeTruthy();
    fireEvent.change(directoryInput, { target: { value: "/opt/yoao-plugins/rapidocr" } });
    const submitBtn = screen.getByRole("button", { name: "一键安装独立 uv 环境" });
    expect(submitBtn).toBeDisabled();
    await approveLocalSource("/opt/yoao-plugins/rapidocr");
    expect(submitBtn).toBeEnabled();
  });

  it("retains succeeded install and retries only failed project enablement without resubmitting deploy job", async () => {
    vi.spyOn(pluginsApi, "listManageableProjects").mockResolvedValue({
      edition: "team",
      items: [
        {
          id: "proj-a",
          name: "Road Det",
          data_type: "image",
          compatible: true,
          incompatible_reason: null,
          already_enabled: false,
          explicitly_disabled: false,
        },
        {
          id: "proj-b",
          name: "LiDAR Cloud",
          data_type: "lidar",
          compatible: false,
          incompatible_reason: "不支持 3D 点云",
          already_enabled: false,
          explicitly_disabled: false,
        },
      ],
    });
    const succeededJob: PluginDeployJobOut = {
      id: "99999999-9999-4999-8999-999999999999",
      action: "deploy_inference_container",
      status: "succeeded",
      phase: "complete",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      endpoint_host: "127.0.0.1",
      events: [],
      logs: [],
      requires_inspection: false,
      result: {
        installation_id: "inst-new-1",
        registry_id: "reg-new-1",
        pool_id: "pool-new-1",
      },
      project_authorization_scope: {
        target_project_ids: ["proj-a"],
        installation_id: "inst-new-1",
        pool_id: "pool-new-1",
        items: [{ project_id: "proj-a", status: "pending", error: null }],
      },
    };
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(succeededJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(succeededJob);
    const enableSpy = vi
      .mocked(adminPluginDeploymentsApi.enableJobProjects)
      .mockResolvedValueOnce({
        ...succeededJob,
        project_authorization_scope: {
          target_project_ids: ["proj-a"],
          installation_id: "inst-new-1",
          pool_id: "pool-new-1",
          items: [{ project_id: "proj-a", status: "failed", error: "project pool bind timeout" }],
        },
      })
      .mockResolvedValueOnce({
        ...succeededJob,
        project_authorization_scope: {
          target_project_ids: ["proj-a"],
          installation_id: "inst-new-1",
          pool_id: "pool-new-1",
          items: [{ project_id: "proj-a", status: "succeeded", error: null }],
        },
      });

    await renderModal({ defaultProjectId: "proj-a" });

    expect(await screen.findByText("Road Det")).toBeInTheDocument();
    expect(screen.getByText("不支持 3D 点云")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "一键安装容器" }));

    const retryBtn = await screen.findByRole("button", { name: "仅重试项目启用" });
    expect(screen.getByRole("alert").textContent).toContain("Road Det");
    expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
      expect.objectContaining({ target_project_ids: ["proj-a"] }),
    );
    expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1);

    fireEvent.click(retryBtn);

    expect(await screen.findByText(/已为所选 1 个项目启用该推理服务/)).toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(2);
    expect(enableSpy).toHaveBeenCalledWith(succeededJob.id);
    expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1);
  });
});
