import type { SystemSettingsOut } from "@yoao/api-types";
import { check, collection, facts, isId, safe, type Route, type Row } from "./desk.ts";
import { governancePage, sections, type Section } from "./governance-access.ts";
import { amount, baselineRows, explanation, identifier } from "./settings-baseline.ts";
import { allowlist, operations, pluginReadiness } from "./settings-runtime.ts";
import { searchable, timeOrDash, toggle } from "./settings-values.ts";

const groups = {
  auth: "账号与安全",
  mail: "邮件与通知",
  smtp: "SMTP 发信服务",
  imports: "数据导入与建任务",
  imaging: "图像与瓦片",
  video: "视频与跟踪",
  ai: "AI 预标与训练",
  audit: "审计与事件",
};

type Group = keyof typeof groups;
type View = Group | "menu" | "all" | "overridden" | "baseline";
type Setting =
  | Exclude<
      keyof SystemSettingsOut,
      "version" | "metadata" | "environment" | "smtp" | "runtime_baseline"
    >
  | "smtp_host"
  | "smtp_user"
  | "smtp_password"
  | "smtp_port"
  | "smtp_from";

const catalog: Record<Setting, [Group, string]> = {
  allow_open_registration: ["auth", "开放自助注册"],
  require_email_verification: ["auth", "开放注册要求邮箱验证"],
  access_token_expire_minutes: ["auth", "登录令牌有效期"],
  invitation_ttl_days: ["auth", "邀请链接有效期"],
  max_invitations_per_day: ["auth", "每位管理员邀请上限"],
  offline_threshold_minutes: ["auth", "用户离线判定时间"],
  turnstile_enabled: ["auth", "启用 Turnstile 人机验证"],
  login_captcha_threshold: ["auth", "登录触发人机验证阈值"],
  login_failed_window_seconds: ["auth", "登录失败计数窗口"],
  frontend_base_url: ["mail", "前端基础访问地址"],
  notification_channel_verify_rate_limit_per_minute: ["mail", "通知渠道地址验证限流"],
  smtp_host: ["smtp", "服务器主机"],
  smtp_port: ["smtp", "端口"],
  smtp_user: ["smtp", "登录账号"],
  smtp_from: ["smtp", "发件人地址"],
  smtp_password: ["smtp", "登录密码"],
  dataset_import_max_files: ["imports", "单次连接器导入文件数上限"],
  dataset_import_max_total_bytes: ["imports", "单次连接器导入总量上限"],
  task_create_sync_threshold: ["imports", "转后台建任务的数量阈值"],
  image_pyramid_auto_generate: ["imaging", "自动生成超大图金字塔"],
  image_pyramid_retry_cooldown_seconds: ["imaging", "金字塔失败重试冷却时间"],
  image_pyramid_url_expiry_seconds: ["imaging", "瓦片签名链接有效期"],
  image_pyramid_asset_url_batch_max: ["imaging", "单次批量签发瓦片 URL 上限"],
  image_pyramid_gc_grace_hours: ["imaging", "废弃金字塔回收宽限期"],
  video_chunk_warmup_lookahead: ["video", "视频向后预热块数"],
  video_frame_cache_ttl_days: ["video", "视频单帧缓存保留天数"],
  video_chunk_cache_ttl_days: ["video", "视频分块缓存保留天数"],
  video_segment_lock_ttl_seconds: ["video", "视频分段编辑锁超时"],
  tracker_soft_time_limit_seconds: ["video", "视频跟踪任务软超时"],
  frame_preannotate_max_frames: ["ai", "逐帧预标单任务最大帧数"],
  frame_preannotate_chunk_size: ["ai", "逐帧预标分段大小"],
  frame_preannotate_max_boxes_per_frame: ["ai", "逐帧预标单帧最大框数"],
  frame_preannotate_segment_soft_time_limit_seconds: ["ai", "逐帧预标分段软超时"],
  ml_health_timeout: ["ai", "ML 服务健康检查超时"],
  training_heartbeat_timeout_seconds: ["ai", "训练执行器心跳超时"],
  audit_retention_months: ["audit", "在线审计日志保留月数"],
  task_events_async: ["audit", "异步写入任务工时事件"],
};
const keys = Object.keys(catalog) as Setting[];

function effective(data: SystemSettingsOut, key: Setting) {
  switch (key) {
    case "smtp_host":
      return data.smtp.host;
    case "smtp_port":
      return data.smtp.port;
    case "smtp_user":
      return data.smtp.user;
    case "smtp_from":
      return data.smtp.from_address;
    case "smtp_password":
      return data.smtp.password_set;
    case "frontend_base_url":
      return undefined;
    default:
      return data[key];
  }
}

function display(key: Setting, value: unknown, unit?: string | null) {
  if (key === "frontend_base_url") return "地址已隐藏";
  if (value === undefined) return "未返回";
  if (value === null || value === "") return "未配置";
  switch (key) {
    case "smtp_user":
      return "已配置（账号已隐藏）";
    case "smtp_password":
      return typeof value === "boolean" ? (value ? "已设置" : "未设置") : "[已隐藏]";
    case "smtp_host":
      return identifier(value);
    case "smtp_from":
      return typeof value === "string" && /^[\w.+-]+@[\w.-]+$/.test(value)
        ? safe(value)
        : "[已隐藏]";
    default:
      if (typeof value === "boolean") return toggle(value);
      check(typeof value === "number" && Number.isSafeInteger(value));
      return amount(value, unit);
  }
}

function control(data: SystemSettingsOut, key: Setting): Row {
  const [category, name] = catalog[key];
  const group = groups[category];
  const meta = data.metadata[key];
  const current = display(key, effective(data, key), meta?.unit);
  const source = !meta ? "未返回" : meta.source === "override" ? "已覆盖" : "部署默认";
  const fields = facts(group, {
    参数: name,
    环境变量: key.toUpperCase(),
    当前值: current,
    来源: source,
  });
  if (meta) {
    check(
      (meta.source === "override" || meta.source === "deployment") &&
        typeof meta.in_range === "boolean",
    );
    const defaults = key === "frontend_base_url" ? undefined : meta.deployment_default;
    fields.push(
      ...facts("部署与生效范围", {
        部署默认: display(key, defaults, meta.unit),
        允许范围: meta.in_range ? "范围内" : "超出范围",
        下限: meta.min_value == null ? null : amount(meta.min_value, meta.unit),
        上限: meta.max_value == null ? null : amount(meta.max_value, meta.unit),
        生效说明: explanation(meta.effect),
        更新时间: timeOrDash(meta.updated_at),
        更新账号: isId(meta.updated_by) ? meta.updated_by : null,
      }),
    );
  }
  return {
    id: key,
    values: {
      group,
      name,
      current,
      source: meta?.in_range === false ? `${source} · 超出范围` : source,
    },
    facts: fields,
  };
}

function integrations(): Section[] {
  return [
    ["出网", "连接器出网白名单", "存储连接器可访问的主机、网段与规则来源", allowlist()],
    ["安全", "插件运行状态", "安全模式、可信内网、训练执行器与通知巡检", pluginReadiness()],
    ["运维", "模型运维", "容器维护能力、受限原因和近期维护作业", operations()],
  ];
}

function settings(view: View, query = ""): Route {
  const title =
    view === "menu"
      ? "高级设置"
      : view === "all"
        ? "全部参数与基线"
        : view === "overridden"
          ? "已覆盖参数"
          : view === "baseline"
            ? "部署基线"
            : groups[view];
  const route = governancePage(title, "root", async (read) => {
    const data = (await read("/settings/system")) as SystemSettingsOut;
    check(
      data?.metadata &&
        typeof data.metadata === "object" &&
        !Array.isArray(data.metadata) &&
        typeof data.smtp?.configured === "boolean" &&
        typeof data.version === "string" &&
        typeof data.environment === "string" &&
        (data.runtime_baseline === undefined || Array.isArray(data.runtime_baseline)),
    );
    const baseline = data.runtime_baseline;
    const smtp = data.smtp.configured ? "SMTP 已配置，未测试投递" : "SMTP 未完整配置";
    const overridden = keys.filter((key) => data.metadata[key]?.source === "override");
    const missing = keys.filter((key) => data.metadata[key] == null).length;
    const env =
      data.environment === "production"
        ? "生产环境"
        : data.environment === "development"
          ? "开发环境"
          : data.environment === "staging"
            ? "预发布环境"
            : "未知环境";
    const version = /^v1-[\da-f]{64}$/.test(data.version)
      ? `${data.version.slice(0, 15)}…`
      : "已隐藏";
    const summary = `${env} · 配置版本 ${version} · ${smtp}`;
    if (view === "menu" && !query) {
      const entries: Section[] = [
        ["参数", "全部参数与基线", "搜索参数名、环境变量、作用和部署基线", settings("all")],
        ["参数", "已覆盖参数", "查看覆盖值、部署默认、允许范围和更新时间", settings("overridden")],
      ];
      for (const group of Object.keys(groups) as Group[]) {
        const names = keys.filter((key) => catalog[key][0] === group).map((key) => catalog[key][1]);
        entries.push([
          "参数",
          groups[group],
          group === "smtp" ? smtp : names.join("、"),
          settings(group),
        ]);
      }
      entries.push(
        ["环境", "部署基线", "当前 API 进程生效值；密钥仅显示配置状态", settings("baseline")],
        ...integrations(),
      );
      const menu = sections(summary, entries);
      menu.counts = `目录 ${keys.length} 项参数 · 已知覆盖 ${overridden.length} 项${missing ? ` · ${missing} 项来源未返回` : ""} · 部署基线 ${baseline ? `${baseline.length} 项` : "未返回"}`;
      return menu;
    }
    const all = view === "menu" || view === "all";
    const selected =
      view === "overridden"
        ? overridden
        : all
          ? keys
          : keys.filter((key) => catalog[key][0] === view);
    const rows = selected.map((key) => control(data, key));
    let hidden = 0;
    if (all || view === "baseline") {
      check(baseline, "服务器未返回部署基线，请核对平台版本");
      const projected = baselineRows(baseline);
      hidden = baseline.length - projected.length;
      rows.push(...projected);
      if (all && query) {
        for (const [group, name, current, link] of integrations()) {
          rows.push({
            id: name,
            values: { group, name, current, source: "查看详情" },
            facts: facts(group, { 栏目: name, 内容: current }),
            link,
          });
        }
      }
    }
    const needle = query.toLowerCase();
    const results = needle
      ? rows.filter((row) =>
          row.facts.some((fact) =>
            `${fact.group} ${fact.label} ${fact.value}`.toLowerCase().includes(needle),
          ),
        )
      : rows;
    return collection(
      [
        ["group", "分组"],
        ["name", "参数"],
        ["current", "当前值"],
        ["source", "来源"],
      ],
      results,
      {
        summary,
        counts: `显示 ${results.length} / ${rows.length}${hidden ? ` · ${hidden} 项未知基线已隐藏` : ""}${missing ? ` · ${missing} 项来源未返回` : ""}`,
        empty: query
          ? "没有匹配的参数，请清空搜索词"
          : view === "overridden"
            ? missing
              ? "未发现覆盖项，部分参数来源未知"
              : "没有已覆盖的参数"
            : "没有可显示的部署基线",
        choices: [
          { label: "全部参数与基线", link: settings("all", query) },
          { label: "仅已覆盖参数", link: settings("overridden", query) },
          { label: "高级设置目录", link: settings("menu") },
        ],
      },
    );
  });
  return searchable(route, "搜索设置名称、环境变量或作用", query, (text) => settings(view, text));
}

export function systemSettings(): Route {
  return settings("menu");
}
