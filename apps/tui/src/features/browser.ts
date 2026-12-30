import type { Identity } from "../runtime/session.ts";
import { defaultQuery, effectiveFilter, schemaFor } from "./criteria.ts";
import { canMatchClass, withClass } from "./editor.ts";
import {
  entities,
  entityDetail,
  trackMemberColumns,
  type EntityFacet,
  type EntityRow,
} from "./entities.ts";
import type { Access, Column, DataRow, Fact, Query, Schema, Scope } from "./model.ts";
import {
  matches,
  openProject,
  projects,
  tasks,
  type CursorPage,
  type MatchRow,
  type ProjectRow,
  type Request,
} from "./projects.ts";
import {
  canReadMembers,
  defaultMembers,
  eventColumns,
  memberColumns,
  memberDetail,
  memberEvents,
  members,
  previousMemberFacts,
  summaryReport,
  type MemberQuery,
} from "./reports.ts";
import type { CategoryDatum, ChartSpec, KpiCard, PageVisual } from "./visual.ts";

type Position = { history: (string | null)[]; cursor: string | null };
export type Page<T extends DataRow = DataRow> = Position &
  CursorPage<T> & {
    row: number;
    offset: number;
    title: string;
    columns: Column[];
    empty: string;
    visual?: PageVisual;
  };
type Projects = Page<ProjectRow & DataRow> & { kind: "projects"; search: string };
type Anchor = {
  query: Query;
  position: Position;
  selectedId?: string;
  total: number | null;
  offset: number;
  marked?: Set<string>;
};
type Context = {
  parent: Projects;
  project: ProjectRow;
  access: Access;
  taskSchema: Schema;
  anchors: Partial<Record<Scope, Anchor>>;
  schema: Schema;
  query: Query;
};
type Data = Context &
  (
    | (Page & { kind: "tasks"; marked: Set<string> })
    | (Page<EntityRow> & { kind: "entities"; facets: EntityFacet[]; fromStatistics?: Report })
  );
type Members = Page & { kind: "members"; parent: Data; filters: MemberQuery; totals: Fact[] };
type Member = Page & { kind: "member"; parent: Members; userId: string };
type Entity = Page & { kind: "entity"; parent: Data; members: DataRow[] };
type Report = Page & { kind: "overview" | "statistics"; parent: Data };
export type Screen =
  | Projects
  | Data
  | Members
  | Member
  | Entity
  | Report
  | (Page & { kind: "matches"; parent: Data; task: DataRow })
  | (Page & { kind: "trackMembers"; parent: Entity })
  | (Page & { kind: "events" | "comparison"; parent: Member })
  | (Page & { kind: "totals"; parent: Members });
export type Direction = "next" | "previous" | "refresh" | "first";
export type Area = Scope | "overview" | "members" | "statistics";
export const areaLabels: Record<Area, string> = {
  overview: "概览",
  tasks: "任务",
  objects: "对象",
  tracks: "轨迹",
  statistics: "统计",
  members: "成员",
};
export const destinations = [
  "overview",
  "tasks",
  "objects",
  "tracks",
  "statistics",
  "members",
] as const;

export function projectAreas(screen: Screen | null) {
  const data = dataOf(screen);
  if (!data) return [];
  const current =
    screen?.kind === "overview" || screen?.kind === "statistics"
      ? screen.kind
      : screen && ["members", "member", "totals", "comparison", "events"].includes(screen.kind)
        ? "members"
        : data.schema.entity_scope;
  return destinations.flatMap((area, i) =>
    available(data, area)
      ? [{ area, key: String(i + 1), label: areaLabels[area], active: area === current }]
      : [],
  );
}

export function dataOf(page: Screen | null): Data | null {
  while (page && page.kind !== "projects") {
    if (page.kind === "tasks" || page.kind === "entities") return page;
    page = page.parent;
  }
  return null;
}

export function back(current: Exclude<Screen, { kind: "projects" }>): Screen {
  if (current.kind === "entities" && current.fromStatistics) return current.fromStatistics;
  return current.parent;
}

function drillClass(page: Screen) {
  if (page.kind !== "statistics" || page.parent.kind !== "entities") return;
  const value = page.parent.facets[page.row]?.classValue;
  if (value !== undefined && canMatchClass(page.parent.schema)) return value;
}

export function canDrill(page: Screen): boolean {
  return drillClass(page) !== undefined;
}

export function available(data: Data, area: Area) {
  if (area === "members") return canReadMembers(data.access);
  return (
    area === "overview" ||
    area === "statistics" ||
    data.taskSchema.available_entity_scopes.includes(area)
  );
}

export function first(): Position {
  return { history: [], cursor: null };
}

export function position(page: Page, direction: Direction): Position {
  const { history, cursor } = page;
  if (direction === "first") return first();
  if (direction === "previous")
    return { history: history.slice(0, -1), cursor: history.at(-1) ?? null };
  if (direction === "next") return { history: [...history, cursor], cursor: page.nextCursor };
  return { history, cursor };
}

function restoreFocus(next: Page, previous: Pick<Page, "offset" | "total">, selectedId?: string) {
  next.offset = previous.offset;
  if (next.cursor !== null) next.total ??= previous.total;
  if (selectedId)
    next.row = Math.max(
      0,
      next.items.findIndex((item) => item.id === selectedId),
    );
}

export function page<T extends DataRow>(
  data: CursorPage<T>,
  pos: Position,
  title: string,
  columns: Column[],
  empty: string,
  previous?: Page,
): Page<T> {
  const next = { ...data, ...pos, title, columns, empty, row: 0, offset: 0 };
  if (previous) {
    const id = pos.cursor === previous.cursor ? previous.items[previous.row]?.id : undefined;
    restoreFocus(next, previous, id);
  }
  return next;
}

export function local(title: string, columns: Column[], items: DataRow[], empty: string) {
  return page(
    { items, total: items.length, nextCursor: null, hasMore: false },
    first(),
    title,
    columns,
    empty,
  );
}

export function report(title: string, facts: Fact[]) {
  return local(
    title,
    [
      ["group", "分组"],
      ["label", "指标 / 字段"],
      ["value", "结果"],
    ],
    facts.map((fact) => ({
      id: `${fact.group ?? ""}:${fact.label}`,
      values: { group: fact.group ?? "", label: fact.label, value: fact.value },
      facts: [fact],
    })),
    "暂无可见数据",
  );
}

const projectColumns: Column[] = [
  ["title", "项目名称"],
  ["status", "状态"],
  ["type", "类型"],
  ["total", "任务"],
  ["completed", "完成"],
  ["review", "待审"],
  ["working", "进行中"],
  ["ai", "AI 完成"],
];
const projectStates: Record<string, string> = {
  in_progress: "进行中",
  pending: "未开始",
  completed: "已完成",
  archived: "已归档",
};
export async function projectPage(
  read: Request,
  search = "",
  pos = first(),
  previous?: Projects,
): Promise<Projects> {
  const result = await projects(read, pos.cursor, search);
  const items = result.items.map((p) => ({
    ...p,
    values: {
      title: p.title,
      status: projectStates[p.status] ?? p.status,
      type: p.dataType,
      total: p.totalTasks,
      completed: p.completedTasks,
      review: p.reviewTasks,
      working: p.inProgressTasks,
      ai: p.aiCompletedTasks,
    },
    facts: [
      { label: "项目", value: p.title },
      { label: "项目 ID", value: p.id },
      { label: "类型", value: p.typeKey },
      {
        label: "项目进度",
        value: `完成 ${p.completedTasks}/${p.totalTasks} · 待审 ${p.reviewTasks}`,
      },
    ],
  }));
  return {
    kind: "projects",
    search,
    ...page(
      { ...result, items },
      pos,
      "项目",
      projectColumns,
      search ? "没有匹配的项目，按 / 更改搜索" : "当前身份没有可见项目",
      previous,
    ),
  };
}

async function dataPage(
  read: Request,
  context: Context & { marked?: Set<string>; fromStatistics?: Report },
  pos = first(),
  previous?: Data,
): Promise<Data> {
  const { parent, project, access, taskSchema, anchors, query, schema } = context;
  const base = { parent, project, access, taskSchema, anchors, query, schema };
  const labels = new Map(schema.columns.map((col) => [col.key, col.label]));
  const columns: Column[] = query.columns_json.map((key) => [key, labels.get(key) ?? key]);
  const scope = schema.entity_scope;
  const title = areaLabels[scope];
  const empty =
    query.search || Object.keys(query.filter_json).length
      ? `没有匹配的${title}，请调整筛选`
      : `当前项目没有可见${title}`;
  if (scope === "tasks") {
    const result = await tasks(read, project.id, schema, pos.cursor, query);
    return {
      ...base,
      kind: "tasks",
      marked: context.marked ?? new Set<string>(),
      ...page(result, pos, title, columns, empty, previous),
    };
  }
  const { facets, ...result } = await entities(
    read,
    project.id,
    scope,
    { ...query, filter_json: effectiveFilter(schema, query) },
    pos.cursor,
  );
  return {
    ...base,
    kind: "entities",
    facets,
    fromStatistics: context.fromStatistics,
    ...page(result, pos, title, columns, empty, previous),
  };
}

function matchRow(match: MatchRow): DataRow {
  const kinds = { annotation: "标注", prediction_shape: "AI 候选", tracker_job: "跟踪作业" };
  const values = {
    label: match.className ?? "—",
    kind: kinds[match.entityKind],
    shape: match.annotationType ?? match.toolUnitId ?? "—",
    frame: match.frameIndex ?? "—",
    source: match.source ?? "—",
  };
  return {
    id: `${match.entityKind}:${match.id}:${match.shapeIndex ?? ""}`,
    values,
    facts: [
      { label: "命中 ID", value: match.id },
      { label: "类别", value: values.label },
      { label: "轨迹", value: match.trackId ?? "—" },
      { label: "候选序号", value: String(match.shapeIndex ?? "—") },
      { label: "工具", value: match.toolUnitId ?? values.shape },
      ...Object.entries(match.attributes).map(([label, v]) => ({
        group: "属性",
        label,
        value: typeof v === "string" ? v : JSON.stringify(v),
      })),
    ],
  };
}

async function matchPage(
  read: Request,
  parent: Data,
  task: DataRow,
  pos = first(),
  previous?: Page,
): Promise<Screen> {
  const result = await matches(
    read,
    parent.project.id,
    task.id,
    parent.schema,
    pos.cursor,
    parent.query,
  );
  const columns: Column[] = [
    ["label", "类别"],
    ["kind", "类型"],
    ["shape", "工具"],
    ["frame", "帧"],
    ["source", "来源"],
  ];
  return {
    kind: "matches",
    parent,
    task,
    ...page(
      { ...result, items: result.items.map(matchRow) },
      pos,
      "任务详情 · 可见命中",
      columns,
      "此任务没有可见的匹配对象",
      previous,
    ),
  };
}

async function memberPage(
  read: Request,
  parent: Data,
  filters: MemberQuery,
  pos = first(),
  previous?: Page,
): Promise<Members> {
  const { facts, ...result } = await members(read, parent.access, filters, pos.cursor);
  const kpis: KpiCard[] = facts
    .filter((f) => f.group === "汇总")
    .slice(0, 4)
    .map((f, i) => ({
      label: f.label,
      value: f.value,
      tone: i === 0 ? "accent" : i === 1 ? "positive" : "default",
    }));
  const metricKey = filters.workType === "review" ? "review_decisions" : "submitted_tasks";
  const metricTitle = filters.workType === "review" ? "本页审核决策排行" : "本页提交任务排行";
  const rankItems: CategoryDatum[] = result.items
    .map((row) => {
      const raw = String(row.values[metricKey] ?? "");
      const m = raw.match(/^\d+(?:\.\d+)?/);
      return {
        label: String(row.values.name ?? row.id),
        value: m ? Number(m[0]) : 0,
        detail: raw,
      };
    })
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 6);
  const visual: PageVisual | undefined =
    kpis.length || rankItems.length
      ? {
          kpis,
          charts: rankItems.length
            ? [
                {
                  kind: "hbar",
                  title: metricTitle,
                  subtitle: "当前页成员对比 · 全局汇总见上方指标",
                  items: rankItems,
                },
              ]
            : [],
        }
      : undefined;
  return {
    kind: "members",
    parent,
    filters,
    totals: facts,
    ...page(result, pos, "成员绩效", memberColumns(filters), "此范围内没有可见成员", previous),
    visual,
  };
}

async function eventsPage(
  read: Request,
  parent: Member,
  pos = first(),
  previous?: Page,
): Promise<Screen> {
  const {
    userId,
    parent: {
      filters,
      parent: { access },
    },
  } = parent;
  const result = await memberEvents(read, access, filters, userId, pos.cursor);
  return {
    kind: "events",
    parent,
    ...page(result, pos, "绩效明细", eventColumns, "当前范围暂无绩效事件", previous),
  };
}

function entityVisual(scope: "objects" | "tracks", facets: EntityFacet[]): PageVisual | undefined {
  if (!facets.length) return;
  const unit = scope === "objects" ? "个" : "条";
  const kpis: KpiCard[] = [];
  for (const item of facets) {
    if (item.label === "全部匹配" || item.label === "涉及任务")
      kpis.push({
        label: item.label,
        value: item.value,
        tone: item.label === "全部匹配" ? "accent" : "default",
      });
  }
  const groupItems = (group: string): CategoryDatum[] =>
    facets
      .filter(
        (item) =>
          item.group === group && typeof item.countValue === "number" && item.countValue > 0,
      )
      .map((item) => ({ label: item.label, value: item.countValue! }));
  const charts: ChartSpec[] = [];
  const classes = groupItems("类别");
  if (classes.length)
    charts.push({
      kind: "hbar",
      title: "类别分布",
      subtitle: `共 ${classes.length} 类`,
      unit,
      items: classes.slice(0, 6),
    });
  const sources = groupItems("来源");
  if (sources.length) charts.push({ kind: "donut", title: "来源构成", unit, items: sources });
  const quality = groupItems("质量异常");
  if (quality.length)
    charts.push({
      kind: "hbar",
      title: "质量异常分布",
      unit,
      items: quality.slice(0, 6).map((item) => ({ ...item, tone: "warning" as const })),
    });
  else {
    const geom = groupItems("几何类型");
    if (geom.length)
      charts.push({ kind: "hbar", title: "几何类型分布", unit, items: geom.slice(0, 6) });
  }
  return kpis.length || charts.length ? { kpis, charts } : undefined;
}

export async function changeArea(read: Request, current: Screen, area: Area): Promise<Screen> {
  const data = dataOf(current);
  if (!data) throw new Error("请先选择项目");
  if (!available(data, area))
    throw new Error(
      area === "members" ? "当前身份无权查看成员绩效" : `此项目不支持${areaLabels[area]}`,
    );
  if (area === "overview") {
    const { project, taskSchema } = data;
    const { facts, visual } = await summaryReport(read, project.id, {});
    return {
      kind: "overview",
      parent: data,
      ...report("项目概览 · 全部可见任务", [
        { group: "项目", label: "名称", value: project.title },
        { group: "项目", label: "项目 ID", value: project.id },
        {
          group: "项目",
          label: "类型",
          value: `${project.typeKey} · ${project.dataType}${taskSchema.project_kind.scene_mode ? " · 场景" : ""}`,
        },
        { group: "项目", label: "状态", value: projectStates[project.status] ?? project.status },
        ...facts,
      ]),
      visual,
    };
  }
  if (area === "members") return memberPage(read, data, defaultMembers());
  if (area === "statistics") {
    if (data.kind === "entities") {
      return {
        kind: "statistics",
        parent: data,
        ...report(`${data.title}统计 · 当前筛选`, data.facets),
        visual: entityVisual(data.schema.entity_scope as "objects" | "tracks", data.facets),
      };
    }
    const { facts, visual } = await summaryReport(
      read,
      data.project.id,
      effectiveFilter(data.schema, data.query),
    );
    return {
      kind: "statistics",
      parent: data,
      ...report(`${data.title}统计 · 当前筛选`, facts),
      visual,
    };
  }
  if (data.schema.entity_scope === area) return data;
  const { parent, project, access, taskSchema } = data;
  const schema = area === "tasks" ? taskSchema : await schemaFor(read, project.id, area);
  const anchors = { ...data.anchors };
  const saved = anchors[area];
  delete anchors[area];
  anchors[data.schema.entity_scope] = {
    query: data.query,
    position: position(data, "refresh"),
    selectedId: data.items[data.row]?.id,
    total: data.total,
    offset: data.offset,
    marked: data.kind === "tasks" ? data.marked : undefined,
  };
  const next = await dataPage(
    read,
    {
      parent,
      project,
      access,
      taskSchema,
      anchors,
      schema,
      query: saved?.query ?? defaultQuery(schema),
      marked: saved?.marked,
    },
    saved?.position,
  );
  if (saved) restoreFocus(next, saved, saved.selectedId);
  return next;
}

export async function enter(read: Request, current: Screen, actor: Identity): Promise<Screen> {
  switch (current.kind) {
    case "projects": {
      const project = current.items[current.row];
      const { access, schema } = await openProject(read, project.id, actor);
      return dataPage(read, {
        parent: current,
        project,
        access,
        taskSchema: schema,
        anchors: {},
        schema,
        query: defaultQuery(schema),
      });
    }
    case "statistics": {
      const source = current.parent;
      const value = drillClass(current);
      if (source.kind !== "entities" || value === undefined) return current;
      return dataPage(read, {
        ...source,
        query: withClass(source.query, value),
        fromStatistics: source.fromStatistics ?? current,
      });
    }
    case "tasks":
      return matchPage(read, current, current.items[current.row]);
    case "entities": {
      const { facts, members } = await entityDetail(
        read,
        current.project.id,
        current.items[current.row],
      );
      return {
        kind: "entity",
        parent: current,
        members,
        ...report(`${current.title}详情 · 定位`, facts),
      };
    }
    case "entity":
      return {
        kind: "trackMembers",
        parent: current,
        ...local("轨迹成员", trackMemberColumns, current.members, "此轨迹没有可见成员"),
      };
    case "members": {
      const userId = current.items[current.row].id;
      const facts = await memberDetail(read, current.parent.access, current.filters, userId);
      return { kind: "member", parent: current, userId, ...report("成员绩效详情", facts) };
    }
    case "member":
      return eventsPage(read, current);
    default:
      return current;
  }
}

export async function performanceReport(read: Request, current: Members | Member): Promise<Screen> {
  if (current.kind === "members")
    return { kind: "totals", parent: current, ...report("项目绩效汇总", current.totals) };
  const {
    parent: {
      filters,
      parent: { access },
    },
    userId,
  } = current;
  return {
    kind: "comparison",
    parent: current,
    ...report("与上期比较", await previousMemberFacts(read, access, filters, userId)),
  };
}

export async function applyQuery(
  read: Request,
  current: Screen,
  query: Query | MemberQuery | string,
): Promise<Screen> {
  if (current.kind === "projects" && typeof query === "string") return projectPage(read, query);
  if (current.kind === "members") {
    if (typeof query === "string")
      return memberPage(read, current.parent, { ...current.filters, q: query });
    if ("workType" in query) return memberPage(read, current.parent, query);
  }
  if (current.kind === "tasks" || current.kind === "entities") {
    const next = typeof query === "string" ? { ...current.query, search: query } : query;
    if ("filter_json" in next) {
      const marked =
        current.kind === "tasks" &&
        next.filter_json === current.query.filter_json &&
        next.search === current.query.search
          ? current.marked
          : undefined;
      return dataPage(read, { ...current, query: next, marked });
    }
  }
  throw new Error("当前页面不支持这项查询");
}

export async function load(
  read: Request,
  current: Screen | null,
  direction: Direction,
  actor: Identity,
): Promise<Screen> {
  if (!current) return projectPage(read);
  const pos = position(current, direction);
  switch (current.kind) {
    case "projects":
      return projectPage(read, current.search, pos, current);
    case "tasks":
    case "entities":
      return dataPage(read, current, pos, current);
    case "matches":
      return matchPage(read, current.parent, current.task, pos, current);
    case "members":
      return memberPage(read, current.parent, current.filters, pos, current);
    case "events":
      return eventsPage(read, current.parent, pos, current);
    case "statistics": {
      const data = current.parent;
      const source =
        data.kind === "entities"
          ? await dataPage(read, data, position(data, "refresh"), data)
          : data;
      return changeArea(read, source, "statistics");
    }
    case "overview":
      return changeArea(read, current, "overview");
    case "totals": {
      const list = current.parent;
      return performanceReport(
        read,
        await memberPage(read, list.parent, list.filters, position(list, "refresh"), list),
      );
    }
    case "comparison":
      return performanceReport(read, current.parent);
    case "trackMembers":
      return enter(read, await enter(read, current.parent.parent, actor), actor);
    default:
      return enter(read, current.parent, actor);
  }
}
