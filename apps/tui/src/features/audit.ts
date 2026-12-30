import type {
  AuditArchiveOut,
  AuditArchiveRowsOut,
  AuditDetail,
  AuditLogList,
  AuditLogOut,
  AuditMonthlySummary,
} from "@yoao/api-types";
import { HttpFailure, type Identity } from "../runtime/session.ts";
import {
  check,
  collection,
  count,
  facts,
  isId,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import { routeName } from "./governance-fields.ts";
import type { Column, Fact } from "./model.ts";
import { amount } from "./settings-baseline.ts";
import { toggle } from "./settings-values.ts";

const columns: Column[] = [
  ["action", "动作"],
  ["actor", "操作人"],
  ["status", "HTTP"],
  ["target", "对象"],
  ["time", "时间"],
  ["request", "请求 ID"],
];
const fields = {
  action: "动作",
  target_type: "对象类型",
  target_id: "对象 ID",
  actor_id: "操作人 ID",
  detail: "详情字段（键=值）",
};
type Field = keyof typeof fields;
type Filters = Partial<Record<Field, string>> & { all?: boolean; period?: string };
const detailFields: Record<string, string> = {
  category: "故障分类",
  source_id: "来源 ID",
  fault_id: "故障 ID",
  registration_id: "登记 ID",
  item_id: "条目 ID",
  asset_id: "资产 ID",
  run_id: "运行 ID",
  backend_id: "服务 ID",
  pool_id: "服务池 ID",
  model_key: "模型",
  candidate_count: "候选数",
  fallback: "回退",
  start_frame: "起始帧",
  end_frame: "结束帧",
  project_id: "项目 ID",
  task_id: "任务 ID",
  batch_id: "批次 ID",
  dataset_id: "数据集 ID",
  dataset_item_id: "条目 ID",
  display_id: "编号",
  name: "名称",
  old_name: "原名称",
  new_name: "新名称",
  field_key: "字段",
  role: "角色",
  old_role: "原角色",
  new_role: "新角色",
  from_role: "原角色",
  to_role: "新角色",
  status: "状态",
  old_status: "原状态",
  new_status: "新状态",
  from_status: "原状态",
  to_status: "新状态",
  batch_status: "批次状态",
  count: "数量",
  total_tasks: "总任务数",
  affected_tasks: "受影响任务数",
  success_count: "成功数",
  failed_count: "失败数",
  skipped_count: "跳过数",
  forced: "强制执行",
  format: "格式",
  strategy: "策略",
  error_code: "错误码",
  job_id: "作业 ID",
  user_id: "用户 ID",
  annotator_id: "标注员 ID",
  reviewer_id: "审核员 ID",
  location_id: "位置 ID",
  connection_id: "连接 ID",
  operation: "操作",
  fault_type: "故障类型",
  duration_ms: "耗时（毫秒）",
};

const settingFields: Record<string, [name: string, unit: string | null]> = {
  allow_open_registration: ["开放自助注册", null],
  require_email_verification: ["开放注册要求邮箱验证", null],
  access_token_expire_minutes: ["登录令牌有效期", "分钟"],
  invitation_ttl_days: ["邀请链接有效期", "天"],
  max_invitations_per_day: ["每位管理员邀请上限", "次/滚动 24 小时"],
  offline_threshold_minutes: ["用户离线判定时间", "分钟"],
  turnstile_enabled: ["启用 Turnstile 人机验证", null],
  login_captcha_threshold: ["登录触发人机验证阈值", "次"],
  login_failed_window_seconds: ["登录失败计数窗口", "秒"],
  notification_channel_verify_rate_limit_per_minute: ["通知渠道地址验证限流", "次/分钟"],
  smtp_port: ["SMTP 端口", ""],
  dataset_import_max_files: ["单次连接器导入文件数上限", "文件"],
  dataset_import_max_total_bytes: ["单次连接器导入总量上限", "bytes"],
  task_create_sync_threshold: ["转后台建任务的数量阈值", "条目"],
  image_pyramid_auto_generate: ["自动生成超大图金字塔", null],
  image_pyramid_retry_cooldown_seconds: ["金字塔失败重试冷却时间", "秒"],
  image_pyramid_url_expiry_seconds: ["瓦片签名链接有效期", "秒"],
  image_pyramid_asset_url_batch_max: ["单次批量签发瓦片 URL 上限", "条"],
  image_pyramid_gc_grace_hours: ["废弃金字塔回收宽限期", "小时"],
  video_chunk_warmup_lookahead: ["视频向后预热块数", "块"],
  video_frame_cache_ttl_days: ["视频单帧缓存保留天数", "天"],
  video_chunk_cache_ttl_days: ["视频分块缓存保留天数", "天"],
  video_segment_lock_ttl_seconds: ["视频分段编辑锁超时", "秒"],
  tracker_soft_time_limit_seconds: ["视频跟踪任务软超时", "秒"],
  frame_preannotate_max_frames: ["逐帧预标单任务最大帧数", "帧"],
  frame_preannotate_chunk_size: ["逐帧预标分段大小", "帧"],
  frame_preannotate_max_boxes_per_frame: ["逐帧预标单帧最大框数", "个"],
  frame_preannotate_segment_soft_time_limit_seconds: ["逐帧预标分段软超时", "秒"],
  ml_health_timeout: ["ML 服务健康检查超时", "秒"],
  training_heartbeat_timeout_seconds: ["训练执行器心跳超时", "秒"],
  audit_retention_months: ["在线审计日志保留月数", "个月"],
  task_events_async: ["异步写入任务工时事件", null],
};

function historicalValue(value: unknown, unit: string | null) {
  if (value == null) return "未记录";
  if (unit === null) return typeof value === "boolean" ? toggle(value) : "[已隐藏]";
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? amount(value, unit)
    : "[已隐藏]";
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function settingChanges(detail: AuditDetail) {
  const reset = detail.operation === "reset";
  const values = reset ? detail.changes : detail;
  const rows = facts("系统设置", { 操作: reset ? "重置为部署默认" : "更新设置" });
  if (record(values)) {
    for (const key of Object.keys(values)) {
      if (!Object.hasOwn(settingFields, key)) continue;
      const pair = values[key];
      if (!record(pair)) continue;
      const [name, unit] = settingFields[key];
      rows.push(
        ...facts(name, {
          字段: key,
          变更前: historicalValue(pair.old, unit),
          变更后: historicalValue(pair.new, unit),
        }),
      );
    }
  }
  rows.push({
    group: "系统设置",
    label: "范围",
    value: rows.length === 1 ? "无可展示的变更值" : "仅展示公开的数值和开关，以当时的记录为准",
  });
  return rows;
}

function changes({ detail_json: detail, action }: AuditLogOut, actor: Identity) {
  const rows: Fact[] = [];
  if (!detail) return rows;
  check(record(detail));
  if (action === "system.settings_update")
    return actor.role === "super_admin" ? settingChanges(detail) : rows;
  const transition =
    action === "batch.status_changed" ||
    action === "user.role_change" ||
    action === "project.member_role_change";
  let hidden = false;
  for (const [key, value] of Object.entries(detail)) {
    if (value == null || key === "request_id") continue;
    const label = Object.hasOwn(detailFields, key)
      ? detailFields[key]
      : transition && key === "before"
        ? "变更前"
        : transition && key === "after"
          ? "变更后"
          : undefined;
    if (
      !label ||
      typeof value === "object" ||
      (key.endsWith("_id") && key !== "display_id" && !isId(value))
    ) {
      hidden = true;
      continue;
    }
    rows.push({ group: "变更", label, value: safe(value) });
  }
  if (hidden) rows.push({ group: "变更", label: "其他字段", value: "未展示原始内容" });
  return rows;
}

function eventRow(event: AuditLogOut, actor: Identity): Row {
  const id = String(count(event?.id));
  check(typeof event.action === "string" && typeof event.created_at === "string");
  const request = safe(event.request_id ?? event.detail_json?.request_id);
  const fields = {
    action: safe(event.action),
    actor: safe(event.actor_email ?? event.actor_id ?? "匿名"),
    status: safe(event.status_code),
    target: safe(event.target_type),
    time: safe(event.created_at),
    request,
  };
  return {
    id,
    values: fields,
    facts: [
      ...facts("审计事件", {
        事件ID: id,
        时间: fields.time,
        动作: fields.action,
        操作人: fields.actor,
        账号ID: event.actor_id,
        角色: event.actor_role,
        对象类型: fields.target,
        对象ID: event.target_id,
      }),
      ...facts("请求", {
        请求ID: request,
        方法: event.method,
        路径: routeName(event.path),
        状态码: fields.status,
        IP: event.ip,
      }),
      ...changes(event, actor),
    ],
  };
}

function periodQuery(period?: string) {
  if (!period) return {};
  const start = new Date(`${period.length === 7 ? period + "-01" : period}T00:00:00Z`);
  const from = start.toISOString();
  if (period.length === 7) start.setUTCMonth(start.getUTCMonth() + 1);
  else start.setUTCDate(start.getUTCDate() + 1);
  const to = new Date(start.valueOf() - 1).toISOString().replace(".999Z", ".999999Z");
  return { from, to };
}

function criteria(f: Filters) {
  const { all, period, detail, ...params } = f;
  const split = detail?.indexOf("=") ?? -1;
  return {
    ...params,
    ...periodQuery(period),
    business_only: !all,
    detail_key: detail?.slice(0, split),
    detail_value: detail?.slice(split + 1),
  };
}

function focus(filters: Filters, field: Field, text: string) {
  const value = text.trim();
  check(
    value.length <= 256 && (!value || safe(value) === value),
    "请输入公开的筛选值，不要包含链接或凭据",
  );
  if (field === "actor_id" && value) uuid(value);
  if (field === "detail" && value) {
    const at = value.indexOf("=");
    check(
      at > 0 && Object.hasOwn(detailFields, value.slice(0, at)),
      "请用公开的业务字段，格式如 role=employee 或 status=fixed",
    );
  }
  return audit({ ...filters, [field]: value || undefined }, field);
}

export function activity() {
  return timeline("近期业务活动", true, {});
}
export function audit(filters: Filters = {}, field: Field = "action"): Route {
  return {
    ...timeline("审计日志", false, filters, field),
    search: {
      label: `精确匹配${fields[field]}`,
      value: filters[field] ?? "",
      apply: (text) => focus(filters, field, text),
    },
  };
}
function timeline(
  title: string,
  scoped: boolean,
  filters: Filters,
  field: Field = "action",
): Route {
  return governancePage(title, scoped ? "teamManager" : "teamRoot", async (read, cursor, actor) => {
    const params = criteria(filters);
    const empty = params.detail_value === "" ? "&detail_value=" : "";
    const data = (await read(
      `/audit-logs${query({ ...params, limit, cursor, include_total: cursor === null })}${empty}`,
    )) as AuditLogList;
    const paging = pageInfo(data, cursor);
    const counts = new Map<string, number>();
    for (const item of data.items) {
      if (item.request_id) counts.set(item.request_id, (counts.get(item.request_id) ?? 0) + 1);
    }
    const items = data.items.map((event) => {
      const row = eventRow(event, actor);
      check(
        (filters.all || !event.action.startsWith("http.")) &&
          (!filters.actor_id || filters.actor_id.toLowerCase() === event.actor_id?.toLowerCase()) &&
          (!filters.action || event.action === filters.action) &&
          (!filters.target_type || event.target_type === filters.target_type) &&
          (!filters.target_id || event.target_id === filters.target_id),
        "审计事件与筛选范围不符",
      );
      if (event.request_id)
        row.facts.push({
          label: "本页同一请求事件数",
          value: String(counts.get(event.request_id)),
        });
      if (!scoped) {
        const all = filters.all;
        const actions: Choice[] = [];
        if (isId(event.actor_id))
          actions.push({
            label: "该操作人时间线",
            hint: String(row.values.actor),
            link: audit({ all, actor_id: event.actor_id }),
          });
        if (
          event.target_id &&
          event.target_type &&
          safe(event.target_id) === event.target_id &&
          safe(event.target_type) === event.target_type
        )
          actions.push({
            label: "该对象时间线",
            hint: safe(event.target_type),
            link: audit({ all, target_type: event.target_type, target_id: event.target_id }),
          });
        if (safe(event.action) === event.action)
          actions.push({
            label: "仅看此动作",
            hint: event.action,
            link: audit({ ...filters, action: event.action }),
          });
        row.choices = actions;
      }
      return row;
    });
    const summary = [
      actor.role === "super_admin" ? "全平台" : "管理范围",
      filters.all ? "含 HTTP" : "仅业务",
      filters.period && `UTC ${filters.period}`,
    ];
    const choices: Choice[] = [];
    if (!scoped) {
      summary.push(`/ 按${fields[field]}`);
      choices.push(
        { label: "清除筛选", link: audit() },
        {
          label: filters.all ? "只看业务事件" : "包含 HTTP 元数据",
          link: audit({ ...filters, all: !filters.all }, field),
        },
      );
      for (const name of Object.keys(fields) as Field[]) {
        if (filters[name]) summary.push(`${fields[name]}：${safe(filters[name])}`);
        choices.push({
          label: `按 / 输入${fields[name]}`,
          hint: filters[name] ? safe(filters[name]) : undefined,
          link: audit(filters, name),
        });
      }
    }
    return collection(columns, items, {
      ...paging,
      summary: summary.filter(Boolean).join(" · "),
      choices,
      empty: "当前范围没有审计事件",
    });
  });
}

export function monthly(month = new Date().toISOString().slice(0, 7), all = false): Route {
  check(
    /^(?:[1-9]\d{3})-(?:0[1-9]|1[0-2])$/.test(month) && month !== "9999-12",
    "月份请用 YYYY-MM",
  );
  return {
    ...governancePage("月度摘要", "teamRoot", async (read) => {
      let data: AuditMonthlySummary;
      try {
        data = (await read(
          `/audit-logs/monthly-summary${query({ month, business_only: !all })}`,
        )) as AuditMonthlySummary;
      } catch (error) {
        if (error instanceof HttpFailure && error.status === 422)
          throw new Error("该月不在可查询范围内，请核对保留期或查看审计归档");
        throw error;
      }
      check(
        data?.month === month &&
          data.timezone === "UTC" &&
          data.totals &&
          Array.isArray(data.daily),
        "月度摘要与请求月份或时区不符",
      );
      const totals = data.totals;
      const rows: Row[] = [
        {
          id: "total",
          values: {
            dimension: "当月",
            name: month,
            events: count(totals.event_count),
            errors: count(totals.error_count),
          },
          facts: facts("当月", {
            月份: month,
            时区: data.timezone,
            事件数: totals.event_count,
            错误数: totals.error_count,
            动作种类: count(totals.action_kind_count),
            汇总表更新至: data.materialized_through,
          }),
          link: audit({ all, period: month }),
        },
      ];
      for (const [key, label, group] of [
        ["action", "动作前十", data.top_actions],
        ["target_type", "对象类型", data.target_types],
        ["role", "操作人角色", data.actor_roles],
      ] as const) {
        check(Array.isArray(group));
        for (const entry of group) {
          const name = safe(entry.key || "未指定"),
            events = count(entry.event_count);
          rows.push({
            id: `${key}:${name}`,
            values: { dimension: label, name, events, errors: "—" },
            facts: facts(label, { 月份: month, 分组: name, 事件数: events }),
            link:
              key !== "role" && entry.key && name === entry.key
                ? audit({ all, period: month, [key]: name })
                : undefined,
          });
        }
      }
      for (const { day, event_count, error_count } of data.daily) {
        check(
          day.startsWith(`${month}-`) &&
            Number.isFinite(Date.parse(day)) &&
            new Date(day).toISOString().slice(0, 10) === day,
        );
        rows.push({
          id: day,
          values: {
            dimension: "每日",
            name: day,
            events: count(event_count),
            errors: count(error_count),
          },
          facts: facts("UTC", { 日期: day, 事件数: event_count, 错误数: error_count }),
          link: audit({ period: day, all }),
        });
      }
      return collection(
        [
          ["dimension", "范围"],
          ["name", "分组"],
          ["events", "事件数"],
          ["errors", "4xx / 5xx"],
        ],
        rows,
        {
          summary: `${month} UTC · ${all ? "含 HTTP" : "仅业务"} · / 改月份 · Enter 查看事件`,
          choices: [
            { label: all ? "只看业务事件" : "包含 HTTP 元数据", link: monthly(month, !all) },
          ],
        },
      );
    }),
    search: {
      label: "UTC 自然月 YYYY-MM",
      value: month,
      apply: (value) => monthly(value.trim() || undefined, all),
    },
  };
}

export function archives(): Route {
  return governancePage("审计归档", "teamRoot", async (read) => {
    const data = (await read("/audit-logs/archives")) as AuditArchiveOut[];
    check(Array.isArray(data));
    const items = data.map(({ year, month, size_bytes, archived_at }): Row => {
      check(count(year) >= 2000 && year <= 9999 && count(month) >= 1 && month <= 12);
      const id = `${year}-${String(month).padStart(2, "0")}`;
      const link = governancePage(`归档事件 · ${id}`, "teamRoot", async (get, cursor, actor) => {
        const page = (await get(
          `/audit-logs/archives/${year}/${month}${query({ limit, cursor, include_total: cursor === null })}`,
        )) as AuditArchiveRowsOut;
        check(page?.year === year && page.month === month, "归档月份不符");
        const paging = pageInfo(page, cursor);
        const rows = page.items.map((item, index): Row => {
          if (!Object.hasOwn(item, "_partition_meta")) return eventRow(item as AuditLogOut, actor);
          const meta = item._partition_meta as Record<string, unknown>;
          check(
            meta?.year === year &&
              meta.month === month &&
              !page.has_more &&
              index === page.items.length - 1,
            "归档尾行与所选月份不符",
          );
          const records = count(meta.row_count);
          check(paging.total == null || paging.total === records + 1, "归档行数与事件数不符");
          return {
            id: "metadata",
            values: { action: "归档摘要", target: `${records} 条事件` },
            facts: facts("归档摘要", {
              月份: id,
              审计事件数: records,
              归档ID: uuid(meta.archive_id),
              作业ID: uuid(meta.job_id),
              原始字节数: count(meta.source_size_bytes),
              格式修订: meta.format_revision,
            }),
          };
        });
        return collection(columns, rows, { ...paging, summary: `${id} · 归档行数含末尾 1 行摘要` });
      });
      return {
        id,
        values: { month: id, size: safe(size_bytes), time: safe(archived_at) },
        facts: facts("归档", { 月份: id, 字节数: size_bytes, 归档时间: archived_at }),
        link,
      };
    });
    return collection(
      [
        ["month", "月份"],
        ["size", "字节数"],
        ["time", "归档时间"],
      ],
      items,
      { summary: "仅已发布月份 · Enter 由平台核验归档并分页读取", empty: "尚无已发布的审计归档" },
    );
  });
}
