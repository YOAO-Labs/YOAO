import type { NotificationPreferencesOut, UserNotificationChannelListOut } from "@yoao/api-types";
import { HttpFailure, plain, type Identity } from "../runtime/session.ts";
import type { Review, Sheet } from "./commands.ts";
import {
  check,
  collection,
  count,
  facts,
  safe,
  type DeskAction,
  type Route,
  type Row,
} from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import type { DataRow, Fact } from "./model.ts";
import { label, searchable, timeOrDash, toggle } from "./settings-values.ts";

const events: Record<string, [string, string]> = {
  "task.approved": ["任务与审核", "任务审核通过"],
  "task.rejected": ["任务与审核", "任务被退回"],
  "task.reopened": ["任务与审核", "任务被重新打开"],
  "batch.rejected": ["批次", "批次被驳回"],
  "batch.review_reopened": ["批次", "批次重新进入审核"],
  "batch.admin_locked": ["批次", "批次被管理员锁定"],
  "batch.admin_unlocked": ["批次", "批次解除管理员锁定"],
  "batch.unarchived": ["批次", "批次取消归档"],
  "feedback.reply_created": ["讨论与提及", "问题收到新回复"],
  "feedback.status_changed": ["讨论与提及", "问题状态变更"],
  "feedback.comment_mentioned": ["讨论与提及", "任务留言提到了你"],
  "annotation.comment_mentioned": ["讨论与提及", "标注评论提到了你"],
  "failed_prediction.retry.started": ["导出与后台任务", "失败预测：开始重试"],
  "failed_prediction.retry.succeeded": ["导出与后台任务", "失败预测：重试成功"],
  "failed_prediction.retry.failed": ["导出与后台任务", "失败预测：重试失败"],
  "export.ready": ["导出与后台任务", "导出完成"],
  "export.failed": ["导出与后台任务", "导出失败"],
  "job.completed": ["导出与后台任务", "后台任务完成"],
  "job.failed": ["导出与后台任务", "后台任务失败"],
  "job.cancelled": ["导出与后台任务", "后台任务取消"],
  "bug_report.commented": ["BUG 反馈", "BUG 反馈：有新评论"],
  "bug_report.reopened": ["BUG 反馈", "BUG 反馈：被重新打开"],
  "bug_report.status_changed": ["BUG 反馈", "BUG 反馈：状态变更"],
  "user.deactivation_requested": ["账号事件", "账号注销申请"],
  "user.deactivation_completed": ["账号事件", "账号注销完成"],
};

function channels(data: unknown) {
  const response = data as UserNotificationChannelListOut;
  check(Array.isArray(response?.items));
  const ids = new Set<string>();
  return response.items.map((item) => {
    const id = item?.channel_id;
    check(
      typeof id === "string" &&
        /^[a-z][a-z0-9_-]{1,31}$/.test(id) &&
        !["in_app", "toast", "email", "external"].includes(id) &&
        label(id) === id &&
        !ids.has(id),
      "通知渠道标识无效，请刷新后重试",
    );
    ids.add(id);
    check(
      typeof item.bound === "boolean" &&
        (item.status === "active" || item.status === "disabled") &&
        (item.mode === "builtin_org" || item.mode === "builtin_personal") &&
        (item.source_tier === "official" || item.source_tier === "third_party") &&
        Array.isArray(item.capabilities),
    );
    const verified = timeOrDash(item.verified_at);
    const enabled =
      item.enabled_event_count === undefined ? undefined : count(item.enabled_event_count);
    const total = item.total_event_count === undefined ? undefined : count(item.total_event_count);
    check(enabled === undefined || total === undefined || enabled <= total);
    check(item.has_secret === undefined || typeof item.has_secret === "boolean");
    return {
      id,
      name: label(item.display_name),
      mode: item.mode === "builtin_org" ? "组织应用" : "个人渠道",
      source: item.source_tier === "official" ? "官方" : "第三方",
      active: item.status === "active",
      bound: item.bound,
      verified,
      updated: timeOrDash(item.updated_at),
      locale: item.locale == null ? "—" : label(item.locale),
      status:
        item.status !== "active"
          ? "已停用"
          : !item.bound
            ? "未绑定"
            : item.verified_at
              ? "已验证"
              : "待验证",
      hasSecret: item.has_secret,
      delivery: item.capabilities.includes("deliver"),
      canVerify: item.capabilities.includes("verify_address"),
      enabled,
      total,
    };
  });
}

function subscriptions(): Route {
  return governancePage("外部通知渠道", "all", async (read) => {
    const list = channels(await read("/notification-channels"));
    const rows = list.map(
      (ch): Row => ({
        id: ch.id,
        values: {
          name: ch.name,
          mode: ch.mode,
          status: ch.status,
          subscription: ch.bound ? `${safe(ch.enabled)} / ${safe(ch.total)}` : "—",
        },
        facts: [
          ...facts("渠道", {
            名称: ch.name,
            标识: ch.id,
            类型: ch.mode,
            来源: ch.source,
            平台已启用: ch.active,
            支持投递: ch.delivery,
            支持验证地址: ch.canVerify,
          }),
          ...facts("个人订阅", {
            已绑定: ch.bound,
            状态: ch.status,
            已配置凭据: ch.hasSecret,
            语言: ch.locale,
            验证时间: ch.verified,
            更新时间: ch.updated,
            已开启事件: ch.enabled,
            记录事件总数: ch.total,
          }),
        ],
        link: ch.bound && ch.active ? preferences("", ch.id) : undefined,
      }),
    );
    return collection(
      [
        ["name", "渠道"],
        ["mode", "类型"],
        ["status", "状态"],
        ["subscription", "已开启 / 记录事件"],
      ],
      rows,
      {
        summary: "选择已绑定且启用的渠道查看事件订阅。验证时间为历史记录，不测试地址。",
        counts: `已绑定 ${list.filter((ch) => ch.bound).length} · 已停用 ${list.filter((ch) => !ch.active).length}`,
        empty: "当前账号没有可见的外部通知渠道",
        choices: [{ label: "通知偏好", link: notificationSettings() }],
      },
    );
  });
}

function prefSheet(title: string, summary: string, rows: Fact[]): Sheet {
  const items: DataRow[] = rows.map((fact, index) => ({
    id: `${fact.group ?? ""}:${fact.label}:${index}`,
    values: { group: fact.group ?? "", label: fact.label, value: fact.value },
    facts: [fact],
  }));
  return {
    title,
    summary,
    columns: [
      ["group", "分组"],
      ["label", "项目"],
      ["value", "内容"],
    ],
    items,
  };
}

export function updateNotificationPreferenceReview(
  type: string,
  eventName: string,
  field: "in_app" | "toast",
  before: boolean,
  actor: Identity,
): Extract<Review, { kind: "mutation" }> {
  const after = !before;
  const fieldLabel = field === "in_app" ? "接收通知 (in_app)" : "弹出提示 (toast)";
  const stateLabel = (v: boolean) => (v ? "已开启" : "已关闭");
  return {
    kind: "mutation",
    actionLabel: "确认修改偏好",
    busyLabel: "正在更新通知偏好",
    uncertainMessage: "通知偏好修改结果待核对，未自动重发。请按 r 刷新通知偏好核实，勿直接重复提交",
    sheet: prefSheet(
      "确认修改通知偏好",
      `${eventName} · ${fieldLabel}：${stateLabel(before)} → ${stateLabel(after)} · 本地参数摘要`,
      [
        { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
        { group: "本地参数摘要", label: "操作", value: `修改${fieldLabel}` },
        { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
        { group: "变更内容", label: "事件", value: eventName },
        { group: "变更内容", label: "类型标识", value: type },
        { group: "变更内容", label: "变更前", value: stateLabel(before) },
        { group: "变更内容", label: "变更后", value: stateLabel(after) },
        {
          group: "影响范围",
          label: "范围说明",
          value:
            field === "in_app"
              ? "仅影响当前账号后续新事件是否保存与站内推送，不改动外部渠道"
              : "仅影响当前账号在可见页面中的瞬时弹出提醒，不改动站内接收和外部渠道",
        },
        { group: "风险与撤销", label: "可否撤销", value: "可随时再次切换恢复原设置" },
      ],
    ),
    verify: async (read) => {
      const latest = (await read("/notification-preferences")) as NotificationPreferencesOut;
      check(Array.isArray(latest?.items));
      const entry = latest.items.find((item) => item?.type === type);
      if (!entry || typeof entry[field] !== "boolean") {
        throw new Error("服务端未找到该通知类型或偏好字段无效，请刷新后核对");
      }
      if (entry[field] !== before) {
        throw new Error(
          `该事件「${fieldLabel}」已被其他会话修改为${stateLabel(entry[field])}，请刷新后核对`,
        );
      }
    },
    execute: async (send) => {
      const response = await send(
        "/notification-preferences",
        { type, [field]: after },
        200,
        undefined,
        "PUT",
      );
      if (
        !response ||
        typeof response !== "object" ||
        Array.isArray(response) ||
        (response as Record<string, unknown>).ok !== true
      ) {
        throw new Error("服务器返回的通知偏好回执格式不正确，请按 r 刷新核对");
      }
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "事件", value: eventName },
        { group: "写入回执", label: "字段", value: fieldLabel },
        {
          group: "写入回执",
          label: "变更结果",
          value: `${stateLabel(before)} → ${stateLabel(after)}`,
        },
      ];
      return {
        receipt: prefSheet("通知偏好已提交", `${eventName} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const latest = (await read("/notification-preferences")) as NotificationPreferencesOut;
          check(Array.isArray(latest?.items));
          const entry = latest.items.find((item) => item?.type === type);
          if (!entry || entry[field] !== after) {
            throw new Error("服务端回读偏好与提交值不一致，请按 r 刷新核对");
          }
          return {
            receipt: prefSheet(
              "通知偏好已更新并核验",
              `${eventName} · ${fieldLabel}：${stateLabel(after)}`,
              [
                ...baseFacts,
                {
                  group: "回读核验",
                  label: "核验结果",
                  value: `已确认服务端偏好为${stateLabel(after)}`,
                },
              ],
            ),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

function preferences(query: string, channelId?: string): Route {
  const route = governancePage(
    channelId ? "渠道事件订阅" : "通知偏好",
    "all",
    async (read, _cursor, actor) => {
      const [prefs, channelList] = await Promise.allSettled([
        read("/notification-preferences"),
        read("/notification-channels"),
      ]);
      if (
        channelList.status === "rejected" &&
        channelList.reason instanceof HttpFailure &&
        channelList.reason.status === 401
      )
        throw channelList.reason;
      if (prefs.status === "rejected") throw prefs.reason;
      const { items } = (prefs.value ?? {}) as NotificationPreferencesOut;
      check(Array.isArray(items));
      let warning: string | undefined;
      if (channelList.status === "rejected") {
        const error = channelList.reason;
        if (channelId || !(error instanceof Error) || error.name === "AbortError") throw error;
        warning =
          error instanceof HttpFailure
            ? error.status === 403
              ? "无权查看外部通知渠道（HTTP 403），请核对密钥范围"
              : `外部通知渠道读取失败（HTTP ${error.status}），请稍后刷新`
            : "外部通知渠道读取失败，请检查连接后刷新";
      }
      const bound =
        channelList.status === "fulfilled"
          ? channels(channelList.value).filter((ch) => ch.bound)
          : undefined;
      const active = bound?.filter((ch) => ch.active && (!channelId || ch.id === channelId)) ?? [];
      check(!channelId || active.length === 1, "渠道已停用或绑定已变化，请返回渠道列表刷新");
      const needle = query.toLowerCase();
      const rows: Row[] = [];
      const seen = new Set<string>();
      for (const pref of items) {
        const type = pref?.type;
        check(
          typeof type === "string" && Object.hasOwn(events, type) && !seen.has(type),
          "通知类型无效或版本不兼容，请刷新后重试",
        );
        seen.add(type);
        const [group, name] = events[type];
        if (!`通知偏好 ${group} ${name} ${type}`.toLowerCase().includes(needle)) continue;
        const external = pref.external_channels;
        check(
          external === undefined ||
            (external !== null && typeof external === "object" && !Array.isArray(external)),
        );
        const receive = toggle(pref.in_app);
        const toast = toggle(pref.toast);
        const email = toggle(pref.email);
        const fields = facts(group, {
          事件: name,
          类型: type,
          接收通知: receive,
          弹出提示: toast,
          邮件: email,
          生效条件:
            pref.in_app === false
              ? "已关闭接收，不再保存或推送新事件"
              : "弹出提示只影响可见页面中的瞬时提醒",
        });
        const deliverable = group !== "账号事件";
        const enabled: string[] = [];
        let missing = false;
        for (const ch of active) {
          const saved = external && Object.hasOwn(external, ch.id) ? external[ch.id] : undefined;
          if (saved === undefined) missing = true;
          if (saved) enabled.push(ch.name);
          fields.push({
            group: "外部渠道",
            label: `${ch.name} · ${ch.status}`,
            value: deliverable ? toggle(saved) : "不支持外部投递",
          });
        }
        if (warning && deliverable)
          fields.push({ group: "外部渠道", label: "订阅状态", value: `未知 · ${warning}` });
        const subscription = !deliverable
          ? "不支持外部投递"
          : warning
            ? "未知"
            : missing
              ? "订阅信息不完整"
              : channelId
                ? toggle(enabled.length > 0)
                : enabled.join("、") || (active.length ? "未开启" : "无可用绑定");
        const rowActions: DeskAction[] = [];
        if (!channelId) {
          if (typeof pref.in_app === "boolean") {
            rowActions.push({
              label: `${pref.in_app ? "关闭" : "开启"}「接收通知」`,
              hint: `${name} · 当前${receive} · 可随时恢复`,
              select: () =>
                updateNotificationPreferenceReview(
                  type,
                  name,
                  "in_app",
                  pref.in_app as boolean,
                  actor,
                ),
            });
          }
          if (typeof pref.toast === "boolean") {
            rowActions.push({
              label: `${pref.toast ? "关闭" : "开启"}「弹出提示」`,
              hint: `${name} · 当前${toast} · 可随时恢复`,
              select: () =>
                updateNotificationPreferenceReview(
                  type,
                  name,
                  "toast",
                  pref.toast as boolean,
                  actor,
                ),
            });
          }
        }
        rows.push({
          id: type,
          values: { name, receive, toast, email, subscription },
          facts: fields,
          ...(rowActions.length ? { actions: rowActions } : {}),
        });
      }
      return collection(
        [
          ["name", "事件"],
          ["receive", "接收通知"],
          ["toast", "弹出提示"],
          ["email", "邮件"],
          ["subscription", channelId ? "渠道订阅" : "已开启外部渠道"],
        ],
        rows,
        {
          summary: channelId
            ? `${active[0].name} · ${active[0].status} · 订阅设置不代表已送达`
            : (warning ?? "关闭接收后，新事件不再保存或推送。可切换范围查看渠道绑定与验证状态。"),
          counts: `匹配 ${rows.length} / ${items.length} · ${
            bound
              ? `已绑定 ${bound.length} · 已停用 ${bound.filter((ch) => !ch.active).length}`
              : "外部渠道绑定和启用状态未知"
          }`,
          empty: query ? "没有匹配的通知类型，请清空搜索词" : "服务器未列出通知类型",
          choices: channelId ? undefined : [{ label: "外部通知渠道", link: subscriptions() }],
        },
      );
    },
  );
  return searchable(route, "搜索通知类型或事件名称", query, (text) => preferences(text, channelId));
}

export function notificationSettings(): Route {
  return preferences("");
}
