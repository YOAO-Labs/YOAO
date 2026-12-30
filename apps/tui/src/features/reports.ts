import type {
  DataManagerSummaryRequest,
  DataManagerSummaryResponse,
  PerformanceCoverage,
  PerformanceEventsResponse,
  PerformanceEvidenceItem,
  PerformanceMember,
  PerformanceMemberMetrics,
  PerformanceMembersResponse,
  PerformanceMetric,
  PerformanceScope,
  PerformanceTotals,
} from "@yoao/api-types";
import type { Access, DataRow, Fact } from "./model.ts";
import type { CategoryDatum, ChartSpec, KpiCard, PageVisual } from "./visual.ts";
import type { CursorPage, Request } from "./projects.ts";
import {
  type MemberQuery,
  memberSortLabels,
  performancePath,
  previousInterval,
  readMember,
} from "./performance.ts";

export {
  canReadMembers,
  defaultMembers,
  type MemberQuery,
  memberSortLabels,
} from "./performance.ts";

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("服务器返回的统计数据格式不正确。");
}

function text(value: unknown): string {
  check(typeof value === "string");
  return value;
}

function count(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function label(labels: Record<string, string>, key: string): string {
  return Object.hasOwn(labels, key) ? labels[key] : key;
}

function fact(group: string, label: string, value: string): Fact {
  return { group, label, value };
}

const sources = {
  manual: "人工标注",
  prediction_based: "接受 AI 预标",
  ai_tracker: "AI 跨帧追踪",
  interpolated: "关键帧插值",
  imported: "外部导入",
  external_import: "外部导入",
};
const geometries = {
  bbox: "2D 矩形框",
  polygon: "多边形",
  polyline: "折线",
  keypoint: "关键点",
  rotated_bbox: "旋转框",
  brush: "画笔掩码",
  mask: "像素掩码",
  raster_mask: "栅格掩码",
  cuboid: "3D 立体框",
  box_3d: "3D 框",
  point_mask_3d: "点云掩码",
  classification: "分类标签",
};
const kindMetrics: Record<string, [string, string]> = {
  images_with_dimensions: ["已有尺寸", "张图片"],
  distinct_resolutions: ["分辨率种类", "种"],
  duration_ms: ["总时长", "毫秒"],
  frame_count: ["总帧数", "帧"],
  keyframes: ["关键帧", "帧"],
  outside_ranges: ["不可见区间", "段"],
  box_3d: ["3D 框", "个"],
  point_mask_3d: ["点云掩码", "个"],
  camera_links: ["相机路数合计", "路"],
  calibration_issues: ["标定异常", "处"],
  scenes: ["场景", "个"],
  interpolated_annotations: ["插值标注", "条标注"],
};

function distribution(
  facts: Fact[],
  group: string,
  counts: Record<string, number> | undefined,
  unit: string,
  labels?: Record<string, string>,
) {
  check(counts && typeof counts === "object" && !Array.isArray(counts));
  const start = facts.length;
  for (const [key, value] of Object.entries(counts)) {
    const name = labels ? label(labels, key) : key;
    facts.push(fact(group, name || "未命名", `${count(value)} ${unit}`));
  }
  if (facts.length === start) facts.push(fact(group, "分布", "当前范围无数据"));
}

function chartEntries(
  counts: Record<string, number> | undefined,
  labels?: Record<string, string>,
  tones?: Record<string, CategoryDatum["tone"]>,
): CategoryDatum[] {
  if (!counts) return [];
  return Object.entries(counts)
    .map(([key, value]) => ({
      label: (labels ? label(labels, key) : key) || "未命名",
      value: count(value),
      tone: tones?.[key],
    }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value);
}

export async function summaryReport(
  request: Request,
  projectId: string,
  filter: Record<string, unknown>,
): Promise<{ facts: Fact[]; visual: PageVisual }> {
  const body: DataManagerSummaryRequest = { filter_json: filter };
  const path = `/projects/${encodeURIComponent(projectId)}/data-manager/summary`;
  const data = (await request(path, body)) as DataManagerSummaryResponse;
  check(data?.scope && data.annotations && data.ai_review);
  const { scope, annotations, ai_review: ai, attributes, kind_metrics: kinds } = data;
  const visibleTotal = count(scope.visible_task_total);
  const matched = count(scope.matched_task_total);
  const facts = [
    fact("统计范围", "范围", "当前筛选命中的全部可见任务"),
    fact("统计范围", "可见任务", `${visibleTotal} 个任务`),
    fact("统计范围", "当前匹配", `${matched} 个任务`),
  ];
  if (!matched) {
    facts.push(fact("统计范围", "结果", "当前筛选范围无数据"));
    return {
      facts,
      visual: {
        kpis: [
          { label: "可见任务", value: String(visibleTotal) },
          { label: "当前匹配", value: "0", tone: "muted" },
        ],
      },
    };
  }
  check(typeof ai.confidence_threshold === "number" && Number.isFinite(ai.confidence_threshold));
  const totalAnn = count(annotations.total);
  const pendingPred = count(ai.prediction_shapes);
  const lowConf = count(ai.low_confidence_prediction_shapes);
  const unresolved = count(data.unresolved_feedback);
  facts.push(
    fact("有效标注", "标注对象", `${totalAnn} 条标注`),
    fact("有效标注", "单帧标注", `${count(annotations.single_frame)} 条标注`),
    fact("有效标注", "轨迹标注", `${count(annotations.tracked)} 条标注`),
    fact("有效标注", "逻辑轨迹", `${count(annotations.distinct_tracks)} 条轨迹`),
    fact("有效标注", "导入标注", `${count(annotations.imported)} 条标注`),
    fact("AI 待审与反馈", "待审预测", `${pendingPred} 个候选`),
    fact("AI 待审与反馈", "低置信预测", `${lowConf} 个候选`),
    fact("AI 待审与反馈", "低置信阈值", `低于 ${ai.confidence_threshold * 100}%`),
    fact("AI 待审与反馈", "待审追踪作业", `${count(ai.tracker_jobs)} 个作业`),
    fact("AI 待审与反馈", "未解决问题", `${unresolved} 个问题`),
  );
  const statusLabels = {
    pending: "待标注",
    in_progress: "标注中",
    review: "待审核",
    completed: "已完成",
    rejected: "已退回",
    uploading: "上传中",
  };
  const confidenceLabels = {
    lt_025: "<25%",
    "025_049": "25–49%",
    "050_074": "50–74%",
    gte_075: "≥75%",
  };
  distribution(facts, "任务状态", data.task_status, "个任务", statusLabels);
  distribution(facts, "标注来源", annotations.by_source, "条标注", sources);
  distribution(facts, "标注类别", annotations.by_class, "条标注");
  distribution(facts, "工具单元", annotations.by_tool_unit, "条标注");
  distribution(facts, "几何类型", annotations.by_type, "条标注", geometries);
  distribution(facts, "待审模型版本", ai.by_model_version, "个候选");
  distribution(facts, "待审置信度", ai.confidence_buckets, "个候选", {
    lt_025: "低于 25%",
    "025_049": "25% 至不足 50%",
    "050_074": "50% 至不足 75%",
    gte_075: "75% 及以上",
  });
  check(Array.isArray(attributes));
  if (!attributes.length) facts.push(fact("属性完整度", "属性", "项目未配置属性字段"));
  for (const attr of attributes) {
    check(attr);
    const group = `属性 · ${text(attr.label)} (${text(attr.tool_unit_id)}.${text(attr.key)})`;
    const eligible = count(attr.eligible);
    const present = count(attr.present);
    const ratio = eligible ? `${Math.round((present / eligible) * 100)}%` : "无适用标注";
    facts.push(
      fact(group, "已填 / 适用", `${present} / ${eligible} 条标注 · ${ratio}`),
      fact(group, "缺失", `${count(attr.missing)} 条标注`),
    );
    distribution(facts, group, attr.values, "条标注");
  }
  check(kinds && typeof kinds === "object" && !Array.isArray(kinds));
  if (!Object.keys(kinds).length) facts.push(fact("当前模态", "指标", "当前范围无数据"));
  for (const [key, value] of Object.entries(kinds)) {
    const [name, unit] = Object.hasOwn(kindMetrics, key)
      ? kindMetrics[key]
      : [key, "（单位未提供）"];
    check(value === null || Number.isFinite(value));
    facts.push(fact("当前模态", name, value === null ? "无数据" : `${value} ${unit}`));
  }
  const doneCount = count(data.task_status?.completed ?? 0);
  const donePct = matched ? Math.round((doneCount / matched) * 100) : undefined;
  const kpis: KpiCard[] = [
    {
      label: "匹配任务",
      value: `${matched} / ${visibleTotal}`,
      detail: donePct != null ? `完成 ${doneCount} (${donePct}%)` : undefined,
      progress: donePct,
      tone: "accent",
    },
    {
      label: "有效标注",
      value: String(totalAnn),
      detail: `单帧 ${count(annotations.single_frame)} · 轨迹 ${count(annotations.tracked)}`,
      tone: "positive",
    },
    {
      label: "待审 AI 预测",
      value: String(pendingPred),
      detail: lowConf > 0 ? `低置信 ${lowConf}` : "无低置信告警",
      tone: lowConf > 0 ? "warning" : "accent",
    },
    {
      label: "未解决问题",
      value: String(unresolved),
      tone: unresolved > 0 ? "danger" : "positive",
    },
  ];
  const charts: ChartSpec[] = [];
  const statusItems = chartEntries(data.task_status, statusLabels, {
    completed: "positive",
    review: "accent",
    in_progress: "accent",
    pending: "warning",
    rejected: "danger",
    uploading: "muted",
  });
  if (statusItems.length)
    charts.push({
      kind: "donut",
      title: "任务状态分布",
      subtitle: `${matched} 个匹配任务`,
      unit: "个",
      items: statusItems,
    });
  const classItems = chartEntries(annotations.by_class);
  if (classItems.length)
    charts.push({
      kind: "hbar",
      title: "标注类别分布",
      subtitle: `共 ${classItems.length} 类`,
      unit: "条",
      items: classItems.slice(0, 6),
    });
  const sourceItems = chartEntries(annotations.by_source, sources);
  if (sourceItems.length)
    charts.push({
      kind: "donut",
      title: "标注来源构成",
      subtitle: `${totalAnn} 条标注`,
      unit: "条",
      items: sourceItems,
    });
  const confOrder = ["lt_025", "025_049", "050_074", "gte_075"] as const;
  const buckets = ai.confidence_buckets ?? {};
  const confItems: CategoryDatum[] = confOrder
    .filter((k) => Object.hasOwn(buckets, k))
    .map((k) => ({
      label: confidenceLabels[k],
      value: count(buckets[k]),
      tone:
        k === "lt_025"
          ? "danger"
          : k === "025_049"
            ? "warning"
            : k === "050_074"
              ? "accent"
              : "positive",
    }));
  if (confItems.some((item) => item.value > 0))
    charts.push({
      kind: "bar",
      title: "待审预测置信度分布",
      subtitle: `${pendingPred} 个候选`,
      unit: "个",
      items: confItems,
    });
  return { facts, visual: { kpis, charts } };
}

export async function summaryFacts(
  request: Request,
  projectId: string,
  filter: Record<string, unknown>,
): Promise<Fact[]> {
  return (await summaryReport(request, projectId, filter)).facts;
}

const coverageLabels = { complete: "覆盖完整", partial: "覆盖不完整", unknown: "覆盖未知" };
const units = {
  tasks: " 个任务",
  objects: " 条标注",
  images: " 张图片",
  decisions: " 次",
  minutes: " 分钟",
  percent: "%",
};

function metricText(metric: PerformanceMetric): string {
  check(metric && Object.hasOwn(units, metric.unit));
  const { value, unit, numerator, denominator, coverage } = metric;
  check(value === null || Number.isFinite(value));
  let result = value === null ? "不可用" : `${value}${units[unit]}`;
  if (unit === "percent") {
    if (denominator === 0) result = "暂无数据";
    else if (value !== null) result = `${value.toFixed(1)}%`;
  }
  if (numerator != null && denominator != null)
    result += ` · ${count(numerator)} / ${count(denominator)}`;
  if (coverage != null && coverage !== "complete") {
    check(Object.hasOwn(coverageLabels, coverage));
    result += ` · ${coverageLabels[coverage]}`;
  }
  return result;
}

function scopeFacts(
  query: MemberQuery,
  scope: PerformanceScope,
  coverage: PerformanceCoverage,
): Fact[] {
  check(scope && coverage && Object.hasOwn(coverageLabels, coverage.state));
  const group = "统计范围";
  const status = { all: "全部账号", active: "仅活跃", inactive: "仅停用" }[query.accountStatus];
  const facts = [
    fact(group, "工作类型", query.workType === "annotation" ? "标注" : "审核"),
    fact(group, "起止（不含结束）", `${text(scope.from)} 至 ${text(scope.to)}`),
    fact(group, "统计时区", text(scope.timezone)),
    fact(group, "统计时间", text(scope.as_of)),
    fact(
      group,
      "成员范围",
      `${status} · ${query.includeHistorical ? "含历史贡献者" : "仅当前成员"}`,
    ),
  ];
  if (query.q.trim()) facts.push(fact(group, "成员搜索", query.q.trim()));
  facts.push(
    fact(group, "数据覆盖", `${coverageLabels[coverage.state]} · ${text(coverage.source)}`),
  );
  if (coverage.detail) facts.push(fact(group, "覆盖说明", text(coverage.detail)));
  return facts;
}

type MetricKey = keyof PerformanceMemberMetrics;
const metricLabels: Record<MetricKey, string> = {
  ...memberSortLabels,
  recorded_time_minutes: "标注记录时长",
  resubmissions: "重复提交",
  contributed_tasks: "贡献任务",
  approvals: "通过",
  rejections: "退回",
  reviewed_tasks: "已审核任务",
  recorded_review_minutes: "审核记录时长",
  review_backlog: "当前待审",
};
const annotationColumns = [
  "annotated_images",
  "retained_objects",
  "submitted_tasks",
  "approved_task_outcomes",
  "first_review_pass_rate",
  "recorded_time_minutes",
  "current_backlog",
] as const;
const reviewColumns = [
  "review_decisions",
  "approvals",
  "rejections",
  "recorded_review_minutes",
  "review_backlog",
] as const;

function visibleMetrics(query: MemberQuery) {
  return query.workType === "annotation" ? annotationColumns : reviewColumns;
}

export function memberColumns(query: MemberQuery): [string, string][] {
  const columns: [string, string][] = [["name", "成员"]];
  for (const key of visibleMetrics(query)) columns.push([key, metricLabels[key]]);
  columns.push(
    ["project_role", "项目职责"],
    ["account_status", "账号"],
    ["membership", "成员身份"],
    ["email", "邮箱"],
    ["user_id", "成员 ID"],
  );
  return columns;
}

const roles = {
  owner: "项目负责人",
  project_admin: "项目管理员",
  reviewer: "审核员",
  annotator: "标注员",
  viewer: "只读成员",
};

function memberRow(member: PerformanceMember, query: MemberQuery): DataRow {
  check(member?.user_id && member.metrics);
  check(member.account_status === "active" || member.account_status === "inactive");
  check(typeof member.is_owner === "boolean" && typeof member.is_current_member === "boolean");
  const id = text(member.user_id);
  const role = member.project_role ? label(roles, text(member.project_role)) : "未记录角色";
  const values: DataRow["values"] = {
    user_id: id,
    name: text(member.name),
    email: text(member.email),
    project_role: member.is_owner ? roles.owner : role,
    account_status: member.account_status === "active" ? "活跃" : "停用",
    membership: member.is_current_member ? "当前成员" : "历史贡献者",
  };
  const facts = [
    fact("成员", "姓名", member.name),
    fact("成员", "邮箱", member.email),
    fact("成员", "成员 ID", id),
    fact(
      "成员",
      "身份",
      `${values.project_role} · ${values.membership} · ${values.account_status}`,
    ),
    fact("成员", "加入时间", member.member_since === null ? "未记录" : text(member.member_since)),
  ];
  function addMetric(key: MetricKey) {
    const value = metricText(member.metrics[key]);
    values[key] = value;
    facts.push(fact("成员绩效", metricLabels[key], value));
  }
  for (const key of visibleMetrics(query)) addMetric(key);
  if (query.workType === "annotation") addMetric("resubmissions");
  else {
    addMetric("reviewed_tasks");
    addMetric("annotated_images");
    addMetric("retained_objects");
  }
  addMetric("contributed_tasks");
  return { id, values, facts };
}

function page<T>(
  data: Pick<PerformanceEventsResponse, "has_more" | "next_cursor" | "total"> & { items: T[] },
  project: (item: T) => DataRow,
): CursorPage<DataRow> {
  check(Array.isArray(data.items));
  const hasMore = data.has_more;
  const nextCursor = data.next_cursor ?? null;
  check(nextCursor === null || (typeof nextCursor === "string" && nextCursor.length > 0));
  check(hasMore === (nextCursor !== null));
  return {
    items: data.items.map(project),
    hasMore,
    nextCursor,
    total: data.total == null ? null : count(data.total),
  };
}

export async function members(
  request: Request,
  access: Access,
  query: MemberQuery,
  cursor: string | null,
): Promise<CursorPage<DataRow> & { facts: Fact[] }> {
  const path = performancePath(access, query, { kind: "list", cursor });
  const data = (await request(path)) as PerformanceMembersResponse;
  check(data?.project_totals);
  const facts = scopeFacts(query, data.scope, data.coverage);
  const result = page(data, (member) => memberRow(member, query));
  facts.push(
    fact("成员列表", "匹配人数", result.total === null ? "总数未知" : `${result.total} 人`),
    fact(
      "成员列表",
      "排序",
      `${memberSortLabels[query.sort]} · ${query.direction === "asc" ? "升序" : "降序"}`,
    ),
    fact("项目汇总", "口径", "项目整体统计，不按成员列表求和；待办为当前值。"),
  );
  for (const key of visibleMetrics(query)) {
    const totalKey: keyof PerformanceTotals =
      key === "recorded_review_minutes" ? "recorded_time_minutes" : key;
    facts.push(fact("项目汇总", metricLabels[key], metricText(data.project_totals[totalKey])));
  }
  return { ...result, facts };
}

export const eventColumns: [string, string][] = [
  ["at", "时间"],
  ["action", "活动"],
  ["task_display_id", "任务编号"],
  ["detail", "详情"],
  ["contributor_name", "成员"],
  ["task_id", "任务 ID"],
  ["id", "事件 ID"],
];
const actions = {
  "task.submit": "提交任务",
  "task.review_claim": "领取审核",
  "task.approve": "审核通过",
  "task.reject": "审核退回",
  "task.reopen": "重新打开",
  "task.skip": "跳过任务",
  "task.accept_rejection": "接受退回",
  "session.annotate": "标注会话",
  "session.review": "审核会话",
};

function eventValues(event: PerformanceEvidenceItem): Record<string, string> {
  check(event?.id && event.action && event.at);
  return {
    id: text(event.id),
    at: text(event.at),
    action: label(actions, text(event.action)),
    task_display_id: text(event.task_display_id ?? "—"),
    detail: text(event.detail ?? "—"),
    contributor_name: text(event.contributor_name ?? "—"),
    task_id: text(event.task_id ?? "—"),
  };
}

export async function memberEvents(
  request: Request,
  access: Access,
  query: MemberQuery,
  userId: string,
  cursor: string | null,
): Promise<CursorPage<DataRow>> {
  const path = performancePath(access, query, { kind: "events", userId, cursor });
  const data = (await request(path)) as PerformanceEventsResponse;
  check(data?.scope);
  return page(data, (event) => {
    const values = eventValues(event);
    const facts = eventColumns.map(([key, name]) => fact("活动依据", name, values[key]));
    return { id: event.id, values, facts };
  });
}

function breakdown<T extends { count: number; pct?: number | null }>(
  facts: Fact[],
  group: string,
  rows: T[],
  name: (row: T) => string | null | undefined,
  unit: string,
  labels?: Record<string, string>,
) {
  check(Array.isArray(rows));
  if (!rows.length) facts.push(fact(group, "分布", "当前范围无数据"));
  for (const row of rows) {
    check(row && (row.pct == null || Number.isFinite(row.pct)));
    const key = text(name(row) ?? "") || "未分类";
    const pct = row.pct == null ? "" : ` · ${row.pct}%`;
    facts.push(fact(group, labels ? label(labels, key) : key, `${count(row.count)} ${unit}${pct}`));
  }
}

export async function memberDetail(
  request: Request,
  access: Access,
  query: MemberQuery,
  userId: string,
): Promise<Fact[]> {
  const data = await readMember(request, access, query, userId);
  const facts = memberRow(data.member, query).facts;
  facts.push(...scopeFacts(query, data.scope, data.coverage));
  facts.push(
    fact(
      "统计范围",
      "保留标注",
      "区间内创建且仍有效的记录；视频轨迹计一条，场景跨帧实例分别计数。",
    ),
  );
  check(Array.isArray(data.trend));
  if (!data.trend.length) facts.push(fact("每日趋势", "趋势", "当前范围无数据"));
  const quantity = (n: number | null, unit: string) =>
    n === null ? "不可用" : `${count(n)} ${unit}`;
  for (const point of data.trend) {
    check(point);
    const trend =
      query.workType === "annotation"
        ? `提交 ${quantity(point.submitted_tasks, "个任务")} · 审核通过 ${quantity(point.approved_task_outcomes, "个任务")}`
        : `审核决策 ${quantity(point.review_decisions, "次")}`;
    facts.push(fact("每日趋势", text(point.date), trend));
  }
  breakdown(facts, "退回原因", data.reject_reasons, (r) => r.reason_type, "次", {
    missing: "漏标",
    extra: "多标",
    wrong_label: "类别错误",
    wrong_geometry: "位置或尺寸不准",
    unknown: "未分类",
  });
  breakdown(facts, "保留标注 · 类别", data.class_distribution, (r) => r.class_name, "条标注");
  breakdown(facts, "保留标注 · 来源", data.source_distribution, (r) => r.source, "条标注", sources);
  breakdown(
    facts,
    "保留标注 · 几何类型",
    data.geometry_distribution,
    (r) => r.annotation_type,
    "条标注",
    geometries,
  );
  check(Array.isArray(data.evidence));
  if (!data.evidence.length) facts.push(fact("活动依据", "记录", "当前范围无数据"));
  for (const event of data.evidence) {
    const values = eventValues(event);
    const detail = [
      values.action,
      event.task_display_id,
      event.task_id,
      event.detail,
      event.contributor_name,
      event.id,
    ]
      .filter(Boolean)
      .join(" · ");
    facts.push(fact("活动依据", event.at, detail));
  }
  if (data.evidence_has_more) facts.push(fact("活动依据", "更多", "请打开活动依据列表翻页查看。"));
  return facts;
}

export async function previousMemberFacts(
  request: Request,
  access: Access,
  query: MemberQuery,
  userId: string,
): Promise<Fact[]> {
  const current = await readMember(request, access, query, userId, true);
  const previous = await readMember(
    request,
    access,
    query,
    userId,
    true,
    previousInterval(current.scope),
  );
  const key = query.workType === "annotation" ? "submitted_tasks" : "review_decisions";
  const now = current.member.metrics[key];
  const then = previous.member.metrics[key];
  const group = `上期对比 · ${metricLabels[key]}`;
  const facts = [
    fact(group, "成员", text(current.member.name)),
    fact(group, "统计时区", text(current.scope.timezone)),
  ];
  for (const [name, data] of [
    ["本期", current],
    ["上期", previous],
  ] as const) {
    facts.push(
      fact(group, `${name}（不含结束）`, `${text(data.scope.from)} 至 ${text(data.scope.to)}`),
      fact(group, `${name}数值`, metricText(data.member.metrics[key])),
    );
  }
  let change = "数据不可用，无法比较";
  if (then.value === 0) change = "上期为零，无法比较";
  else if (then.value !== null && now.value !== null) {
    const delta = now.value - then.value;
    const sign = delta > 0 ? "+" : "";
    change = `${sign}${delta}${units[now.unit]} · ${sign}${((delta / then.value) * 100).toFixed(1)}%`;
  }
  facts.push(fact(group, "变化", change));
  return facts;
}
