import type { Identity } from "../runtime/session.ts";
import { check, collection, facts, safe, type Choice, type Route, type Row } from "./desk.ts";
import { governancePage, type Scope } from "./governance-access.ts";
import type { Column, Fact } from "./model.ts";
import type { Request } from "./projects.ts";

export const tiers = { builtin: "内置", official: "官方", third_party: "第三方" };
export const modes = { container: "容器", local_process: "本机进程" };
export const trainerStates = {
  registered: "已登记，待核验",
  qualified: "已核验，待启用",
  enabled: "已启用",
  disabled: "已停用",
  retired: "已退役",
};

export function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function named(labels: Record<string, string>, value: unknown) {
  check(typeof value === "string" && Object.hasOwn(labels, value));
  return labels[value];
}

const sensitive =
  /(?:token|secret|passw|credential|signature|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key|headers?|yoao_cap_|\bak_|\beyJ[\w-]+\.|(?:^|[_.-])(?:url|uri|endpoint|path|dsn|env|argv|command|entrypoint|logs?)(?:$|[_.-]))/i;

export function caption(value: unknown) {
  check(value == null || typeof value === "string");
  if (
    value &&
    (sensitive.test(value) ||
      /\\|\/\S|[{}=;`$|@]|(?:^|\s)(?:--?\w|(?:sh|bash|curl|python\d*|node|docker|sudo|wget|exec)\s)|\b[A-Za-z]+-[\w-]+:\s|-----BEGIN/i.test(
        value,
      ))
  )
    return "[已隐藏]";
  return safe(value);
}

export function code(value: unknown) {
  if (value == null) return "—";
  check(typeof value === "string");
  return /^[\w.+:-]{1,200}$/.test(value) && !sensitive.test(value) ? safe(value) : "[已隐藏]";
}

export function trainerId(value: unknown) {
  check(
    typeof value === "string" &&
      /^[a-z][a-z0-9._-]{1,127}$/.test(value) &&
      code(value) === value &&
      value !== "trials",
    "训练器标识无效",
  );
  return value;
}

export function strings(value: unknown, render: (v: string) => string = code) {
  if (value == null) return "—";
  check(Array.isArray(value) && value.every((v) => typeof v === "string"));
  return value.map(render).join("、") || "无";
}

export function stamp(value: unknown) {
  if (value == null) return "—";
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(value),
  );
  return value;
}

export function sha(value: unknown) {
  if (value == null) return "—";
  return typeof value === "string" && /^(?:sha256:)?[a-f0-9]{64}$/.test(value) ? value : "摘要无效";
}

export function number(value: unknown) {
  check(value == null || (typeof value === "number" && Number.isFinite(value)));
  return safe(value);
}

export function flag(value: unknown) {
  check(value == null || typeof value === "boolean");
  return safe(value);
}

export function optionKey(key: unknown): key is string {
  return typeof key === "string" && /^[a-zA-Z_][\w.-]{0,127}$/.test(key) && !sensitive.test(key);
}

export function scalar(value: unknown) {
  if (value == null) return value === null ? "未设置" : "—";
  if (typeof value === "number" || typeof value === "boolean") return safe(value);
  return typeof value === "string" ? code(value) : "[已隐藏]";
}

export function constraints(spec: Record<string, unknown>, depth = 0): string {
  check(depth < 8, "选项规则嵌套过深");
  const parts: string[] = [];
  if (spec.type != null) parts.push(code(spec.type));
  const rules = {
    minimum: "最小值",
    maximum: "最大值",
    minLength: "最短长度",
    maxLength: "最长长度",
    exclusiveMinimum: "大于",
    exclusiveMaximum: "小于",
    multipleOf: "倍数",
    minItems: "最少元素",
    maxItems: "最多元素",
  };
  for (const [key, title] of Object.entries(rules)) {
    if (spec[key] != null) parts.push(`${title} ${number(spec[key])}`);
  }
  if (spec.enum != null) {
    check(Array.isArray(spec.enum));
    parts.push(`可选 ${spec.enum.map(scalar).join("、")}`);
  }
  if (Array.isArray(spec.anyOf))
    parts.push(spec.anyOf.map((item) => constraints(object(item), depth + 1)).join(" 或 "));
  if (spec.items) parts.push(`元素：${constraints(object(spec.items), depth + 1)}`);
  return parts.join("；") || "—";
}

export function optionFacts(group: string, schema: unknown): Fact[] {
  if (schema == null) return [];
  const obj = object(schema);
  if (obj.properties == null) return [];
  const required = obj.required;
  check(
    required == null || (Array.isArray(required) && required.every((x) => typeof x === "string")),
  );
  const rows: Fact[] = [];
  for (const [key, value] of Object.entries(object(obj.properties))) {
    if (!optionKey(key)) continue;
    const spec = object(value);
    rows.push(
      ...facts(`${group} · ${key}`, {
        名称: caption(spec.title),
        说明: caption(spec.description),
        必填: required?.includes(key) ?? false,
        默认值: scalar(spec.default),
        允许范围: constraints(spec),
      }),
    );
  }
  return rows;
}

export type Entry = { row: Row; status: string; tier?: string; mode?: string; keywords?: string };
type Filter = { text?: string; status?: string; tier?: string; mode?: string; retired?: boolean };

export function inventory(
  title: string,
  scope: Scope,
  columns: Column[],
  load: (read: Request, actor: Identity) => Promise<Entry[]>,
  filter: Filter = {},
): Route {
  const next = (change: Filter) => inventory(title, scope, columns, load, { ...filter, ...change });
  const route = governancePage(title, scope, async (read, _, actor) => {
    const entries = await load(read, actor);
    check(
      new Set(entries.map((item) => item.row.id)).size === entries.length,
      "服务器返回了重复的插件标识",
    );
    const choices: Choice[] = [];
    const totals = new Map<string, number>();
    for (const entry of entries) totals.set(entry.status, (totals.get(entry.status) ?? 0) + 1);
    const retired = totals.get("已退役");
    if (retired)
      choices.push({
        label: filter.retired ? "隐藏已退役" : `包括已退役（${retired}）`,
        link: next({ retired: !filter.retired, status: undefined }),
      });
    for (const [key, label] of [
      ["status", "状态"],
      ["tier", "来源"],
      ["mode", "运行方式"],
    ] as const) {
      if (filter[key]) choices.push({ label: `全部${label}`, link: next({ [key]: undefined }) });
      const values = new Set(entries.map((item) => item[key]));
      for (const value of values) {
        if (value && value !== filter[key] && (filter.retired || value !== "已退役"))
          choices.push({ label: `${label} · ${value}`, link: next({ [key]: value }) });
      }
    }
    const needle = filter.text?.toLowerCase();
    const items: Row[] = [];
    for (const entry of entries) {
      if (
        (!filter.retired && entry.status === "已退役") ||
        (filter.status && entry.status !== filter.status) ||
        (filter.tier && entry.tier !== filter.tier) ||
        (filter.mode && entry.mode !== filter.mode)
      )
        continue;
      if (
        needle &&
        ![entry.keywords, ...entry.row.facts.map((f) => f.value)]
          .join(" ")
          .toLowerCase()
          .includes(needle)
      )
        continue;
      items.push(entry.row);
    }
    const active = [
      filter.status,
      filter.tier,
      filter.mode,
      filter.text,
      filter.retired ? "含已退役" : null,
    ].filter(Boolean);
    if (active.length)
      choices.unshift({ label: "清除筛选和搜索", link: inventory(title, scope, columns, load) });
    return collection(columns, items, {
      summary:
        active.join(" · ") ||
        (scope === "all"
          ? "平台返回的内置格式 · 项目可用性以项目格式为准"
          : "查看详情与配置 · 不探测或更改插件"),
      counts: [
        `匹配 ${items.length} / 返回 ${entries.length}`,
        ...Array.from(totals, ([status, n]) => `${status} ${n}`),
      ].join(" · "),
      empty: entries.length
        ? "没有符合条件的插件，可调整筛选或清空搜索"
        : "服务器未返回此类插件记录",
      choices,
    });
  });
  route.search = {
    label: "搜索名称、标识、协议或能力",
    value: filter.text ?? "",
    apply: (text) => next({ text: text.trim() ? caption(text.trim()) : "" }),
  };
  return route;
}
