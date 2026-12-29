import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminRemoteNodesApi,
  type PairRemoteComputeNodeOut,
  type RemoteComputeNodeOut,
  type RemoteNodeFingerprintProbeOut,
} from "@/api/adminRemoteNodes";
import { ApiError } from "@/api/client";

import { RemoteNodesPage } from "./RemoteNodesPage";

function renderPage(initialEntry = "/remote-nodes") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/remote-nodes" element={<RemoteNodesPage />} />
          <Route path="/plugins/deployers" element={<div>DEPLOYERS</div>} />
          <Route path="/admin/health" element={<div>HEALTH</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function makeNode(overrides: Partial<RemoteComputeNodeOut> = {}): RemoteComputeNodeOut {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "GPU Box 1",
    ssh_host: "10.20.30.40",
    ssh_port: 22,
    ssh_username: "yoao",
    host_key_fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    host_key_type: "ssh-ed25519",
    last_observed_fingerprint: null,
    ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample",
    ssh_key_fingerprint: "SHA256:keyfp",
    ssh_key_comment: "yoao-node:11111111:g1",
    key_generation: 1,
    status: "paired",
    remote_cleanup_status: "none",
    remote_cleanup_error: null,
    remote_cleanup_verified_at: null,
    paired_at: "2026-12-29T10:00:00Z",
    revoked_at: null,
    last_verified_at: "2026-12-29T11:00:00Z",
    created_at: "2026-12-29T10:00:00Z",
    updated_at: "2026-12-29T11:00:00Z",
    has_private_key: true,
    ...overrides,
  };
}

describe("RemoteNodesPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("recovers pending_pair command on detail refresh without re-pairing and confirms login", async () => {
    const pendingNode = makeNode({
      id: "22222222-2222-4222-8222-222222222222",
      name: "Manual Box",
      status: "pending_pair",
      paired_at: null,
    });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [pendingNode] });
    vi.spyOn(adminRemoteNodesApi, "getNode").mockResolvedValue({
      ...pendingNode,
      pairing_command: "python3 -I -c 'print(\"YOAO_NODE_KEY_INSTALLED\")'",
    });
    const confirmSpy = vi
      .spyOn(adminRemoteNodesApi, "confirmPair")
      .mockResolvedValue({ ...pendingNode, status: "paired" });
    const rePairSpy = vi.spyOn(adminRemoteNodesApi, "rePairNode");

    const user = userEvent.setup();
    renderPage("/remote-nodes?node=22222222-2222-4222-8222-222222222222");

    expect(await screen.findByText(/YOAO_NODE_KEY_INSTALLED/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "已执行，验证连接" }));
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith("22222222-2222-4222-8222-222222222222");
    });
    expect(rePairSpy).not.toHaveBeenCalled();
  });

  it("recovers cleanup command after refresh and marks cleaned only on explicit action", async () => {
    const cleanupNode = makeNode({
      id: "33333333-3333-4333-8333-333333333333",
      name: "Old Box",
      status: "cleanup_pending",
      remote_cleanup_status: "failed",
      remote_cleanup_error: "Host unreachable",
    });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [cleanupNode] });
    vi.spyOn(adminRemoteNodesApi, "getNode").mockResolvedValue(cleanupNode);
    const cmdSpy = vi.spyOn(adminRemoteNodesApi, "getCleanupCommand").mockResolvedValue({
      node_id: cleanupNode.id,
      key_comment: cleanupNode.ssh_key_comment,
      cleanup_command: "python3 -I -c 'print(\"YOAO_NODE_KEY_REMOVED\")'",
    });
    const cleanedSpy = vi.spyOn(adminRemoteNodesApi, "markCleaned").mockResolvedValue({
      ...cleanupNode,
      status: "unpaired",
      remote_cleanup_status: "verified",
    });

    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText("Old Box")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "处理远端清理" }));
    expect(await screen.findByText(/YOAO_NODE_KEY_REMOVED/)).toBeInTheDocument();
    expect(cmdSpy).toHaveBeenCalledWith(cleanupNode.id, expect.anything());
    expect(cleanedSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "已完成远端清理" }));
    await waitFor(() => {
      expect(cleanedSpy).toHaveBeenCalledWith(cleanupNode.id);
    });
  });

  it.each([
    {
      field: "SSH 主机 IP / 域名",
      value: "10.0.0.2",
      host: "10.0.0.2",
      port: 22,
      keyType: "ssh-rsa",
      keyFile: "rsa",
    },
    {
      field: "SSH 端口",
      value: "2222",
      host: "10.0.0.1",
      port: 2222,
      keyType: "ecdsa-sha2-nistp256",
      keyFile: "ecdsa",
    },
  ])(
    "allows another probe after editing $field",
    async ({ field, value, host, port, keyType, keyFile }) => {
      vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [] });
      const first = Promise.withResolvers<RemoteNodeFingerprintProbeOut>();
      const probe = vi
        .spyOn(adminRemoteNodesApi, "probeFingerprint")
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ host, port, key_type: keyType, fingerprint: "SHA256:CURRENT" });

      const user = userEvent.setup();
      renderPage("/remote-nodes?action=pair");
      await user.type(await screen.findByLabelText("SSH 主机 IP / 域名"), "10.0.0.1");
      await user.click(screen.getByRole("button", { name: "探测主机指纹" }));
      const input = screen.getByLabelText(field);
      await user.clear(input);
      await user.type(input, value);
      await user.click(screen.getByRole("button", { name: "探测主机指纹" }));
      expect(probe).toHaveBeenLastCalledWith({ ssh_host: host, ssh_port: port });
      expect(await screen.findByText("SHA256:CURRENT")).toBeInTheDocument();
      expect(
        screen.getByText(`ssh-keygen -lf /etc/ssh/ssh_host_${keyFile}_key.pub`),
      ).toBeInTheDocument();

      await act(async () => {
        first.resolve({
          host: "10.0.0.1",
          port: 22,
          key_type: "ssh-ed25519",
          fingerprint: "SHA256:STALE",
        });
      });
      expect(screen.getByText("SHA256:CURRENT")).toBeInTheDocument();
      expect(screen.queryByText("SHA256:STALE")).not.toBeInTheDocument();
    },
  );

  it("requires fresh trust after a pairing conflict and checks the list after an uncertain creation", async () => {
    const node = makeNode({ host_key_fingerprint: "SHA256:NEW" });
    const target = { host: node.ssh_host, port: node.ssh_port, key_type: node.host_key_type };
    vi.spyOn(adminRemoteNodesApi, "listNodes")
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValue({ items: [node] });
    vi.spyOn(adminRemoteNodesApi, "probeFingerprint")
      .mockResolvedValueOnce({ ...target, fingerprint: "SHA256:OLD" })
      .mockResolvedValueOnce({ ...target, fingerprint: "SHA256:NEW" });
    const pair = vi
      .spyOn(adminRemoteNodesApi, "pairNode")
      .mockRejectedValueOnce(
        new ApiError(409, "主机指纹已变化", { error_code: "ssh_host_key_mismatch" }),
      )
      .mockRejectedValueOnce(new TypeError("timeout"));

    const user = userEvent.setup();
    renderPage("/remote-nodes?action=pair");
    await user.type(await screen.findByLabelText("SSH 主机 IP / 域名"), target.host);
    await user.type(screen.getByLabelText("SSH 用户名"), node.ssh_username);
    await user.click(screen.getByRole("button", { name: "探测主机指纹" }));
    await user.click(await screen.findByRole("checkbox", { name: /我已核对并信任/ }));
    await user.type(screen.getByLabelText("一次性引导密码"), "first");
    await user.click(screen.getByRole("button", { name: "开始配对" }));
    expect(await screen.findByText(/请重新探测主机指纹/)).toBeInTheDocument();
    expect(screen.queryByText("SHA256:OLD")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("一次性引导密码")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "探测主机指纹" }));
    await user.click(await screen.findByRole("checkbox", { name: /我已核对并信任/ }));
    expect(screen.getByLabelText("一次性引导密码")).toHaveValue("");
    await user.type(screen.getByLabelText("一次性引导密码"), "second");
    await user.click(screen.getByRole("button", { name: "开始配对" }));
    expect(await screen.findByRole("button", { name: node.name })).toBeInTheDocument();
    expect(pair).toHaveBeenCalledTimes(2);
    expect(pair).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expected_host_key_fingerprint: "SHA256:NEW",
        bootstrap_password: "second",
      }),
    );
  });

  it.each(["wizard", "detail"])(
    "recovers a changed host identity after %s confirmation",
    async (entry) => {
      const pending = makeNode({ status: "pending_pair", paired_at: null });
      const command = "install-public-key-generation-1";
      const changed = makeNode({
        status: "fingerprint_mismatch",
        last_observed_fingerprint: "SHA256:NEW",
      });
      let current = pending;
      vi.spyOn(adminRemoteNodesApi, "listNodes").mockImplementation(async () => ({
        items: [current],
      }));
      vi.spyOn(adminRemoteNodesApi, "getNode").mockImplementation(async () =>
        current.status === "pending_pair" ? { ...current, pairing_command: command } : current,
      );
      vi.spyOn(adminRemoteNodesApi, "probeFingerprint").mockImplementation(async () => ({
        host: pending.ssh_host,
        port: pending.ssh_port,
        key_type: pending.host_key_type,
        fingerprint: current.last_observed_fingerprint ?? current.host_key_fingerprint,
      }));
      vi.spyOn(adminRemoteNodesApi, "pairNode").mockResolvedValue({
        node: pending,
        pairing_command: command,
      });
      const confirm = vi.spyOn(adminRemoteNodesApi, "confirmPair").mockImplementation(async () => {
        current = changed;
        throw new ApiError(409, "目标主机指纹已变化", { error_code: "ssh_host_key_mismatch" });
      });
      const rotation = Promise.withResolvers<PairRemoteComputeNodeOut>();
      const rePair = vi.spyOn(adminRemoteNodesApi, "rePairNode").mockReturnValue(rotation.promise);

      const user = userEvent.setup();
      if (entry === "wizard") {
        renderPage("/remote-nodes?action=pair");
        await user.type(await screen.findByLabelText("SSH 主机 IP / 域名"), pending.ssh_host);
        await user.type(screen.getByLabelText("SSH 用户名"), pending.ssh_username);
        await user.click(screen.getByRole("button", { name: "探测主机指纹" }));
        await user.click(await screen.findByRole("checkbox", { name: /我已核对并信任/ }));
        await user.click(screen.getByRole("combobox", { name: "一次性引导授权方式" }));
        await user.click(await screen.findByRole("option", { name: /单行配对命令/ }));
        await user.click(screen.getByRole("button", { name: "生成单行配对命令" }));
      } else {
        renderPage(`/remote-nodes?node=${pending.id}`);
      }

      expect(await screen.findByText(command)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "已执行，验证连接" }));
      const recover = await screen.findByRole("button", { name: "核对新指纹并重新配对" });
      expect(screen.queryByText(command)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "已执行，验证连接" })).not.toBeInTheDocument();
      expect(screen.getByText("SHA256:NEW")).toBeInTheDocument();
      expect(confirm).toHaveBeenCalledTimes(1);
      await user.click(recover);
      expect(await screen.findByLabelText("SSH 主机 IP / 域名")).toHaveValue(pending.ssh_host);
      expect(screen.queryByLabelText("一次性引导密码")).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "探测主机指纹" }));
      await user.click(await screen.findByRole("checkbox", { name: /我已核对新主机指纹/ }));
      const password = screen.getByLabelText("一次性引导密码");
      await user.type(password, "one-time");
      expect(rePair).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "确认重新配对" }));
      expect(rePair).toHaveBeenCalledWith(
        pending.id,
        expect.objectContaining({
          expected_host_key_fingerprint: "SHA256:NEW",
          bootstrap_password: "one-time",
        }),
      );
      expect(password).toHaveValue("");
      current = makeNode({ host_key_fingerprint: "SHA256:NEW", key_generation: 2 });
      rotation.resolve({ node: current });
      expect(await screen.findByText(/配对已完成/)).toBeInTheDocument();
    },
  );

  it("does not suggest rotating keys while detail is loading or unavailable", async () => {
    const pending = makeNode({ status: "pending_pair" });
    const detail = Promise.withResolvers<RemoteComputeNodeOut>();
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [pending] });
    vi.spyOn(adminRemoteNodesApi, "getNode")
      .mockReturnValueOnce(detail.promise)
      .mockResolvedValueOnce({ ...pending, has_private_key: false, pairing_command: null });
    const user = userEvent.setup();
    renderPage(`/remote-nodes?node=${pending.id}`);
    expect(await screen.findByText(pending.name)).toBeInTheDocument();
    expect(screen.getByText(/正在读取节点详情/)).toBeInTheDocument();
    expect(screen.queryByText(/无法恢复/)).not.toBeInTheDocument();
    detail.reject(new TypeError("offline"));
    expect(await screen.findByText(/读取节点详情失败/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新配对" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText(/无法恢复/)).toBeInTheDocument();
  });

  it("withdraws a cached command even when the refresh after a conflict fails", async () => {
    const pending = makeNode({ status: "pending_pair" });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [pending] });
    vi.spyOn(adminRemoteNodesApi, "getNode")
      .mockResolvedValueOnce({ ...pending, pairing_command: "old-command" })
      .mockRejectedValue(new TypeError("offline"));
    vi.spyOn(adminRemoteNodesApi, "confirmPair").mockRejectedValue(
      new ApiError(409, "目标主机指纹已变化", { error_code: "ssh_host_key_mismatch" }),
    );
    const user = userEvent.setup();
    renderPage(`/remote-nodes?node=${pending.id}`);
    expect(await screen.findByText("old-command")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "已执行，验证连接" }));
    expect(await screen.findByText(/读取节点详情失败/)).toBeInTheDocument();
    expect(screen.queryByText("old-command")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "已执行，验证连接" })).not.toBeInTheDocument();
  });

  it("clears the private key on submit and checks the current generation after a lost response", async () => {
    const node = makeNode();
    const rotated = makeNode({ key_generation: 2, ssh_key_comment: "yoao-node:g2" });
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [node] });
    vi.spyOn(adminRemoteNodesApi, "getNode").mockResolvedValue(rotated);
    vi.spyOn(adminRemoteNodesApi, "probeFingerprint").mockResolvedValue({
      host: node.ssh_host,
      port: node.ssh_port,
      key_type: node.host_key_type,
      fingerprint: node.host_key_fingerprint,
    });
    const response = Promise.withResolvers<PairRemoteComputeNodeOut>();
    const rotate = vi.spyOn(adminRemoteNodesApi, "rePairNode").mockReturnValue(response.promise);

    const user = userEvent.setup();
    renderPage(`/remote-nodes?rePair=${node.id}`);
    await user.click(await screen.findByRole("button", { name: "探测主机指纹" }));
    await user.click(await screen.findByRole("checkbox", { name: /我已核对新主机指纹/ }));
    await user.click(screen.getByRole("combobox", { name: "一次性引导授权方式" }));
    await user.click(await screen.findByRole("option", { name: "一次性引导私钥" }));
    const key = screen.getByRole("textbox", { name: /一次性引导私钥/ });
    const passphrase = screen.getByLabelText(/私钥口令/);
    await user.type(key, "sample-key");
    await user.type(passphrase, "one-time");
    await user.click(screen.getByRole("button", { name: "确认重新配对" }));
    expect(rotate).toHaveBeenCalledWith(
      node.id,
      expect.objectContaining({
        bootstrap_private_key: "sample-key",
        bootstrap_passphrase: "one-time",
      }),
    );
    expect(key).toHaveValue("");
    expect(passphrase).toHaveValue("");
    response.reject(new TypeError("timeout"));
    expect(await screen.findByText(/g2 · yoao-node:g2/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认重新配对" })).not.toBeInTheDocument();
    expect(rotate).toHaveBeenCalledTimes(1);
  });

  it.each(["automatic", "manual", "timeout"])(
    "reports %s cleanup without replaying unpair",
    async (outcome) => {
      const node = makeNode();
      const verified = makeNode({ status: "unpaired", remote_cleanup_status: "verified" });
      const pending = makeNode({
        status: "cleanup_pending",
        remote_cleanup_status: "pending",
        remote_cleanup_error: "offline",
      });
      vi.spyOn(adminRemoteNodesApi, "listNodes").mockResolvedValue({ items: [node] });
      vi.spyOn(adminRemoteNodesApi, "getNode")
        .mockResolvedValueOnce(node)
        .mockResolvedValue(verified);
      const unpair = vi.spyOn(adminRemoteNodesApi, "unpairNode");
      if (outcome === "timeout") {
        unpair.mockRejectedValue(new TypeError("timeout"));
      } else {
        unpair.mockResolvedValue({
          node: outcome === "automatic" ? verified : pending,
          cleanup_command: "remove-node-key",
          disconnected_inference_channels: ["channel-1"],
          disconnected_training_nodes: ["trainer-1"],
        });
      }
      const mark = vi.spyOn(adminRemoteNodesApi, "markCleaned").mockResolvedValue(verified);
      const user = userEvent.setup();
      renderPage(`/remote-nodes?node=${node.id}`);
      await user.click(await screen.findByRole("button", { name: "解绑节点" }));
      await user.click(await screen.findByRole("button", { name: "确认解绑节点" }));
      expect(mark).not.toHaveBeenCalled();
      if (outcome === "timeout") {
        expect(await screen.findByText(/已确认清理/)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "解绑节点" })).not.toBeInTheDocument();
        expect(screen.queryByText("已关闭推理数据通道")).not.toBeInTheDocument();
      } else {
        expect(await screen.findByText("channel-1")).toBeInTheDocument();
        if (outcome === "manual") {
          expect(screen.getByText("remove-node-key")).toBeInTheDocument();
          await user.click(screen.getByRole("button", { name: "已完成远端清理" }));
          expect(await screen.findByText(/已确认手动清理/)).toHaveTextContent("offline");
          expect(screen.queryByText(/已自动从远端主机/)).not.toBeInTheDocument();
          expect(mark).toHaveBeenCalledWith(node.id);
        } else {
          expect(screen.getByText(/已自动从远端主机/)).toBeInTheDocument();
        }
        expect(screen.getByText("trainer-1")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "已完成远端清理" })).not.toBeInTheDocument();
      }
      expect(unpair).toHaveBeenCalledTimes(1);
    },
  );

  it("does not show onboarding or zero counts on a failed initial list", async () => {
    vi.spyOn(adminRemoteNodesApi, "listNodes").mockRejectedValue(new TypeError("offline"));
    renderPage();
    expect(await screen.findByText(/读取远端节点列表失败/)).toBeInTheDocument();
    expect(screen.queryByText(/保留上次结果|尚未配对 SSH|显示 0 个节点/)).not.toBeInTheDocument();
    expect(screen.queryAllByText("0")).toHaveLength(0);
  });
});
