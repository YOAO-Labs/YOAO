import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminInferenceDataChannelsApi,
  type InferenceDataChannelStatusOut,
} from "@/api/adminInferenceDataChannels";
import { InstanceReturnPathDiagnosticsSection } from "./InstanceReturnPathDiagnosticsSection";

function buildStatus(
  overrides: Partial<InferenceDataChannelStatusOut> = {},
): InferenceDataChannelStatusOut {
  return {
    registry_id: "reg-1",
    name: "remote-ocr",
    endpoint_url: "http://10.0.4.11:8005",
    is_remote: true,
    has_ssh_target: true,
    installation_id: "inst-1",
    connection_state: "channel_connected",
    channel_state: "connected",
    channel_epoch: 2,
    remote_bind_port: 41234,
    active_input_grants: 1,
    reachability: {
      platform_to_model_ok: true,
      platform_to_model_detail: "HTTP 200",
      model_to_input_ok: true,
      model_to_input_mode: "ssh_data_channel",
      model_to_input_detail: "自动反向通道已就绪",
    },
    ...overrides,
  };
}

function renderDiagnostics(registryId = "reg-1", defaultExpanded = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <InstanceReturnPathDiagnosticsSection
        registryId={registryId}
        defaultExpanded={defaultExpanded}
      />
    </QueryClientProvider>,
  );
}

describe("InstanceReturnPathDiagnosticsSection", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders target machine, sample scope, automatic reverse tunnel route with bound port, and zero legacy manual controls", async () => {
    vi.spyOn(adminInferenceDataChannelsApi, "getChannel").mockResolvedValueOnce(buildStatus());

    renderDiagnostics();

    expect(await screen.findByText("remote-ocr")).toBeInTheDocument();
    expect(screen.getByText("http://10.0.4.11:8005")).toBeInTheDocument();
    expect(screen.getByText("仅本次任务所需单对象只读样本")).toBeInTheDocument();
    expect(screen.getByText("已自动建立受限反向通道 (127.0.0.1:41234)")).toBeInTheDocument();
    expect(screen.getByText("正常")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新探测与自动恢复" })).toBeInTheDocument();

    const fullText = document.body.textContent ?? "";
    expect(fullText).not.toContain("18940");
    expect(screen.queryByLabelText(/存储地址/)).toBeNull();
    expect(screen.queryByLabelText(/有效期|TTL/)).toBeNull();
    expect(screen.queryByLabelText(/SSH 密码|SSH 私钥/)).toBeNull();
  });

  it.each([
    ["colocated" as const, "colocated" as const, "同机直读"],
    ["direct_url" as const, "bidirectional" as const, "消费端直连预签名"],
    ["blocked" as const, "return_unreachable" as const, "不可达"],
  ])("formats route label for %s mode", async (modelMode, connState, expectedLabel) => {
    vi.spyOn(adminInferenceDataChannelsApi, "getChannel").mockResolvedValueOnce(
      buildStatus({
        connection_state: connState,
        channel_state: null,
        remote_bind_port: null,
        reachability: {
          platform_to_model_ok: true,
          platform_to_model_detail: "HTTP 200",
          model_to_input_ok: modelMode !== "blocked",
          model_to_input_mode: modelMode,
          model_to_input_detail: "detail",
        },
      }),
    );

    renderDiagnostics();

    expect(await screen.findAllByText(expectedLabel)).not.toHaveLength(0);
  });

  it("triggers probeChannel when clicking 重新探测与自动恢复 and updates displayed route", async () => {
    vi.spyOn(adminInferenceDataChannelsApi, "getChannel").mockResolvedValueOnce(
      buildStatus({
        connection_state: "return_unreachable",
        channel_state: null,
        remote_bind_port: null,
        reachability: {
          platform_to_model_ok: true,
          platform_to_model_detail: "HTTP 200",
          model_to_input_ok: false,
          model_to_input_mode: "blocked",
          model_to_input_detail: "暂不可达",
        },
      }),
    );
    const probeSpy = vi.spyOn(adminInferenceDataChannelsApi, "probeChannel").mockResolvedValueOnce(
      buildStatus({
        connection_state: "channel_connected",
        channel_state: "connected",
        remote_bind_port: 49876,
      }),
    );

    renderDiagnostics();

    expect(await screen.findByText("暂不可达")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新探测与自动恢复" }));

    await waitFor(() => expect(probeSpy).toHaveBeenCalledWith("reg-1"));
    expect(await screen.findByText("已自动建立受限反向通道 (127.0.0.1:49876)")).toBeInTheDocument();
  });
});
