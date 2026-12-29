import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminInferencePluginsApi } from "@/api/adminInferencePlugins";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import { mlBackendsApi } from "@/api/ml-backends";
import { pluginsApi } from "@/api/plugins";
import { RequireAuth } from "@/components/routing/RequireAuth";
import { server } from "@/mocks/server";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser, resetAuthUser } from "@/test/auth";
import {
  ConnectInferenceServiceModal,
  TRIAL_BACKEND_STORAGE_PREFIX,
  type GlobalRegistryEditTarget,
} from "./ConnectInferenceServiceModal";

function RouteProbe() {
  const location = useLocation();
  return <div data-testid="route-probe">{location.pathname}</div>;
}

function renderModal({
  onClose = vi.fn(),
  defaultProjectId = null,
  backend = null,
  edition,
}: {
  onClose?: () => void;
  defaultProjectId?: string | null;
  backend?: GlobalRegistryEditTarget | null;
  edition?: "team" | "personal";
} = {}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    onClose,
    ...render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/plugins?tab=governance&register=inference"]}>
          <Routes>
            <Route
              path="/plugins"
              element={
                <RequireAuth>
                  <RouteProbe />
                  <ConnectInferenceServiceModal
                    open
                    backend={backend}
                    defaultProjectId={defaultProjectId}
                    edition={edition}
                    onClose={onClose}
                  />
                </RequireAuth>
              }
            />
            <Route
              path="/projects/:id/preannotate"
              element={
                <RequireAuth>
                  <div>PREANNOTATE_WORKSPACE</div>
                  <RouteProbe />
                </RequireAuth>
              }
            />
            <Route
              path="/login"
              element={
                <div>
                  <div>LOGIN_REDIRECTED</div>
                  <RouteProbe />
                </div>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

describe("ConnectInferenceServiceModal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
    useAuthStore.getState().setAuth("yoao-session-jwt", createTestUser({ role: "super_admin" }));
    vi.spyOn(pluginsApi, "listManageableProjects").mockResolvedValue({
      edition: "team",
      items: [
        {
          id: "proj-1",
          name: "Demo Project",
          data_type: "image",
          compatible: true,
          incompatible_reason: null,
          already_enabled: false,
          explicitly_disabled: false,
        },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    resetAuthUser();
    localStorage.removeItem("token");
    sessionStorage.clear();
  });

  it("enforces at most 1 required field on the anonymous external service connect path and hides self-reported official/SHA inputs", async () => {
    const connectSpy = vi.spyOn(adminMlIntegrationsApi, "connectService").mockResolvedValue({
      registry_id: "reg-1",
      pool_id: "pool-1",
      installation_id: null,
      name: "YOLO11s",
      normalized_url: "http://192.168.1.100:8080",
      state: "connected",
      version: "1.2.3",
      device: "cpu",
      models: [{ id: "yolo11s", display_name: "YOLO11s", task: "detect" }],
      is_interactive: false,
      project_id: null,
      project_enabled: false,
      reused_existing: false,
      next_step: "ready",
      bind_error: null,
    });

    renderModal();

    const requiredControls = document.querySelectorAll(
      "input[required], select[required], textarea[required]",
    );
    expect(requiredControls.length).toBeLessThanOrEqual(1);
    expect(requiredControls.length).toBe(1);
    expect(screen.queryByLabelText(/访问令牌/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /高级选项/ }));
    expect(screen.queryByLabelText("来源治理层级")).toBeNull();
    expect(screen.queryByLabelText(/资产清单 SHA-256/)).toBeNull();

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledWith({
        address: "192.168.1.100:8080",
      });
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
      requires_auth: true,
      strict_auth_required: false,
      security_profile: "default",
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
    expect((screen.getByRole("button", { name: "连接并启用" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("preserves YOAO session on wrong plugin token, refuses anonymous downgrade, and succeeds after correcting token", async () => {
    const receivedPayloads: Array<Record<string, unknown>> = [];
    server.use(
      http.post("*/api/v1/admin/ml-integrations/connect", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        receivedPayloads.push(body);
        if (body.auth_token !== "good-secret-token") {
          return HttpResponse.json(
            {
              detail: {
                error_code: "inference_auth_failed",
                upstream_status_code: 401,
                message: `凭据 wrong-secret-token 认证失败，不会降级为匿名连接。`,
              },
            },
            { status: 422 },
          );
        }
        return HttpResponse.json(
          {
            registry_id: "reg-auth-1",
            pool_id: "pool-auth-1",
            installation_id: null,
            name: "AuthService",
            normalized_url: "http://192.168.1.100:8080",
            state: "connected",
            version: "2.0.0",
            device: "cuda:0",
            models: [{ id: "yolo11m", display_name: "YOLO11m", task: "detect" }],
            is_interactive: false,
            project_id: "proj-1",
            project_enabled: true,
            reused_existing: false,
            next_step: "ready",
            bind_error: null,
          },
          { status: 201 },
        );
      }),
    );

    renderModal({ defaultProjectId: "proj-1" });

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: /高级选项/ }));
    fireEvent.change(screen.getByLabelText(/访问令牌/), {
      target: { value: "wrong-secret-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("认证失败");
    expect(alert.textContent).not.toContain("wrong-secret-token");
    expect(alert.textContent).toContain("[已脱敏]");

    expect(useAuthStore.getState().token).toBe("yoao-session-jwt");
    expect(screen.queryByText("LOGIN_REDIRECTED")).toBeNull();
    expect(screen.getByTestId("route-probe").textContent).toBe("/plugins");
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0].auth_token).toBe("wrong-secret-token");

    fireEvent.change(screen.getByLabelText(/访问令牌/), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));
    expect(await screen.findByText(/不能全为空白字符/)).toBeTruthy();
    expect(receivedPayloads).toHaveLength(1);

    fireEvent.change(screen.getByLabelText(/访问令牌/), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));
    expect(
      await screen.findByText("该服务需要有效的 Bearer Token，认证失败后不会降级为匿名连接。"),
    ).toBeTruthy();
    expect(receivedPayloads).toHaveLength(1);

    fireEvent.change(screen.getByLabelText(/访问令牌/), {
      target: { value: "good-secret-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    expect(await screen.findByText("已在项目启用")).toBeTruthy();
    expect(receivedPayloads).toHaveLength(2);
    expect(receivedPayloads[1].auth_token).toBe("good-secret-token");

    fireEvent.click(screen.getByRole("button", { name: "前往项目试跑" }));
    expect(await screen.findByText("PREANNOTATE_WORKSPACE")).toBeTruthy();
    expect(screen.getByTestId("route-probe").textContent).toBe("/projects/proj-1/preannotate");
    expect(sessionStorage.getItem(`${TRIAL_BACKEND_STORAGE_PREFIX}proj-1`)).toBe("reg-auth-1");
  });

  it("resumes project enablement in place without duplicate registration when bind was interrupted or instance already exists", async () => {
    const connectSpy = vi.spyOn(adminMlIntegrationsApi, "connectService").mockResolvedValue({
      registry_id: "reg-persisted",
      pool_id: "pool-persisted",
      installation_id: null,
      name: "PersistedYOLO",
      normalized_url: "http://192.168.1.100:8080",
      state: "connected",
      version: "1.0.0",
      device: "cpu",
      models: [{ id: "yolo11s", display_name: "YOLO11s", task: "detect" }],
      is_interactive: false,
      project_id: "proj-1",
      project_enabled: false,
      reused_existing: false,
      next_step: "bind_project",
      bind_error: "项目服务池绑定请求超时，实例已登记，可继续启用。",
    });
    const setPoolSpy = vi.spyOn(mlBackendsApi, "setPoolEnablement").mockResolvedValue({
      pool: {
        id: "pool-persisted",
        name: "PersistedYOLO",
        enabled: true,
        legacy_instance_id: "reg-persisted",
        member_count: 1,
        routing_generation: 1,
      },
      enabled: true,
      default_variants: null,
    });

    renderModal({ defaultProjectId: "proj-1" });

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    expect(await screen.findByText("已登记 · 待启用项目")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("项目服务池绑定请求超时");
    expect(screen.queryByRole("button", { name: "前往项目试跑" })).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "仅重试项目启用" })[0]);

    await waitFor(() => {
      expect(setPoolSpy).toHaveBeenCalledWith("proj-1", "pool-persisted", { enabled: true });
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("已在项目启用")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "前往项目试跑" }));
    expect(await screen.findByText("PREANNOTATE_WORKSPACE")).toBeTruthy();
    expect(screen.getByTestId("route-probe").textContent).toBe("/projects/proj-1/preannotate");
  });

  it("verifies and resumes an already-registered resumable instance found by inspect via connectService resume_registry_id without bypassing /connect", async () => {
    vi.spyOn(adminMlIntegrationsApi, "inspectConnect").mockResolvedValue({
      status: "ready",
      normalized_url: "http://192.168.1.100:8080",
      latency_ms: 8,
      status_code: 200,
      message: null,
      requires_auth: false,
      strict_auth_required: false,
      security_profile: "default",
      suggested_name: "ExistingYOLO",
      plugin_id: null,
      version: "1.4.0",
      device: "cpu",
      logical_device: null,
      is_interactive: false,
      models: [{ id: "yolo11s", display_name: "YOLO11s", task: "detect" }],
      capabilities: null,
      managed_model_compatibility: [],
      managed_evaluation_supported: false,
      asset_manifest_sha256: null,
      missing_capabilities: [],
      existing_backend_id: "reg-existing",
      existing_backend_name: "ExistingYOLO",
      existing_pool_id: "pool-existing",
      existing_pool_enabled: true,
      existing_resumable: true,
    });
    const connectSpy = vi.spyOn(adminMlIntegrationsApi, "connectService").mockResolvedValue({
      registry_id: "reg-existing",
      pool_id: "pool-existing",
      installation_id: null,
      name: "ExistingYOLO",
      normalized_url: "http://192.168.1.100:8080",
      state: "connected",
      version: "1.4.0",
      device: "cpu",
      models: [{ id: "yolo11s", display_name: "YOLO11s", task: "detect" }],
      is_interactive: false,
      project_id: "proj-1",
      project_enabled: true,
      reused_existing: true,
      next_step: "ready",
      bind_error: null,
    });
    const setPoolSpy = vi.spyOn(mlBackendsApi, "setPoolEnablement");

    renderModal({ defaultProjectId: "proj-1" });

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检测服务" }));

    expect(await screen.findByText("已登记可续办")).toBeTruthy();
    const resumeBtn = screen.getByRole("button", { name: "继续启用已有实例" }) as HTMLButtonElement;
    expect(resumeBtn.disabled).toBe(false);

    fireEvent.click(resumeBtn);

    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          project_id: "proj-1",
          resume_registry_id: "reg-existing",
        }),
      );
    });
    expect(setPoolSpy).not.toHaveBeenCalled();
    expect(await screen.findByText("已在项目启用")).toBeTruthy();
  });

  it("surfaces 409 ml_backend_url_conflict on the form instead of masking it as connected, and resumes via /connect resume_registry_id without bypassing backend verification", async () => {
    const setPoolSpy = vi.spyOn(mlBackendsApi, "setPoolEnablement");
    const connectBodies: Array<Record<string, unknown>> = [];

    let conflictResumable = false;
    server.use(
      http.post("*/api/v1/admin/ml-integrations/connect", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        connectBodies.push(body);
        if (body.resume_registry_id === "reg-conflict-1") {
          return HttpResponse.json(
            {
              registry_id: "reg-conflict-1",
              pool_id: "pool-conflict-1",
              installation_id: null,
              name: "ExistingYOLO",
              normalized_url: "http://192.168.1.100:8080",
              state: "connected",
              version: "1.4.0",
              device: "cpu",
              models: [{ id: "yolo11s", display_name: "YOLO11s", task: "detect" }],
              is_interactive: false,
              project_id: "proj-1",
              project_enabled: true,
              reused_existing: true,
              next_step: "ready",
              bind_error: null,
            },
            { status: 201 },
          );
        }
        return HttpResponse.json(
          {
            detail: {
              error_code: "ml_backend_url_conflict",
              message: "该地址已连接为推理服务 (ExistingYOLO)",
              existing_registry_id: "reg-conflict-1",
              existing_pool_id: "pool-conflict-1",
              existing_backend_name: "ExistingYOLO",
              resumable: conflictResumable,
              next_step: conflictResumable ? "bind_project" : null,
            },
          },
          { status: 409 },
        );
      }),
    );

    renderModal({ defaultProjectId: "proj-1" });

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    const nonResumableAlert = await screen.findByRole("alert");
    expect(nonResumableAlert.textContent).toContain("该地址已连接为推理服务 (ExistingYOLO)");
    expect(screen.getByLabelText("服务地址")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /复用已有实例/ })).toBeNull();
    expect(screen.queryByText("已在项目启用")).toBeNull();

    conflictResumable = true;
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    const resumableBtn = await screen.findByRole("button", {
      name: "复用已有实例「ExistingYOLO」并启用项目",
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "该地址已连接为推理服务 (ExistingYOLO)",
    );
    expect(screen.getByLabelText("服务地址")).toBeTruthy();
    expect(setPoolSpy).not.toHaveBeenCalled();

    fireEvent.click(resumableBtn);

    await waitFor(() => {
      expect(connectBodies.some((b) => b.resume_registry_id === "reg-conflict-1")).toBe(true);
    });
    expect(setPoolSpy).not.toHaveBeenCalled();
    expect(await screen.findByText("已在项目启用")).toBeTruthy();
  });

  it("resumes health and project bind via resume_registry_id when user confirms resumable 409 with check_health_then_bind", async () => {
    const connectBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post("*/api/v1/admin/ml-integrations/connect", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        connectBodies.push(body);
        if (!body.resume_registry_id) {
          return HttpResponse.json(
            {
              detail: {
                error_code: "ml_backend_url_conflict",
                message: "该地址已连接为推理服务 (DrainedYOLO)",
                existing_registry_id: "reg-drained-1",
                existing_pool_id: "pool-drained-1",
                existing_backend_name: "DrainedYOLO",
                resumable: true,
                next_step: "check_health_then_bind",
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json(
          {
            registry_id: "reg-drained-1",
            pool_id: "pool-drained-1",
            installation_id: null,
            name: "DrainedYOLO",
            normalized_url: "http://192.168.1.100:8080",
            state: "connected",
            version: "1.0.0",
            device: "cpu",
            models: [{ id: "yolo11s", display_name: "YOLO11s", task: "detect" }],
            is_interactive: false,
            project_id: "proj-1",
            project_enabled: true,
            reused_existing: true,
            next_step: "ready",
            bind_error: null,
          },
          { status: 201 },
        );
      }),
    );

    renderModal({ defaultProjectId: "proj-1" });

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "192.168.1.100:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    const confirmBtn = await screen.findByRole("button", {
      name: "复用已有实例「DrainedYOLO」并启用项目",
    });
    expect(screen.getByRole("alert").textContent).toContain("DrainedYOLO");
    expect(connectBodies).toHaveLength(1);

    fireEvent.click(confirmBtn);

    expect(await screen.findByText("已在项目启用")).toBeTruthy();
    expect(connectBodies).toHaveLength(2);
    expect(connectBodies[1]).toMatchObject({
      address: "192.168.1.100:8080",
      project_id: "proj-1",
      resume_registry_id: "reg-drained-1",
    });
  });

  it("blocks connecting when inspect reports incompatible capabilities", async () => {
    vi.spyOn(adminMlIntegrationsApi, "inspectConnect").mockResolvedValue({
      status: "incompatible",
      normalized_url: "http://192.168.1.100:8080",
      latency_ms: 10,
      status_code: 200,
      message: "服务协议不兼容或缺少必要能力，无法注册。",
      requires_auth: false,
      strict_auth_required: false,
      security_profile: "default",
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

  it("shows on-demand availability note in personal edition without bulk project binding", async () => {
    vi.spyOn(pluginsApi, "listManageableProjects").mockResolvedValue({
      edition: "personal",
      items: [
        {
          id: "proj-1",
          name: "Demo Project",
          data_type: "image",
          compatible: true,
          incompatible_reason: null,
          already_enabled: false,
          explicitly_disabled: false,
        },
      ],
    });
    const connectSpy = vi.spyOn(adminMlIntegrationsApi, "connectService").mockResolvedValue({
      registry_id: "reg-personal",
      pool_id: "pool-personal",
      installation_id: null,
      name: "PersonalYOLO",
      normalized_url: "http://127.0.0.1:8080",
      state: "connected",
      version: "1.0.0",
      device: "cpu",
      models: [],
      is_interactive: false,
      project_id: null,
      project_enabled: false,
      reused_existing: false,
      next_step: "ready",
      bind_error: null,
    });

    renderModal({ defaultProjectId: "proj-1", edition: "personal" });

    expect(await screen.findByText(/个人版模式：连接并启用后/)).toBeTruthy();
    expect(screen.queryByLabelText(/Demo Project/)).toBeNull();

    fireEvent.change(screen.getByLabelText("服务地址"), {
      target: { value: "127.0.0.1:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "连接并启用" }));

    await waitFor(() => {
      expect(connectSpy).toHaveBeenCalledWith({
        address: "127.0.0.1:8080",
      });
    });
  });

  it("requires reconnecting a historical instance through a plugin", () => {
    renderModal({
      backend: {
        id: "reg-legacy",
        name: "Legacy",
        url: "http://localhost:8080",
        auth_method: "none",
        gpu_resource_id: null,
        vram_budget_mb: null,
        eviction_priority: 0,
      },
    });

    expect(screen.getByText(/请在插件市场连接推理服务/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  });

  it("supports scheduling edit and in-place direct credential update in unified edit mode", async () => {
    vi.spyOn(adminMlIntegrationsApi, "gpuResources").mockResolvedValue({
      global_desired_mode: "enforce",
      rollout_enabled: true,
      runtime_ready: true,
      observe_runtime_ready: true,
      enforce_runtime_ready: true,
      resources: [],
      diagnostics: [],
    });
    const credsSpy = vi
      .spyOn(adminInferencePluginsApi, "updateDirectCredentials")
      .mockResolvedValue({
        registry_id: "reg-direct-1",
        installation: {
          installation_id: "inst-direct-1",
          revision: 4,
          status: "active",
          execution_mode: "direct",
        },
      } as never);
    const schedSpy = vi.spyOn(adminInferencePluginsApi, "configureScheduling").mockResolvedValue({
      registry_id: "reg-direct-1",
      installation: {
        installation_id: "inst-direct-1",
        revision: 5,
        status: "active",
        execution_mode: "direct",
      },
    } as never);

    renderModal({
      backend: {
        id: "reg-direct-1",
        name: "DirectYOLO",
        url: "http://10.0.0.5:8080",
        auth_method: "token",
        gpu_resource_id: null,
        vram_budget_mb: null,
        eviction_priority: 0,
        plugin: {
          id: "inst-direct-1",
          revision: 3,
          active: true,
          executionMode: "direct",
          maxConcurrency: 4,
          activePoolId: "pool-direct-1",
        },
      },
    });

    fireEvent.change(screen.getByLabelText("新的 Bearer Token"), {
      target: { value: "rotated-secret-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "验证并更新凭据" }));

    await waitFor(() => {
      expect(credsSpy).toHaveBeenCalledWith("inst-direct-1", {
        expected_revision: 3,
        auth_token: "rotated-secret-token",
      });
    });
    expect(await screen.findByText(/访问凭据已通过探活验证并更新/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("最大并发"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(schedSpy).toHaveBeenCalledWith("inst-direct-1", {
        expected_revision: 4,
        name: "DirectYOLO",
        gpu_resource_id: null,
        vram_budget_mb: null,
        eviction_priority: 0,
        max_concurrency: 8,
      });
    });
  });
});
