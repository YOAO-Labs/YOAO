import type { BugReportList, BugReportOut, BugReportDetail } from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import {
  check,
  collection,
  count,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Choice,
  type Row,
  type Route,
} from "./desk.ts";
import { governancePage, permits } from "./governance-access.ts";
import { prose, routeName } from "./governance-fields.ts";
import { labelOf, section, sections } from "./project-fields.ts";

const statuses = {
  new: "新提交",
  triaged: "已确认",
  in_progress: "处理中",
  fixed: "已修复",
  wont_fix: "不修复",
  duplicate: "重复",
};
const personalStatuses = { open: "处理中", fixed: "已修复", closed: "已关闭" };
const severity = { low: "低", medium: "中", high: "高", critical: "严重" };
type Filters = { status?: string; severity?: string; text?: string };

function personalGroup(status: string) {
  if (status === "new" || status === "triaged" || status === "in_progress") return "open";
  if (status === "fixed") return "fixed";
  if (status === "wont_fix" || status === "duplicate") return "closed";
}

function identity(report: BugReportOut, mine: boolean, user: string) {
  check(
    typeof report?.title === "string" &&
      typeof report.description === "string" &&
      typeof report.route === "string" &&
      typeof report.display_id === "string" &&
      typeof report.status === "string" &&
      typeof report.severity === "string",
  );
  if (mine && uuid(report.reporter_id) !== user) throw new HttpFailure(403, "反馈不属于当前账号");
  return uuid(report.id);
}

function summary(report: BugReportOut) {
  return {
    display_id: safe(report.display_id),
    title: prose(report.title),
    status: labelOf(statuses, report.status),
    severity: labelOf(severity, report.severity),
    route: routeName(report.route),
    created: safe(report.created_at),
  };
}

function overview(report: BugReportOut, fields: ReturnType<typeof summary>) {
  return facts("问题反馈", {
    编号: fields.display_id,
    标题: fields.title,
    状态: fields.status,
    严重程度: fields.severity,
    页面: fields.route,
    提交时间: fields.created,
    提交角色: report.user_role,
    重开次数: count(report.reopen_count ?? 0),
    最近重开: report.last_reopened_at,
    反馈ID: report.id,
  });
}

export function reports(mine: boolean, filters: Filters = {}): Route {
  const { status, text = "" } = filters;
  const level = filters.severity;
  const title = mine ? "我的反馈" : "反馈管理";
  const statusLabels = mine ? personalStatuses : statuses;
  const local = !!text || (mine && !!(status || level));
  return {
    ...governancePage(title, mine ? "all" : "manager", async (read, cursor, actor) => {
      const params = query({
        status: mine ? undefined : status,
        severity: mine ? undefined : level,
        limit,
        cursor,
        include_total: !local && cursor === null,
      });
      const page = (await read(`/bug_reports${mine ? "/mine" : ""}${params}`)) as BugReportList;
      const paging = pageInfo(page, cursor);
      const keyword = text.toLowerCase();
      const rows: Row[] = [];
      for (const report of page.items) {
        const id = identity(report, mine, actor.id);
        const state = mine ? personalGroup(report.status) : report.status;
        if ((status && status !== state) || (level && level !== report.severity)) {
          check(mine, "反馈与当前筛选范围不符");
          continue;
        }
        const values = summary(report);
        if (
          keyword &&
          ![values.display_id, values.title, values.route, prose(report.description)].some((x) =>
            x.toLowerCase().includes(keyword),
          )
        )
          continue;
        rows.push({ id, values, facts: overview(report, values), link: reportDetail(id, mine) });
      }
      const choices: Choice[] = [{ label: "清除筛选", link: reports(mine) }];
      for (const [field, labels] of [
        ["status", { "": "全部状态", ...statusLabels }],
        ["severity", { "": "全部严重程度", ...severity }],
      ] as const) {
        for (const [value, label] of Object.entries(labels))
          choices.push({ label, link: reports(mine, { ...filters, [field]: value }) });
      }
      const filter = [
        status && labelOf(statusLabels, status),
        level && `严重程度：${labelOf(severity, level)}`,
        text && `含「${safe(text)}」`,
      ]
        .filter(Boolean)
        .join(" · ");
      return collection(
        [
          ["display_id", "编号"],
          ["status", "状态"],
          ["severity", "程度"],
          ["title", "问题"],
          ["route", "页面"],
          ["created", "提交时间"],
        ],
        rows,
        {
          ...paging,
          total: local ? null : paging.total,
          choices,
          summary: [filter || "全部反馈", local ? "仅筛选本页" : "Enter 查看反馈与评论"].join(
            " · ",
          ),
          empty: local
            ? paging.nextCursor
              ? "本页没有匹配反馈，按 → 继续"
              : "本页没有匹配反馈，请调整筛选条件"
            : "没有符合条件的反馈",
        },
      );
    }),
    search: {
      scope: "page",
      label: "仅搜索本页的编号、标题、页面或描述",
      value: text,
      apply: (value) => reports(mine, { ...filters, text: value.trim() }),
    },
  };
}

export function reportDetail(reportId: string, mine?: boolean): Route {
  return governancePage("反馈详情", mine === false ? "manager" : "all", async (read, _, actor) => {
    const report = (await read(`/bug_reports/${uuid(reportId)}`)) as BugReportDetail;
    check(
      identity(report, mine ?? !permits(actor, "manager"), actor.id) === reportId,
      "反馈编号与所选记录不符",
    );
    const fields = summary(report);
    const attachments = report.attachments ?? [],
      comments = report.comments ?? [];
    check(Array.isArray(attachments) && Array.isArray(comments));
    const rows: Row[] = [
      section("summary", fields.display_id, fields.title, [
        ...overview(report, fields),
        ...facts("环境", {
          窗口: report.viewport,
          请求记录数: report.recent_api_calls?.length,
          控制台错误数: report.recent_console_errors?.length,
          附件数: attachments.length,
        }),
      ]),
    ];
    const description = prose(report.description);
    rows.push(
      section("description", "问题描述", description, facts("内容", { 描述: description })),
    );
    rows.push(
      section(
        "resolution",
        "处理记录",
        fields.status,
        facts("处理记录", {
          提交人: uuid(report.reporter_id),
          负责人: report.assigned_to_id,
          确认时间: report.triaged_at,
          修复时间: report.fixed_at,
          修复版本: report.fixed_in_version,
          重复问题: report.duplicate_of_id,
          处理说明: report.resolution && prose(report.resolution),
        }),
      ),
    );
    if (report.project_id)
      rows.push(
        section(
          "project",
          "关联项目",
          uuid(report.project_id),
          facts("来源", { 项目ID: report.project_id }),
          { kind: "project", projectId: report.project_id },
        ),
      );
    if (report.task_id)
      rows.push(
        section(
          "task",
          "关联任务",
          uuid(report.task_id),
          facts("来源", { 任务ID: report.task_id }),
          { kind: "task", taskId: report.task_id, projectId: report.project_id ?? undefined },
        ),
      );
    for (const [i, item] of attachments.entries()) {
      const name = prose(item.fileName.split(/[\\/]/).at(-1) ?? "");
      rows.push(
        section(
          `file:${i}`,
          `附件 ${i + 1}`,
          name,
          facts("附件", { 文件名: name, 类型: item.mimeType, 字节数: count(item.size) }),
        ),
      );
    }
    for (const comment of comments) {
      check(comment.bug_report_id === reportId, "评论所属反馈不符");
      const author = safe(comment.author_name || "未知用户"),
        body = prose(comment.body);
      rows.push(
        section(
          uuid(comment.id),
          `评论 · ${author}`,
          body,
          facts("评论", {
            作者: author,
            角色: comment.author_role,
            时间: comment.created_at,
            内容: body,
          }),
        ),
      );
    }
    return sections(
      rows,
      `${fields.display_id} · ${fields.status} · ${comments.length} 条评论 · i 展开文本`,
    );
  });
}
