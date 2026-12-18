import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
});
