import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adminTrainingNodesApi, type TrainingNodeProvisionOut } from "@/api/adminTrainingNodes";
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

describe("TrainingNodeSetupPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("provisions a training node with one-time setup command and zero lease signing keys", async () => {
    const provisioned: TrainingNodeProvisionOut = {
      node: {
        node_id: "local",
        host: "127.0.0.1",
        install_mode: "local",
        api_base_url: "http://127.0.0.1:8000",
        preview_slot_id: "preview-cpu",
        revoked: false,
        created_at: "2026-12-18T10:00:00Z",
        updated_at: "2026-12-18T10:00:00Z",
        slots: [
          {
            slot_id: "cpu-0",
            purpose: "training",
            resource_id: "local:cpu:0",
            device_kind: "cpu",
            state_dir: "/var/lib/yoao-training-executor/local/cpu-0",
            token_id: "tok-1",
            revoked: false,
            created_at: "2026-12-18T10:00:00Z",
          },
          {
            slot_id: "preview-cpu",
            purpose: "preview",
            resource_id: "local:preview:cpu",
            device_kind: "cpu",
            state_dir: "/var/lib/yoao-training-executor/local/preview-cpu",
            token_id: "tok-2",
            revoked: false,
            created_at: "2026-12-18T10:00:00Z",
          },
        ],
      },
      reused_existing: false,
      newly_issued_slots: 2,
      manual_setup_command:
        "sudo systemctl enable --now yoao-training-executor@local-cpu-0.service",
      contains_lease_signing_key: false,
    };

    vi.mocked(adminTrainingNodesApi.listNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([provisioned.node]);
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
    expect(screen.getByText(/yoao-training-executor@local-cpu-0\.service/)).toBeTruthy();
    expect(screen.getByText("唯一 CPU 预览")).toBeTruthy();
  });
});
