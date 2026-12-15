import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeResponse } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { SettingsApiKeysPage } from "./SettingsApiKeysPage";
import { SettingsNotificationsPage } from "./SettingsNotificationsPage";
import { SettingsProfilePage } from "./SettingsProfilePage";
import { SettingsRoute } from "./SettingsRoute";
import { SettingsSystemPage } from "./SettingsSystemPage";

vi.mock("@/components/users/ApiKeysPanel", () => ({
  ApiKeysPanel: () => <div data-testid="api-keys-panel" />,
}));

vi.mock("@/components/notifications/NotificationPreferencesPanel", () => ({
  NotificationPreferencesPanel: () => <div data-testid="notification-preferences-panel" />,
}));

vi.mock("./SystemSettingsSection", () => ({
  SystemSettingsSection: () => <div data-testid="system-settings-section" />,
}));

vi.mock("@/hooks/useUnsavedSettingsGuard", () => ({
  useUnsavedSettingsGuard: vi.fn(),
}));

const adminUser: MeResponse = {
  id: "admin-1",
  email: "admin@example.com",
  name: "超级管理员",
  role: "super_admin",
  group_name: null,
  status: "active",
  created_at: "2026-01-01T00:00:00Z",
};

function LocationEcho() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</output>
  );
}

function renderSettingsRoute(initialEntry: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationEcho />
        <Routes>
          <Route path="/settings" element={<SettingsRoute />} />
          <Route path="/settings/profile" element={<SettingsProfilePage />} />
          <Route path="/settings/apikeys" element={<SettingsApiKeysPage />} />
          <Route path="/settings/notifications" element={<SettingsNotificationsPage />} />
          <Route path="/settings/system" element={<SettingsSystemPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Settings independent pages", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("jwt", adminUser);
  });

  afterEach(() => {
    cleanup();
  });

  it.each([
    ["/settings/profile", "个人资料"],
    ["/settings/apikeys", "API 密钥"],
    ["/settings/notifications", "通知偏好"],
    ["/settings/system", "高级设置"],
  ])("renders %s as an independent page with matching heading", async (path, heading) => {
    renderSettingsRoute(path);
    expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(path);
  });

  it.each([
    ["/settings", "/settings/profile", "个人资料"],
    ["/settings?section=apikeys", "/settings/apikeys", "API 密钥"],
    ["/settings?section=notifications", "/settings/notifications", "通知偏好"],
    [
      "/settings?section=system&tab=runtime#plugin-egress-allowlists",
      "/settings/system?tab=runtime#plugin-egress-allowlists",
      "高级设置",
    ],
  ])(
    "redirects legacy %s to %s while preserving query and hash",
    async (legacy, target, heading) => {
      renderSettingsRoute(legacy);
      expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeVisible();
      expect(screen.getByTestId("location")).toHaveTextContent(target);
    },
  );

  it("redirects non-super_admin users from /settings/system to /settings/profile", async () => {
    useAuthStore.getState().setAuth("jwt", { ...adminUser, role: "employee" });
    renderSettingsRoute("/settings/system");
    expect(await screen.findByRole("heading", { level: 1, name: "个人资料" })).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent("/settings/profile");
  });
});
