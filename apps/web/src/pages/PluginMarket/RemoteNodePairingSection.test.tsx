import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminRemoteNodesApi,
  type RemoteComputeNodeOut,
  type UnpairRemoteComputeNodeOut,
} from "@/api/adminRemoteNodes";
import { RemoteNodePairingSection } from "./RemoteNodePairingSection";

function buildNode(overrides: Partial<RemoteComputeNodeOut> = {}): RemoteComputeNodeOut {
  return {
    id: "11111111-2222-4333-8444-555555555555",
    name: "gpu-worker-01",
    ssh_host: "10.0.4.11",
    ssh_port: 22,
    ssh_username: "ubuntu",
    host_key_fingerprint: `SHA256:${"A".repeat(43)}`,
    host_key_type: "ssh-ed25519",
    ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest",
    ssh_key_fingerprint: "SHA256:keyfp01",
    ssh_key_comment: "yoao-paired-1",
    key_generation: 1,
    status: "paired",
    remote_cleanup_status: "none",
    created_at: "2026-12-22T00:00:00Z",
    updated_at: "2026-12-22T00:00:00Z",
    has_private_key: true,
    ...overrides,
  };
}

function renderSection(
  props: {
    selectedNodeId?: string | null;
    onSelectNode?: (node: RemoteComputeNodeOut | null) => void;
  } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSelectNode = props.onSelectNode ?? vi.fn();
  const view = render(
    <QueryClientProvider client={client}>
      <RemoteNodePairingSection
        selectedNodeId={props.selectedNodeId ?? null}
        onSelectNode={onSelectNode}
      />
    </QueryClientProvider>,
  );
  return { ...view, onSelectNode };
}

describe("RemoteNodePairingSection", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("lists paired nodes, keeps wizard collapsed by default, and selects existing node with zero SSH inputs", async () => {
    const pairedA = buildNode({ id: "node-a", name: "gpu-a", ssh_host: "10.0.4.11" });
    const pairedB = buildNode({ id: "node-b", name: "gpu-b", ssh_host: "10.0.4.12" });
    const mismatched = buildNode({
      id: "node-m",
      name: "gpu-drift",
      ssh_host: "10.0.4.13",
      status: "fingerprint_mismatch",
      last_observed_fingerprint: `SHA256:${"B".repeat(43)}`,
    });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({
      items: [pairedA, pairedB, mismatched],
    });

    const onSelectNode = vi.fn();
    renderSection({ selectedNodeId: "node-a", onSelectNode });

    expect(await screen.findByText("gpu-a")).toBeInTheDocument();
    expect(screen.getByText("gpu-b")).toBeInTheDocument();
    expect(screen.getByText("指纹变化，已暂停")).toBeInTheDocument();
    expect(screen.queryByText("一次性配对新远端节点")).toBeNull();
    expect(screen.queryByLabelText("一次性引导密码")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "选用" }));
    expect(onSelectNode).toHaveBeenCalledWith(pairedB);
  });

  it("auto-expands wizard when no paired node exists, pairs via fingerprint + one-time password, and clears password", async () => {
    const fp = `SHA256:${"C".repeat(43)}`;
    const paired = buildNode({
      id: "node-new",
      name: "worker-new",
      ssh_host: "192.168.1.90",
      ssh_username: "ops",
      host_key_fingerprint: fp,
    });
    vi.spyOn(adminRemoteNodesApi, "listNodes")
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValue({ items: [paired] });
    const probeSpy = vi.spyOn(adminRemoteNodesApi, "probeFingerprint").mockResolvedValueOnce({
      host: "192.168.1.90",
      port: 22,
      key_type: "ssh-ed25519",
      fingerprint: fp,
    });
    const pairSpy = vi.spyOn(adminRemoteNodesApi, "pairNode").mockResolvedValueOnce({
      node: paired,
      pairing_command: null,
    });

    const { onSelectNode } = renderSection();

    expect(await screen.findByText("一次性配对新远端节点")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("节点别名（可选）"), {
      target: { value: "worker-new" },
    });
    fireEvent.change(screen.getByLabelText("远端主机地址"), {
      target: { value: "192.168.1.90" },
    });
    fireEvent.change(screen.getByLabelText("SSH 用户名"), {
      target: { value: "ops" },
    });

    fireEvent.click(screen.getByRole("button", { name: "探测主机指纹" }));
    await waitFor(() =>
      expect(probeSpy).toHaveBeenCalledWith({ ssh_host: "192.168.1.90", ssh_port: 22 }),
    );
    expect(await screen.findByText(fp)).toBeInTheDocument();

    const submitBtn = screen.getByRole("button", { name: "完成一次性配对" });
    expect(submitBtn).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: /我已核对上述 SSH 主机指纹/ }));
    fireEvent.change(screen.getByLabelText("一次性引导密码"), {
      target: { value: "OneTimeBootstrapPw!" },
    });
    expect(submitBtn).toBeEnabled();

    fireEvent.click(submitBtn);
    await waitFor(() =>
      expect(pairSpy).toHaveBeenCalledWith({
        name: "worker-new",
        ssh_host: "192.168.1.90",
        ssh_port: 22,
        ssh_username: "ops",
        expected_host_key_fingerprint: fp,
        host_key_type: "ssh-ed25519",
        bootstrap_auth_method: "password",
        bootstrap_password: "OneTimeBootstrapPw!",
      }),
    );
    expect(onSelectNode).toHaveBeenCalledWith(paired);
  });

  it("supports manual one-line pairing command + confirmPair without submitting passwords or private keys", async () => {
    const fp = `SHA256:${"D".repeat(43)}`;
    const pendingNode = buildNode({
      id: "node-manual",
      name: "manual-host",
      ssh_host: "10.1.2.3",
      ssh_username: "admin",
      host_key_fingerprint: fp,
      status: "pending_pair",
    });
    const confirmedNode: RemoteComputeNodeOut = { ...pendingNode, status: "paired" };
    vi.spyOn(adminRemoteNodesApi, "listNodes")
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ items: [pendingNode] })
      .mockResolvedValue({ items: [confirmedNode] });
    vi.spyOn(adminRemoteNodesApi, "probeFingerprint").mockResolvedValueOnce({
      host: "10.1.2.3",
      port: 22,
      key_type: "ssh-ed25519",
      fingerprint: fp,
    });
    const pairSpy = vi.spyOn(adminRemoteNodesApi, "pairNode").mockResolvedValueOnce({
      node: pendingNode,
      pairing_command: "mkdir -p ~/.ssh && echo 'ssh-ed25519 AAA' >> ~/.ssh/authorized_keys",
    });
    const confirmSpy = vi
      .spyOn(adminRemoteNodesApi, "confirmPair")
      .mockResolvedValueOnce(confirmedNode);

    const { onSelectNode } = renderSection();

    await screen.findByText("一次性配对新远端节点");
    fireEvent.change(screen.getByLabelText("远端主机地址"), { target: { value: "10.1.2.3" } });
    fireEvent.change(screen.getByLabelText("SSH 用户名"), { target: { value: "admin" } });
    fireEvent.click(screen.getByRole("button", { name: "探测主机指纹" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /我已核对上述 SSH 主机指纹/ }));

    fireEvent.click(screen.getByRole("combobox", { name: "一次性引导方式" }));
    fireEvent.click(await screen.findByText("单行配对命令（免提交凭据）"));
    expect(screen.queryByLabelText("一次性引导密码")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "生成单行配对命令" }));
    await waitFor(() =>
      expect(pairSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          bootstrap_auth_method: "manual_command",
        }),
      ),
    );
    expect(await screen.findByText(/authorized_keys/)).toBeInTheDocument();
    expect(screen.getByText("待确认配对")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "确认配对" }));
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledWith("node-manual"));
    expect(onSelectNode).toHaveBeenCalledWith(confirmedNode);
  });

  it("distinguishes local revocation vs remote cleanup pending on unpair and confirms cleanup with markCleaned", async () => {
    const paired = buildNode({ id: "node-u", name: "gpu-unpair" });
    const cleanupPending = buildNode({
      id: "node-u",
      name: "gpu-unpair",
      status: "cleanup_pending",
      remote_cleanup_status: "failed",
      remote_cleanup_error: "远端不可达，未能自动移除公钥",
    });
    const receipt: UnpairRemoteComputeNodeOut = {
      node: cleanupPending,
      cleanup_command: "sed -i '/yoao-paired-1/d' ~/.ssh/authorized_keys",
      disconnected_inference_channels: ["reg-1"],
      disconnected_training_nodes: ["train-1"],
    };

    vi.spyOn(adminRemoteNodesApi, "listNodes")
      .mockResolvedValueOnce({ items: [paired] })
      .mockResolvedValueOnce({ items: [cleanupPending] })
      .mockResolvedValue({ items: [] });
    const unpairSpy = vi.spyOn(adminRemoteNodesApi, "unpairNode").mockResolvedValueOnce(receipt);
    const markCleanedSpy = vi.spyOn(adminRemoteNodesApi, "markCleaned").mockResolvedValueOnce({
      ...cleanupPending,
      status: "unpaired",
      remote_cleanup_status: "verified",
    });

    renderSection({ selectedNodeId: "node-u" });

    expect(await screen.findByText("gpu-unpair")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "解绑" }));

    await waitFor(() => expect(unpairSpy).toHaveBeenCalledWith("node-u"));
    expect(await screen.findByText("远端待清理")).toBeInTheDocument();
    expect(screen.getByText("本地凭据已立即撤销")).toBeInTheDocument();
    expect(screen.getByText(/sed -i '\/yoao-paired-1\/d'/)).toBeInTheDocument();
    expect(screen.getByText(/已同时断开 1 个推理通道、1 个训练节点/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "已清理确认" }));
    await waitFor(() => expect(markCleanedSpy).toHaveBeenCalledWith("node-u"));
  });
});
