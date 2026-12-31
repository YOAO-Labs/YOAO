import type { NotificationList, NotificationOut, UnreadCount } from "@yoao/api-types";
import { plain, type Identity } from "../runtime/session.ts";
import type { Review, Sheet } from "./commands.ts";
import {
  check,
  collection,
  count,
  isId,
  limit,
  query,
  safe,
  uuid,
  type DeskAction,
  type Link,
  type Route,
  type Row,
} from "./desk.ts";
import { canDiscuss, commentNotice, issueNotice } from "./discussion.ts";
import { reportDetail } from "./bug-reports.ts";
import type { DataRow, Fact } from "./model.ts";
import type { Request } from "./projects.ts";

export { discussion, feedback, thread } from "./discussion.ts";

const events: Record<string, string> = {
  "task.approved": "任务已通过",
  "task.rejected": "任务已退回",
  "task.reopened": "任务已重新打开",
  "batch.rejected": "批次已驳回",
  "batch.review_reopened": "批次审核已重新打开",
  "batch.admin_locked": "批次已锁定",
  "batch.admin_unlocked": "批次已解锁",
  "batch.unarchived": "批次已取消归档",
  "annotation.comment_mentioned": "标注评论中提到了你",
  "feedback.comment_mentioned": "任务留言中提到了你",
  "feedback.reply_created": "问题有新回复",
  "feedback.status_changed": "问题状态已更新",
  "feedback.reconcile_drift": "反馈记录不一致",
  "bug_report.commented": "缺陷反馈有新评论",
  "bug_report.status_changed": "缺陷反馈状态已更新",
  "bug_report.reopened": "缺陷反馈已重新打开",
  "export.ready": "导出完成",
  "export.failed": "导出失败",
  "job.completed": "作业完成",
  "job.failed": "作业失败",
  "job.cancelled": "作业已取消",
  "failed_prediction.retry.started": "预标注重试已开始",
  "failed_prediction.retry.succeeded": "预标注重试成功",
  "failed_prediction.retry.failed": "预标注重试失败",
  "user.deactivation_requested": "已申请注销账号",
  "user.deactivation_completed": "账号已注销",
};

const fields: [string, string][] = [
  ["title", "标题"],
  ["snippet", "摘要"],
  ["from_status", "原状态"],
  ["to_status", "新状态"],
  ["reason", "原因"],
  ["feedback", "批次反馈"],
  ["reject_reason", "退回原因"],
  ["reject_reason_type", "退回类型"],
  ["project_name", "项目"],
  ["project_display_id", "项目编号"],
  ["project_id", "项目 ID"],
  ["task_display_id", "任务编号"],
  ["task_id", "任务 ID"],
  ["annotation_id", "标注 ID"],
  ["reply_id", "回复 ID"],
  ["batch_name", "批次"],
  ["batch_display_id", "批次编号"],
  ["affected_tasks", "影响任务数"],
  ["display_id", "编号"],
  ["kind", "作业类型"],
  ["status", "作业状态"],
  ["retry_job_id", "重试作业 ID"],
  ["dataset_name", "数据集"],
  ["ml_backend_name", "模型服务"],
  ["model_key", "模型"],
  ["format", "格式"],
  ["file_count", "文件数"],
  ["size_bytes", "字节数"],
  ["expires_at", "过期时间"],
  ["success_count", "成功数"],
  ["failed_count", "失败数"],
  ["skipped_count", "跳过数"],
  ["error_count", "错误数"],
  ["imported", "导入数"],
  ["skipped", "跳过数"],
  ["created_tasks", "已建任务"],
  ["total", "总数"],
  ["total_missing", "缺失数"],
  ["error_code", "错误代码"],
];
type Payload = Record<string, unknown>;

function target(
  item: NotificationOut,
  payload: Payload,
  discussionAllowed: boolean,
): Link | undefined {
  const { target_id: id, type } = item;
  const {
    project_id: projectId,
    task_id: taskId,
    reply_id: replyId,
    annotation_id: annotationId,
  } = payload;
  switch (item.target_type) {
    case "bug_report":
      if (
        (type === "bug_report.commented" ||
          type === "bug_report.reopened" ||
          type === "bug_report.status_changed") &&
        (payload.bug_report_id == null || payload.bug_report_id === id)
      )
        return reportDetail(id);
      break;
    case "async_job":
    case "export":
      if (payload.job_id == null || payload.job_id === id) return { kind: "job", id };
      break;
    case "failed_prediction":
      if (type.startsWith("failed_prediction.retry.") && isId(payload.retry_job_id))
        return { kind: "job", id: payload.retry_job_id };
      break;
    case "project":
      if (projectId == null || projectId === id) return { kind: "project", projectId: id };
      break;
    case "task":
      if (taskId != null && taskId !== id) break;
      if (projectId == null) return { kind: "task", taskId: id };
      if (isId(projectId)) return { kind: "task", taskId: id, projectId };
      break;
    case "batch":
      if (isId(projectId) && (payload.batch_id == null || payload.batch_id === id))
        return { kind: "batch", projectId, batchId: id };
      break;
    case "feedback":
      if (!discussionAllowed || payload.source !== "feedback" || !isId(projectId) || !isId(taskId))
        break;
      if (type === "feedback.comment_mentioned") return commentNotice(id, projectId, taskId);
      if (type === "feedback.status_changed") return issueNotice(id, projectId, taskId);
      if (type === "feedback.reply_created" && isId(replyId) && replyId !== id)
        return issueNotice(id, projectId, taskId, replyId);
      break;
    case "annotation_comment":
      if (
        discussionAllowed &&
        type === "annotation.comment_mentioned" &&
        payload.source === "annotation_comment" &&
        isId(projectId) &&
        isId(taskId) &&
        isId(annotationId)
      )
        return commentNotice(id, projectId, taskId, annotationId);
      break;
  }
}

function noticeSheet(title: string, summary: string, rows: Fact[]): Sheet {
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

async function readUnreadCount(read: Request): Promise<number> {
  const data = (await read("/notifications/unread-count")) as UnreadCount;
  return count(data?.unread);
}

function checkOk(response: unknown, message: string) {
  if (
    !response ||
    typeof response !== "object" ||
    Array.isArray(response) ||
    (response as Record<string, unknown>).ok !== true
  ) {
    throw new Error(message);
  }
}

function checkCountField(response: unknown, field: "updated" | "deleted", message: string): number {
  if (!response || typeof response !== "object" || Array.isArray(response))
    throw new Error(message);
  const value = (response as Record<string, unknown>)[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(message);
  return value;
}

export function markNotificationReadReview(
  id: string,
  title: string,
  sender: string,
  createdAt: string,
  actor: Identity,
  unreadOnly: boolean,
): Extract<Review, { kind: "mutation" }> {
  const validId = uuid(id);
  return {
    kind: "mutation",
    actionLabel: "确认标为已读",
    busyLabel: "正在标记通知为已读",
    uncertainMessage: "标记已读结果待核对，未自动重发。请按 r 刷新通知列表核实状态，勿直接重复提交",
    sheet: noticeSheet("确认标记通知为已读", `${title} · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "标记单条通知为已读" },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "目标通知", label: "通知", value: title },
      { group: "目标通知", label: "发送人", value: sender },
      { group: "目标通知", label: "收到时间", value: createdAt },
      { group: "目标通知", label: "通知 ID", value: validId },
      { group: "风险与撤销", label: "可否撤销", value: "不可撤销（已读状态无法改回未读）" },
    ]),
    execute: async (send) => {
      checkOk(
        await send(`/notifications/${encodeURIComponent(validId)}/read`, undefined, 200),
        "服务器返回的标记已读回执格式不正确，请按 r 刷新通知列表核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "标记通知为已读" },
        { group: "写入回执", label: "通知", value: title },
        { group: "写入回执", label: "通知 ID", value: validId },
      ];
      return {
        receipt: noticeSheet("已标为已读", `${title} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const unread = await readUnreadCount(read);
          return {
            receipt: noticeSheet("已标为已读并核验", `当前剩余未读 ${unread} 条`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认服务端已提交" },
              { group: "回读核验", label: "当前未读总数", value: `${unread} 条` },
            ]),
            refresh: { kind: "desk", direction: unreadOnly ? "first" : "refresh" },
          };
        },
      };
    },
  };
}

export function deleteNotificationReview(
  id: string,
  title: string,
  status: string,
  createdAt: string,
  actor: Identity,
): Extract<Review, { kind: "mutation" }> {
  const validId = uuid(id);
  return {
    kind: "mutation",
    actionLabel: "确认删除",
    busyLabel: "正在删除通知",
    uncertainMessage: "删除通知结果待核对，未自动重发。请按 r 刷新通知列表核实，勿直接重复提交",
    sheet: noticeSheet("确认删除通知", `${title} · 不可撤销 · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "永久删除单条通知" },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "目标通知", label: "通知", value: title },
      { group: "目标通知", label: "当前状态", value: status },
      { group: "目标通知", label: "收到时间", value: createdAt },
      { group: "目标通知", label: "通知 ID", value: validId },
      {
        group: "风险与撤销",
        label: "可否撤销",
        value: "不可撤销（删除后无法恢复，不影响原业务资源）",
      },
    ]),
    execute: async (send) => {
      checkOk(
        await send(
          `/notifications/${encodeURIComponent(validId)}`,
          undefined,
          200,
          undefined,
          "DELETE",
        ),
        "服务器返回的删除通知回执格式不正确，请按 r 刷新通知列表核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "删除单条通知" },
        { group: "写入回执", label: "通知", value: title },
        { group: "写入回执", label: "通知 ID", value: validId },
      ];
      return {
        receipt: noticeSheet("通知已删除", `${title} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const unread = await readUnreadCount(read);
          return {
            receipt: noticeSheet("通知已删除并核验", `当前剩余未读 ${unread} 条`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认服务端已删除" },
              { group: "回读核验", label: "当前未读总数", value: `${unread} 条` },
            ]),
            refresh: { kind: "desk", direction: "first" },
          };
        },
      };
    },
  };
}

export function markAllReadReview(
  expectedUnread: number,
  actor: Identity,
): Extract<Review, { kind: "mutation" }> {
  const blocked = expectedUnread <= 0 ? "当前没有未读通知，无需执行全部已读。" : undefined;
  return {
    kind: "mutation",
    actionLabel: "确认全部已读",
    busyLabel: "正在标记全部通知为已读",
    uncertainMessage: "全部标为已读的结果待核对，未自动重发。请按 r 刷新通知列表核实未读数",
    blocked,
    sheet: noticeSheet("确认全部未读标为已读", `当前未读 ${expectedUnread} 条 · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "将当前账号的全部可见未读通知标为已读" },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "并发保护", label: "核对未读条数", value: `${expectedUnread} 条（提交前复核）` },
      { group: "风险与撤销", label: "可否撤销", value: "不可撤销（无法批量改回未读状态）" },
    ]),
    verify: async (read) => {
      const latest = await readUnreadCount(read);
      if (latest !== expectedUnread) {
        throw new Error(
          `未读通知数量已变化（由 ${expectedUnread} 条变为 ${latest} 条），请刷新列表后再核对`,
        );
      }
    },
    execute: async (send) => {
      const updated = checkCountField(
        await send("/notifications/mark-all-read", undefined, 200),
        "updated",
        "服务器返回的批量已读回执格式不正确，请按 r 刷新通知列表核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "全部未读标为已读" },
        { group: "写入回执", label: "本次更新", value: `${updated} 条` },
      ];
      return {
        receipt: noticeSheet("已执行全部已读", `更新 ${updated} 条 · 等待回读`, baseFacts),
        readBack: async (read) => {
          const unread = await readUnreadCount(read);
          return {
            receipt: noticeSheet("全部已读已核验", `更新 ${updated} 条 · 当前未读 ${unread} 条`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已重新读取服务端未读计数" },
              { group: "回读核验", label: "当前未读总数", value: `${unread} 条` },
            ]),
            refresh: { kind: "desk", direction: "first" },
          };
        },
      };
    },
  };
}

export function clearReadNotificationsReview(
  actor: Identity,
): Extract<Review, { kind: "mutation" }> {
  return {
    kind: "mutation",
    actionLabel: "确认清空已读",
    busyLabel: "正在清空已读通知",
    uncertainMessage: "清空已读通知的结果待核对，未自动重发。请按 r 刷新通知列表核实",
    sheet: noticeSheet("确认清空所有已读通知", "不可撤销 · 不影响未读通知 · 本地参数摘要", [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "永久删除当前账号的全部已读通知" },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "影响范围", label: "范围说明", value: "仅删除已读通知，未读通知保持不变" },
      { group: "风险与撤销", label: "可否撤销", value: "不可撤销（清空后无法恢复）" },
    ]),
    execute: async (send) => {
      const deleted = checkCountField(
        await send("/notifications/clear-read", undefined, 200),
        "deleted",
        "服务器返回的清空已读回执格式不正确，请按 r 刷新通知列表核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "清空已读通知" },
        { group: "写入回执", label: "已删除条数", value: `${deleted} 条` },
      ];
      return {
        receipt: noticeSheet("已清空已读通知", `删除 ${deleted} 条 · 等待回读`, baseFacts),
        readBack: async (read) => {
          const unread = await readUnreadCount(read);
          return {
            receipt: noticeSheet(
              "已读通知已清空并核验",
              `删除 ${deleted} 条 · 当前未读 ${unread} 条`,
              [
                ...baseFacts,
                { group: "回读核验", label: "核验结果", value: "已重新读取服务端通知状态" },
                { group: "回读核验", label: "当前未读总数", value: `${unread} 条` },
              ],
            ),
            refresh: { kind: "desk", direction: "first" },
          };
        },
      };
    },
  };
}

function notificationRow(
  item: NotificationOut,
  discussionAllowed: boolean,
  actor: Identity,
  unreadOnly: boolean,
): Row {
  check(
    typeof item?.type === "string" &&
      typeof item.target_type === "string" &&
      typeof item.created_at === "string" &&
      (item.read_at == null || typeof item.read_at === "string"),
  );
  const id = uuid(item.id);
  const targetId = uuid(item.target_id);
  const payload: Payload =
    item.payload && typeof item.payload === "object" && !Array.isArray(item.payload)
      ? (item.payload as Payload)
      : {};
  const title = Object.hasOwn(events, item.type) ? events[item.type] : safe(item.type);
  const status = item.read_at == null ? "未读" : "已读";
  const name =
    typeof payload.actor_name === "string" && payload.actor_name
      ? safe(payload.actor_name)
      : "系统";
  const link = target(item, payload, discussionAllowed);
  const display = [
    payload.task_display_id,
    payload.batch_display_id,
    payload.project_display_id,
    payload.display_id,
    payload.title,
    payload.batch_name,
    payload.kind,
  ].find((value) => typeof value === "string" && value !== "");
  const facts: Fact[] = [
    { label: "通知", value: title },
    { label: "状态", value: status },
    { label: "发送人", value: name },
    { label: "收到时间", value: safe(item.created_at) },
    { label: "已读时间", value: safe(item.read_at) },
    { label: "目标类型", value: safe(item.target_type) },
    { label: "目标 ID", value: targetId },
    { label: "打开目标", value: link ? "按 Enter 查看" : "当前终端无法打开此目标" },
  ];
  for (const [key, label] of fields) {
    const value = payload[key];
    if (key.endsWith("_id") && !key.endsWith("display_id") && !isId(value)) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      facts.push({ group: "内容", label, value: safe(value) });
    }
  }
  const error = payload.error_message ?? payload.error;
  if (typeof error === "string" && error)
    facts.push({ group: "内容", label: "错误摘要", value: safe(error.split(/[\r\n]/, 1)[0]) });
  facts.push({ label: "事件类型", value: safe(item.type) }, { label: "通知 ID", value: id });
  const rowActions: DeskAction[] = [];
  if (item.read_at == null) {
    rowActions.push({
      label: "标记当前通知为已读",
      hint: `${title} · 不可撤销`,
      select: () =>
        markNotificationReadReview(id, title, name, safe(item.created_at), actor, unreadOnly),
    });
  }
  rowActions.push({
    label: "删除当前通知",
    hint: `${title} · 不可撤销`,
    select: () => deleteNotificationReview(id, title, status, safe(item.created_at), actor),
  });
  return {
    id,
    values: {
      title,
      status,
      name,
      display_id: safe(display ?? item.target_type),
      updated_at: safe(item.created_at),
    },
    facts,
    link,
    actions: rowActions,
  };
}

export function notifications(): Route {
  return inbox(false);
}

function inbox(unread: boolean): Route {
  return {
    title: unread ? "未读通知" : "全部通知",
    async load(read, cursor, actor) {
      const params = query({
        unread_only: unread,
        limit,
        cursor,
        include_total: !unread && cursor === null,
      });
      const page = (await read(`/notifications${params}`)) as NotificationList;
      check(Array.isArray(page?.items) && Number.isSafeInteger(page.unread) && page.unread >= 0);
      const nextCursor = page.next_cursor ?? null;
      check(
        nextCursor === null ||
          (typeof nextCursor === "string" && nextCursor !== "" && nextCursor !== cursor),
      );
      check(page.has_more === (nextCursor !== null));
      const total = unread ? page.unread : (page.total ?? null);
      check(total == null || (Number.isSafeInteger(total) && total >= 0));
      const allowed = canDiscuss(actor);
      const rows = page.items.map((item) => {
        check(!unread || item?.read_at == null, "未读筛选返回了已读通知");
        return notificationRow(item, allowed, actor, unread);
      });
      const pageActions: DeskAction[] = [];
      if (page.unread > 0) {
        pageActions.push({
          label: "全部未读标为已读",
          hint: `当前未读 ${page.unread} 条 · 不可撤销`,
          select: () => markAllReadReview(page.unread, actor),
        });
      }
      pageActions.push({
        label: "清空所有已读通知",
        hint: "永久删除已读记录，不影响未读 · 不可撤销",
        select: () => clearReadNotificationsReview(actor),
      });
      return collection(
        [
          ["title", "通知"],
          ["status", "状态"],
          ["display_id", "对象"],
          ["name", "发送人"],
          ["updated_at", "收到时间"],
        ],
        rows,
        {
          total,
          nextCursor,
          summary: `未读 ${page.unread} 条 · 浏览不会标为已读 · 按 a 管理`,
          empty: unread ? "没有未读通知" : "暂无通知",
          choices: [
            { label: "全部通知", link: inbox(false) },
            { label: "仅未读", hint: `${page.unread} 条`, link: inbox(true) },
          ],
          actions: pageActions,
        },
      );
    },
  };
}
