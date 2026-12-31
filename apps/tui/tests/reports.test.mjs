import assert from "node:assert/strict";
import { test } from "node:test";
import { back, canDrill, changeArea, enter, projectPage } from "../src/features/browser.ts";
import {
  canReadMembers,
  defaultMembers,
  eventColumns,
  memberColumns,
  memberDetail,
  memberEvents,
  members,
  previousMemberFacts,
  summaryFacts,
} from "../src/features/reports.ts";

function value(facts, group, label) {
  const entry = facts.find((item) => item.group === group && item.label === label);
  assert.ok(entry, `${group} · ${label}`);
  return entry.value;
}

const projectId = "项目/夜景";
const access = {
  projectId,
  capabilities: ["performance.read"],
  isManager: true,
  isPersonal: false,
};
const userId = "成员/+甲";
const cursor = "页/+%=甲&?";
const projectPath = `/projects/${encodeURIComponent(projectId)}`;
const membersPath = `${projectPath}/performance/members`;
const memberPath = `${membersPath}/${encodeURIComponent(userId)}`;

const summary = {
  scope: { visible_task_total: 99, matched_task_total: 42 },
  task_status: { review: 12, completed: 30 },
  annotations: {
    total: 76,
    single_frame: 26,
    tracked: 50,
    distinct_tracks: 9,
    imported: 3,
    by_source: { manual: 73, imported: 3 },
    by_class: { 行人: 47, constructor: 29 },
    by_tool_unit: { 道路: 76 },
    by_type: { bbox: 76 },
  },
  ai_review: {
    prediction_shapes: 5,
    low_confidence_prediction_shapes: 1,
    tracker_jobs: 2,
    confidence_threshold: 0.5,
    by_model_version: { "模型+7": 5 },
    confidence_buckets: { lt_025: 1, gte_075: 4 },
  },
  unresolved_feedback: 3,
  attributes: [
    {
      label: "遮挡",
      key: "occluded",
      tool_unit_id: "道路",
      eligible: 40,
      present: 30,
      missing: 10,
      values: { false: 29, true: 1 },
    },
    {
      label: "遮挡",
      key: "occluded",
      tool_unit_id: "路口",
      eligible: 0,
      present: 0,
      missing: 0,
      values: {},
    },
  ],
  kind_metrics: { duration_ms: 32100, frame_count: null, keyframes: 900, outside_ranges: 0 },
};

test("summary uses the effective filter across all visible matches and keeps distinct units and tool attributes", async () => {
  const filter = { field: "task.keyword", op: "contains", value: "夜景 + 雨" };
  const facts = await summaryFacts(
    async (path, body) => {
      assert.equal(path, `${projectPath}/data-manager/summary`);
      assert.deepEqual(body, { filter_json: filter });
      return summary;
    },
    projectId,
    filter,
  );
  assert.equal(value(facts, "统计范围", "可见任务"), "99 个任务");
  assert.equal(value(facts, "统计范围", "当前匹配"), "42 个任务");
  assert.equal(value(facts, "任务状态", "待审核"), "12 个任务");
  assert.equal(value(facts, "有效标注", "轨迹标注"), "50 条标注");
  assert.equal(value(facts, "有效标注", "逻辑轨迹"), "9 条轨迹");
  assert.equal(value(facts, "标注类别", "constructor"), "29 条标注");
  assert.equal(value(facts, "几何类型", "2D 矩形框"), "76 条标注");
  assert.equal(value(facts, "AI 待审与反馈", "待审追踪作业"), "2 个作业");
  assert.equal(value(facts, "待审模型版本", "模型+7"), "5 个候选");
  assert.equal(value(facts, "待审置信度", "低于 25%"), "1 个候选");
  assert.equal(value(facts, "属性 · 遮挡 (道路.occluded)", "已填 / 适用"), "30 / 40 条标注 · 75%");
  assert.equal(value(facts, "属性 · 遮挡 (道路.occluded)", "false"), "29 条标注");
  assert.match(value(facts, "属性 · 遮挡 (路口.occluded)", "已填 / 适用"), /无适用/);
  assert.equal(value(facts, "当前模态", "总时长"), "32100 毫秒");
  assert.equal(value(facts, "当前模态", "总帧数"), "无数据");
  assert.equal(value(facts, "当前模态", "不可见区间"), "0 段");
});

test("empty filtered results retain the authorized denominator, not a fabricated zero or page size", async () => {
  const facts = await summaryFacts(
    async () => ({
      scope: { visible_task_total: 809, matched_task_total: 0 },
      annotations: {},
      ai_review: {},
    }),
    projectId,
    {},
  );
  assert.equal(value(facts, "统计范围", "可见任务"), "809 个任务");
  assert.match(value(facts, "统计范围", "结果"), /无数据/);
  await assert.rejects(
    summaryFacts(async () => ({ ...summary, task_status: { review: -1 } }), projectId, {}),
    /格式/,
  );
});

const query = {
  ...defaultMembers(),
  asOf: "2026-03-10T03:00:00.000Z",
  timezone: "America/New_York",
};
const scope = {
  from: "2026-03-03T05:00:00Z",
  to: query.asOf,
  timezone: query.timezone,
  as_of: "2026-03-10T03:01:00Z",
};
const coverage = { state: "partial", source: "audit_logs+tasks", detail: "部分历史记录不可用" };
const metrics = {
  submitted_tasks: { value: 4, unit: "tasks", coverage: "partial" },
  contributed_tasks: { value: 11, unit: "tasks" },
  resubmissions: { value: 3, unit: "tasks", numerator: 3, denominator: 7 },
  approved_task_outcomes: { value: 1, unit: "tasks" },
  first_review_pass_rate: { value: 25, unit: "percent", numerator: 1, denominator: 4 },
  annotated_images: { value: 10, unit: "images" },
  retained_objects: { value: 18, unit: "objects" },
  current_backlog: { value: 2, unit: "tasks" },
  recorded_time_minutes: { value: null, unit: "minutes", coverage: "unknown" },
  review_decisions: { value: 7, unit: "decisions" },
  approvals: { value: 5, unit: "decisions" },
  rejections: { value: 2, unit: "decisions" },
  reviewed_tasks: { value: 6, unit: "tasks" },
  recorded_review_minutes: { value: 7.5, unit: "minutes" },
  review_backlog: { value: 5, unit: "tasks" },
};
const member = {
  user_id: userId,
  name: "甲",
  email: "a@example.org",
  account_status: "inactive",
  project_role: null,
  member_since: null,
  is_owner: false,
  is_current_member: false,
  metrics,
};
const list = {
  scope,
  coverage,
  items: [member],
  project_totals: {
    ...metrics,
    recorded_time_minutes: { value: 156, unit: "minutes" },
    submitted_tasks: { value: 405, unit: "tasks" },
  },
  has_more: true,
  next_cursor: cursor,
  total: 71,
};
const event = {
  id: "audit-a",
  at: "2026-03-08T07:04:32Z",
  action: "task.reject",
  task_id: "task-3",
  task_display_id: "T-3",
  detail: "漏标车辆",
  contributor_name: "甲",
};
const detail = {
  scope,
  coverage,
  member,
  trend: [
    { date: "2026-03-08", submitted_tasks: 4, approved_task_outcomes: 1, review_decisions: 7 },
  ],
  reject_reasons: [{ reason_type: "missing", count: 1, pct: 50 }],
  class_distribution: [{ class_name: "车辆", count: 18, pct: 100 }],
  source_distribution: [{ source: "imported", count: 9, pct: 50 }],
  geometry_distribution: [{ annotation_type: "polygon", count: 18, pct: 100 }],
  evidence: [event],
  evidence_has_more: true,
  evidence_next_cursor: cursor,
};

test("member and summary pages retain task marks only within the open project", async () => {
  const actor = { id: userId, edition: "team" };
  const projects = [projectId, "another"].map((id) => ({
    id,
    name: id,
    type_key: "image_detection",
    data_type: "image",
    status: "in_progress",
    total_tasks: 1,
    completed_tasks: 0,
    review_tasks: 1,
    in_progress_tasks: 0,
    ai_completed_tasks: 0,
  }));
  const read = async (path) => {
    if (path.startsWith("/projects/query")) return { items: projects, has_more: false };
    const project_id = decodeURIComponent(path.split("/")[2]);
    if (path.endsWith("/access"))
      return {
        user_id: actor.id,
        project_id,
        is_manager: true,
        capabilities: ["project.read", "performance.read"],
      };
    if (path.includes("/schema?entity_scope="))
      return {
        entity_scope: path.split("=")[1],
        available_entity_scopes: ["tasks", "objects"],
        project_kind: { data_type: "image", type_key: "image_detection", scene_mode: false },
        columns: [{ key: "file_name", label: "文件名", group: "任务" }],
        default_columns: ["file_name"],
        sort_fields: [],
        filter_fields: [],
      };
    if (path.endsWith("/tasks/query"))
      return {
        has_more: false,
        items: [
          {
            project_id,
            id: "task-1",
            display_id: "T-1",
            file_name: "路口.jpg",
            status: "review",
            prediction_count: 0,
          },
        ],
      };
    if (path.endsWith("/objects/query"))
      return { items: [], total: 0, facets: { matched_total: 0, task_total: 0 } };
    if (path.endsWith("/summary")) return summary;
    assert.ok(path.startsWith(membersPath));
    return list;
  };
  const tasks = await enter(read, await projectPage(read), actor);
  tasks.marked.add("task-1");
  const stats = await changeArea(read, tasks, "statistics");
  stats.row = stats.items.findIndex((row) => row.values.label === "constructor");
  assert.equal(canDrill(stats), false);
  const roster = await changeArea(read, stats, "members");
  const objects = await changeArea(read, roster, "objects");
  const overview = await changeArea(read, objects, "overview");
  const resumed = await changeArea(read, await changeArea(read, overview, "members"), "tasks");
  assert.deepEqual([...resumed.marked], ["task-1"]);
  const root = back(resumed);
  root.row = 1;
  const other = await enter(read, root, actor);
  assert.equal(other.project.id, "another");
  assert.equal(other.marked.size, 0);
});

test("edition and project authorization apply equally to the list, direct detail, comparison and events", async () => {
  let reads = 0;
  const request = async () => {
    reads += 1;
  };
  for (const denied of [
    { ...access, isPersonal: true },
    { ...access, capabilities: ["project.read", "task.read"] },
    { ...access, isManager: false },
  ]) {
    assert.equal(canReadMembers(denied), false);
    await assert.rejects(members(request, denied, query, null), /权限/);
    await assert.rejects(memberDetail(request, denied, query, userId), /权限/);
    await assert.rejects(previousMemberFacts(request, denied, query, userId), /权限/);
    await assert.rejects(memberEvents(request, denied, query, userId, cursor), /权限/);
  }
  assert.equal(reads, 0);
});

test("a frozen week spans local calendar dates across DST; activity counts do not come from the roster", async () => {
  const first = await members(
    async (path, body) => {
      assert.equal(body, undefined);
      const url = new URL(path, "https://platform.example");
      assert.equal(url.pathname, membersPath);
      assert.equal(url.searchParams.get("from"), "2026-03-03");
      assert.equal(url.searchParams.get("to"), query.asOf);
      assert.equal(url.searchParams.get("timezone"), query.timezone);
      assert.equal(url.searchParams.get("sort"), "+name");
      assert.equal(url.searchParams.get("include_total"), "true");
      return list;
    },
    access,
    query,
    null,
  );
  assert.equal(first.total, 71);
  assert.equal(first.nextCursor, cursor);
  assert.equal(value(first.facts, "项目汇总", "提交任务"), "405 个任务");
  assert.match(value(first.facts, "统计范围", "数据覆盖"), /覆盖不完整/);
  const row = first.items[0];
  assert.equal(row.id, userId);
  assert.equal(row.values.submitted_tasks, "4 个任务 · 覆盖不完整");
  assert.equal(row.values.first_review_pass_rate, "25.0% · 1 / 4");
  assert.equal(row.values.recorded_time_minutes, "不可用 · 覆盖未知");
  assert.equal(row.values.membership, "历史贡献者");
  const last = await members(
    async (path) => {
      const params = new URL(path, "https://platform.example").searchParams;
      assert.equal(params.get("cursor"), cursor);
      assert.equal(params.get("include_total"), "false");
      assert.equal(params.get("to"), query.asOf);
      return { ...list, items: [], total: null, next_cursor: null, has_more: false };
    },
    access,
    query,
    first.nextCursor,
  );
  assert.equal(last.total, null);
  assert.equal(last.hasMore, false);
});

test("review queries preserve all roster filters on detail and evidence, keeping project and individual clocks distinct", async () => {
  const review = {
    ...query,
    preset: "custom",
    from: "2026-02-02",
    to: "2026-03-09",
    workType: "review",
    accountStatus: "inactive",
    includeHistorical: true,
    q: " 甲 + &乙 ",
    sort: "review_decisions",
    direction: "desc",
  };
  const request = async (path) => {
    const { pathname, searchParams: params } = new URL(path, "https://platform.example");
    assert.equal(params.get("work_type"), "review");
    assert.equal(params.get("include_historical"), "true");
    assert.equal(params.get("account_status"), "inactive");
    assert.equal(params.get("from"), "2026-02-02");
    assert.equal(params.get("to"), "2026-03-09");
    assert.equal(params.get("q"), "甲 + &乙");
    assert.equal(params.get("sort"), "-review_decisions");
    if (pathname === membersPath) return list;
    if (pathname === memberPath) {
      assert.equal(params.has("cursor"), false);
      return detail;
    }
    assert.equal(pathname, `${memberPath}/events`);
    assert.equal(params.get("cursor"), cursor);
    return { scope, items: [event], total: null, has_more: false, next_cursor: null };
  };
  const page = await members(request, access, review, null);
  assert.equal(value(page.facts, "项目汇总", "审核记录时长"), "156 分钟");
  assert.equal(page.items[0].values.recorded_review_minutes, "7.5 分钟");
  assert.ok(memberColumns(review).every(([key]) => key in page.items[0].values));
  assert.ok(!memberColumns(review).some(([key]) => key === "submitted_tasks"));
  const facts = await memberDetail(request, access, review, userId);
  assert.equal(value(facts, "每日趋势", "2026-03-08"), "审核决策 7 次");
  assert.equal(value(facts, "退回原因", "漏标"), "1 次 · 50%");
  assert.equal(value(facts, "保留标注 · 类别", "车辆"), "18 条标注 · 100%");
  assert.equal(value(facts, "保留标注 · 来源", "外部导入"), "9 条标注 · 50%");
  assert.equal(value(facts, "保留标注 · 几何类型", "多边形"), "18 条标注 · 100%");
  assert.match(value(facts, "活动依据", event.at), /T-3.*漏标车辆/);
  const events = await memberEvents(request, access, review, userId, cursor);
  assert.equal(events.items[0].id, "audit-a");
  assert.equal(events.items[0].values.task_id, "task-3");
  assert.equal(events.total, null);
  assert.ok(eventColumns.every(([key]) => key in events.items[0].values));
});

test("comparison subtracts the actual server interval, not seven UTC days, and never divides by zero", async () => {
  for (const previous of [5, 0]) {
    const starts = [];
    const facts = await previousMemberFacts(
      async (path) => {
        const params = new URL(path, "https://platform.example").searchParams;
        starts.push(params.get("from"));
        if (starts.length === 1) return detail;
        assert.equal(params.get("to"), "2026-03-03T05:00:00.000Z");
        return {
          ...detail,
          scope: { ...scope, from: params.get("from"), to: params.get("to") },
          member: {
            ...member,
            metrics: { ...metrics, submitted_tasks: { value: previous, unit: "tasks" } },
          },
        };
      },
      access,
      query,
      userId,
    );
    assert.deepEqual(starts, ["2026-03-03", "2026-02-24T07:00:00.000Z"]);
    assert.equal(
      value(facts, "上期对比 · 提交任务", "变化"),
      previous ? "-1 个任务 · -20.0%" : "上期为零，无法比较",
    );
  }
});

test("invalid local calendar ranges, mismatched identities and contradictory cursor metadata are not reported as empty", async () => {
  const noRead = async () => assert.fail("invalid range reached server");
  for (const [from, to] of [
    ["2026-02-29", "2026-03-01"],
    ["2025-10-01", "2026-03-01"],
    ["2026-03-01", "2026-03-10"],
    ["2026-02-01", "2026-02-01"],
  ]) {
    await assert.rejects(
      members(noRead, access, { ...query, preset: "custom", from, to }, null),
      /日期|90 天/,
    );
  }
  await assert.rejects(
    memberDetail(async () => detail, access, query, "他人"),
    /不符/,
  );
  await assert.rejects(
    memberEvents(
      async () => ({ scope, items: [], has_more: true, next_cursor: null }),
      access,
      query,
      userId,
      null,
    ),
    /格式/,
  );
  const forbidden = new Error("403");
  await assert.rejects(
    memberEvents(
      async () => {
        throw forbidden;
      },
      access,
      query,
      userId,
      null,
    ),
    (error) => error === forbidden,
  );
});
