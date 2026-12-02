import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import { useAuthStore } from "@/stores/authStore";
import type { MeResponse } from "@/api/auth";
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
    useAuthStore.getState().setAuth("jwt", user);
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
