import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authApi, type MeResponse } from "@/api/auth";
import { registerLocalSessionBootstrapProvider } from "@/api/localSession";
import { useAuthStore } from "@/stores/authStore";
import { RequireAuth } from "./RequireAuth";

const user: MeResponse = {
  id: "u1",
  email: "anno@example.com",
  name: "Anno",
  role: "employee",
  group_name: null,
  status: "active",
  created_at: "2026-05-10T00:00:00Z",
};

function LoginProbe() {
  const location = useLocation();
  return <div data-testid="login-probe" data-state={JSON.stringify(location.state ?? null)} />;
}

function renderProtected() {
  return render(
    <MemoryRouter initialEntries={["/datasets"]}>
      <Routes>
        <Route
          path="/datasets"
          element={
            <RequireAuth>
              <div>DATASETS</div>
            </RequireAuth>
          }
        />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

function loginState(): unknown {
  return JSON.parse(screen.getByTestId("login-probe").getAttribute("data-state") ?? "null");
}

describe("RequireAuth 主动退出标记", () => {
  beforeEach(() => {
    registerLocalSessionBootstrapProvider(null);
    useAuthStore.getState().setAuth("jwt", user);
  });

  afterEach(() => {
    registerLocalSessionBootstrapProvider(null);
    vi.restoreAllMocks();
  });

  it("主动退出(reason=proactive)→ /login 不携带 state.from", () => {
    renderProtected();
    expect(screen.getByText("DATASETS")).toBeInTheDocument();

    act(() => {
      useAuthStore.getState().logout({ reason: "proactive" });
    });

    expect(screen.getByTestId("login-probe")).toBeInTheDocument();
    expect(loginState()).toBeNull();
  });

  it("会话过期(默认 reason=expired)→ /login 携带 state.from 保留业务页", () => {
    renderProtected();

    act(() => {
      useAuthStore.getState().logout();
    });

    expect(screen.getByTestId("login-probe")).toBeInTheDocument();
    const state = loginState() as { from?: { pathname?: string } } | null;
    expect(state?.from?.pathname).toBe("/datasets");
  });

  it("主动退出后恢复认证,不影响之后的会话过期跳转", () => {
    const { unmount } = renderProtected();

    act(() => {
      useAuthStore.getState().logout({ reason: "proactive" });
    });
    expect(loginState()).toBeNull();
    unmount();

    useAuthStore.getState().setAuth("jwt2", user);
    renderProtected();
    expect(screen.getByText("DATASETS")).toBeInTheDocument();

    act(() => {
      useAuthStore.getState().logout();
    });
    const state = loginState() as { from?: { pathname?: string } } | null;
    expect(state?.from?.pathname).toBe("/datasets");
  });
});

describe("RequireAuth D2a 本地自动会话引导", () => {
  const personalUser: MeResponse = {
    id: "local-u1",
    email: "local@yoao.personal",
    name: "本地用户",
    role: "super_admin",
    edition: "personal",
    group_name: null,
    status: "active",
    created_at: "2026-05-10T00:00:00Z",
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    registerLocalSessionBootstrapProvider(null);
    useAuthStore.getState().logout({ reason: "expired" });
    useAuthStore.getState().clearLogoutReason();
    useAuthStore.getState().resetLocalBootstrap();
  });

  afterEach(() => {
    registerLocalSessionBootstrapProvider(null);
    vi.restoreAllMocks();
  });

  it("在桌面/宿主本地会话模式下自动换取会话并进入工作区，且不持久化启动凭据", async () => {
    const consumeBootstrapToken = vi.fn().mockResolvedValueOnce("yoao_lbt.secret-launch-token");
    registerLocalSessionBootstrapProvider({ consumeBootstrapToken });

    const exchangeSpy = vi
      .spyOn(authApi, "exchangeLocalSession")
      .mockResolvedValue({ access_token: "local-jwt-1", token_type: "bearer" });
    const meSpy = vi.spyOn(authApi, "me").mockResolvedValue(personalUser);

    renderProtected();

    expect(await screen.findByText("DATASETS")).toBeInTheDocument();
    expect(consumeBootstrapToken).toHaveBeenCalledTimes(1);
    expect(exchangeSpy).toHaveBeenCalledWith("yoao_lbt.secret-launch-token");
    expect(meSpy).toHaveBeenCalledWith("local-jwt-1");

    expect(JSON.stringify(localStorage)).not.toContain("yoao_lbt.secret-launch-token");
    expect(JSON.stringify(sessionStorage)).not.toContain("yoao_lbt.secret-launch-token");
  });

  it("启动凭据换取失败时回退到 /login，绝不静默放行", async () => {
    registerLocalSessionBootstrapProvider({
      consumeBootstrapToken: vi.fn().mockResolvedValue("yoao_lbt.expired"),
    });
    vi.spyOn(authApi, "exchangeLocalSession").mockRejectedValue(
      new Error("bootstrap_token_expired"),
    );

    renderProtected();

    await waitFor(() => {
      expect(screen.getByTestId("login-probe")).toBeInTheDocument();
    });
    expect(useAuthStore.getState().token).toBeNull();
  });

  it("团队版无本地引导提供者时直接跳转 /login，不发起本地换取请求", () => {
    const exchangeSpy = vi.spyOn(authApi, "exchangeLocalSession");
    renderProtected();

    expect(screen.getByTestId("login-probe")).toBeInTheDocument();
    expect(exchangeSpy).not.toHaveBeenCalled();
  });
});
