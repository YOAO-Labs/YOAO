import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
} from "@/api/adminPluginDeployments";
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

  it("auto-selects uv_venv mode on a Docker-free node and submits deploy_inference_uv", async () => {
    const fakeJob: PluginDeployJobOut = {
      id: "33333333-3333-3333-3333-333333333333",
      action: "deploy_inference_uv",
      status: "queued",
      phase: "queued",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      deployment: "bare-uv",
      endpoint_host: "127.0.0.1",
      events: [],
      logs: [],
      requires_inspection: false,
    };
    vi.mocked(adminPluginDeploymentsApi.submitJob).mockResolvedValueOnce(fakeJob);
    vi.mocked(adminPluginDeploymentsApi.readJob).mockResolvedValue(fakeJob);

    renderModal({
      deployerStatus: {
        available: true,
        deployment: "bare-uv",
        runner_id: "runner-uv-1",
        endpoint_host: "127.0.0.1",
        allowed_image_hosts: ["ghcr.io"],
        docker_network: "yoao-plugins",
        allowed_ports: [18105],
        available_gpus: [],
        owned_installations: [],
        requires_inspection: false,
        jobs: [],
        nodes: [
          {
            deployment: "bare-uv",
            runner_id: "runner-uv-1",
            endpoint_host: "127.0.0.1",
            hostname: "bare-uv",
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
      prefill: {
        catalogId: "rapidocr",
        displayName: "RapidOCR",
        sourceTier: "official",
      },
    });

    expect(screen.getByText(/当前节点未检测到 Docker/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/官方插件包目录/), {
      target: { value: "/opt/yoao-plugins/rapidocr" },
    });
    fireEvent.click(screen.getByRole("button", { name: "一键安装独立 uv 环境" }));

    await waitFor(() => {
      expect(adminPluginDeploymentsApi.submitJob).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "deploy_inference_uv",
          expected_deployment: "bare-uv",
          deploy_uv: expect.objectContaining({
            package_path: "/opt/yoao-plugins/rapidocr",
            host_port: 18105,
            source_tier: "official",
          }),
        }),
      );
    });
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

    fireEvent.click(screen.getByRole("combobox", { name: "安装位置" }));
    fireEvent.click(screen.getByRole("option", { name: /远程主机（通过 SSH/ }));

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

  it("omits editable source tier selector and downgrades official prefill when image is modified", async () => {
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

    renderModal();

    fireEvent.click(screen.getByRole("button", { name: /端口、镜像与高级设置/ }));
    expect(screen.queryByRole("combobox", { name: "来源层级" })).toBeNull();
    expect(screen.getByText("官方认证（目录制品校验）")).toBeTruthy();

    const customImage = `ghcr.io/custom-org/unverified-ocr@sha256:${"c".repeat(64)}`;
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
    const emptyRootsStatus: PluginDeployerStatusOut = {
      available: true,
      deployment: "uv-uninit",
      runner_id: "runner-uv-empty",
      endpoint_host: "127.0.0.1",
      allowed_image_hosts: ["ghcr.io"],
      docker_network: "yoao-plugins",
      allowed_ports: [18105],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: false,
      jobs: [],
      nodes: [
        {
          deployment: "uv-uninit",
          runner_id: "runner-uv-empty",
          endpoint_host: "127.0.0.1",
          hostname: "uv-uninit",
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
          allowed_build_roots: [],
          catalog_images: [],
          requires_inspection: false,
          last_seen_at: new Date().toISOString(),
        },
      ],
    };

    const { unmount } = renderModal({
      deployerStatus: emptyRootsStatus,
      prefill: {
        catalogId: "rapidocr",
        displayName: "RapidOCR",
        sourceTier: "official",
      },
    });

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

  it("shows directional warning instead of claiming trial ready when remote_to_platform return probe fails", async () => {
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
      result: {
        installation_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        trial_ready: false,
        failed_direction: "remote_to_platform",
        reachability: {
          message: "远端到平台数据回程不可达（failed_direction=remote_to_platform）：不能直接试跑",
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
  });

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

    expect(screen.queryByText("当前目标机器暂不受此插件支持")).toBeNull();
    const pkgInput = screen.getByLabelText(/官方插件包目录/) as HTMLInputElement;
    expect(pkgInput).toBeTruthy();
    fireEvent.change(pkgInput, { target: { value: "/opt/yoao-plugins/rapidocr" } });
    const submitBtn = screen.getByRole("button", {
      name: "一键安装独立 uv 环境",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
  });
});
