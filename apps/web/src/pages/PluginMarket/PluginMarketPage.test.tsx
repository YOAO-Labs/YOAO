import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginMarketPage } from "./PluginMarketPage";
import { ActiveThemePluginHost } from "./ActiveThemePluginHost";
import { authApi } from "@/api/auth";
import { pluginsApi } from "@/api/plugins";
import { notificationChannelsApi } from "@/api/notificationChannels";
import { adminInferencePluginsApi } from "@/api/adminInferencePlugins";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { adminFormatAdaptersApi } from "@/api/adminFormatAdapters";
import { useAuthStore } from "@/stores/authStore";

function renderMarket(initialEntry = "/plugins") {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <ActiveThemePluginHost />
        <Routes>
          <Route path="/plugins" element={<PluginMarketPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PluginMarketPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.getElementById("yoao-active-theme-plugin")?.remove();
    useAuthStore.setState({
      user: {
        id: "u-annotator",
        username: "annotator",
        display_name: "标注员甲",
        email: "annotator@example.com",
        role: "annotator",
        is_active: true,
        permissions: [],
      } as never,
    });

    vi.spyOn(authApi, "getPreferences").mockResolvedValue({
      ui: {
        active_theme_plugin: null,
        installed_frontend_plugins: [],
        custom_url_plugins: [],
      },
    } as never);
    vi.spyOn(authApi, "updatePreferences").mockResolvedValue({} as never);
    vi.spyOn(pluginsApi, "getCatalogStatus").mockResolvedValue([]);
    vi.spyOn(notificationChannelsApi, "listUserChannels").mockResolvedValue([]);
    vi.spyOn(adminInferencePluginsApi, "list").mockResolvedValue([]);
    vi.spyOn(adminTrainerPluginsApi, "list").mockResolvedValue([]);
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue([]);
    vi.spyOn(notificationChannelsApi, "listAdmin").mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    document.getElementById("yoao-active-theme-plugin")?.remove();
  });

  it("renders official catalog for annotator and opens README detail view on card click", async () => {
    renderMarket("/plugins");

    const card = await screen.findByText("Gruvbox");
    expect(card).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /平台实例治理/ })).toBeNull();

    fireEvent.click(card);

    await waitFor(() => {
      expect(screen.getByText("README 文档")).toBeTruthy();
    });
    expect(screen.getByText(/yoao\.theme\.gruvbox/)).toBeTruthy();
  });

  it("persists personal theme selection via authApi.updatePreferences and injects dual-mode theme CSS", async () => {
    renderMarket("/plugins");

    const enableButton = await waitFor(
      () => {
        const btn = document.querySelector<HTMLButtonElement>(
          'button[aria-label="启用主题：GitHub"]',
        );
        expect(btn).not.toBeNull();
        return btn!;
      },
      { timeout: 500 },
    );
    fireEvent.click(enableButton);

    await waitFor(
      () => {
        expect(authApi.updatePreferences).toHaveBeenCalledWith(
          expect.objectContaining({
            ui: expect.objectContaining({
              active_theme_plugin: "yoao.theme.github",
            }),
          }),
        );
      },
      { timeout: 500 },
    );
    const styleEl = document.getElementById("yoao-active-theme-plugin");
    expect(styleEl).not.toBeNull();
    expect(styleEl?.textContent).toContain('[data-theme="light"]');
    expect(styleEl?.textContent).toContain('[data-theme="dark"]');
  });

  it("inspects third-party URL via pluginsApi.inspectUrl", async () => {
    vi.spyOn(pluginsApi, "inspectUrl").mockResolvedValue({
      ok: true,
      source_url: "https://example.com/my-theme",
      normalized_source: "https://example.com/my-theme/manifest.json",
      files: [
        {
          path: "manifest.json",
          role_label: "插件清单",
          required: true,
          status: "valid",
          detail: "yoao-extension-manifest/v1",
        },
        {
          path: "README.zh-CN.md",
          role_label: "中文文档",
          required: false,
          status: "valid",
          detail: "中文文档",
        },
      ],
      manifest: {
        manifest_schema: "yoao-extension-manifest/v1",
        plugin_id: "acme.theme.forest",
        display_name: "森林护眼主题",
        version: "1.0.0",
        extension_point: "theme",
        protocol_version: "yoao-theme/v1",
        capabilities: ["ui.theme.tokens"],
        publisher: "Acme",
        license: "MIT",
        description: "森林护眼暗色主题",
      },
      readme_markdown: "# 森林护眼主题\n\n安全声明式主题。",
      theme_tokens: {
        dark: {
          "--sc-surface": "#101815",
          "--sc-surface-1": "#15211d",
          "--sc-surface-2": "#1c2b26",
          "--sc-surface-3": "#243630",
          "--sc-bg": "#0b110f",
          "--sc-primary": "#34d399",
          "--sc-border": "#2a3e37",
        },
      },
    });

    renderMarket("/plugins");

    const openUrlBtn = await screen.findByRole("button", { name: /从 URL 安装/ });
    fireEvent.click(openUrlBtn);

    const urlInput = await screen.findByLabelText(/Git 仓库地址、子路径或 manifest\.json 清单链接/);
    fireEvent.change(urlInput, { target: { value: "https://example.com/my-theme" } });

    const inspectBtn = screen.getByRole("button", { name: /检测仓库清单/ });
    fireEvent.click(inspectBtn);

    await waitFor(() => {
      expect(pluginsApi.inspectUrl).toHaveBeenCalledWith("https://example.com/my-theme");
    });

    expect(await screen.findByText("森林护眼主题")).toBeTruthy();
  });

  it("shows super_admin governance tab and degrades gracefully when one domain fails", async () => {
    useAuthStore.setState({
      user: {
        id: "u-admin",
        username: "admin",
        display_name: "超级管理员",
        email: "admin@example.com",
        role: "super_admin",
        is_active: true,
        permissions: [],
      } as never,
    });

    vi.spyOn(adminTrainerPluginsApi, "list").mockRejectedValue(new Error("trainer service down"));

    renderMarket("/plugins?tab=governance");

    expect(await screen.findByRole("tab", { name: /平台实例治理/ })).toBeTruthy();
    expect(await screen.findByText(/trainer service down/)).toBeTruthy();
  });
});
