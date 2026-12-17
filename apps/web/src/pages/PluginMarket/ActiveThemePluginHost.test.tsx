import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authApi, type UserPreferences } from "@/api/auth";
import {
  useUserPreferences,
  userPreferencesQueryKey,
} from "@/pages/Workbench/state/useUserPreferences";
import { useAuthStore } from "@/stores/authStore";

import { ActiveThemePluginHost } from "./ActiveThemePluginHost";
import { mergePersonalPluginPreferences } from "./pluginMarketTypes";

function PreferencesProbe() {
  const { prefs } = useUserPreferences();
  return <div data-testid="prefs-loaded">{prefs ? "yes" : "no"}</div>;
}

describe("ActiveThemePluginHost", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.getElementById("yoao-active-theme-plugin")?.remove();
    useAuthStore.setState({
      token: "test-token",
      user: {
        id: "user-1",
        username: "tester",
        display_name: "Tester",
        email: "tester@example.com",
        role: "annotator",
        is_active: true,
        permissions: [],
      } as never,
    });
  });

  afterEach(() => {
    document.getElementById("yoao-active-theme-plugin")?.remove();
  });

  it("shares the user preferences query cache with useUserPreferences so preferences are fetched once", async () => {
    const getPreferences = vi.spyOn(authApi, "getPreferences").mockResolvedValue({
      ui: {
        active_theme_plugin: null,
        installed_frontend_plugins: [],
        custom_url_plugins: [],
      },
      workbench: { layout: { workspace: { engine: "dockview@8", contexts: {} } } },
    } as unknown as UserPreferences);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { getByTestId } = render(
      <QueryClientProvider client={queryClient}>
        <ActiveThemePluginHost />
        <PreferencesProbe />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(getByTestId("prefs-loaded").textContent).toBe("yes"));
    expect(getPreferences).toHaveBeenCalledTimes(1);

    const cached = queryClient.getQueryData<UserPreferences>(userPreferencesQueryKey("user-1"));
    const merged = mergePersonalPluginPreferences(cached, {
      active_theme_plugin: "theme-ocean",
      installed_frontend_plugins: ["theme-ocean"],
      custom_url_plugins: [],
    });
    expect(merged.workbench).toEqual(cached?.workbench);
    expect(merged.ui?.active_theme_plugin).toBe("theme-ocean");
  });
});
