import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NotificationChannelOrgConfigPanel } from "./NotificationChannelOrgConfigPanel";
import type { NotificationChannelAdminRecord } from "./pluginMarketTypes";

function makeOrgChannel(
  overrides: Partial<NotificationChannelAdminRecord> = {},
): NotificationChannelAdminRecord {
  return {
    id: "ch-wecom-1",
    channel_id: "wecom_dm",
    display_name: "企业微信应用通知",
    description: null,
    homepage: null,
    source_tier: "official",
    mode: "builtin_org",
    builtin_driver: "wecom_dm",
    status: "disabled",
    revision: 1,
    protocol_version: "yoao-builtin-org-channel/v1",
    capabilities: ["deliver", "verify_address"],
    address_schema: { type: "object", properties: {}, required: [] },
    config_schema: null,
    has_config: false,
    config_hint: null,
    needs_reauth: false,
    rate_limit_per_minute: 60,
    consecutive_auth_errors: 0,
    updated_at: "2026-12-22T00:00:00Z",
    ...overrides,
  };
}

describe("NotificationChannelOrgConfigPanel", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders WeCom fallback fields, validates positive integer AgentId, and saves credentials", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onProbe = vi.fn();
    render(
      <NotificationChannelOrgConfigPanel
        channel={makeOrgChannel()}
        onSaveConfig={onSave}
        onProbe={onProbe}
      />,
    );

    const corpIdInput = screen.getByLabelText(/CorpID/);
    const agentIdInput = screen.getByLabelText(/AgentId/);
    const secretInput = screen.getByLabelText(/Secret/);
    expect(secretInput).toHaveAttribute("type", "password");
    expect(screen.getByRole("button", { name: "验证凭据连通性" })).toBeDisabled();

    fireEvent.change(corpIdInput, { target: { value: "ww1234567890" } });
    fireEvent.change(agentIdInput, { target: { value: "not-a-number" } });
    fireEvent.change(secretInput, { target: { value: "wecom_secret_value" } });
    fireEvent.click(screen.getByRole("button", { name: "保存组织凭据" }));

    expect(await screen.findByText("企业微信 AgentId 必须为正整数。")).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(agentIdInput, { target: { value: "1000002" } });
    fireEvent.click(screen.getByRole("button", { name: "保存组织凭据" }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith("wecom_dm", {
        corp_id: "ww1234567890",
        agent_id: "1000002",
        secret: "wecom_secret_value",
      });
    });
  });

  it("shows needs_reauth warning, masked config_hint, blocks enable until reauth, and displays probe failure", () => {
    const onToggle = vi.fn();
    render(
      <NotificationChannelOrgConfigPanel
        channel={makeOrgChannel({
          channel_id: "feishu_dm",
          builtin_driver: "feishu_dm",
          display_name: "飞书私信",
          has_config: true,
          config_hint: "App ID: cli_****9876",
          needs_reauth: true,
        })}
        onSaveConfig={vi.fn()}
        onProbe={vi.fn()}
        onToggleEnabled={onToggle}
        probeFeedback={{ ok: false, message: "探活异常：invalid app_secret" }}
      />,
    );

    expect(screen.getByText(/当前组织通知凭据需要重新授权/)).toBeInTheDocument();
    expect(screen.getByText("App ID: cli_****9876")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用组织通知渠道：飞书私信" })).toBeDisabled();
    expect(screen.getByText("探活异常：invalid app_secret")).toBeInTheDocument();
    expect(screen.getByLabelText(/App Secret/)).toHaveValue("");
  });
});
