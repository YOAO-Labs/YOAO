import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adminRemoteNodesApi, type RemoteComputeNodeOut } from "@/api/adminRemoteNodes";
import {
  adminTrainingNodesApi,
  type TrainingNodeOut,
  type TrainingNodeProvisionOut,
} from "@/api/adminTrainingNodes";
import { TrainingNodeSetupPanel } from "./TrainingNodeSetupPanel";

vi.mock("@/api/adminTrainingNodes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminTrainingNodes")>();
  return {
    ...actual,
    adminTrainingNodesApi: {
      ...actual.adminTrainingNodesApi,
      listNodes: vi.fn(),
      provisionNode: vi.fn(),
      revokeNode: vi.fn(),
    },
  };
});

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TrainingNodeSetupPanel selectedDeployerNode={null} />
    </QueryClientProvider>,
  );
}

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

    renderPanel();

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

  it("binds SSH training node provisioning to a paired remote_node_id without SSH password inputs", async () => {
    const pairedRemoteNode: RemoteComputeNodeOut = {
      id: "44444444-5555-4666-8777-888888888888",
      name: "训练主机",
      ssh_host: "192.168.1.88",
      ssh_port: 22,
      ssh_username: "ubuntu",
      host_key_fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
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
    };

    const sshNode: TrainingNodeOut = {
      node_id: "ssh-gpu-1",
      host: "192.168.1.88",
      install_mode: "ssh",
      api_base_url: "http://192.168.1.10:8000",
      preview_slot_id: "preview-cpu",
      lifecycle_state: "installed",
      ssh_target: {
        port: 22,
        username: "ubuntu",
        host_key_fingerprint: pairedRemoteNode.host_key_fingerprint,
        remote_node_id: pairedRemoteNode.id,
      },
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

    const remoteNodes = vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({
      items: [pairedRemoteNode],
    });
    vi.mocked(adminTrainingNodesApi.listNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sshNode]);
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

    renderPanel();
    await screen.findByText("首次使用需配置节点");

    fireEvent.click(screen.getByRole("combobox", { name: "配置方式" }));
    fireEvent.click(await screen.findByText("SSH 安装"));

    expect(await screen.findByText("训练主机")).toBeInTheDocument();
    expect(screen.getByLabelText<HTMLInputElement>("训练节点标识").value).toMatch(
      /^[a-z0-9][a-z0-9_-]{0,63}$/,
    );
    fireEvent.change(screen.getByLabelText("训练节点标识"), {
      target: { value: "ssh-gpu-1" },
    });
    expect(screen.queryByLabelText("一次性 SSH 密码")).toBeNull();
    expect(screen.queryByLabelText("一次性引导密码")).toBeNull();

    const other = { ...pairedRemoteNode, id: "other", name: "other", ssh_host: "192.168.1.89" };
    remoteNodes.mockResolvedValue({ items: [other] });
    fireEvent.focus(window);
    expect(await screen.findByText(/原选 SSH 节点/)).toBeInTheDocument();
    expect(screen.getByLabelText("目标主机地址")).toHaveValue("");
    expect(screen.getByRole("button", { name: "配置 / 复用训练节点" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "收起节点配置" }));
    fireEvent.click(screen.getByRole("button", { name: "配置或复用训练节点" }));
    expect(await screen.findByText(/原选 SSH 节点/)).toBeInTheDocument();
    expect(adminTrainingNodesApi.provisionNode).not.toHaveBeenCalled();

    remoteNodes.mockResolvedValue({ items: [other, pairedRemoteNode] });
    fireEvent.focus(window);
    await screen.findByText("训练主机");
    expect(screen.getByLabelText("目标主机地址")).toHaveValue("192.168.1.88");

    fireEvent.click(screen.getByRole("button", { name: "配置 / 复用训练节点" }));

    await waitFor(() => {
      expect(adminTrainingNodesApi.provisionNode).toHaveBeenCalledWith(
        expect.objectContaining({
          node_id: "ssh-gpu-1",
          host: "192.168.1.88",
          install_mode: "ssh",
          remote_node_id: pairedRemoteNode.id,
        }),
      );
    });
    expect(await screen.findByText("已安装")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "配置训练数据通道" })).toBeNull();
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

    renderPanel();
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

    renderPanel();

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
