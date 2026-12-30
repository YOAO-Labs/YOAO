import type {
  DataManagerFilterFieldOut,
  DataManagerOptionOut,
  ProjectTaskViewOut,
  TaskSortItem,
} from "@yoao/api-types";
import { describeFilter, filterMenu, keywordField, readFilter, splitKeyword } from "./editor.ts";
import type { Query, Schema, Scope } from "./model.ts";
import type { Request } from "./projects.ts";

export type Menu = { title: string; items: Choice[] };
export type Choice = { label: string; hint?: string; select: () => Menu | Query | Prompt };
export type Prompt = {
  title: string;
  initial: string;
  hint: string;
  submit: (value: string) => Query | Menu;
};

const defaults = {
  tasks: { name: "全部任务", field: "task.created_at", direction: "asc" },
  objects: { name: "全部对象", field: "annotation.updated_at", direction: "desc" },
  tracks: { name: "全部轨迹", field: "track.track_id", direction: "asc" },
} as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text);
}

function option(value: unknown): value is DataManagerOptionOut {
  return record(value) && text(value.value) && text(value.label);
}

function labeled(value: unknown): value is Record<string, unknown> & Schema["columns"][number] {
  return record(value) && text(value.key) && text(value.label) && text(value.group);
}

function field(value: unknown): value is DataManagerFilterFieldOut {
  return (
    labeled(value) &&
    text(value.value_type) &&
    ["text", "number", "boolean", "select", "multiselect", "datetime"].includes(value.value_type) &&
    strings(value.operators) &&
    (value.options === undefined || (Array.isArray(value.options) && value.options.every(option)))
  );
}

export async function schemaFor(
  request: Request,
  projectId: string,
  scope: Scope,
): Promise<Schema> {
  const response = await request(
    `/projects/${encodeURIComponent(projectId)}/data-manager/schema?entity_scope=${scope}`,
  );
  if (!record(response)) throw new Error("服务器返回的查询配置格式不正确。");
  const {
    project_kind: kind,
    available_entity_scopes: scopes,
    columns,
    default_columns: visible,
    filter_fields: fields,
    sort_fields: sorts,
    metrics = [],
    tool_units: units = [],
    builtin_views: views = [],
  } = response;
  if (
    response.entity_scope !== scope ||
    !Array.isArray(scopes) ||
    !scopes.includes(scope) ||
    !scopes.every((key) => key === "tasks" || key === "objects" || key === "tracks") ||
    !record(kind) ||
    !text(kind.data_type) ||
    !text(kind.type_key) ||
    typeof kind.scene_mode !== "boolean" ||
    !Array.isArray(columns) ||
    !columns.every(labeled) ||
    !strings(visible) ||
    !visible.length ||
    !visible.every((key) => columns.some((item) => item.key === key)) ||
    !Array.isArray(fields) ||
    !fields.every(field) ||
    !Array.isArray(sorts) ||
    !sorts.every(option) ||
    !Array.isArray(metrics) ||
    !metrics.every(labeled) ||
    !Array.isArray(units) ||
    !units.every(
      (unit) =>
        record(unit) && text(unit.id) && (unit.classes === undefined || strings(unit.classes)),
    ) ||
    !strings(views)
  )
    throw new Error("服务器返回的查询配置格式不正确或与当前范围不符。");
  return {
    entity_scope: scope,
    available_entity_scopes: scopes,
    project_kind: {
      data_type: kind.data_type,
      type_key: kind.type_key,
      scene_mode: kind.scene_mode,
    },
    columns,
    default_columns: visible,
    filter_fields: fields,
    sort_fields: sorts,
    metrics,
    tool_units: units,
    builtin_views: views,
  };
}

function firstSort(schema: Schema): TaskSortItem[] {
  const first = schema.sort_fields[0];
  return first ? [{ field: first.value, direction: "asc" }] : [];
}

const mediaColumns: Record<string, true> = {
  resolution: true,
  duration: true,
  frame_count: true,
  keyframe_count: true,
  camera_count: true,
  calibration_issue_count: true,
};

function builtinColumns(schema: Schema): string[] {
  const { entity_scope, default_columns: columns, project_kind: kind } = schema;
  if (entity_scope !== "tasks") return columns;
  if (kind.scene_mode) {
    const visible: string[] = [];
    const media: string[] = [];
    for (const key of columns) (mediaColumns[key] === true ? media : visible).push(key);
    visible.push(...media);
    return visible;
  }
  if (
    kind.data_type === "video" &&
    !columns.includes("keyframe_count") &&
    schema.columns.some((item) => item.key === "keyframe_count")
  ) {
    return [...columns, "keyframe_count"];
  }
  return columns;
}

export function defaultQuery(schema: Schema): Query {
  const { name, field, direction } = defaults[schema.entity_scope];
  return {
    view: name,
    search: "",
    filter_json: {},
    sort_json: schema.sort_fields.some((item) => item.value === field)
      ? [{ field, direction }]
      : firstSort(schema),
    columns_json: builtinColumns(schema),
  };
}

export function searchLabel(schema: Schema): string | null {
  return keywordField(schema)?.label ?? null;
}

function checkSort(schema: Schema, items: unknown, builtin = false): TaskSortItem[] {
  if (!Array.isArray(items)) throw new Error("排序配置格式不正确。");
  let obsolete = false;
  for (const item of items) {
    if (
      !record(item) ||
      !text(item.field) ||
      (item.direction !== "asc" && item.direction !== "desc")
    ) {
      throw new Error("排序字段或方向无效。");
    }
    if (!schema.sort_fields.some((field) => field.value === item.field)) {
      if (!builtin || !schema.sort_fields.length)
        throw new Error(`此范围不支持排序字段：${item.field}。`);
      obsolete = true;
    }
  }
  return obsolete ? firstSort(schema) : items;
}

export function effectiveFilter(schema: Schema, query: Query): Record<string, unknown> {
  checkSort(schema, query.sort_json);
  const value = query.search.trim();
  let filter = query.filter_json;
  if (value) {
    const field = keywordField(schema);
    if (!field) throw new Error("当前范围不支持按关键词搜索。");
    const keyword = { field: field.key, op: "contains", value };
    filter = Object.keys(filter).length ? { op: "and", rules: [keyword, filter] } : keyword;
  }
  return readFilter(schema, filter) ?? {};
}

function describeSort(schema: Schema, sort: TaskSortItem): string {
  const label = schema.sort_fields.find((item) => item.value === sort.field)?.label;
  return `${label ?? sort.field} ${sort.direction === "desc" ? "降序" : "升序"}`;
}

export function describeQuery(schema: Schema, query: Query): string {
  const order = query.sort_json.map((item) => describeSort(schema, item)).join("、");
  return [
    query.view,
    query.search.trim() && `搜索「${query.search.trim()}」`,
    describeFilter(schema, query.filter_json),
    order &&
      (schema.entity_scope !== "tasks" && query.sort_json.length > 1
        ? `${order}（仅首项生效）`
        : order),
  ]
    .filter(Boolean)
    .join(" · ");
}

function visibleColumns(schema: Schema, keys: string[]): string[] {
  const allowed = new Set(schema.columns.map((item) => item.key));
  const columns = new Set<string>();
  for (const key of keys) {
    const column =
      schema.entity_scope === "tasks" && key === "unresolved_feedback_count"
        ? "unresolved_issue_count"
        : key;
    if (allowed.has(column)) columns.add(column);
  }
  return columns.size ? [...columns] : schema.default_columns;
}

export function restoreView(schema: Schema, view: ProjectTaskViewOut): Query {
  if (view.invalid_fields?.length) {
    throw new Error(`视图包含失效字段：${view.invalid_fields.join("、")}。`);
  }
  if (!strings(view.columns_json)) throw new Error("视图列配置格式不正确。");
  const filter = readFilter(schema, view.filter_json);
  const sort = checkSort(schema, view.sort_json, view.builtin === true);
  return {
    view: sort === view.sort_json ? view.name : `${view.name}（原排序失效）`,
    ...splitKeyword(filter),
    sort_json: sort.length ? sort : firstSort(schema),
    columns_json: visibleColumns(schema, view.columns_json),
  };
}

async function viewsMenu(request: Request, projectId: string, schema: Schema): Promise<Menu> {
  const response = await request(
    `/projects/${encodeURIComponent(projectId)}/task-views?entity_scope=${schema.entity_scope}`,
  );
  if (!record(response) || !Array.isArray(response.items))
    throw new Error("服务器返回的视图列表格式不正确。");
  const items = response.items.map((item: unknown): Choice => {
    if (
      !record(item) ||
      item.project_id !== projectId ||
      item.entity_scope !== schema.entity_scope ||
      !text(item.name) ||
      (item.invalid_fields !== undefined && !strings(item.invalid_fields))
    ) {
      throw new Error("服务器返回的视图格式不正确或与当前项目、范围不符。");
    }
    const visibility = item.builtin
      ? "内置"
      : item.visibility === "project"
        ? "项目共享"
        : "仅自己";
    const count = item.result_count ?? item.task_count;
    const hint = item.invalid_fields?.length
      ? `失效字段：${item.invalid_fields.join("、")}`
      : typeof count === "number"
        ? `${visibility} · ${count} 条`
        : visibility;
    return {
      label: item.name,
      hint,
      select: () => restoreView(schema, item as ProjectTaskViewOut),
    };
  });
  if (!items.length) throw new Error("当前范围没有可用视图。");
  return { title: "切换视图", items };
}

function columnsMenu(schema: Schema, query: Query): Menu {
  const visible = query.columns_json;
  const items: Choice[] = schema.columns.map(({ key, label, group }) => {
    const selected = visible.includes(key);
    return {
      label: `${selected ? "[x]" : "[ ]"} ${label}`,
      hint: group,
      select: () => {
        if (selected && visible.length === 1) throw new Error("请至少保留一列。");
        const columns_json = selected ? visible.filter((item) => item !== key) : [...visible, key];
        return { ...query, columns_json };
      },
    };
  });
  items.push({
    label: "恢复默认列",
    select: () => ({ ...query, columns_json: schema.default_columns }),
  });
  return { title: `选择列 · 已选 ${visible.length} 列`, items };
}

function sortMenu(schema: Schema, query: Query): Menu {
  if (!schema.sort_fields.length) throw new Error("当前范围不支持排序。");
  const order = query.sort_json;
  return {
    title: "排序字段",
    items: schema.sort_fields.map(({ value: field, label }) => {
      const index = order.findIndex((item) => item.field === field);
      return {
        label,
        hint:
          index < 0
            ? field
            : `第 ${index + 1} 项 · ${order[index].direction === "desc" ? "降序" : "升序"} · ${field}`,
        select: () => {
          const items: Choice[] = [];
          for (const direction of ["asc", "desc"] as const) {
            const item = { field, direction };
            const name = direction === "asc" ? "升序" : "降序";
            items.push({
              label: order.length > 1 ? `仅按此字段${name}` : name,
              select: () => ({ ...query, sort_json: [item] }),
            });
          }
          if (schema.entity_scope === "tasks" && order.length && (index < 0 || order.length > 1)) {
            for (const direction of ["asc", "desc"] as const) {
              const item = { field, direction };
              items.push({
                label: `${index < 0 ? "追加" : `第 ${index + 1} 项改为`}${direction === "asc" ? "升序" : "降序"}`,
                select: () => ({
                  ...query,
                  sort_json:
                    index < 0
                      ? [...order, item]
                      : order.map((old, i) => (i === index ? item : old)),
                }),
              });
            }
          }
          if (index >= 0 && order.length > 1)
            items.push({
              label: "移除此排序项",
              select: () => ({ ...query, sort_json: order.filter((_, i) => i !== index) }),
            });
          return { title: label, items };
        },
      };
    }),
  };
}

export async function queryMenu(
  request: Request,
  projectId: string,
  schema: Schema,
  query: Query,
  action: "filter" | "sort" | "columns" | "views",
): Promise<Menu> {
  if (action === "views") return viewsMenu(request, projectId, schema);
  const draft = { ...query, view: "自定义" };
  switch (action) {
    case "filter":
      return filterMenu(schema, draft);
    case "sort":
      return sortMenu(schema, draft);
    case "columns":
      return columnsMenu(schema, draft);
  }
}
