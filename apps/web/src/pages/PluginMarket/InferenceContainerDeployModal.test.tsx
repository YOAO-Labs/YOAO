/// <reference lib="esnext.promise" />

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerNodeOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type ResolvePluginTargetOut,
} from "@/api/adminPluginDeployments";
import { mlBackendsApi } from "@/api/ml-backends";
import { pluginsApi } from "@/api/plugins";
import { InferenceContainerDeployModal } from "./InferenceContainerDeployModal";

vi.mock("@/api/adminPluginDeployments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminPluginDeployments")>();
  return {
    ...actual,
    adminPluginDeploymentsApi: {
      ...actual.adminPluginDeploymentsApi,
      submitJob: vi.fn(),
      readJob: vi.fn(),
      resolveImage: vi.fn(),
      resolveTarget: vi.fn(),
      probeSshFingerprint: vi.fn(),
    },
  };
});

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

function officialPackage(overrides: Partial<ResolvePluginTargetOut> = {}): ResolvePluginTargetOut {
  return {
    plugin_id: "rapidocr",
    license: "Apache-2.0",
    execution_mode: "uv_venv",
    target: { os: "linux", arch: "amd64", device: "cpu", python_version: "3.12.3" },
    supported_targets: [],
    weights: [],
    package_url: "https://plugins.example/rapidocr-cpu.tar.gz",
    package_sha256: "a".repeat(64),
    ...overrides,
  };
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

function renderModal(props: Partial<Parameters<typeof InferenceContainerDeployModal>[0]> = {}) {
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

  return render(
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
}

describe("InferenceContainerDeployModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockReset();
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

    renderModal();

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
    expect(window.sessionStorage.getItem("yoao:plugin-deploy-active-job:v1:rapidocr")).toBe(
      fakeJob.id,
    );
  });

  it("refuses CUDA image on a node without GPUs instead of falling back to CPU", () => {
    renderModal({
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

  it("resumes an active deploy job after modal reopen or refresh", async () => {
    const jobId = "22222222-2222-2222-2222-222222222222";
    window.sessionStorage.setItem("yoao:plugin-deploy-active-job:v1:rapidocr", jobId);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue({
      id: jobId,
      action: "deploy_inference_container",
      status: "running",
      phase: "pulling",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      endpoint_host: "127.0.0.1",
      events: [
        { at: new Date().toISOString(), phase: "pulling", message: "拉取镜像", kind: "info" },
      ],
      logs: [],
      requires_inspection: false,
    });

    renderModal();

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.readJob).toHaveBeenCalledWith(jobId);
    });
    expect(screen.getByText("实时部署日志")).toBeTruthy();
  });

  it("submits the matched uv download through the form without a path or roots, ignoring an old directory draft", async () => {
    window.sessionStorage.setItem(
      "yoao:plugin-deploy-draft:v1:rapidocr",
      JSON.stringify({
        uvPackagePath: "/old/rapidocr",
        installRuntimeMode: "uv_venv",
      }),
    );
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialPackage());
    queueDeploy("deploy_inference_uv");

    renderModal({ deployerStatus: uvStatus() });

    expect(screen.getByText(/当前节点未检测到 Docker/)).toBeTruthy();
    expect(await screen.findByText("已匹配官方插件包")).toBeInTheDocument();
    expect(screen.getByText(/只安装推理服务，不下载模型权重/)).toBeInTheDocument();
    expect(screen.getByText(/实例详情.*选择需要的模型和变体/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/官方插件包目录/)).toBeNull();
    expect(screen.queryByText(/未初始化受控插件包根目录/)).toBeNull();
    fireEvent.change(screen.getByLabelText("实例名称"), { target: { value: "rapidocr-on-node" } });
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));

    await waitFor(() =>
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith({
        action: "deploy_inference_uv",
        expected_deployment: "bare-uv",
        expected_runner_id: "runner-uv",
        deploy_uv: {
          catalog_id: "rapidocr",
          name: "rapidocr-on-node",
          package_url: "https://plugins.example/rapidocr-cpu.tar.gz",
          package_sha256: "a".repeat(64),
          host_port: 18105,
          gpu_resource_id: null,
          physical_gpu_uuid: null,
          source_tier: "official",
        },
      }),
    );
  });

  it("requires a fresh explicit directory and never submits a cached download with it", async () => {
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialPackage());
    queueDeploy("deploy_inference_uv");
    renderModal({
      deployerStatus: uvStatus(uvNode({ allowed_build_roots: ["/opt/yoao-plugins/"] })),
    });
    await screen.findByText("已匹配官方插件包");

    choose("插件包来源", "目标机受控目录");
    const path = screen.getByLabelText(/官方插件包目录/);
    const submit = screen.getByRole("button", { name: "一键安装独立 uv 环境" });
    expect(path).toBeRequired();
    expect(submit).toBeDisabled();
    for (const value of ["/opt/yoao-plugins-other/rapidocr", "/opt/yoao-plugins/../escape"]) {
      fireEvent.change(path, { target: { value } });
      expect(screen.getByRole("alert")).toHaveTextContent("受控包根目录");
      expect(submit).toBeDisabled();
      fireEvent.click(submit);
    }
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
    fireEvent.change(path, { target: { value: "/opt/yoao-plugins/rapidocr" } });
    fireEvent.click(submit);

    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_uv;
    expect(payload).toMatchObject({
      catalog_id: "rapidocr",
      package_path: "/opt/yoao-plugins/rapidocr",
    });
    expect(payload).not.toHaveProperty("package_url");
    expect(payload).not.toHaveProperty("package_sha256");
  });

  it.each([
    { invalid: { plugin_id: "other-plugin" }, reason: /不匹配/ },
    { invalid: { package_url: null }, reason: /下载地址/ },
    { invalid: { package_sha256: "bad" }, reason: /SHA-256/ },
  ])("blocks an incomplete or mismatched catalog result $invalid", async ({ invalid, reason }) => {
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialPackage(invalid));
    renderModal({ deployerStatus: uvStatus() });
    expect(await screen.findByRole("alert")).toHaveTextContent(reason);
    expect(screen.getByRole("button", { name: "一键安装独立 uv 环境" })).toBeDisabled();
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
    renderModal({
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
    choose("运行设备", /gpu-1/);
    expect(adminPluginDeploymentsApi.resolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        deployment: "bare-uv",
        device: "cuda",
      }),
    );
    await act(async () => cpu.resolve(officialPackage()));
    expect(submit).toBeDisabled();
    choose("目标部署节点", /edge-arm/);
    await act(async () =>
      gpu.resolve(
        officialPackage({
          target: { os: "linux", arch: "amd64", device: "cuda" },
        }),
      ),
    );
    expect(submit).toBeDisabled();
    expect(screen.queryByText("已匹配官方插件包")).toBeNull();
    await act(async () =>
      other.resolve(
        officialPackage({
          target: { os: "linux", arch: "arm64", device: "cuda" },
          package_url: "https://plugins.example/arm-gpu.tar.gz",
          package_sha256: "b".repeat(64),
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
            package_url: "https://plugins.example/arm-gpu.tar.gz",
            package_sha256: "b".repeat(64),
          }),
        }),
      ),
    );
  });

  it("resolves a failed download again on retry instead of reusing the draft or old catalog digest", async () => {
    const job = queueDeploy("deploy_inference_uv");
    window.sessionStorage.setItem("yoao:plugin-deploy-active-job:v1:rapidocr", job.id);
    window.sessionStorage.setItem(
      "yoao:plugin-deploy-draft:v1:rapidocr",
      JSON.stringify({
        uvPackagePath: "/srv/old/rapidocr",
      }),
    );
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValueOnce({
      ...job,
      status: "failed",
      request_summary: {
        name: "retry-uv",
        catalog_id: "rapidocr",
        source_tier: "official",
        host_port: 18105,
        package_url: "https://plugins.example/yesterday.tar.gz",
        package_sha256: "d".repeat(64),
      },
      error: "download interrupted",
    });
    vi.mocked(adminPluginDeploymentsApi.resolveTarget).mockResolvedValue(officialPackage());
    renderModal({ deployerStatus: uvStatus() });

    fireEvent.click(await screen.findByRole("button", { name: /修改参数并重试/ }));
    await screen.findByText("已匹配官方插件包");
    expect(screen.queryByLabelText(/官方插件包目录/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));
    await waitFor(() =>
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          deploy_uv: expect.objectContaining({
            name: "retry-uv",
            catalog_id: "rapidocr",
            package_url: "https://plugins.example/rapidocr-cpu.tar.gz",
            package_sha256: "a".repeat(64),
          }),
        }),
      ),
    );
  });

  it("preflights SSH only on demand, ignores a late local result, and invalidates the remote package when credentials or GPU change", async () => {
    const local = Promise.withResolvers<ResolvePluginTargetOut>();
    const previousHost = Promise.withResolvers<ResolvePluginTargetOut>();
    const fingerprint = `SHA256:${"A".repeat(43)}`;
    const password = "private-password";
    const gpu = "GPU-12345678-1234-1234-1234-123456789abc";
    const remote = officialPackage({
      target: { os: "linux", arch: "arm64", device: "cuda", python_version: "3.11.7" },
      package_url: "https://plugins.example/remote-cuda.tar.gz",
      package_sha256: "c".repeat(64),
    });
    vi.mocked(adminPluginDeploymentsApi.probeSshFingerprint).mockResolvedValueOnce({
      host: "remote.example",
      port: 22,
      key_type: "ssh-ed25519",
      fingerprint,
    });
    const resolve = vi
      .mocked(adminPluginDeploymentsApi.resolveTarget)
      .mockReturnValueOnce(local.promise)
      .mockReturnValueOnce(previousHost.promise)
      .mockResolvedValueOnce(officialPackage())
      .mockResolvedValue(remote);
    queueDeploy("deploy_inference_ssh");
    renderModal({ deployerStatus: uvStatus() });

    fireEvent.click(screen.getByRole("button", { name: /端口设置/ }));
    fireEvent.click(screen.getByRole("button", { name: "改为远程 SSH 安装" }));
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
    const check = screen.getByRole("button", { name: "预检远端并匹配插件包" });
    expect(check).toBeDisabled();
    fireEvent.change(screen.getByLabelText("远程主机地址"), {
      target: { value: "remote.example" },
    });
    fireEvent.change(screen.getByLabelText("SSH 账号"), { target: { value: "user" } });
    fireEvent.click(screen.getByRole("button", { name: "获取并核对主机指纹" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /我已核对上述 SSH 主机指纹/ }));
    fireEvent.change(screen.getByLabelText("临时 SSH 密码"), { target: { value: password } });
    await act(async () => local.resolve(officialPackage()));
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("已匹配官方插件包")).toBeNull();
    expect(submit).toBeDisabled();
    fireEvent.click(check);
    expect(resolve).toHaveBeenLastCalledWith({
      plugin_id: "rapidocr",
      deployment: "bare-uv",
      execution_mode: "uv_venv",
      device: "cpu",
      ssh: {
        host: "remote.example",
        port: 22,
        username: "user",
        expected_host_key_fingerprint: fingerprint,
        auth_method: "password",
        password,
      },
    });
    fireEvent.change(screen.getByLabelText("SSH 账号"), { target: { value: "deployer" } });
    await act(async () => previousHost.resolve(officialPackage()));
    expect(submit).toBeDisabled();
    fireEvent.click(check);
    await screen.findByText("已匹配官方插件包");
    expect(submit).toBeEnabled();

    fireEvent.change(screen.getByLabelText("临时 SSH 密码"), { target: { value: "new-secret" } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/远端 GPU UUID/), { target: { value: gpu } });
    expect(resolve).toHaveBeenCalledTimes(3);
    fireEvent.click(check);
    await screen.findByText("linux/arm64/cuda");
    expect(resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({
        device: "cuda",
        ssh: expect.objectContaining({ username: "deployer", password: "new-secret" }),
      }),
    );
    fireEvent.change(screen.getByLabelText(/远端 GPU UUID/), { target: { value: "" } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/远端 GPU UUID/), { target: { value: gpu } });
    expect(submit).toBeDisabled();
    fireEvent.click(check);
    await screen.findByText("已匹配官方插件包");
    fireEvent.click(submit);

    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_ssh;
    expect(payload).toMatchObject({
      catalog_id: "rapidocr",
      runtime_mode: "uv_venv",
      ssh_host: "remote.example",
      ssh_username: "deployer",
      ssh_password: "new-secret",
      gpu_uuid: gpu,
      package_url: "https://plugins.example/remote-cuda.tar.gz",
      package_sha256: "c".repeat(64),
    });
    expect(payload).not.toHaveProperty("package_path");
    expect(payload).not.toHaveProperty("image");
    expect(JSON.stringify(window.sessionStorage)).not.toMatch(/new-secret|private-password/);
  });

  it("restores SSH uv from the failed job only, reports a Python mismatch, and rechecks with a fresh private key", async () => {
    const fingerprint = `SHA256:${"D".repeat(43)}`;
    const resolve = vi
      .mocked(adminPluginDeploymentsApi.resolveTarget)
      .mockRejectedValueOnce(
        Object.assign(new Error("插件不支持目标机 Python 3.9（要求：>=3.11）。"), {
          code: "plugin_target_unsupported",
          reason: "unsupported_python_version",
        }),
      )
      .mockResolvedValue(officialPackage());
    queueDeploy("deploy_inference_ssh");
    window.sessionStorage.setItem(
      "yoao:plugin-deploy-draft:v1:rapidocr",
      JSON.stringify({
        installLocation: "local",
        uvPackagePath: "/stale",
        sshHost: "stale.example",
      }),
    );
    renderModal({
      deployerStatus: uvStatus(),
      prefill: {
        retryJob: {
          action: "deploy_inference_ssh",
          deployment: "bare-uv",
          request_summary: {
            catalog_id: "rapidocr",
            name: "retry-remote",
            runtime_mode: "uv_venv",
            ssh_host: "retry.example",
            ssh_port: 2222,
            ssh_username: "runner",
            expected_host_key_fingerprint: fingerprint,
            auth_method: "private_key",
            package_url: "https://plugins.example/stale.tar.gz",
            package_sha256: "d".repeat(64),
          },
        },
      },
    });

    expect(screen.getByLabelText("远程主机地址")).toHaveValue("retry.example");
    expect(screen.queryByLabelText(/官方插件包目录/)).toBeNull();
    const key = screen.getByLabelText(/一次性 SSH 私钥/);
    expect(key).toHaveValue("");
    fireEvent.change(key, { target: { value: "retry-private-key" } });
    fireEvent.change(screen.getByLabelText(/私钥口令/), { target: { value: "unlock-key" } });
    const check = screen.getByRole("button", { name: "预检远端并匹配插件包" });
    expect(check).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /我已核对上述 SSH 主机指纹/ }));
    expect(resolve).not.toHaveBeenCalled();
    fireEvent.click(check);
    expect(resolve).toHaveBeenCalledWith({
      plugin_id: "rapidocr",
      execution_mode: "uv_venv",
      deployment: "bare-uv",
      device: "cpu",
      ssh: {
        host: "retry.example",
        port: 2222,
        username: "runner",
        expected_host_key_fingerprint: fingerprint,
        auth_method: "private_key",
        private_key: "retry-private-key",
        passphrase: "unlock-key",
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("不支持目标机 Python 3.9");
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
    expect(submit).toBeDisabled();
    fireEvent.click(check);
    await screen.findByText("已匹配官方插件包");
    fireEvent.click(submit);
    await waitFor(() =>
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_ssh",
          deploy_ssh: expect.objectContaining({
            name: "retry-remote",
            ssh_host: "retry.example",
            ssh_port: 2222,
            ssh_username: "runner",
            ssh_private_key: "retry-private-key",
            ssh_passphrase: "unlock-key",
            package_url: "https://plugins.example/rapidocr-cpu.tar.gz",
            package_sha256: "a".repeat(64),
          }),
        }),
      ),
    );
    expect(JSON.stringify(window.sessionStorage)).not.toMatch(/retry-private-key|unlock-key/);
  });

  it("confines a manual SSH retry to the selected node's roots and submits the path alone", async () => {
    queueDeploy("deploy_inference_ssh");
    renderModal({
      deployerStatus: uvStatus(uvNode({ allowed_build_roots: ["/srv/packages"] })),
      prefill: {
        retryJob: {
          action: "deploy_inference_ssh",
          deployment: "bare-uv",
          request_summary: {
            catalog_id: "rapidocr",
            name: "manual-remote",
            runtime_mode: "uv_venv",
            ssh_host: "retry.example",
            ssh_port: 22,
            ssh_username: "runner",
            expected_host_key_fingerprint: `SHA256:${"D".repeat(43)}`,
            package_path: "/outside/rapidocr",
          },
        },
      },
    });

    fireEvent.click(screen.getByRole("checkbox", { name: /我已核对上述 SSH 主机指纹/ }));
    fireEvent.change(screen.getByLabelText("临时 SSH 密码"), { target: { value: "temporary" } });
    const submit = screen.getByRole("button", { name: "通过 SSH 远程安装" });
    expect(submit).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("受控包根目录");
    fireEvent.change(screen.getByLabelText(/官方插件包目录/), {
      target: { value: "/srv/packages/rapidocr" },
    });
    fireEvent.click(submit);
    await waitFor(() => expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(adminPluginDeploymentsApi.submitJob).mock.calls[0][0].deploy_ssh;
    expect(payload).toMatchObject({
      catalog_id: "rapidocr",
      package_path: "/srv/packages/rapidocr",
      runtime_mode: "uv_venv",
    });
    expect(payload).not.toHaveProperty("package_url");
    expect(payload).not.toHaveProperty("package_sha256");
  });

  it("probes and confirms SSH host fingerprint, submits deploy_inference_ssh, and keeps secrets out of sessionStorage", async () => {
    const fp = `SHA256:${"A".repeat(43)}`;
    const secretPw = "OneTimeSshSecret#2026";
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
    vi.mocked(adminPluginDeploymentsApi.probeSshFingerprint).mockResolvedValueOnce({
      host: "192.168.1.88",
      port: 22,
      key_type: "ssh-ed25519",
      fingerprint: fp,
    });
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(fakeJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(fakeJob);

    renderModal();

    fireEvent.click(screen.getByRole("button", { name: /端口、镜像与高级设置/ }));
    fireEvent.click(screen.getByRole("button", { name: "改为远程 SSH 安装" }));

    fireEvent.change(screen.getByLabelText("远程主机地址"), {
      target: { value: "192.168.1.88" },
    });
    fireEvent.change(screen.getByLabelText("SSH 账号"), {
      target: { value: "ubuntu" },
    });
    fireEvent.click(screen.getByRole("button", { name: "获取并核对主机指纹" }));

    await waitFor(() => {
      expect(screen.getByText(fp)).toBeTruthy();
    });

    const submitBtn = screen.getByRole("button", {
      name: "通过 SSH 远程安装",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /我已核对上述 SSH 主机指纹/ }));
    expect(submitBtn.disabled).toBe(false);

    fireEvent.change(screen.getByLabelText("临时 SSH 密码"), {
      target: { value: secretPw },
    });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_ssh",
          deploy_ssh: expect.objectContaining({
            ssh_host: "192.168.1.88",
            ssh_username: "ubuntu",
            expected_host_key_fingerprint: fp,
            auth_method: "password",
            ssh_password: secretPw,
          }),
        }),
      );
    });

    for (let idx = 0; idx < window.sessionStorage.length; idx += 1) {
      const key = window.sessionStorage.key(idx);
      const val = key ? window.sessionStorage.getItem(key) : "";
      expect(val ?? "").not.toContain(secretPw);
    }
  });

  it("selects the freshest online node over offline or stale nodes and refreshes status on open", async () => {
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

    renderModal({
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

    const { unmount } = renderModal();
    fireEvent.click(screen.getByRole("button", { name: /端口、镜像与高级设置/ }));
    expect(screen.queryByRole("combobox", { name: "来源层级" })).toBeNull();
    expect(screen.queryByRole("button", { name: /解析 @sha256/ })).toBeNull();
    expect(screen.getByText("官方认证（目录制品校验）")).toBeTruthy();
    unmount();

    const customImage = `ghcr.io/custom-org/unverified-ocr@sha256:${"c".repeat(64)}`;
    renderModal({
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
    window.sessionStorage.setItem("yoao:plugin-deploy-active-job:v1:rapidocr", lockedJobId);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue({
      id: lockedJobId,
      action: "deploy_inference_container",
      status: "interrupted",
      phase: "activating",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      endpoint_host: "127.0.0.1",
      request_summary: {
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
    });

    renderModal();

    const retryBtn = await screen.findByRole("button", { name: /修改参数并重试/ });
    fireEvent.click(retryBtn);

    expect(await screen.findByText(/该中断任务存在待核查的宿主机容器状态/)).toBeTruthy();
    expect(window.sessionStorage.getItem("yoao:plugin-deploy-active-job:v1:rapidocr")).toBe(
      lockedJobId,
    );
  });

  it("blocks uv_venv deployment when allowed_build_roots is empty or path escapes controlled root, and restores uv_venv on retry", async () => {
    const emptyRootsStatus = uvStatus(uvNode({ host_os: null, host_arch: null }));
    const { unmount } = renderModal({
      deployerStatus: emptyRootsStatus,
      prefill: {
        catalogId: "rapidocr",
        displayName: "RapidOCR",
        sourceTier: "official",
      },
    });

    choose("插件包来源", "目标机受控目录");
    expect(screen.getByRole("alert").textContent).toContain("未初始化受控插件包根目录");
    const blockedBtn = screen.getByRole("button", {
      name: "一键安装独立 uv 环境",
    }) as HTMLButtonElement;
    expect(blockedBtn.disabled).toBe(true);
    unmount();

    const failedUvJobId = "88888888-8888-8888-8888-888888888888";
    window.sessionStorage.setItem("yoao:plugin-deploy-active-job:v1:rapidocr", failedUvJobId);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue({
      id: failedUvJobId,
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
        package_path: "/srv/yoao-packages/rapidocr",
        host_port: 18105,
        source_tier: "official",
      },
      events: [],
      logs: [],
      error: "lockfile missing",
      requires_inspection: false,
    });

    renderModal({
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
      },
    });

    const retryBtn = await screen.findByRole("button", { name: /修改参数并重试/ });
    fireEvent.click(retryBtn);

    const pkgInput = (await screen.findByLabelText(/官方插件包目录/)) as HTMLInputElement;
    expect(pkgInput.value).toBe("/srv/yoao-packages/rapidocr");

    fireEvent.change(pkgInput, { target: { value: "/tmp/untrusted/rapidocr" } });
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));
    expect((await screen.findByRole("alert")).textContent).toContain("受控包根目录");
    expect(adminPluginDeploymentsApi.submitJob).not.toHaveBeenCalled();
  });

  it("submits re-authenticated manage_inference_ssh with expected_revision, blocks on host key drift, and keeps secrets out of storage", async () => {
    const pinnedFp = `SHA256:${"C".repeat(43)}`;
    const driftedFp = `SHA256:${"D".repeat(43)}`;
    const instId = "99999999-9999-4999-8999-999999999999";
    const secretPw = "ReauthOnlyInMemory#88";

    vi.mocked(adminPluginDeploymentsApi.probeSshFingerprint).mockResolvedValueOnce({
      host: "192.168.10.50",
      port: 22,
      key_type: "ssh-ed25519",
      fingerprint: driftedFp,
    });

    const { unmount } = renderModal({
      prefill: null,
      sshManageTarget: {
        installationId: instId,
        displayName: "RapidOCR 远端容器",
        expectedRevision: 4,
        deployment: "local",
        sshHost: "192.168.10.50",
        sshPort: 22,
        sshUsername: "ubuntu",
        expectedHostKeyFingerprint: pinnedFp,
        authMethod: "password",
        runtimeMode: "container",
        hostPort: 8005,
        operation: "restart",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "重新探测当前主机指纹" }));
    expect((await screen.findByRole("alert")).textContent).toContain("指纹已变更");
    const driftedBtn = screen.getByRole("button", {
      name: "授权并执行远程动作",
    }) as HTMLButtonElement;
    expect(driftedBtn.disabled).toBe(true);
    unmount();

    const manageJob: PluginDeployJobOut = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      action: "manage_inference_ssh",
      status: "succeeded",
      phase: "complete",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "local",
      events: [],
      logs: [],
      result: {
        installation_id: instId,
        operation: "uninstall",
        status: "retired",
        ssh_disconnected: true,
      },
      requires_inspection: false,
    };
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(manageJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(manageJob);

    renderModal({
      prefill: null,
      sshManageTarget: {
        installationId: instId,
        displayName: "RapidOCR 远端容器",
        expectedRevision: 4,
        deployment: "local",
        sshHost: "192.168.10.50",
        sshPort: 22,
        sshUsername: "ubuntu",
        expectedHostKeyFingerprint: pinnedFp,
        authMethod: "password",
        runtimeMode: "container",
        hostPort: 8005,
        operation: "uninstall",
      },
    });

    fireEvent.change(screen.getByLabelText("临时 SSH 密码"), {
      target: { value: secretPw },
    });
    fireEvent.click(screen.getByRole("button", { name: "授权并卸载远端实例" }));

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "manage_inference_ssh",
          expected_deployment: "local",
          manage_ssh: expect.objectContaining({
            installation_id: instId,
            expected_revision: 4,
            ssh_host: "192.168.10.50",
            expected_host_key_fingerprint: pinnedFp,
            ssh_password: secretPw,
            operation: "uninstall",
          }),
        }),
      );
    });

    for (const storage of [window.sessionStorage, window.localStorage]) {
      for (let idx = 0; idx < storage.length; idx += 1) {
        const key = storage.key(idx);
        const val = key ? storage.getItem(key) : "";
        expect(val ?? "").not.toContain(secretPw);
      }
    }
  });

  it("links an installed uv service to weight selection without offering a premature trial", async () => {
    const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const installationId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    window.sessionStorage.setItem("yoao:plugin-deploy-active-job:v1:rapidocr", id);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue({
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
      result: { installation_id: installationId, trial_ready: false, needs_asset_approval: true },
    });
    const onOpenInstallationDetail = vi.fn();
    renderModal({ onOpenInstallationDetail });
    fireEvent.click(await screen.findByRole("button", { name: /前往实例详情选择模型权重/ }));
    expect(onOpenInstallationDetail).toHaveBeenCalledWith(installationId);
    expect(screen.queryByText(/网络探测未完全就绪/)).toBeNull();
  });

  it.each([true, false])(
    "warns about an unreachable return route but keeps weight selection available for on-demand installs (%s)",
    async (needsWeights) => {
      const returnWarnJobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      window.sessionStorage.setItem("yoao:plugin-deploy-active-job:v1:rapidocr", returnWarnJobId);
      vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue({
        id: returnWarnJobId,
        action: "deploy_inference_ssh",
        status: "succeeded",
        phase: "complete",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        deployment: "local",
        events: [],
        logs: [],
        request_summary: { runtime_mode: needsWeights ? "uv_venv" : "container" },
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
      });

      const onOpenDetailSpy = vi.fn();
      renderModal({ onOpenInstallationDetail: onOpenDetailSpy });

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

    renderModal({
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
    expect(screen.queryByLabelText(/官方插件包目录/)).toBeNull();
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

    renderModal({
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
    choose("插件包来源", "目标机受控目录");
    const pkgInput = screen.getByLabelText(/官方插件包目录/) as HTMLInputElement;
    expect(pkgInput).toBeTruthy();
    fireEvent.change(pkgInput, { target: { value: "/opt/yoao-plugins/rapidocr" } });
    const submitBtn = screen.getByRole("button", {
      name: "一键安装独立 uv 环境",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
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
    };
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(succeededJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(succeededJob);
    const enableSpy = vi
      .spyOn(mlBackendsApi, "setPoolEnablement")
      .mockRejectedValueOnce(new Error("project pool bind timeout"))
      .mockResolvedValueOnce({
        pool: {
          id: "pool-new-1",
          name: "RapidOCR",
          enabled: true,
          legacy_instance_id: "reg-new-1",
          member_count: 1,
          routing_generation: 1,
        },
        enabled: true,
        default_variants: null,
      });

    renderModal({ defaultProjectId: "proj-a" });

    expect(await screen.findByText("Road Det")).toBeInTheDocument();
    expect(screen.getByText("不支持 3D 点云")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "一键安装容器" }));

    const retryBtn = await screen.findByRole("button", { name: "仅重试项目启用" });
    expect(screen.getByRole("alert").textContent).toContain("Road Det");
    expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1);

    fireEvent.click(retryBtn);

    expect(await screen.findByText(/已为所选 1 个项目启用该推理服务/)).toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(2);
    expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledTimes(1);
  });
});
