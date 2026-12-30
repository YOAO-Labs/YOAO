import type { Identity } from "../runtime/session.ts";
import type { Screen } from "./browser.ts";
import { queryMenu, searchLabel } from "./criteria.ts";
import type { Query } from "./model.ts";
import type { Request } from "./projects.ts";
import { memberSortLabels, type MemberQuery } from "./reports.ts";
import { viewsOptions } from "./views.ts";

import type { ActionMenu, Review } from "./commands.ts";
import type { JobChoice } from "./operations.ts";
import type { DeskChoice } from "./collaboration.ts";

export type EditorResult =
  | Options
  | InputStep
  | Query
  | MemberQuery
  | Review
  | JobChoice
  | DeskChoice;
export type Options = {
  title: string;
  replace?: ActionMenu["replace"];
  items: {
    label: string;
    hint?: string;
    select: (read: Request) => EditorResult | Promise<EditorResult>;
  }[];
};
export type InputStep = {
  title: string;
  initial: string;
  hint: string;
  submit: (text: string, read: Request) => EditorResult | Promise<EditorResult>;
};
export const tools = { f: "filter", s: "sort", x: "columns", v: "views" } as const;

export function searchField(page: Screen | null) {
  switch (page?.kind) {
    case "projects":
      return { label: "搜索项目", value: page.search };
    case "members":
      return { label: "搜索成员姓名或邮箱", value: page.filters.q };
    case "tasks":
    case "entities": {
      const label = searchLabel(page.schema);
      return label ? { label, value: page.query.search } : null;
    }
    default:
      return null;
  }
}

function memberMenu(filters: MemberQuery, sort: boolean): Options {
  if (sort)
    return {
      title: "成员排序",
      items: (Object.keys(memberSortLabels) as MemberQuery["sort"][]).map((field) => ({
        label: `${memberSortLabels[field]}${field === filters.sort ? (filters.direction === "asc" ? " ↑" : " ↓") : ""}`,
        select: () => ({
          title: memberSortLabels[field],
          items: (["asc", "desc"] as const).map((direction) => ({
            label: direction === "asc" ? "升序 ↑" : "降序 ↓",
            select: () => ({ ...filters, sort: field, direction }),
          })),
        }),
      })),
    };
  const option = (label: string, patch: Partial<MemberQuery>) => ({
    label,
    select: () => ({ ...filters, ...patch }),
  });
  return {
    title: "成员范围",
    items: [
      option("标注绩效", { workType: "annotation" }),
      option("审核绩效", { workType: "review" }),
      option("今天", { preset: "today" }),
      option("近 7 天", { preset: "7d" }),
      option("近 30 天", { preset: "30d" }),
      {
        label: "自定义日期",
        select: () => ({
          title: "起止日期",
          initial: `${filters.from} ${filters.to}`.trim(),
          hint: "YYYY-MM-DD YYYY-MM-DD，含开始日，不含结束日，最多 90 天",
          submit: (value: string): MemberQuery => {
            const [from, to, extra] = value.trim().split(/\s+/);
            if (!from || !to || extra) throw new Error("请用空格分隔开始和结束日期");
            return { ...filters, preset: "custom", from, to };
          },
        }),
      },
      {
        label: `时区 · ${filters.timezone}`,
        select: () => ({
          title: "统计时区",
          initial: filters.timezone,
          hint: "例如 Asia/Shanghai 或 UTC",
          submit: (timezone: string) => ({ ...filters, timezone: timezone.trim() }),
        }),
      },
      option("全部账号", { accountStatus: "all" }),
      option("启用账号", { accountStatus: "active" }),
      option("停用账号", { accountStatus: "inactive" }),
      option(filters.includeHistorical ? "仅当前成员" : "包含历史成员", {
        includeHistorical: !filters.includeHistorical,
      }),
    ],
  };
}

export async function openOptions(
  read: Request,
  page: Screen,
  key: keyof typeof tools,
  actor?: Identity,
): Promise<Options> {
  if (page.kind === "members" && (key === "s" || key === "f"))
    return memberMenu(page.filters, key === "s");
  if (page.kind !== "tasks" && page.kind !== "entities") throw new Error("请先返回数据列表");
  if (key === "v" && actor) return viewsOptions(read, page.project, page.schema, page.query, actor);
  return queryMenu(read, page.project.id, page.schema, page.query, tools[key]);
}
