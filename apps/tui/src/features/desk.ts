import { plain, type Identity } from "../runtime/session.ts";
import type { Step } from "./commands.ts";
import type { JobRef } from "./jobs.ts";
import type { Access, Column, DataRow, Fact } from "./model.ts";
import type { Request } from "./projects.ts";
import type { PageVisual } from "./visual.ts";

export type Link =
  | Route
  | { kind: "project" | "batches"; projectId: string }
  | { kind: "task" | "discussion"; taskId: string; projectId?: string }
  | { kind: "batch"; projectId: string; batchId: string }
  | { kind: "job"; id: string }
  | { kind: "actorAudit"; id: string }
  | { kind: "receipt"; ref: JobRef }
  | { kind: "learning" | "preannotation"; projectId: string }
  | {
      kind: "run" | "version" | "trained" | "evaluation" | "round" | "recipe" | "study";
      projectId: string;
      id: string;
    }
  | { kind: "lineage"; projectId: string; nodeKind: string; id: string }
  | { kind: "pool" | "instance"; id: string }
  | { kind: "pipeline"; projectId?: string; id: string }
  | { kind: "failures"; projectId?: string; batchId?: string }
  | { kind: "predictionJobs" | "videoJobs"; projectId?: string }
  | { kind: "dataset"; datasetId: string }
  | { kind: "sample"; datasetId: string; itemId: string }
  | { kind: "samples"; datasetId: string; sourceId?: string }
  | { kind: "source"; datasetId: string; sourceId: string }
  | { kind: "location"; locationId: string }
  | { kind: "datasets"; locationId: string }
  | { kind: "thread"; rootId: string; projectId?: string };
export type Choice = { label: string; hint?: string; link: Link; drill?: true };
export type DeskAction = {
  label: string;
  hint?: string;
  select: (read: Request) => Step | Promise<Step>;
};
export type Row = DataRow & { link?: Link; choices?: Choice[]; actions?: DeskAction[] };
export type Content = {
  columns: Column[];
  items: Row[];
  total: number | null;
  nextCursor: string | null;
  empty?: string;
  summary?: string;
  counts?: string;
  expiration?: { at: number; update: (now: number) => Content };
  choices?: Choice[];
  actions?: DeskAction[];
  visual?: PageVisual;
};
export type Route = {
  title: string;
  projectId?: string;
  search?: {
    label: string;
    value: string;
    scope?: "page" | "global";
    apply: (text: string) => Route;
  };
  load: (
    read: Request,
    cursor: string | null,
    actor: Identity,
    access?: Access,
  ) => Promise<Content>;
};

type Options = Partial<Omit<Content, "items" | "columns">>;
export const limit = 20;

export function collection(columns: Column[], items: Row[], extra?: Options): Content {
  return { columns, items, total: items.length, nextCursor: null, ...extra };
}

export function details(facts: Fact[], extra?: Options): Content {
  return collection(
    [
      ["group", "分组"],
      ["label", "指标 / 字段"],
      ["value", "结果"],
    ],
    facts.map((fact, i) => ({
      id: `${fact.group ?? ""}:${fact.label}:${i}`,
      values: { group: fact.group ?? "", label: fact.label, value: fact.value },
      facts: [fact],
    })),
    extra,
  );
}

export function check(
  condition: unknown,
  message = "服务器返回的数据格式不正确，请刷新后重试",
): asserts condition {
  if (!condition) throw new Error(message);
}

export function count(n: unknown): number {
  check(typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
  return n;
}

export function pageInfo(
  page: {
    items: unknown[];
    has_more?: boolean;
    next_cursor?: string | null;
    total?: number | null;
  },
  cursor: string | null,
) {
  check(Array.isArray(page?.items));
  const nextCursor = page.next_cursor ?? null;
  check(page.has_more === (nextCursor !== null));
  check(
    nextCursor === null ||
      (typeof nextCursor === "string" && nextCursor !== "" && nextCursor !== cursor),
  );
  return { total: page.total == null ? null : count(page.total), nextCursor };
}

export function facts(group: string, fields: Record<string, unknown>): Fact[] {
  return Object.entries(fields).map(([label, value]) => ({ group, label, value: safe(value) }));
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

export function uuid(value: unknown): string {
  check(isId(value), "资源 ID 无效，请刷新后重试");
  return value;
}

export function safe(value: unknown): string {
  if (value == null || value === "") return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  check(typeof value === "string");
  const text = plain(value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""))
    .replace(/<\/?[a-z][^<>]*>/gi, " ")
    .replace(
      /(?:[a-z][\w+.-]{0,15}:\/\/|https?%3a|\/\/|\/[^\s?]*\?|\?[^\s=]*=)\S+/gi,
      "[链接已隐藏]",
    );
  const secret = text.search(
    /\bbearer\s+|ak_[\w-]{32}|\bak_|\beyJ[\w-]+\.|-----BEGIN .*?PRIVATE KEY|(?:token|secret|passw(?:or)?d|credential|signature|authorization|cookie|api[_ -]?key|access[_ -]?key|x-amz-[\w-]+)["']?\s*[:=]/i,
  );
  return secret < 0 ? text : `${text.slice(0, secret)}[已隐藏]`;
}

export function query(
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  let result = "";
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === "") continue;
    result += `${result ? "&" : "?"}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  }
  return result;
}
