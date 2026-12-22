import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pluginSettingsApi, type PluginSettingsResponse } from "@/api/pluginSettings";
import { PluginSecuritySettingsSection } from "./PluginSecuritySettingsSection";

const MOCK_SETTINGS: PluginSettingsResponse = {
  version: "v1-abc",
  readiness: {
    inference_plugin_encryption_key_configured: true,
    notification_channel_encryption_key_configured: false,
    training_enabled: true,
    training_heartbeat_timeout_seconds: 60,
    notification_channel_verify_rate_limit_per_minute: 5,
    notification_channel_sweep_interval_seconds: 10,
  },
  allowlists: [
    {
      key: "inference_plugin_private_host_allowlist",
      group: "inference",
      label: "直连推理私网主机白名单",
      env_var: "INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST",
      description: "放行私网推理主机",
      entries: ["10.0.1.0/24"],
      deployment_default: [],
      source: "database",
      updated_at: "2026-12-14T00:00:00Z",
      updated_by: "admin",
    },
    {
      key: "inference_plugin_loopback_host_allowlist",
      group: "inference",
      label: "直连推理本机回环白名单",
      env_var: "INFERENCE_PLUGIN_LOOPBACK_HOST_ALLOWLIST",
      description: "仅本机调试直连推理服务时显式放行",
      entries: [],
      deployment_default: [],
      source: "deployment",
      updated_at: null,
      updated_by: null,
    },
    {
      key: "personal_notification_egress_host_allowlist",
      group: "notification_channel",
      label: "个人自定义 Webhook 公网域名白名单",
      env_var: "PERSONAL_NOTIFICATION_EGRESS_HOST_ALLOWLIST",
      description: "放行个人自定义 HTTPS Webhook 公网域名",
      entries: [],
      deployment_default: [],
      source: "deployment",
      updated_at: null,
      updated_by: null,
    },
    {
      key: "plugin_catalog_source_host_allowlist",
      group: "catalog",
      label: "URL 第三方插件源白名单",
      env_var: "PLUGIN_CATALOG_SOURCE_HOST_ALLOWLIST",
      description: "放行内网 Git 仓库",
      entries: [],
      deployment_default: [],
      source: "deployment",
      updated_at: null,
      updated_by: null,
    },
  ],
};

function renderSection() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/settings?section=system#plugin-egress-allowlists"]}>
        <PluginSecuritySettingsSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PluginSecuritySettingsSection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(pluginSettingsApi, "get").mockResolvedValue(MOCK_SETTINGS);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders readiness badges and saves an added allowlist entry with expected_version", async () => {
    const updateSpy = vi
      .spyOn(pluginSettingsApi, "updateAllowlists")
      .mockResolvedValue(MOCK_SETTINGS);

    renderSection();

    expect(await screen.findByText("推理插件密钥 已配置")).toBeTruthy();
    expect(screen.getByText("通知渠道密钥 未配置")).toBeTruthy();
    expect(screen.queryByText(/格式适配器密钥/)).toBeNull();
    expect(screen.queryByRole("radio", { name: "格式适配器" })).toBeNull();
    expect(screen.getByText("10.0.1.0/24")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("添加条目到直连推理私网主机白名单"), {
      target: { value: ".corp.local" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: "添加" })[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "保存覆盖" })[0]);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({
        expected_version: "v1-abc",
        allowlists: {
          inference_plugin_private_host_allowlist: ["10.0.1.0/24", ".corp.local"],
        },
      });
    });
  });

  it("rejects loopback entries in non-loopback allowlists before calling API", async () => {
    const updateSpy = vi.spyOn(pluginSettingsApi, "updateAllowlists");
    renderSection();

    await screen.findByText("10.0.1.0/24");
    fireEvent.change(screen.getByLabelText("添加条目到直连推理私网主机白名单"), {
      target: { value: "127.0.0.1" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: "添加" })[0]);

    expect(await screen.findByText(/不允许放行回环地址/)).toBeTruthy();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("allows loopback entries in inference_plugin_loopback_host_allowlist", async () => {
    const updateSpy = vi
      .spyOn(pluginSettingsApi, "updateAllowlists")
      .mockResolvedValue(MOCK_SETTINGS);
    renderSection();

    await screen.findByText("10.0.1.0/24");
    fireEvent.change(await screen.findByLabelText("添加条目到直连推理本机回环白名单"), {
      target: { value: "127.0.0.1" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: "添加" })[1]);
    fireEvent.click(screen.getAllByRole("button", { name: "保存覆盖" })[1]);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({
        expected_version: "v1-abc",
        allowlists: {
          inference_plugin_loopback_host_allowlist: ["127.0.0.1"],
        },
      });
    });
  });

  it("distinguishes effective LAN mode from legacy display-only lan profile", async () => {
    vi.spyOn(pluginSettingsApi, "get").mockResolvedValue({
      ...MOCK_SETTINGS,
      readiness: {
        ...MOCK_SETTINGS.readiness,
        plugin_security_profile: "lan",
        plugin_lan_policy_enabled: false,
        effective_inference_security_profile: "strict",
      },
    });
    renderSection();
    expect(await screen.findByText("推理出网档位 旧版 lan 标识 · 按严格模式执行")).toBeTruthy();
    expect(screen.getByText(/PLUGIN_LAN_POLICY_ENABLED=true/)).toBeTruthy();

    cleanup();
    vi.spyOn(pluginSettingsApi, "get").mockResolvedValue({
      ...MOCK_SETTINGS,
      readiness: {
        ...MOCK_SETTINGS.readiness,
        plugin_security_profile: "lan",
        plugin_lan_policy_enabled: true,
        effective_inference_security_profile: "lan",
      },
    });
    renderSection();
    expect(await screen.findByText("推理出网档位 局域网 (lan) · 已生效")).toBeTruthy();
  });

  it("shows only personal egress allowlist under notification_channel and omits deleted service allowlists", async () => {
    vi.spyOn(pluginSettingsApi, "get").mockResolvedValue({
      ...MOCK_SETTINGS,
      allowlists: [
        ...MOCK_SETTINGS.allowlists,
        {
          key: "notification_channel_host_allowlist" as never,
          group: "notification_channel",
          label: "通知渠道私网主机白名单",
          env_var: "NOTIFICATION_CHANNEL_HOST_ALLOWLIST",
          description: "legacy",
          entries: [],
          deployment_default: [],
          source: "deployment",
          updated_at: null,
          updated_by: null,
        },
        {
          key: "notification_channel_allow_insecure_http_hosts" as never,
          group: "notification_channel",
          label: "通知渠道明文 HTTP 主机",
          env_var: "NOTIFICATION_CHANNEL_ALLOW_INSECURE_HTTP_HOSTS",
          description: "legacy",
          entries: [],
          deployment_default: [],
          source: "deployment",
          updated_at: null,
          updated_by: null,
        },
      ],
    });
    renderSection();
    await screen.findByText("10.0.1.0/24");
    fireEvent.click(screen.getByRole("radio", { name: "通知渠道" }));
    expect(await screen.findByText("个人自定义 Webhook 公网域名白名单")).toBeTruthy();
    expect(screen.queryByText("通知渠道私网主机白名单")).toBeNull();
    expect(screen.queryByText("通知渠道明文 HTTP 主机")).toBeNull();
  });
});
