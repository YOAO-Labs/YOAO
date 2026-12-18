import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { projectsApi } from "@/api/projects";
import { ConnectInferenceServiceModal } from "./ConnectInferenceServiceModal";

function renderModal(onClose = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ConnectInferenceServiceModal open onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ConnectInferenceServiceModal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(projectsApi, "list").mockResolvedValue([
      {
        id: "proj-1",
        name: "Demo Project",
      } as never,
    ]);
  });

  afterEach(() => {
    cleanup();
  });

  it("connects an unauthenticated LAN service with only address required and shows try-it panel", async () => {
    const connectSpy = vi.spyOn(adminMlIntegrationsApi, "connectService").mockResolvedValue({
      registry_id: "reg-1",
      pool_id: "pool-1",
      installation_id: null,
      registration_mode: "external_backend",
      name: "YOLO11s",
      normalized_url: "http://192.168.1.100:8080",
      state: "connected",
      version: "1.2.3",
      device: "cpu",
      models: [{ id: "yolo11s", display_name: "YOLO11s", task: "detect" }],
      is_interactive: false,
      project_id: null,
      project_enabled: false,
    });

    renderModal();

    expect(screen.queryByLabelText(/访问令牌/)).toBeNull();

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          address: "192.168.1.100:8080",
        }),
      );
    });
    expect(await screen.findByText("http://192.168.1.100:8080")).toBeTruthy();
    expect(screen.getByText("1.2.3")).toBeTruthy();
    expect(screen.getByRole("button", { name: "解除连接" })).toBeTruthy();
  });

  it("reveals Bearer Token input when inspect reports auth_required", async () => {
    vi.spyOn(adminMlIntegrationsApi, "inspectConnect").mockResolvedValue({
      status: "auth_required",
      normalized_url: "http://192.168.1.100:8080",
      latency_ms: 14,
      status_code: 401,
      message: "该服务需要认证凭据，请提供 Bearer Token 后重新检测。",
      registration_mode: null,
      requires_auth: true,
      strict_auth_required: false,
      effective_security_profile: "lan",
      suggested_name: null,
      plugin_id: null,
      version: null,
      device: null,
      logical_device: null,
      is_interactive: false,
      models: [],
      capabilities: null,
      managed_model_compatibility: [],
      managed_evaluation_supported: false,
      asset_manifest_sha256: null,
      missing_capabilities: [],
      existing_backend_id: null,
      existing_backend_name: null,
    });

    renderModal();
    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检测服务" }));

    expect(await screen.findByLabelText(/访问令牌/)).toBeTruthy();
    expect(screen.getByText("需要认证")).toBeTruthy();
  });

  it("blocks connecting when inspect reports incompatible capabilities", async () => {
    vi.spyOn(adminMlIntegrationsApi, "inspectConnect").mockResolvedValue({
      status: "incompatible",
      normalized_url: "http://192.168.1.100:8080",
      latency_ms: 10,
      status_code: 200,
      message: "服务协议不兼容或缺少必要能力，无法注册。",
      registration_mode: null,
      requires_auth: false,
      strict_auth_required: false,
      effective_security_profile: "lan",
      suggested_name: null,
      plugin_id: null,
      version: null,
      device: null,
      logical_device: null,
      is_interactive: false,
      models: [],
      capabilities: null,
      managed_model_compatibility: [],
      managed_evaluation_supported: false,
      asset_manifest_sha256: null,
      missing_capabilities: ["/setup 未声明任何可用模型 (models) 或推理能力，不注册空实例"],
      existing_backend_id: null,
      existing_backend_name: null,
    });

    renderModal();
    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检测服务" }));

    expect(
      await screen.findByText("/setup 未声明任何可用模型 (models) 或推理能力，不注册空实例"),
    ).toBeTruthy();
    expect((screen.getByRole("button", { name: "连接并启用" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
