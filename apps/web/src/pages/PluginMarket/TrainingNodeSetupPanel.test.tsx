import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerNodeOut,
} from "@/api/adminPluginDeployments";
import {
  adminTrainingNodesApi,
  type TrainingDataChannelOut,
  type TrainingNodeOut,
  type TrainingNodeProvisionOut,
} from "@/api/adminTrainingNodes";
import { apiClient } from "@/api/client";
import { TrainingNodeSetupPanel } from "./TrainingNodeSetupPanel";

vi.mock("@/api/adminTrainingNodes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminTrainingNodes")>();
  return {
    ...actual,
    adminTrainingNodesApi: {
      ...actual.adminTrainingNodesApi,
      listNodes: vi.fn(),
      probeSshFingerprint: vi.fn(),
      provisionNode: vi.fn(),
      revokeNode: vi.fn(),
    },
  };
});

describe("TrainingNodeSetupPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("installs local supervisors and displays canonical resource IDs and distinct lifecycle states", async () => {
    const gpuUuid = "GPU-11111111-2222-3333-4444-555555555555";
    const localNode: TrainingNodeOut = {
      node_id: "local",
      host: "127.0.0.1",
      install_mode: "local",
      api_base_url: "http://127.0.0.1:8000",
      executor_api_url: "http://127.0.0.1:8000/api/v1/internal/training",
      preview_slot_id: "preview-cpu",
      lifecycle_state: "claimable",
      draining: false,
      revoked: false,
      created_at: "2026-12-18T10:00:00Z",
      updated_at: "2026-12-18T10:00:00Z",
      slots: [
        {
          slot_id: gpuUuid.toLowerCase(),
          purpose: "training",
          resource_id: `local/${gpuUuid}`,
          device_kind: "gpu",
          physical_gpu_uuid: gpuUuid,
          state_dir: `/var/lib/yoao-training-executor/local/${gpuUuid}`,
          token_id: "tok-gpu",
          installed: true,
          online: true,
          claimable: true,
          lifecycle_state: "claimable",
          revoked: false,
          created_at: "2026-12-18T10:00:00Z",
        },
        {
          slot_id: "preview-cpu",
          purpose: "preview",
          resource_id: "local/augmentation-preview/cpu-0",
          device_kind: "cpu",
          state_dir: "/var/lib/yoao-training-executor/local/augmentation-preview-cpu-0",
          token_id: "tok-prev",
          installed: true,
          online: true,
          claimable: true,
          lifecycle_state: "claimable",
          revoked: false,
          created_at: "2026-12-18T10:00:00Z",
        },
      ],
    };

    const provisioned: TrainingNodeProvisionOut = {
      node: {
        ...localNode,
        lifecycle_state: "installed",
      },
      reused_existing: false,
      newly_issued_slots: 2,
      configured_units: [
        `yoao-training-executor@local-${gpuUuid.toLowerCase()}.service`,
        "yoao-training-executor@local-preview-cpu.service",
      ],
      skipped_existing: [],
      manual_setup_command: "systemctl --user list-units 'yoao-training-executor@local-*.service'",
      contains_lease_signing_key: false,
    };

    vi.mocked(adminTrainingNodesApi.listNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([localNode]);
    vi.mocked(adminTrainingNodesApi.provisionNode).mockResolvedValueOnce(provisioned);

    render(<TrainingNodeSetupPanel selectedDeployerNode={null} />);

    await waitFor(() => {
      expect(screen.getByText("首次使用需配置节点")).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("训练节点标识"), {
      target: { value: "local" },
    });
    fireEvent.change(screen.getByLabelText("目标主机地址"), {
      target: { value: "127.0.0.1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "配置 / 复用训练节点" }));

    await waitFor(() => {
      expect(adminTrainingNodesApi.provisionNode).toHaveBeenCalledWith(
        expect.objectContaining({
          node_id: "local",
          host: "127.0.0.1",
          install_mode: "local",
        }),
      );
    });

    expect(await screen.findByText(`local/${gpuUuid}`)).toBeTruthy();
    expect(screen.getByText("local/augmentation-preview/cpu-0")).toBeTruthy();
    expect(screen.getByText("可领取")).toBeTruthy();
    expect(screen.getByText("唯一 CPU 预览")).toBeTruthy();
  });

  it("submits single-use SSH credentials and clears password from form state immediately", async () => {
    const sshNode: TrainingNodeOut = {
      node_id: "ssh-gpu-1",
      host: "192.168.1.88",
      install_mode: "ssh",
      api_base_url: "http://192.168.1.10:8000",
      preview_slot_id: "preview-cpu",
      lifecycle_state: "installed",
      revoked: false,
      created_at: "2026-12-18T10:00:00Z",
      updated_at: "2026-12-18T10:00:00Z",
      slots: [
        {
          slot_id: "cpu-0",
          purpose: "training",
          resource_id: "ssh-gpu-1/cpu-0",
          device_kind: "cpu",
          state_dir: "/var/lib/yoao-training-executor/ssh-gpu-1/cpu-0",
          token_id: "tok-1",
          installed: true,
          lifecycle_state: "installed",
          revoked: false,
          created_at: "2026-12-18T10:00:00Z",
        },
        {
          slot_id: "preview-cpu",
          purpose: "preview",
          resource_id: "ssh-gpu-1/augmentation-preview/cpu-0",
          device_kind: "cpu",
          state_dir: "/var/lib/yoao-training-executor/ssh-gpu-1/augmentation-preview-cpu-0",
          token_id: "tok-2",
          installed: true,
          lifecycle_state: "installed",
          revoked: false,
          created_at: "2026-12-18T10:00:00Z",
        },
      ],
    };

    vi.mocked(adminTrainingNodesApi.listNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sshNode]);
    vi.mocked(adminTrainingNodesApi.probeSshFingerprint).mockResolvedValueOnce({
      host: "192.168.1.88",
      port: 22,
      key_type: "ssh-ed25519",
      fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    vi.mocked(adminTrainingNodesApi.provisionNode).mockResolvedValueOnce({
      node: sshNode,
      reused_existing: false,
      newly_issued_slots: 2,
      configured_units: [
        "yoao-training-executor@ssh-gpu-1-cpu-0.service",
        "yoao-training-executor@ssh-gpu-1-preview-cpu.service",
      ],
      skipped_existing: [],
      manual_setup_command: "",
      contains_lease_signing_key: false,
    });

    render(<TrainingNodeSetupPanel selectedDeployerNode={null} />);
    await screen.findByText("首次使用需配置节点");

    fireEvent.change(screen.getByLabelText("训练节点标识"), {
      target: { value: "ssh-gpu-1" },
    });
    fireEvent.change(screen.getByLabelText("目标主机地址"), {
      target: { value: "192.168.1.88" },
    });

    fireEvent.click(screen.getByRole("combobox", { name: "配置方式" }));
    fireEvent.click(await screen.findByText("SSH 安装"));

    fireEvent.change(screen.getByLabelText("SSH 用户名"), {
      target: { value: "ubuntu" },
    });
    fireEvent.click(screen.getByRole("button", { name: "获取指纹" }));
    await waitFor(() => {
      expect((screen.getByLabelText("目标主机 SSH 指纹") as HTMLInputElement).value).toBe(
        "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      );
    });

    const passInput = screen.getByLabelText("一次性 SSH 密码") as HTMLInputElement;
    fireEvent.change(passInput, { target: { value: "ephemeral-secret-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "配置 / 复用训练节点" }));

    await waitFor(() => {
      expect(adminTrainingNodesApi.provisionNode).toHaveBeenCalledWith(
        expect.objectContaining({
          node_id: "ssh-gpu-1",
          install_mode: "ssh",
          ssh: expect.objectContaining({
            username: "ubuntu",
            expected_host_key_fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            auth_method: "password",
            password: "ephemeral-secret-pass",
          }),
        }),
      );
    });
    expect(passInput.value).toBe("");
    expect(await screen.findByText("已安装")).toBeTruthy();
  });

  it("renders manual one-time 0600 setup command with registered and draining badges", async () => {
    const manualNode: TrainingNodeOut = {
      node_id: "manual-1",
      host: "10.0.0.9",
      install_mode: "manual",
      api_base_url: "http://10.0.0.1:8000",
      preview_slot_id: "preview-cpu",
      lifecycle_state: "registered",
      draining: true,
      revoked: false,
      created_at: "2026-12-18T10:00:00Z",
      updated_at: "2026-12-18T10:00:00Z",
      slots: [
        {
          slot_id: "cpu-0",
          purpose: "training",
          resource_id: "manual-1/cpu-0",
          device_kind: "cpu",
          state_dir: "/var/lib/yoao-training-executor/manual-1/cpu-0",
          token_id: "tok-m1",
          lifecycle_state: "registered",
          draining: true,
          revoked: false,
          created_at: "2026-12-18T10:00:00Z",
        },
        {
          slot_id: "preview-cpu",
          purpose: "preview",
          resource_id: "manual-1/augmentation-preview/cpu-0",
          device_kind: "cpu",
          state_dir: "/var/lib/yoao-training-executor/manual-1/augmentation-preview-cpu-0",
          token_id: "tok-m2",
          lifecycle_state: "registered",
          draining: true,
          revoked: false,
          created_at: "2026-12-18T10:00:00Z",
        },
      ],
    };

    const cmd =
      "sudo install -m 0600 /dev/stdin /etc/yoao/training-slots/manual-1-cpu-0.token <<'YOAO_TOKEN_EOF'";

    vi.mocked(adminTrainingNodesApi.listNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([manualNode]);
    vi.mocked(adminTrainingNodesApi.provisionNode).mockResolvedValueOnce({
      node: manualNode,
      reused_existing: false,
      newly_issued_slots: 2,
      manual_setup_command: cmd,
      contains_lease_signing_key: false,
    });

    render(<TrainingNodeSetupPanel selectedDeployerNode={null} />);
    await screen.findByText("首次使用需配置节点");

    fireEvent.change(screen.getByLabelText("训练节点标识"), {
      target: { value: "manual-1" },
    });
    fireEvent.change(screen.getByLabelText("目标主机地址"), {
      target: { value: "10.0.0.9" },
    });
    fireEvent.click(screen.getByRole("combobox", { name: "配置方式" }));
    fireEvent.click(await screen.findByText("手动命令"));
    fireEvent.click(screen.getByRole("button", { name: "配置 / 复用训练节点" }));

    expect(await screen.findByText(/install -m 0600 \/dev\/stdin/)).toBeTruthy();
    expect(screen.getByText("已登记")).toBeTruthy();
    expect(screen.getByText("排空中")).toBeTruthy();
  });

  it("displays online slot execution modes and discovered local trainer packages without local-plugins.json prose", async () => {
    const localNode: TrainingNodeOut = {
      node_id: "local-dev",
      host: "127.0.0.1",
      install_mode: "local",
      api_base_url: "http://127.0.0.1:8000",
      preview_slot_id: "preview-cpu",
      lifecycle_state: "claimable",
      revoked: false,
      created_at: "2026-12-18T10:00:00Z",
      updated_at: "2026-12-18T10:00:00Z",
      slots: [
        {
          slot_id: "cpu-0",
          purpose: "training",
          resource_id: "local-dev/cpu-0",
          device_kind: "cpu",
          state_dir: "/var/lib/yoao-training-executor/local-dev/cpu-0",
          token_id: "tok-cpu",
          installed: true,
          online: true,
          claimable: true,
          lifecycle_state: "claimable",
          execution_modes: ["local_process", "container"],
          discovered_local_plugins: [
            {
              plugin_id: "yoao.trainer.libreyolo",
              version: "1.2.0",
              package_dir: "/opt/trainers/libreyolo",
              package_digest: "deadbeefcafe" + "1".repeat(52),
              manifest_sha256: "2".repeat(64),
              entrypoint_sha256: "3".repeat(64),
              entrypoint: ["python3", "-m", "libreyolo_trainer"],
            },
          ],
          revoked: false,
          created_at: "2026-12-18T10:00:00Z",
        },
      ],
    };

    vi.mocked(adminTrainingNodesApi.listNodes).mockResolvedValueOnce([localNode]);

    render(<TrainingNodeSetupPanel selectedDeployerNode={null} />);

    await screen.findByText("可领取 1 / 1 个节点");
    fireEvent.click(screen.getByRole("button", { name: "配置或复用训练节点" }));

    expect(await screen.findByText("本机进程")).toBeInTheDocument();
    expect(screen.getByText("容器")).toBeInTheDocument();
    expect(screen.getByText("已发现 1 个本机包")).toBeInTheDocument();
    expect(screen.getByText("yoao.trainer.libreyolo")).toBeInTheDocument();
    expect(screen.getByText("v1.2.0")).toBeInTheDocument();
    expect(screen.getByText("deadbeefcafe")).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toContain("local-plugins.json");
  });
});

describe("Training node data channel", () => {
  const node: TrainingNodeOut = {
    node_id: "gpu-node",
    host: "10.0.0.9",
    install_mode: "ssh",
    ssh_target: { username: "trainer", port: 22, host_key_fingerprint: "SHA256:registered" },
    api_base_url: "http://10.0.0.1:8000",
    preview_slot_id: "preview-cpu",
    revoked: false,
    created_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:00:00Z",
    slots: [],
  };
  const runner: PluginDeployerNodeOut & { supports_data_channels: boolean } = {
    deployment: "first",
    runner_id: "runner-1",
    transport: "http",
    online: true,
    available: false,
    supports_data_channels: true,
    allowed_image_hosts: [],
    docker_network: "",
    allowed_ports: [],
    available_gpus: [],
    owned_installations: [],
    requires_inspection: false,
    last_seen_at: "2026-12-18T10:00:00Z",
  };
  const registered: TrainingDataChannelOut = {
    node_id: node.node_id,
    channel_epoch: 4,
    state: "authorized",
    remote_bind_port: 19555,
    expires_at: "2026-12-18T11:00:00Z",
    disconnect_reason: null,
  };
  const path = "/admin/training/nodes/gpu-node/data-channel";

  async function openChannelSetup(nodes: (typeof runner)[]) {
    vi.mocked(adminTrainingNodesApi.listNodes).mockResolvedValueOnce([node]);
    vi.spyOn(adminPluginDeploymentsApi, "getStatus").mockResolvedValue({
      available: false,
      allowed_image_hosts: [],
      allowed_ports: [],
      available_gpus: [],
      owned_installations: [],
      requires_inspection: false,
      jobs: [],
      nodes,
    });
    const get = vi.spyOn(apiClient, "silentGet").mockResolvedValueOnce({
      node_id: node.node_id,
      mode: "blocked",
      detail: "训练回程不可达",
      channel: null,
    });
    const post = vi.spyOn(apiClient, "silentPost");
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TrainingNodeSetupPanel selectedDeployerNode={null} />
      </QueryClientProvider>,
    );
    await screen.findByText("已配置 1 个节点");
    fireEvent.click(screen.getByRole("button", { name: "配置或复用训练节点" }));
    expect(await screen.findByText("训练回程不可达")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "配置训练数据通道" }));
    return { get, post };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("selects an eligible Runner, waits for verified return paths and disconnects the registered node", async () => {
    const { get, post } = await openChannelSetup([
      runner,
      { ...runner, deployment: "second", runner_id: "runner-2" },
      { ...runner, deployment: "offline", online: false },
      { ...runner, deployment: "inspect", requires_inspection: true },
      { ...runner, deployment: "unsupported", supports_data_channels: false },
    ]);
    expect(get).toHaveBeenCalledWith(
      path,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const selector = await screen.findByRole("combobox", { name: "通道 Runner" });
    expect(screen.queryByLabelText("通道 SSH 密码")).not.toBeInTheDocument();
    fireEvent.click(selector);
    fireEvent.click(await screen.findByText("first"));
    fireEvent.change(screen.getByLabelText("通道 SSH 密码"), { target: { value: "old" } });
    fireEvent.click(selector);
    const second = await screen.findByText("second");
    expect(screen.queryByText("offline")).not.toBeInTheDocument();
    expect(screen.queryByText("inspect")).not.toBeInTheDocument();
    expect(screen.queryByText("unsupported")).not.toBeInTheDocument();
    fireEvent.click(second);
    const password = screen.getByLabelText("通道 SSH 密码");
    expect(password).toHaveValue("");
    fireEvent.change(password, { target: { value: "one-time" } });
    fireEvent.change(screen.getByLabelText("受限转发端口"), { target: { value: "19555" } });
    post.mockResolvedValueOnce(registered);
    fireEvent.click(screen.getByRole("button", { name: "授权受限数据通道" }));
    expect(password).toHaveValue("");
    expect(post).toHaveBeenCalledWith(`${path}/authorize`, {
      deployment: "second",
      remote_bind_port: 19555,
      ttl_seconds: 3600,
      auth_method: "password",
      ssh_password: "one-time",
    });
    expect(await screen.findByText(/已授权，等待/)).toBeInTheDocument();
    expect(screen.queryByText("训练通道已连接")).not.toBeInTheDocument();
    get.mockResolvedValueOnce({
      node_id: node.node_id,
      mode: "ssh_data_channel",
      detail: "数据与控制回程验证通过",
      channel: { ...registered, state: "connected" },
    });
    fireEvent.click(screen.getByRole("button", { name: "刷新通道状态" }));
    expect(await screen.findByText("训练通道已连接")).toBeInTheDocument();
    expect(screen.getByText("数据与控制回程验证通过")).toBeInTheDocument();
    post.mockResolvedValueOnce({
      ...registered,
      state: "disconnected",
      disconnect_reason: "操作员断开",
    });
    fireEvent.click(screen.getByRole("button", { name: "断开训练数据通道" }));
    expect(post).toHaveBeenCalledWith(`${path}/disconnect`, {});
    expect(await screen.findByText("训练通道已断开")).toBeInTheDocument();
    expect(screen.getByText(/断开原因：操作员断开/)).toBeInTheDocument();
    expect(screen.queryByText("数据与控制回程验证通过")).not.toBeInTheDocument();
  });

  it("uses a sole Runner without a picker and clears credentials if the queue rejects the request", async () => {
    const { post } = await openChannelSetup([runner]);
    const password = await screen.findByLabelText("通道 SSH 密码");
    expect(screen.queryByRole("combobox", { name: "通道 Runner" })).not.toBeInTheDocument();
    fireEvent.change(password, { target: { value: "discard-on-failure" } });
    post.mockRejectedValueOnce(new Error("无法提交训练通道作业"));
    const authorize = screen.getByRole("button", { name: "授权受限数据通道" });
    fireEvent.click(authorize);
    expect(post).toHaveBeenCalledWith(
      `${path}/authorize`,
      expect.objectContaining({ deployment: "first" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("无法提交训练通道作业");
    expect(password).toHaveValue("");
    expect(authorize).toBeDisabled();
  });

  it("does not collect credentials until an eligible Runner is available", async () => {
    const { post } = await openChannelSetup([{ ...runner, supports_data_channels: false }]);
    expect(await screen.findByText(/没有可用的通道 Runner/)).toBeInTheDocument();
    expect(screen.queryByLabelText("通道 SSH 密码")).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });
});
