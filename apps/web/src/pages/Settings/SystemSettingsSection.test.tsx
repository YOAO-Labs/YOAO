import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { adminFormatAdaptersApi, type FormatAdapterPluginRecord } from "@/api/adminFormatAdapters";
import { ApiError } from "@/api/client";
import { pluginSettingsApi } from "@/api/pluginSettings";
import { settingsApi, type SystemSettingsResponse } from "@/api/settings";
import { useAuthStore } from "@/stores/authStore";
import { SystemSettingsSection } from "./SystemSettingsSection";

const YOLO_BLOCKER = "在线学习（Ultralytics YOLO 训练数据集冻结）依赖此格式，不可停用";

const MOCK_BUILTIN_FORMATS: FormatAdapterPluginRecord[] = [
  {
    id: "00000000-0000-5000-8000-000000000001",
    format_id: "coco",
    display_name: "COCO",
    description: "图像、逐帧和多相机标注。",
    homepage: null,
    source_tier: "builtin",
    status: "active",
    revision: 1,
    protocol_version: "yoao-format-adapter/builtin",
    adapter_version: "1.0.0",
    manifest_version: "1",
    media_types: ["image", "video", "lidar"],
    capabilities: ["import", "export"],
    option_schema: {},
    manifest: null,
    required_by: [],
    can_disable: true,
    disable_blocker_reason: null,
    created_at: "1970-01-01T00:00:00Z",
    updated_at: "1970-01-01T00:00:00Z",
    disabled_at: null,
    retired_at: null,
  },
  {
    id: "00000000-0000-5000-8000-000000000002",
    format_id: "yolo",
    display_name: "Ultralytics YOLO",
    description: "图像与视频目标检测、分割。",
    homepage: null,
    source_tier: "builtin",
    status: "active",
    revision: 1,
    protocol_version: "yoao-format-adapter/builtin",
    adapter_version: "1.0.0",
    manifest_version: "1",
    media_types: ["image", "video"],
    variants: [
      {
        format_id: "yolo-det",
        label: "YOLO 检测",
        media_types: ["image"],
        capabilities: ["import", "export"],
      },
    ],
    capabilities: ["import", "export"],
    option_schema: {},
    manifest: null,
    required_by: ["training:ultralytics-yolo"],
    can_disable: false,
    disable_blocker_reason: YOLO_BLOCKER,
    created_at: "1970-01-01T00:00:00Z",
    updated_at: "1970-01-01T00:00:00Z",
    disabled_at: null,
    retired_at: null,
  },
  {
    id: "00000000-0000-5000-8000-000000000003",
    format_id: "nuscenes",
    display_name: "nuScenes",
    description: "自动驾驶点云与多相机标注格式。",
    homepage: null,
    source_tier: "builtin",
    status: "active",
    revision: 1,
    protocol_version: "yoao-format-adapter/builtin",
    adapter_version: "1.0.0",
    manifest_version: "1",
    media_types: ["lidar"],
    capabilities: ["export"],
    option_schema: {},
    manifest: null,
    required_by: [],
    can_disable: true,
    disable_blocker_reason: null,
    created_at: "1970-01-01T00:00:00Z",
    updated_at: "1970-01-01T00:00:00Z",
    disabled_at: null,
    retired_at: null,
  },
];

const MOCK_RESPONSE: SystemSettingsResponse = {
  version: "v1-abcdef1234567890abcdef1234567890",
  environment: "development",
  allow_open_registration: false,
  require_email_verification: false,
  access_token_expire_minutes: 1440,
  invitation_ttl_days: 7,
  max_invitations_per_day: 30,
  offline_threshold_minutes: 5,
  turnstile_enabled: false,
  login_captcha_threshold: 5,
  login_failed_window_seconds: 3600,
  frontend_base_url: "http://localhost:5173",
  notification_channel_verify_rate_limit_per_minute: 5,
  dataset_import_max_files: 50000,
  dataset_import_max_total_bytes: 214748364800,
  task_create_sync_threshold: 2000,
  image_pyramid_auto_generate: false,
  image_pyramid_retry_cooldown_seconds: 300,
  image_pyramid_url_expiry_seconds: 900,
  image_pyramid_asset_url_batch_max: 128,
  image_pyramid_gc_grace_hours: 24,
  video_chunk_warmup_lookahead: 1,
  video_frame_cache_ttl_days: 14,
  video_chunk_cache_ttl_days: 30,
  video_segment_lock_ttl_seconds: 300,
  tracker_soft_time_limit_seconds: 1800,
  frame_preannotate_max_frames: 900,
  frame_preannotate_chunk_size: 30,
  frame_preannotate_max_boxes_per_frame: 100,
  frame_preannotate_segment_soft_time_limit_seconds: 900,
  ml_health_timeout: 15,
  training_heartbeat_timeout_seconds: 60,
  audit_retention_months: 12,
  task_events_async: true,
  smtp: {
    host: null,
    port: null,
    user: null,
    from_address: null,
    password_set: false,
    configured: false,
  },
  metadata: {
    ml_health_timeout: {
      source: "override",
      deployment_default: 10,
      updated_at: "2026-12-14T10:00:00Z",
      updated_by: "admin",
      value_type: "int",
      unit: "秒",
      effect: "模型健康检查超时",
      min_value: 2,
      max_value: 120,
      in_range: true,
    },
  },
  runtime_baseline: [
    {
      group: "gpu_routing",
      key: "gpu_arbiter_mode",
      env_var: "GPU_ARBITER_MODE",
      label: "GPU 仲裁全局模式",
      value: "off",
      description: "GPU 显存与推理准入仲裁上限。",
    },
  ],
};

function renderSection(initialEntry = "/settings?section=system") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <SystemSettingsSection />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

describe("SystemSettingsSection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuthStore.getState().setAuth("test-token", {
      id: "admin-1",
      name: "超级管理员",
      email: "admin@test.local",
      role: "super_admin",
      group_name: null,
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.spyOn(settingsApi, "getSystem").mockResolvedValue(MOCK_RESPONSE);
    vi.spyOn(adminFormatAdaptersApi, "list").mockResolvedValue(MOCK_BUILTIN_FORMATS);
    vi.spyOn(pluginSettingsApi, "get").mockResolvedValue({
      version: "v1-default",
      readiness: {
        plugin_security_profile: "default",
        trusted_internal_networks: [],
        training_enabled: true,
        training_heartbeat_timeout_seconds: 60,
        notification_channel_verify_rate_limit_per_minute: 5,
        notification_channel_sweep_interval_seconds: 10,
      },
    });
  });

  afterEach(() => {
    cleanup();
    useAuthStore.getState().logout();
  });

  it("exposes accessible search, switches across categories, and saves edits atomically", async () => {
    const updateSpy = vi.spyOn(settingsApi, "updateSystem").mockResolvedValue({
      ...MOCK_RESPONSE,
      access_token_expire_minutes: 720,
      version: "v1-nextversion",
    });

    renderSection();

    const search = await screen.findByLabelText("搜索高级设置");
    expect(search).toBeTruthy();

    const tokenInput = screen.getByLabelText("登录令牌有效期") as HTMLInputElement;
    expect(tokenInput.value).toBe("1440");

    fireEvent.change(tokenInput, { target: { value: "720" } });
    fireEvent.click(screen.getByRole("button", { name: /保存更改/ }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({
        expected_version: MOCK_RESPONSE.version,
        access_token_expire_minutes: 720,
      });
    });
  });

  it("validates out-of-bounds values inline on submit and blocks invalid PATCH", async () => {
    const updateSpy = vi.spyOn(settingsApi, "updateSystem");
    renderSection();

    const tokenInput = (await screen.findByLabelText("登录令牌有效期")) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: /保存更改/ }));

    expect(await screen.findByText(/数值超出可填范围 15–43,200 分钟/)).toBeTruthy();
    expect(tokenInput.getAttribute("aria-invalid")).toBe("true");
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("searches across editable settings and read-only runtime baseline and resets filters", async () => {
    renderSection();

    const search = await screen.findByLabelText("搜索高级设置");
    fireEvent.change(search, { target: { value: "GPU_ARBITER_MODE" } });

    expect(await screen.findByText("GPU 仲裁全局模式")).toBeTruthy();

    fireEvent.change(search, { target: { value: "不存在的配置项xyz" } });
    expect(await screen.findByText(/未找到与“不存在的配置项xyz”匹配的高级设置/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect((search as HTMLInputElement).value).toBe("");
  });

  it("filters overridden settings and confirms before resetting to deployment default", async () => {
    const resetSpy = vi.spyOn(settingsApi, "resetSystem").mockResolvedValue({
      ...MOCK_RESPONSE,
      ml_health_timeout: 10,
      metadata: {},
    });

    renderSection();
    await screen.findByLabelText("搜索高级设置");

    fireEvent.click(screen.getByRole("radio", { name: /已覆盖/ }));
    const resetBtn = await screen.findByRole("button", {
      name: "恢复「ML 服务健康检查超时」为部署默认",
    });
    fireEvent.click(resetBtn);

    fireEvent.click(await screen.findByRole("button", { name: "确认恢复默认" }));

    await waitFor(() => {
      expect(resetSpy).toHaveBeenCalledWith({
        keys: ["ml_health_timeout"],
        expected_version: MOCK_RESPONSE.version,
      });
    });
  });

  it("switches cleanly between runtime tab and default auth tab without snapping back", async () => {
    renderSection("/settings?section=system&tab=runtime");
    expect(await screen.findByText("部署基线参数（只读）")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "账号与安全" }));
    expect(await screen.findByLabelText("登录令牌有效期")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "账号与安全" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("governs built-in formats outside the batch form without touching dirty drafts and invalidates format queries", async () => {
    const disableSpy = vi.spyOn(adminFormatAdaptersApi, "disable").mockResolvedValue({
      ...MOCK_BUILTIN_FORMATS[0],
      status: "disabled",
      revision: 2,
      disabled_at: "2026-12-15T00:00:00Z",
    });

    const { qc } = renderSection("/settings/system?tab=imports");
    qc.setQueryData(["plugins", "catalog-status"], []);
    qc.setQueryData(["plugins", "instances"], []);
    qc.setQueryData(["projects", "p1", "formats", "export"], ["coco"]);
    qc.setQueryData(["projects", "p1", "tasks"], ["t1"]);

    expect(await screen.findByRole("tab", { name: "数据导入与格式" })).toBeInTheDocument();
    const maxFilesInput = (await screen.findByLabelText(
      "单次连接器导入文件数上限",
    )) as HTMLInputElement;
    fireEvent.change(maxFilesInput, { target: { value: "60000" } });
    expect(screen.getByText(/有 1 项未保存更改/)).toBeInTheDocument();

    const yoloSwitch = await screen.findByRole("switch", { name: "开关：Ultralytics YOLO" });
    expect(yoloSwitch).toBeDisabled();
    expect(yoloSwitch).toHaveAttribute("aria-checked", "true");
    expect(yoloSwitch).toHaveAttribute("title", YOLO_BLOCKER);
    expect(screen.getByText(YOLO_BLOCKER)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "格式变体" })).toHaveTextContent("YOLO 检测");

    const cocoSwitch = screen.getByRole("switch", { name: "开关：COCO" });
    expect(cocoSwitch.closest("form")).toBeNull();
    fireEvent.click(cocoSwitch);

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/确认停用内置格式「COCO」/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "确认停用" }));

    await waitFor(() => {
      expect(disableSpy).toHaveBeenCalledWith("coco", 1);
    });
    await waitFor(() => {
      expect(qc.getQueryState(["plugins", "catalog-status"])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(["plugins", "instances"])?.isInvalidated).toBe(true);
      expect(qc.getQueryState(["projects", "p1", "formats", "export"])?.isInvalidated).toBe(true);
    });
    expect(qc.getQueryState(["projects", "p1", "tasks"])?.isInvalidated).toBe(false);
    expect(maxFilesInput.value).toBe("60000");
    expect(screen.getByText(/有 1 项未保存更改/)).toBeInTheDocument();
  });

  it("matches built-in formats via top search (e.g. nuScenes) and refreshes on 409 conflict", async () => {
    const listSpy = vi
      .spyOn(adminFormatAdaptersApi, "list")
      .mockResolvedValue(MOCK_BUILTIN_FORMATS);
    vi.spyOn(adminFormatAdaptersApi, "disable").mockRejectedValue(
      new ApiError(409, "conflict", { error_code: "format_adapter_revision_conflict" }),
    );

    renderSection("/settings/system");
    const search = await screen.findByLabelText("搜索高级设置");
    fireEvent.change(search, { target: { value: "nuScenes" } });

    const nuscenesSwitch = await screen.findByRole("switch", { name: "开关：nuScenes" });
    expect(screen.queryByRole("switch", { name: "开关：COCO" })).toBeNull();
    fireEvent.click(nuscenesSwitch);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认停用" }));

    await waitFor(() => {
      expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });
});
