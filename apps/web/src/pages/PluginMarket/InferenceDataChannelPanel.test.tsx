import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminInferenceDataChannelsApi,
  type InferenceDataChannelStatusOut,
} from "@/api/adminInferenceDataChannels";
import { InferenceDataChannelPanel } from "./InferenceDataChannelPanel";

vi.mock("@/api/adminInferenceDataChannels", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminInferenceDataChannels")>();
  return {
    ...actual,
    adminInferenceDataChannelsApi: {
      ...actual.adminInferenceDataChannelsApi,
      listChannels: vi.fn(),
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

describe("InferenceDataChannelPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

    render(<InferenceDataChannelPanel />);

    expect(await screen.findByText("remote-sam3")).toBeInTheDocument();
    expect(screen.getByText("受限通道已连接")).toBeInTheDocument();
    expect(screen.getByText("3 个有效输入授权")).toBeInTheDocument();
    expect(screen.getByText("127.0.0.1:18940")).toBeInTheDocument();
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

  it("configures target-reachable storage host and authorizes restricted data channel with aria-describedby hint", async () => {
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
        model_to_input_detail: "双向可达：10.0.4.1:9000",
        target_storage_host: "10.0.4.1:9000",
        actionable_guidance: null,
      },
    });
    vi.mocked(adminInferenceDataChannelsApi.authorizeChannel).mockResolvedValue({
      ...blockedAddressOnly,
      connection_state: "channel_ready",
      remote_bind_port: 18950,
      grant_expires_at: "2026-12-18T14:00:00Z",
    });

    render(<InferenceDataChannelPanel />);
    expect(await screen.findByText("address-only-yolo")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /配置回程或授权通道/ }));

    const storageInput = screen.getByLabelText("目标可达存储地址");
    fireEvent.change(storageInput, { target: { value: "10.0.4.1:9000" } });
    fireEvent.click(screen.getByRole("button", { name: "保存可达地址" }));

    await waitFor(() => {
      expect(adminInferenceDataChannelsApi.configureStorageHost).toHaveBeenCalledWith(
        blockedAddressOnly.registry_id,
        "10.0.4.1:9000",
      );
    });
    expect(await screen.findByText("双向可达")).toBeInTheDocument();

    const ttlSelect = screen.getByRole("combobox", { name: "数据通道授权期限" });
    const hintId = ttlSelect.getAttribute("aria-describedby");
    expect(hintId).toBeTruthy();
    expect(hintId).toContain(blockedAddressOnly.registry_id);
    expect(document.getElementById(hintId!)).toHaveTextContent("默认授权时长");

    const portInput = screen.getByLabelText("受限转发端口");
    const portHintId = portInput.getAttribute("aria-describedby");
    expect(portHintId).toBeTruthy();
    expect(document.getElementById(portHintId!)).toHaveTextContent("仅绑定远端 127.0.0.1");
    fireEvent.change(portInput, { target: { value: "18950" } });
    fireEvent.click(screen.getByRole("button", { name: "授权受限数据通道" }));

    await waitFor(() => {
      expect(adminInferenceDataChannelsApi.authorizeChannel).toHaveBeenCalledWith(
        blockedAddressOnly.registry_id,
        { remote_bind_port: 18950, ttl_seconds: 3600 },
      );
    });
  });
});
