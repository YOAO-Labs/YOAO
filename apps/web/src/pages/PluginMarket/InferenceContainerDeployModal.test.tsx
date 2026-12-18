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
});
