import type { DataManagerFilterFieldOut as Field } from "@yoao/api-types";
import type { Choice, Menu, Prompt } from "./criteria.ts";
import type { Query, Schema } from "./model.ts";

const operators = {
  eq: "等于",
  ne: "不等于",
  in: "属于",
  gt: "大于",
  gte: "大于等于",
  lt: "小于",
  lte: "小于等于",
  exists: "已填写",
  missing: "缺失",
  contains: "包含",
  between: "区间",
  contains_any: "包含任一",
  contains_all: "包含全部",
};
const KEYWORD = "task.keyword";
const CLASS = "annotation.class_name";
type Operator = keyof typeof operators;
type Rule = { field: string; op: Operator; value?: unknown };
type Group = { op: "and" | "or"; rules: Filter[] };
type Filter = Rule | Group;
type Apply = (filter: Filter | null) => Query;
type Add = (rule: Rule) => Query;

function operator(value: unknown): value is Operator {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(operators, value);
}

function list(op: Operator): boolean {
  return op === "in" || op === "contains_any" || op === "contains_all" || op === "between";
}

export function keywordField(schema: Schema): Field | undefined {
  return schema.filter_fields.find(
    (field) =>
      field.key === KEYWORD && field.value_type === "text" && field.operators.includes("contains"),
  );
}

export function canMatchClass(schema: Schema): boolean {
  return schema.filter_fields.some(
    (field) =>
      field.key === CLASS &&
      field.operators.includes("eq") &&
      (field.value_type === "select" ||
        field.value_type === "text" ||
        field.value_type === "multiselect"),
  );
}

export function withClass(query: Query, value: string): Query {
  const filter = query.filter_json as Filter;
  const matches = (item: Filter) =>
    "field" in item && item.field === CLASS && item.op === "eq" && item.value === value;
  if (matches(filter) || (filter.op === "and" && filter.rules.some(matches))) return query;
  const rule: Rule = { field: CLASS, op: "eq", value };
  return {
    ...query,
    view: "按类别下钻",
    filter_json: Object.keys(filter).length ? { op: "and", rules: [filter, rule] } : rule,
  };
}

function timestamp(value: string): number {
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(
      value,
    );
  if (match) {
    const [, date, hour = "00", minute = "00", second = "00", fraction = "0", zone = "Z"] = match;
    const day = Date.parse(`${date}T00:00:00Z`);
    const time = Date.parse(`${date}T${hour}:${minute}:${second}.${fraction}${zone}`);
    if (
      Number.isFinite(day) &&
      new Date(day).toISOString().startsWith(date) &&
      Number.isFinite(time)
    )
      return time;
  }
  throw new Error("请输入有效日期或 ISO 时间，例如 2026-01-31T09:00:00Z。");
}

function scalar(field: Field, value: unknown): number | string | boolean {
  switch (field.value_type) {
    case "number":
      if (typeof value === "number" && Number.isFinite(value)) return value;
      throw new Error(`「${field.label}」需要有效数字。`);
    case "boolean":
      if (typeof value === "boolean") return value;
      throw new Error(`「${field.label}」需要选择是或否。`);
    case "datetime":
      if (typeof value === "string") return timestamp(value);
      throw new Error(`「${field.label}」需要日期或时间。`);
    default:
      if (typeof value !== "string") throw new Error(`「${field.label}」需要文本值。`);
      if (field.key === KEYWORD && !/^.{1,200}$/su.test(value.trim())) {
        throw new Error("搜索关键词长度应为 1 至 200 个字符。");
      }
      return value;
  }
}

function checkValue(field: Field, op: Operator, value: unknown): void {
  if (op === "exists" || op === "missing") return;
  if (value === null && field.value_type !== "boolean" && (op === "eq" || op === "ne")) return;
  if (!list(op)) {
    scalar(field, value);
    return;
  }
  if (!Array.isArray(value) || !value.length || field.value_type === "boolean") {
    throw new Error(`「${field.label}」需要有效的值列表。`);
  }
  if (op === "in" && value.length > 200) throw new Error("列表最多包含 200 个值。");
  if (op === "between") {
    if (value.length !== 2) throw new Error("区间需要两个值。");
    if (scalar(field, value[0]) > scalar(field, value[1]))
      throw new Error("区间起点不能大于终点。");
  } else {
    for (const item of value) scalar(field, item);
  }
}

export function readFilter(schema: Schema, input: unknown): Filter | null {
  let count = 0;
  function visit(node: unknown, depth: number): Filter | null {
    if (++count > 4096 || depth > 32) throw new Error("筛选条件超过 4096 个节点或 32 层。");
    if (!node || typeof node !== "object" || Array.isArray(node))
      throw new Error("筛选条件格式不正确。");
    if (depth === 1 && !Object.keys(node).length) return null;
    if ("rules" in node) {
      if (
        !("op" in node) ||
        (node.op !== "and" && node.op !== "or") ||
        !Array.isArray(node.rules) ||
        "field" in node
      ) {
        throw new Error("筛选分组格式不正确。");
      }
      let reduced: Filter[] | undefined;
      for (let i = 0; i < node.rules.length; i++) {
        const child = visit(node.rules[i], depth + 1);
        if (child !== node.rules[i]) reduced ??= node.rules.slice(0, i);
        if (child) reduced?.push(child);
      }
      const rules = reduced ?? node.rules;
      if (!rules.length || (node.op === "or" && rules.length !== node.rules.length)) return null;
      return reduced ? { op: node.op, rules: reduced } : (node as Group);
    }
    if (
      !("field" in node) ||
      typeof node.field !== "string" ||
      !("op" in node) ||
      !operator(node.op)
    ) {
      throw new Error("筛选字段或操作符无效。");
    }
    const field =
      node.field === KEYWORD
        ? keywordField(schema)
        : schema.filter_fields.find((item) => item.key === node.field);
    if (!field) throw new Error(`此范围不支持筛选字段：${node.field}。`);
    if (!field.operators.includes(node.op) || (node.field === KEYWORD && node.op !== "contains")) {
      throw new Error(`「${field.label}」不支持「${operators[node.op]}」。`);
    }
    checkValue(field, node.op, "value" in node ? node.value : undefined);
    return node as Rule;
  }
  return visit(input, 1);
}

export function splitKeyword(filter: Filter | null): Pick<Query, "search" | "filter_json"> {
  if (filter && !("rules" in filter) && filter.field === KEYWORD) {
    return { search: String(filter.value), filter_json: {} };
  }
  if (filter?.op === "and") {
    const keywords = filter.rules.filter((item) => "field" in item && item.field === KEYWORD);
    if (keywords.length === 1 && "value" in keywords[0]) {
      const rules = filter.rules.filter((item) => item !== keywords[0]);
      return {
        search: String(keywords[0].value),
        filter_json: rules.length > 1 ? { op: "and", rules } : (rules[0] ?? {}),
      };
    }
  }
  return { search: "", filter_json: filter ?? {} };
}

function describe(schema: Schema, filter: Filter): string {
  if ("rules" in filter) {
    const text = filter.rules
      .map((item) => describe(schema, item))
      .join(filter.op === "and" ? " 且 " : " 或 ");
    return filter.rules.length > 1 ? `（${text}）` : text;
  }
  const field = schema.filter_fields.find((item) => item.key === filter.field);
  const name = `${field?.label ?? filter.field} ${operators[filter.op]}`;
  if (filter.op === "exists" || filter.op === "missing") return name;
  const label = (value: unknown) => {
    if (value === null) return "空值";
    if (typeof value === "boolean") return value ? "是" : "否";
    return field?.options?.find((item) => item.value === value)?.label ?? String(value);
  };
  const values = Array.isArray(filter.value)
    ? filter.value.map(label).join(filter.op === "between" ? " 至 " : "、")
    : label(filter.value);
  return `${name} ${values}`;
}

export function describeFilter(schema: Schema, filter: Query["filter_json"]): string {
  return Object.keys(filter).length ? describe(schema, filter as Filter) : "";
}

function splitList(value: string): string[] {
  const values: string[] = [];
  let part = "";
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '"') {
      if (quoted && value[i + 1] === '"') {
        part += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (char === "," || char === "，")) {
      values.push(part.trim());
      part = "";
    } else part += char;
  }
  if (quoted) throw new Error("请补全列表中的双引号。");
  values.push(part.trim());
  if (values.some((item) => !item)) throw new Error("列表中不能有空值。");
  return values;
}

function draft(value: unknown): string {
  if (!Array.isArray(value)) return String(value ?? "");
  return value
    .map((item) => (/[,，"]/.test(item) ? `"${String(item).replace(/"/g, '""')}"` : String(item)))
    .join(", ");
}

function parseValue(field: Field, text: string): string | number {
  if (!text) throw new Error("请输入条件值。");
  if (field.value_type !== "number") return text;
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))
    throw new Error("请输入完整数字。");
  return Number(text);
}

function editValue(
  field: Field,
  op: Operator,
  initial: unknown,
  apply: Add,
): Menu | Prompt | Query {
  const title = `${field.label} · ${operators[op]}`;
  const commit = (value: unknown) => {
    checkValue(field, op, value);
    return apply({ field: field.key, op, value });
  };
  if (op === "exists" || op === "missing") return apply({ field: field.key, op });
  if (field.value_type === "boolean") {
    return {
      title,
      items: [
        { label: "是", select: () => commit(true) },
        { label: "否", select: () => commit(false) },
      ],
    };
  }
  const hint =
    field.value_type === "datetime"
      ? "日期或 ISO 时间，未指定时区按 UTC"
      : field.value_type === "number"
        ? "数字"
        : "文本";
  const prompt: Prompt = {
    title,
    initial: draft(initial),
    hint:
      op === "between"
        ? `起点, 终点 · ${hint}`
        : list(op)
          ? `${hint}，用逗号分隔，含逗号的值加双引号`
          : `请输入${hint}`,
    submit: (value) =>
      commit(
        list(op)
          ? splitList(value).map((item) => parseValue(field, item))
          : parseValue(field, value.trim()),
      ),
  };
  if (!field.options?.length || op === "between") return prompt;
  if (field.value_type !== "select" && field.value_type !== "multiselect") {
    if (op !== "eq" && op !== "ne") return prompt;
    return {
      title,
      items: field.options.map(({ label, value }) => ({
        label,
        hint: value,
        select: () => commit(parseValue(field, value)),
      })),
    };
  }
  const saved = Array.isArray(initial) ? initial : typeof initial === "string" ? [initial] : [];
  const missing = saved.filter((value) => !field.options?.some((item) => item.value === value));
  const options = missing.length
    ? [...missing.map((value) => ({ value, label: `${value}（已保存）` })), ...field.options]
    : field.options;
  if (!list(op)) {
    return {
      title,
      items: options.map(({ label, value }) => ({
        label,
        hint: value,
        select: () => commit(value),
      })),
    };
  }
  function choose(selected: string[]): Menu {
    const items: Choice[] = options.map(({ label, value }) => {
      const active = selected.includes(value);
      return {
        label: `${active ? "[x]" : "[ ]"} ${label}`,
        hint: value,
        select: () =>
          choose(active ? selected.filter((item) => item !== value) : [...selected, value]),
      };
    });
    if (selected.length)
      items.unshift({ label: `应用所选 ${selected.length} 项`, select: () => commit(selected) });
    return { title, items };
  }
  return choose(saved);
}

function operatorMenu(field: Field, apply: Add, rule?: Rule): Menu {
  const items: Choice[] = [];
  for (const op of field.operators) {
    if (!operator(op)) continue;
    items.push({
      label: operators[op],
      select: () => editValue(field, op, rule?.op === op ? rule.value : undefined, apply),
    });
  }
  if (!items.length) throw new Error(`「${field.label}」没有可用的筛选操作。`);
  if (field.value_type !== "boolean") {
    for (const op of ["eq", "ne"] as const) {
      if (field.operators.includes(op))
        items.push({
          label: `${operators[op]}空值`,
          select: () => apply({ field: field.key, op, value: null }),
        });
    }
  }
  return { title: field.label, items };
}

export function filterMenu(schema: Schema, query: Query): Menu {
  const fields = schema.filter_fields.filter((field) => field.key !== KEYWORD);
  function add(apply: Add): Menu {
    if (!fields.length) throw new Error("当前范围没有可添加的筛选字段。");
    return {
      title: "选择筛选字段",
      items: fields.map((field) => ({
        label: field.label,
        hint: `${field.group} · ${field.key}`,
        select: () => operatorMenu(field, apply),
      })),
    };
  }

  function edit(filter: Filter, apply: Apply): Menu {
    const items: Choice[] = [];
    for (const op of ["and", "or"] as const) {
      items.push({
        label: op === "and" ? "添加条件 · 且 (AND)" : "添加条件 · 或 (OR)",
        hint: "与当前条件组合",
        select: () =>
          add((rule) => {
            const rules =
              "rules" in filter && filter.op === op ? [...filter.rules, rule] : [filter, rule];
            return apply({ op, rules });
          }),
      });
    }
    if ("rules" in filter) {
      if (filter.rules.length > 1)
        items.push({
          label: filter.op === "and" ? "整组改为任一满足 (OR)" : "整组改为全部满足 (AND)",
          select: () => apply({ op: filter.op === "and" ? "or" : "and", rules: filter.rules }),
        });
      filter.rules.forEach((child, index) => {
        items.push({
          label: describe(schema, child),
          hint: "编辑或移除",
          select: () =>
            edit(child, (next) => {
              const rules = filter.rules.slice();
              if (next) rules[index] = next;
              else rules.splice(index, 1);
              return apply(rules.length ? { op: filter.op, rules } : null);
            }),
        });
      });
    } else {
      const field = schema.filter_fields.find((item) => item.key === filter.field)!;
      items.push({
        label: `修改 · ${field.label}`,
        select: () => operatorMenu(field, apply, filter),
      });
    }
    items.push({
      label: "rules" in filter ? "移除整组条件" : "移除此条件",
      select: () => apply(null),
    });
    return { title: describe(schema, filter), items };
  }

  const apply: Apply = (filter) => ({ ...query, filter_json: filter ?? {} });
  const filter = readFilter(schema, query.filter_json);
  return filter ? edit(filter, apply) : add(apply);
}
