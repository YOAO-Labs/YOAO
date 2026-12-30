import type { Identity, WriteMethod } from "../runtime/session.ts";
import type { Screen } from "./browser.ts";
import type { Access, Column, DataRow } from "./model.ts";
import type { ProjectRow, Request } from "./projects.ts";

export type Selection = { project: ProjectRow; access: Access; ids: string[] };
export type Send = (
  path: string,
  body: unknown,
  expectedStatus: number,
  idempotencyKey?: string,
  method?: WriteMethod,
) => Promise<unknown>;
export type ActionMenu = {
  title: string;
  items: { label: string; hint?: string; select: (read: Request) => Step | Promise<Step> }[];
  replace?: "root" | "current";
};
export type ActionInput = {
  title: string;
  hint: string;
  initial: string;
  submit: (value: string, read: Request) => Step | Promise<Step>;
};
export type Sheet = { title: string; columns: Column[]; items: DataRow[]; summary: string };
export type MutationRefresh =
  | { kind: "viewName"; view: string; clearIfName?: string }
  | { kind: "desk"; direction: "refresh" | "first" }
  | { kind: "deskParent" };
export type MutationOutcome = {
  receipt: Sheet;
  readBack?: (read: Request) => Promise<{
    receipt?: Sheet;
    refresh?: MutationRefresh;
  }>;
};
export type Review =
  | {
      kind: "assignment";
      sheet: Sheet;
      blocked?: string;
      apply: (send: Send) => Promise<Sheet & { succeeded: string[] }>;
    }
  | {
      kind: "export";
      sheet: Sheet;
      submit: (send: Send, idempotencyKey: string) => Promise<string>;
    }
  | {
      kind: "mutation";
      actionLabel: string;
      busyLabel: string;
      uncertainMessage: string;
      sheet: Sheet;
      blocked?: string;
      verify?: (read: Request, actor: Identity) => Promise<void>;
      execute: (send: Send) => Promise<MutationOutcome>;
    };
export type Step = ActionMenu | ActionInput | Review;

const limit = 200;

export function selectedTasks(screen: Screen): Selection {
  if (screen.kind !== "tasks") throw new Error("请在任务列表中逐项勾选，不能从其他范围执行操作");
  const ids = [...screen.marked];
  if (!ids.length || ids.length > limit) throw new Error("按空格勾选 1–200 个任务，可跨页选择");
  return { project: screen.project, access: screen.access, ids };
}

export function toggleTask(marked: Set<string>, id: string) {
  if (marked.delete(id)) return;
  if (marked.size >= limit) throw new Error("最多勾选 200 个任务，请先取消部分选择");
  marked.add(id);
}
