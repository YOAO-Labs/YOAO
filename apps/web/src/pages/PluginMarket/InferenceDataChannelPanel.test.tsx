import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createAgent } from "@ui-sdk/react/agent";
import { delay } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminInferenceDataChannelsApi,
  type InferenceDataChannelStatusOut,
} from "@/api/adminInferenceDataChannels";
import {
  InferenceDataChannelPanel,
  InstanceInferenceDataChannelSection,
} from "./InferenceDataChannelPanel";

vi.mock("@/api/adminInferenceDataChannels", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminInferenceDataChannels")>();
  return {
    ...actual,
    adminInferenceDataChannelsApi: {
      ...actual.adminInferenceDataChannelsApi,
      listChannels: vi.fn(),
      getChannel: vi.fn(),
      probeChannel: vi.fn(),
      configureStorageHost: vi.fn(),
      authorizeChannel: vi.fn(),
      disconnectChannel: vi.fn(),
    },
  };
});

const connectedChannel: InferenceDataChannelStatusOut = {
  registry_id: "11111111-1111-1111-1111-111111111111",
  name: "remote-sam3",
  endpoint_url: "http://192.168.10.25:18101",
  is_remote: true,
  has_ssh_target: true,
  installation_id: "22222222-2222-2222-2222-222222222222",
  connection_state: "channel_connected",
  channel_epoch: 2,
  remote_bind_port: 18940,
  target_storage_host: null,
  authorized_at: "2026-12-18T12:00:00Z",
  grant_expires_at: "2026-12-18T13:00:00Z",
  disconnected_at: null,
  disconnect_reason: null,
  active_input_grants: 3,
  reachability: {
    platform_to_model_ok: true,
    platform_to_model_detail: "HTTP 200",
    model_to_input_ok: true,
    model_to_input_mode: "ssh_data_channel",
    model_to_input_detail: "受限 SSH 数据转发通道可用（远端 127.0.0.1:18940）。",
    target_storage_host: null,
    actionable_guidance: null,
  },
};

const blockedAddressOnly: InferenceDataChannelStatusOut = {
  registry_id: "33333333-3333-3333-3333-333333333333",
  name: "address-only-yolo",
  endpoint_url: "http://10.0.4.50:8003",
  is_remote: true,
  has_ssh_target: false,
  installation_id: null,
  connection_state: "return_unreachable",
  channel_epoch: 1,
  remote_bind_port: null,
  target_storage_host: null,
  authorized_at: null,
  grant_expires_at: null,
  disconnected_at: null,
  disconnect_reason: null,
  active_input_grants: 0,
  reachability: {
    platform_to_model_ok: true,
    platform_to_model_detail: "HTTP 200",
    model_to_input_ok: false,
    model_to_input_mode: "blocked",
    model_to_input_detail: "未配置远端可达的输入读取地址，也未建立受限数据通道。",
    target_storage_host: null,
    actionable_guidance:
      "该实例仅登记了服务地址且无回程路径：请配置远端可达的对象存储地址（host:port）或授权受限数据通道。",
  },
};

const registeredChannel: InferenceDataChannelStatusOut = {
  ...blockedAddressOnly,
  registry_id: connectedChannel.registry_id,
  installation_id: connectedChannel.installation_id,
  has_ssh_target: true,
  name: connectedChannel.name,
};

function renderPanel() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <InferenceDataChannelPanel />
    </QueryClientProvider>,
  );
}

describe("InferenceDataChannelPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders separate connection state, grant expiry, actionable guidance, and disconnects on demand", async () => {
    vi.mocked(adminInferenceDataChannelsApi.listChannels).mockResolvedValue({
      items: [connectedChannel, blockedAddressOnly],
    });
    vi.mocked(adminInferenceDataChannelsApi.disconnectChannel).mockResolvedValue({
      ...connectedChannel,
      connection_state: "channel_disconnected",
      active_input_grants: 0,
      disconnected_at: "2026-12-18T12:15:00Z",
      reachability: {
        ...connectedChannel.reachability,
        model_to_input_ok: false,
        model_to_input_mode: "blocked",
        model_to_input_detail: "受限数据转发通道已断开或已过期。",
        actionable_guidance: "请重新授权受限数据通道或配置可达存储地址。",
      },
    });

    renderPanel();

    expect(await screen.findByText("remote-sam3")).toBeInTheDocument();
    expect(screen.getByText("受限通道已连接")).toBeInTheDocument();
    expect(screen.getByText("3 个有效输入授权")).toBeInTheDocument();
    expect(screen.getByText("18940")).toBeInTheDocument();
    expect(screen.getByText("无输入回程")).toBeInTheDocument();
    expect(screen.getByText(/该实例仅登记了服务地址且无回程路径/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /断开数据通道/ }));

    await waitFor(() => {
      expect(adminInferenceDataChannelsApi.disconnectChannel).toHaveBeenCalledWith(
        connectedChannel.registry_id,
      );
    });
    expect(await screen.findByText("通道已断开")).toBeInTheDocument();
  });

  it("allows direct storage but no SSH authorization on an address-only service", async () => {
    vi.mocked(adminInferenceDataChannelsApi.listChannels).mockResolvedValue({
      items: [blockedAddressOnly],
    });
    vi.mocked(adminInferenceDataChannelsApi.configureStorageHost).mockResolvedValue({
      ...blockedAddressOnly,
      connection_state: "bidirectional",
      target_storage_host: "10.0.4.1:9000",
      reachability: {
        ...blockedAddressOnly.reachability,
        model_to_input_ok: true,
        model_to_input_mode: "direct_url",
        model_to_input_detail: "10.0.4.1:9000",
        target_storage_host: "10.0.4.1:9000",
        actionable_guidance: null,
      },
    });

    renderPanel();
    expect(await screen.findByText("address-only-yolo")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "配置回程" }));
    expect(screen.getByText(/未登记 SSH 目标/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "授权受限数据通道" })).not.toBeInTheDocument();

    const storageInput = screen.getByLabelText("目标可达存储地址");
    fireEvent.change(storageInput, { target: { value: "10.0.4.1:9000" } });
    fireEvent.click(screen.getByRole("button", { name: "保存可达地址" }));

    await waitFor(() => {
      expect(adminInferenceDataChannelsApi.configureStorageHost).toHaveBeenCalledWith(
        blockedAddressOnly.registry_id,
        "10.0.4.1:9000",
      );
    });
    expect(await screen.findByText("直连存储")).toBeInTheDocument();
    expect(screen.getByText("已配置")).toBeInTheDocument();
    expect(screen.queryByText("已就绪")).not.toBeInTheDocument();

    expect(screen.queryByLabelText("通道 SSH 密码")).not.toBeInTheDocument();
  });

  it("requires fresh credentials, submits only the SSH password and waits for the verified channel", async () => {
    vi.mocked(adminInferenceDataChannelsApi.listChannels)
      .mockResolvedValueOnce({ items: [registeredChannel] })
      .mockResolvedValueOnce({ items: [connectedChannel] });
    vi.mocked(adminInferenceDataChannelsApi.authorizeChannel).mockResolvedValue({
      ...registeredChannel,
      connection_state: "channel_authorized",
      channel_state: "authorized",
      remote_bind_port: 18950,
    });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "配置回程或授权通道" }));
    const authorize = screen.getByRole("button", { name: "授权受限数据通道" });
    expect(authorize).toBeDisabled();
    const password = screen.getByLabelText("通道 SSH 密码");
    fireEvent.change(password, { target: { value: "single-use" } });
    const port = screen.getByLabelText("受限转发端口");
    expect(port).toHaveAccessibleDescription(/1024 至 65535/);
    fireEvent.change(port, { target: { value: "18950.5" } });
    expect(authorize).toBeDisabled();
    fireEvent.change(port, { target: { value: "18950" } });
    const ttl = screen.getByRole("combobox", { name: "数据通道授权期限" });
    expect(ttl).toHaveAccessibleDescription(/到期后自动失效/);
    fireEvent.click(ttl);
    fireEvent.click(await screen.findByText("30 分钟"));
    fireEvent.click(authorize);
    expect(password).toHaveValue("");
    expect(adminInferenceDataChannelsApi.authorizeChannel).toHaveBeenCalledWith(
      registeredChannel.registry_id,
      {
        remote_bind_port: 18950,
        ttl_seconds: 1800,
        auth_method: "password",
        ssh_password: "single-use",
      },
    );
    expect(await screen.findByText(/已授权，等待/)).toBeInTheDocument();
    expect(screen.queryByText("受限通道已连接")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("受限通道已连接")).toBeInTheDocument();
  });

  it("polls the SSH lifecycle even when the input route is direct, and ignores a late refresh after disconnect", async () => {
    vi.useFakeTimers();
    const waiting: InferenceDataChannelStatusOut = {
      ...registeredChannel,
      connection_state: "bidirectional",
      channel_state: "connecting",
    };
    vi.mocked(adminInferenceDataChannelsApi.listChannels)
      .mockResolvedValueOnce({ items: [waiting] })
      .mockImplementationOnce(async () => {
        await delay(500);
        return { items: [connectedChannel] };
      });
    vi.mocked(adminInferenceDataChannelsApi.disconnectChannel).mockResolvedValue({
      ...waiting,
      channel_state: "disconnected",
      disconnect_reason: "远端输入回程不可达",
    });

    renderPanel();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(screen.getByText(/等待输入回程验证/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "断开数据通道" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(screen.getByText("通道已断开")).toBeInTheDocument();
    expect(screen.getByText(/断开原因：远端输入回程不可达/)).toBeInTheDocument();
    expect(screen.queryByText("受限通道已连接")).not.toBeInTheDocument();
  });

  it("clears private key and passphrase after a failed attempt and does not retain them across methods", async () => {
    vi.mocked(adminInferenceDataChannelsApi.listChannels).mockResolvedValue({
      items: [registeredChannel],
    });
    vi.mocked(adminInferenceDataChannelsApi.authorizeChannel).mockRejectedValue(
      new Error("Runner 不在线"),
    );
    const agent = createAgent();
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "配置回程或授权通道" }));
    const method = screen.getByRole("combobox", { name: "通道 SSH 认证方式" });
    fireEvent.change(screen.getByLabelText("通道 SSH 密码"), { target: { value: "discard-me" } });
    fireEvent.click(method);
    fireEvent.click(await screen.findByText("私钥"));
    const key = screen.getByLabelText("通道 SSH 私钥");
    const passphrase = screen.getByLabelText("通道私钥口令（选填）");
    expect(key).toHaveValue("");
    fireEvent.change(key, { target: { value: "key-line-1\nkey-line-2" } });
    fireEvent.change(passphrase, { target: { value: "unlock" } });
    const controls = agent.snapshot().filter((entry) => !entry.offPage);
    expect(controls.map((entry) => entry.label)).toEqual(
      expect.arrayContaining(["数据通道授权期限", "通道 SSH 认证方式"]),
    );
    expect(JSON.stringify(controls)).not.toMatch(/key-line-1|unlock|discard-me/);
    const authorize = screen.getByRole("button", { name: "授权受限数据通道" });
    fireEvent.click(authorize);
    expect(adminInferenceDataChannelsApi.authorizeChannel).toHaveBeenCalledWith(
      registeredChannel.registry_id,
      {
        remote_bind_port: 18940,
        ttl_seconds: 3600,
        auth_method: "private_key",
        ssh_private_key: "key-line-1\nkey-line-2",
        ssh_passphrase: "unlock",
      },
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Runner 不在线");
    expect(key).toHaveValue("");
    expect(passphrase).toHaveValue("");
    expect(authorize).toBeDisabled();
    fireEvent.click(method);
    fireEvent.click(await screen.findByText("密码"));
    expect(screen.getByLabelText("通道 SSH 密码")).toHaveValue("");
  });
});

describe("InstanceInferenceDataChannelSection", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays collapsed without querying, fetches only single-instance endpoint on expand, and stops polling on collapse or unmount", async () => {
    vi.useFakeTimers();
    const connecting: InferenceDataChannelStatusOut = {
      ...registeredChannel,
      connection_state: "channel_connecting",
      channel_state: "connecting",
    };
    vi.mocked(adminInferenceDataChannelsApi.getChannel).mockResolvedValue(connecting);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <InstanceInferenceDataChannelSection registryId={connecting.registry_id} />
      </QueryClientProvider>,
    );

    expect(adminInferenceDataChannelsApi.getChannel).not.toHaveBeenCalled();
    expect(adminInferenceDataChannelsApi.listChannels).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "查看通道状态" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(adminInferenceDataChannelsApi.getChannel).toHaveBeenCalledTimes(1);
    expect(adminInferenceDataChannelsApi.getChannel).toHaveBeenCalledWith(
      connecting.registry_id,
      expect.any(AbortSignal),
    );
    expect(adminInferenceDataChannelsApi.listChannels).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });
    const callsWhileExpanded = vi.mocked(adminInferenceDataChannelsApi.getChannel).mock.calls
      .length;
    expect(callsWhileExpanded).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole("button", { name: "收起通道状态" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(adminInferenceDataChannelsApi.getChannel).toHaveBeenCalledTimes(callsWhileExpanded);

    fireEvent.click(screen.getByRole("button", { name: "查看通道状态" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const callsBeforeUnmount = vi.mocked(adminInferenceDataChannelsApi.getChannel).mock.calls
      .length;
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(adminInferenceDataChannelsApi.getChannel).toHaveBeenCalledTimes(callsBeforeUnmount);
  });

  it("ignores late response from previous instance when switching instances rapidly", async () => {
    let resolveA!: (value: InferenceDataChannelStatusOut) => void;
    const promiseA = new Promise<InferenceDataChannelStatusOut>((resolve) => {
      resolveA = resolve;
    });
    vi.mocked(adminInferenceDataChannelsApi.getChannel).mockImplementation((id) => {
      if (id === connectedChannel.registry_id) return promiseA;
      return Promise.resolve(blockedAddressOnly);
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <InstanceInferenceDataChannelSection
          registryId={connectedChannel.registry_id}
          defaultExpanded
        />
      </QueryClientProvider>,
    );

    rerender(
      <QueryClientProvider client={client}>
        <InstanceInferenceDataChannelSection
          registryId={blockedAddressOnly.registry_id}
          defaultExpanded
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("address-only-yolo")).toBeInTheDocument();

    await act(async () => {
      resolveA(connectedChannel);
      await Promise.resolve();
    });

    expect(screen.getByText("address-only-yolo")).toBeInTheDocument();
    expect(screen.queryByText("remote-sam3")).not.toBeInTheDocument();
  });

  it("syncs mutations across both single-instance detail cache and overview list cache", async () => {
    const updatedB: InferenceDataChannelStatusOut = {
      ...blockedAddressOnly,
      connection_state: "bidirectional",
      target_storage_host: "10.0.4.9:9000",
      reachability: {
        ...blockedAddressOnly.reachability,
        model_to_input_ok: true,
        model_to_input_mode: "direct_url",
        model_to_input_detail: "10.0.4.9:9000",
        target_storage_host: "10.0.4.9:9000",
        actionable_guidance: null,
      },
    };
    vi.mocked(adminInferenceDataChannelsApi.listChannels).mockResolvedValue({
      items: [connectedChannel, blockedAddressOnly],
    });
    vi.mocked(adminInferenceDataChannelsApi.getChannel).mockResolvedValue(blockedAddressOnly);
    vi.mocked(adminInferenceDataChannelsApi.configureStorageHost).mockResolvedValue(updatedB);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <div>
          <div data-testid="overview">
            <InferenceDataChannelPanel />
          </div>
          <div data-testid="single">
            <InstanceInferenceDataChannelSection
              registryId={blockedAddressOnly.registry_id}
              defaultExpanded
            />
          </div>
        </div>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText("address-only-yolo")).toHaveLength(2);
    });
    const singleRegion = screen.getByTestId("single");
    fireEvent.click(
      Array.from(singleRegion.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("配置回程"),
      )!,
    );
    const input = singleRegion.querySelector<HTMLInputElement>("input")!;
    fireEvent.change(input, { target: { value: "10.0.4.9:9000" } });
    fireEvent.click(
      Array.from(singleRegion.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("保存可达地址"),
      )!,
    );

    await waitFor(() => {
      expect(adminInferenceDataChannelsApi.configureStorageHost).toHaveBeenCalledWith(
        blockedAddressOnly.registry_id,
        "10.0.4.9:9000",
      );
    });
    await waitFor(() => {
      expect(screen.getAllByText("直连存储")).toHaveLength(2);
    });
    expect(screen.getByText("受限通道已连接")).toBeInTheDocument();
  });
});
