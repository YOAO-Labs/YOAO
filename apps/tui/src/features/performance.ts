import type { PerformanceMemberDetailResponse, PerformanceScope } from "@yoao/api-types";
import type { Access } from "./model.ts";
import type { Request } from "./projects.ts";

export const memberSortLabels = {
  name: "成员名称",
  submitted_tasks: "提交任务",
  annotated_images: "已标注图片",
  retained_objects: "保留标注",
  approved_task_outcomes: "审核通过",
  first_review_pass_rate: "首审通过率",
  recorded_time_minutes: "记录时长",
  current_backlog: "当前待办",
  review_decisions: "审核决策",
};

export type MemberQuery = {
  preset: "today" | "7d" | "30d" | "custom";
  from: string;
  to: string;
  timezone: string;
  asOf: string;
  workType: "annotation" | "review";
  accountStatus: "all" | "active" | "inactive";
  includeHistorical: boolean;
  q: string;
  sort: keyof typeof memberSortLabels;
  direction: "asc" | "desc";
};

export function defaultMembers(): MemberQuery {
  return {
    preset: "7d",
    from: "",
    to: "",
    timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    asOf: new Date().toISOString(),
    workType: "annotation",
    accountStatus: "all",
    includeHistorical: false,
    q: "",
    sort: "name",
    direction: "asc",
  };
}

export function canReadMembers(access: Access): boolean {
  return !access.isPersonal && access.isManager && access.capabilities.includes("performance.read");
}

function calendarDay(asOf: string, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(asOf));
    const day = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${day.year}-${day.month}-${day.day}`;
  } catch (error) {
    if (error instanceof RangeError) throw new Error("时区无效，请使用 Asia/Shanghai 等时区名称。");
    throw error;
  }
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

type Interval = Pick<PerformanceScope, "from" | "to" | "timezone">;

function interval({ preset, asOf, timezone, from, to }: MemberQuery): Interval {
  const today = calendarDay(asOf, timezone);
  if (preset === "custom") {
    if (!validDate(from) || !validDate(to)) throw new Error("请按 YYYY-MM-DD 输入有效的起止日期。");
    if (from >= to) throw new Error("开始日期必须早于结束日期。");
    if (to > today) throw new Error("结束日期不能晚于今天；查看今天请使用“今天”范围。");
    if (Date.parse(to) - Date.parse(from) > 90 * 86_400_000) {
      throw new Error("自定义范围最多 90 天。");
    }
    return { from, to, timezone };
  }
  const start = new Date(`${today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - (preset === "today" ? 0 : preset === "30d" ? 29 : 6));
  return { from: start.toISOString().slice(0, 10), to: asOf, timezone };
}

type Target =
  | { kind: "list"; cursor: string | null }
  | { kind: "events"; userId: string; cursor: string | null }
  | { kind: "detail"; userId: string; comparison?: boolean; range?: Interval };

export function performancePath(access: Access, query: MemberQuery, target: Target): string {
  if (!canReadMembers(access)) throw new Error("没有查看项目成员绩效的权限。");
  const q = query.q.trim();
  if (!/^.{0,200}$/su.test(q)) throw new Error("成员搜索关键词不能超过 200 个字符。");
  const range = (target.kind === "detail" && target.range) || interval(query);
  const params = new URLSearchParams({
    from: range.from,
    to: range.to,
    timezone: range.timezone,
    work_type: query.workType,
    account_status: query.accountStatus,
    include_historical: String(query.includeHistorical),
    sort: `${query.direction === "desc" ? "-" : "+"}${query.sort}`,
    limit: target.kind === "detail" ? (target.comparison ? "1" : "20") : "50",
  });
  if (q) params.set("q", q);
  if (target.kind !== "detail") {
    params.set("include_total", String(target.cursor === null));
    if (target.cursor !== null) params.set("cursor", target.cursor);
  }
  let path = `/projects/${encodeURIComponent(access.projectId)}/performance/members`;
  if (target.kind !== "list") path += `/${encodeURIComponent(target.userId)}`;
  if (target.kind === "events") path += "/events";
  return `${path}?${params}`;
}

export async function readMember(
  request: Request,
  access: Access,
  query: MemberQuery,
  userId: string,
  comparison = false,
  range?: Interval,
): Promise<PerformanceMemberDetailResponse> {
  const path = performancePath(access, query, { kind: "detail", userId, comparison, range });
  const data = (await request(path)) as PerformanceMemberDetailResponse;
  if (!data?.scope || data.member?.user_id !== userId) {
    throw new Error("服务器返回的成员详情与请求不符。");
  }
  return data;
}

export function previousInterval(scope: PerformanceScope): Interval {
  const start = Date.parse(scope.from);
  const duration = Date.parse(scope.to) - start;
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("服务器返回的统计时段无效。");
  return {
    from: new Date(start - duration).toISOString(),
    to: new Date(start).toISOString(),
    timezone: scope.timezone,
  };
}
