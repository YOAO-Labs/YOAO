import {
  first,
  local,
  page,
  position,
  report,
  type Direction,
  type Page,
  type Screen,
} from "./browser.ts";
import type { Review, Sheet } from "./commands.ts";
import type { Request } from "./projects.ts";
import {
  asyncRef,
  jobDetail,
  jobMenu,
  jobPage,
  type JobDetail,
  type JobPage,
  type JobRef,
  type JobSource,
} from "./jobs.ts";
import type { Options } from "./controls.ts";
import type { Desk } from "./collaboration.ts";
import { canManageAI } from "./ai-access.ts";
import type { Identity } from "../runtime/session.ts";

type List = Page<JobPage["items"][number]> & {
  kind: "jobList";
  source: JobSource;
  parent?: Layer;
};
type Detail = Page & {
  kind: "job";
  detail: JobDetail;
  parent?: Layer;
  remaining: number;
  file?: string;
};
export type Confirmation = Page & {
  kind: "confirm";
  summary: string;
  command: Review;
  target?: Extract<Screen, { kind: "tasks" | "entities" }>;
  returnLayer?: Layer;
  key?: string;
  uncertain?: boolean;
};
export type Layer =
  | (Page & { kind: "receipt"; summary: string; parent?: Layer })
  | List
  | Detail
  | Desk;
export type Extra = Confirmation | Layer;
export type Display = Screen | Extra;
export type JobChoice = { source: JobSource } | { ref: JobRef };

function sheetView(sheet: Sheet) {
  return {
    ...local(sheet.title, sheet.columns, sheet.items, "没有可执行的变更"),
    summary: sheet.summary,
  };
}

export function review(
  target: Confirmation["target"],
  command: Review,
  returnLayer?: Layer,
): Confirmation {
  return {
    kind: "confirm",
    target,
    returnLayer,
    command,
    ...sheetView(command.sheet),
    key: command.kind === "export" ? crypto.randomUUID() : undefined,
  };
}

export function receipt(sheet: Sheet, parent?: Layer): Extra {
  return { kind: "receipt", parent, ...sheetView(sheet) };
}

export function center(actor: Identity, projectId: string | null, recent?: string): Options {
  const items: Options["items"] = jobMenu(projectId)
    .filter(
      ({ source }) => source.kind === "async" || source.kind === "prediction" || canManageAI(actor),
    )
    .map(({ label, source }) => ({
      label,
      select: () => ({ source }),
    }));
  if (recent)
    items.unshift({
      label: "核对最近的导出回执",
      hint: recent,
      select: () => ({ ref: asyncRef(recent) }),
    });
  items.push({
    label: "按通用作业 ID 查询",
    select: () => ({
      title: "作业 ID",
      initial: "",
      hint: "输入已收到的作业 UUID，不会重新提交",
      submit: (s: string) => {
        if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(s.trim()))
          throw new Error("请输入有效的作业 UUID");
        return { ref: asyncRef(s.trim().toLowerCase()) };
      },
    }),
  });
  return { title: `作业中心 · ${projectId ? "当前项目" : "全部可见项目"} · r 手动刷新`, items };
}

export async function listJobs(
  read: Request,
  source: JobSource,
  parent?: Layer,
  previous?: List,
  direction: Direction = "first",
): Promise<List> {
  const pos = previous ? position(previous, direction) : first();
  const result = await jobPage(read, source, pos.cursor);
  return {
    kind: "jobList",
    source,
    parent,
    ...page(
      { ...result, hasMore: result.nextCursor !== null },
      pos,
      result.title,
      result.columns,
      "当前范围暂无记录",
      previous,
    ),
  };
}

function jobView(detail: JobDetail, parent?: Detail["parent"], remaining = 12): Detail {
  return { kind: "job", parent, detail, remaining, ...report(detail.title, detail.facts) };
}

export function accepted(id: string): Detail {
  return jobView({
    title: "导出已受理 · 待核对状态",
    active: false,
    ref: asyncRef(id),
    facts: [
      { label: "作业 ID", value: id },
      { label: "执行结果", value: "尚未确认，按 r 核对，不会重新提交" },
    ],
  });
}

export async function inspectJob(
  read: Request,
  ref: JobRef,
  parent?: Detail["parent"],
  previous?: Detail,
  remaining?: number,
) {
  const next = jobView(await jobDetail(read, ref), parent, remaining);
  if (previous) {
    next.row = Math.min(previous.row, Math.max(0, next.items.length - 1));
    next.offset = previous.offset;
    next.file = previous.file;
  }
  return next;
}
