import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adminFormatAdaptersApi } from "@/api/adminFormatAdapters";
import { ApiError } from "@/api/client";

import { FormatAdapterConnectModal } from "./FormatAdapterConnectModal";

vi.mock("@/api/adminFormatAdapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminFormatAdapters")>();
  return {
    ...actual,
    adminFormatAdaptersApi: {
      ...actual.adminFormatAdaptersApi,
      inspect: vi.fn(),
    },
  };
});

function renderModal(props: Partial<React.ComponentProps<typeof FormatAdapterConnectModal>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = props.onClose ?? vi.fn();
  const onSubmit = props.onSubmit ?? vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <FormatAdapterConnectModal
          open={props.open ?? true}
          prefill={props.prefill ?? null}
          editingEntry={props.editingEntry ?? null}
          onClose={onClose}
          onSubmit={onSubmit}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onClose, onSubmit };
}

describe("FormatAdapterConnectModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("connects an unauthenticated LAN adapter with a single bare IP:port field", async () => {
    vi.mocked(adminFormatAdaptersApi.inspect).mockResolvedValueOnce({
      status: "ready",
      normalized_url: "http://127.0.0.1:18092",
      effective_security_profile: "lan",
      lan_unauthenticated_allowed: true,
      healthy: true,
      auth_required: false,
      format_id: "labelme-json",
      display_name: "LabelMe JSON",
      protocol_version: "yoao-format-adapter/v2",
      adapter_version: "2.0.0",
      manifest_version: "1",
      media_types: ["image"],
      capabilities: ["import", "export"],
    });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    renderModal({ onSubmit });

    expect(screen.queryByLabelText(/共享访问令牌/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "127.0.0.1:18092" },
    });
    fireEvent.click(screen.getByRole("button", { name: "识别服务" }));

    await waitFor(() => {
      expect(screen.getByText("已识别")).toBeInTheDocument();
    });
    expect(screen.getByText("LabelMe JSON")).toBeInTheDocument();
    expect(screen.getByText(/局域网免令牌/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "确认连接并启用" }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        extensionPoint: "format_adapter",
        endpointUrl: "http://127.0.0.1:18092",
        authToken: undefined,
        displayName: "LabelMe JSON",
        mode: "direct",
        activateImmediately: true,
      }),
    );
  });

  it("expands and focuses the token input when inspect requires authentication or strict mode", async () => {
    vi.mocked(adminFormatAdaptersApi.inspect).mockResolvedValueOnce({
      status: "auth_required",
      normalized_url: "http://127.0.0.1:18092",
      effective_security_profile: "strict",
      lan_unauthenticated_allowed: false,
      healthy: true,
      auth_required: true,
      error_code: "strict_mode_requires_auth",
      message: "当前处于严格安全模式，必须填写访问令牌（Bearer Token）。",
      media_types: [],
      capabilities: [],
    });
    renderModal();

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "127.0.0.1:18092" },
    });
    fireEvent.click(screen.getByRole("button", { name: "识别服务" }));

    const tokenInput = await screen.findByLabelText(/共享访问令牌/);
    expect(tokenInput).toBeInTheDocument();
    expect(screen.getByText(/必须填写访问令牌/)).toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(tokenInput);
    });
  });

  it("expands and focuses token input when submit returns plugin_auth_failed without closing", async () => {
    vi.mocked(adminFormatAdaptersApi.inspect).mockResolvedValueOnce({
      status: "ready",
      normalized_url: "http://127.0.0.1:18092",
      effective_security_profile: "lan",
      lan_unauthenticated_allowed: true,
      healthy: true,
      auth_required: false,
      format_id: "labelme-json",
      display_name: "LabelMe JSON",
      protocol_version: "yoao-format-adapter/v2",
      adapter_version: "2.0.0",
      manifest_version: "1",
      media_types: ["image"],
      capabilities: ["import"],
    });
    const onSubmit = vi.fn().mockRejectedValueOnce(
      new ApiError(401, "格式适配器拒绝访问令牌", {
        error_code: "plugin_auth_failed",
        message: "格式适配器拒绝访问令牌",
      }),
    );
    renderModal({ onSubmit });

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "127.0.0.1:18092" },
    });
    fireEvent.click(screen.getByRole("button", { name: "识别并连接" }));

    const tokenInput = await screen.findByLabelText(/共享访问令牌/);
    await waitFor(() => {
      expect(document.activeElement).toBe(tokenInput);
    });
  });
});
