import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pluginSettingsApi, type PluginSettingsResponse } from "@/api/pluginSettings";
import { PluginSecuritySettingsSection } from "./PluginSecuritySettingsSection";

const DEFAULT_SETTINGS: PluginSettingsResponse = {
  version: "v1-default",
  readiness: {
    plugin_security_profile: "default",
    trusted_internal_networks: [],
    training_enabled: true,
    training_heartbeat_timeout_seconds: 60,
    notification_channel_verify_rate_limit_per_minute: 5,
    notification_channel_sweep_interval_seconds: 10,
  },
};

function renderSection() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/settings/system?tab=runtime"]}>
        <PluginSecuritySettingsSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PluginSecuritySettingsSection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(pluginSettingsApi, "get").mockResolvedValue(DEFAULT_SETTINGS);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders concise read-only runtime status in default mode without allowlist or key clutter", async () => {
    renderSection();

    expect(await screen.findByText("在线学习与训练执行器 已开启")).toBeTruthy();
    expect(screen.getByText("训练心跳超时：60 秒")).toBeTruthy();
    expect(screen.getByText("通知地址验证限流：5 次/分钟")).toBeTruthy();
    expect(screen.getByText("通知投递巡检间隔：10 秒")).toBeTruthy();
    expect(screen.queryByText(/严格安全模式/)).toBeNull();
    expect(screen.queryByText(/推理插件密钥/)).toBeNull();
    expect(screen.queryByText(/通知渠道密钥/)).toBeNull();
    expect(screen.queryByText(/PLUGIN_LAN_POLICY_ENABLED/)).toBeNull();
    expect(screen.queryByRole("button", { name: /保存覆盖/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /一键放行/ })).toBeNull();
  });

  it("renders quiet read-only strict mode note with trusted_internal_networks when profile is strict", async () => {
    vi.spyOn(pluginSettingsApi, "get").mockResolvedValue({
      version: "v1-strict",
      readiness: {
        ...DEFAULT_SETTINGS.readiness,
        plugin_security_profile: "strict",
        trusted_internal_networks: ["10.0.0.0/8", "172.16.0.0/12"],
      },
    });

    renderSection();

    expect(await screen.findByText(/严格安全模式/)).toBeTruthy();
    expect(screen.getByText("10.0.0.0/8")).toBeTruthy();
    expect(screen.getByText("172.16.0.0/12")).toBeTruthy();
  });
});
