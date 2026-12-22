import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiError, apiClient, isUpstreamServiceAuthError } from "./client";
import { RequireAuth } from "@/components/routing/RequireAuth";
import { server } from "@/mocks/server";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser, resetAuthUser } from "@/test/auth";

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function renderProtectedShell(initialPath = "/plugins") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route
          path="/plugins"
          element={
            <RequireAuth>
              <div>
                <span>PLUGIN_MARKET_ACTIVE</span>
                <LocationDisplay />
              </div>
            </RequireAuth>
          }
        />
        <Route
          path="/login"
          element={
            <div>
              <span>LOGIN_SCREEN</span>
              <LocationDisplay />
            </div>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("apiClient upstream plugin auth vs platform session 401", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("platform-jwt-token", createTestUser({ role: "super_admin" }));
  });

  afterEach(() => {
    cleanup();
    resetAuthUser();
    localStorage.removeItem("token");
  });

  it("identifies upstream inference/plugin service auth error payloads accurately", () => {
    expect(
      isUpstreamServiceAuthError({
        error_code: "inference_auth_failed",
        upstream_status_code: 401,
        message: "访问令牌认证失败",
      }),
    ).toBe(true);
    expect(
      isUpstreamServiceAuthError({
        error_code: "inference_auth_required",
        upstream_status_code: 403,
      }),
    ).toBe(true);
    expect(
      isUpstreamServiceAuthError({
        error_code: "strict_mode_requires_auth",
      }),
    ).toBe(true);
    expect(
      isUpstreamServiceAuthError({
        error_code: "plugin_auth_required",
      }),
    ).toBe(true);
    expect(
      isUpstreamServiceAuthError({
        error_code: "plugin_auth_failed",
      }),
    ).toBe(true);
    expect(
      isUpstreamServiceAuthError({
        reason: "backend_auth_failed",
      }),
    ).toBe(true);

    expect(isUpstreamServiceAuthError("无效的认证凭据")).toBe(false);
    expect(isUpstreamServiceAuthError({ code: "content_authority_revoked" })).toBe(false);
    expect(isUpstreamServiceAuthError(null)).toBe(false);
  });

  it("preserves YOAO platform session and mounted route when connect or runtime returns upstream plugin 401/403/422/502", async () => {
    renderProtectedShell("/plugins");
    expect(screen.getByText("PLUGIN_MARKET_ACTIVE")).toBeInTheDocument();

    for (const status of [422, 502, 401, 403] as const) {
      server.use(
        http.post("*/api/v1/admin/ml-integrations/connect", () =>
          HttpResponse.json(
            {
              detail: {
                error_code: "inference_auth_failed",
                upstream_status_code: 401,
                message: "访问令牌认证失败，不会降级为匿名连接。",
              },
            },
            { status },
          ),
        ),
      );

      let caught: unknown;
      try {
        await apiClient.silentPost("/admin/ml-integrations/connect", {
          address: "192.168.1.100:8080",
          auth_token: "wrong-plugin-token",
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.status).toBe(status);
      expect(apiErr.code).toBe("inference_auth_failed");
      expect(apiErr.isServiceAuthError).toBe(true);
      expect(useAuthStore.getState().token).toBe("platform-jwt-token");
      expect(useAuthStore.getState().session.status).toBe("authenticated");
      expect(localStorage.getItem("token")).toBe("platform-jwt-token");
      expect(screen.getByText("PLUGIN_MARKET_ACTIVE")).toBeInTheDocument();
      expect(screen.queryByText("LOGIN_SCREEN")).not.toBeInTheDocument();
    }
  });

  it("terminates YOAO platform session and redirects RequireAuth to /login on real platform 401", async () => {
    renderProtectedShell("/plugins");
    expect(screen.getByText("PLUGIN_MARKET_ACTIVE")).toBeInTheDocument();

    server.use(
      http.get("*/api/v1/admin/ml-integrations/all", () =>
        HttpResponse.json(
          { detail: "无效的认证凭据" },
          {
            status: 401,
            headers: { "WWW-Authenticate": "Bearer" },
          },
        ),
      ),
    );

    await expect(apiClient.get("/admin/ml-integrations/all")).rejects.toMatchObject({
      status: 401,
    });

    await waitFor(() => {
      expect(useAuthStore.getState().token).toBeNull();
      expect(useAuthStore.getState().session).toEqual({
        status: "anonymous",
        logoutReason: "expired",
      });
      expect(screen.getByText("LOGIN_SCREEN")).toBeInTheDocument();
    });
  });
});
