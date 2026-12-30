import assert from "node:assert/strict";
import { test } from "node:test";
import { overview, performance } from "../src/features/overview.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const userId = "00000000-0000-4000-8000-000000000001";
const projectId = "00000000-0000-4000-8000-000000000002";
const taskId = "00000000-0000-4000-8000-000000000003";
const employee = { id: userId, name: "小周", role: "employee", edition: "team" };
const admin = { ...employee, role: "super_admin" };
const manager = { ...employee, role: "project_admin" };
const viewer = { ...employee, role: "viewer" };
const personal = { ...employee, edition: "personal" };
const stats = {
  total_data: 42,
  completed: 21,
  pending_review: 8,
  ai_rate: 17.5,
  ai_rate_series: [0, 12.5, 17.5],
  total_data_series: [12, 42],
};
const platform = {
  total_users: 3,
  active_users: 1,
  role_distribution: { employee: 2, super_admin: 1 },
  registration_by_day: [{ date: "2026-12-23", invite_count: 1, open_count: 0 }],
  total_projects: 12,
  projects_in_progress: 4,
  projects_completed: 5,
  projects_pending_review: 2,
  projects_archived: 1,
  total_tasks: 142,
  total_annotations: 200,
  pre_annotated_batches: 3,
  ml_backends_total: 7,
  ml_backends_connected: 4,
};
const project = {
  id: projectId,
  display_id: "P-123",
  name: "道路项目",
  type_label: "目标检测",
  status: "in_progress",
  my_project_role: "annotator",
  owner_id: taskId,
  owner_name: "项目负责人",
  member_count: 9,
  ai_enabled: true,
  ai_completed_tasks: 2,
  total_tasks: 12,
  completed_tasks: 6,
  review_tasks: 1,
  in_progress_tasks: 3,
  batch_summary: { total: 8, assigned: 2, in_review: 3 },
  created_at: "2026-11-10T01:00:00Z",
  updated_at: "2026-12-01T01:00:00Z",
  due_date: null,
};
const review = {
  project_id: projectId,
  project_name: "道路项目",
  task_id: taskId,
  task_display_id: "T-123",
  file_name: "样本.png",
};
const perf = {
  user_id: userId,
  name: "小周",
  period: "4w",
  throughput: 50,
  quality_score: 95,
  weekly_compare_pct: 12.5,
  trend_throughput: [1, 4, 10, 15],
  team_trend_throughput: [0, 5.5, 15, 20.5],
  trend_quality: [85, 95, 85, 95],
  p50_duration_ms: 0,
  p95_duration_ms: null,
  duration_histogram: [
    { upper_ms: 200, count: 2 },
    { upper_ms: 400, count: 0 },
  ],
  first_pass_yield: 0.823,
  reject_reason_breakdown: [{ reason_type: "wrong_geometry", count: 2, pct: 100 }],
  class_distribution: [{ class_name: "路牌", count: 40, pct: 80 }],
};

function row(page, label) {
  const found = page.items.find((item) => item.values.label === label);
  assert.ok(found, `Missing metric ${label}`);
  return found;
}
function option(page, label) {
  const found = page.choices.find((choice) => choice.label === label);
  assert.ok(found, `Missing choice ${label}`);
  return found.link;
}
function visible(page) {
  return page.items.flatMap((item) => item.facts.map((f) => `${f.label}: ${f.value}`)).join("\n");
}
function readStats(path) {
  assert.equal(path, "/projects/stats");
  return stats;
}
function readPlatform(path) {
  if (path === "/dashboard/admin") return platform;
  const { pathname, searchParams } = new URL(path, "https://test.invalid");
  assert.equal(pathname, "/admin/failed-predictions");
  assert.equal(searchParams.get("include_dismissed"), "false");
  assert.equal(searchParams.get("include_total"), "true");
  return { items: [], total: 7, next_cursor: "c", has_more: true };
}

test("overview keeps platform counters, visible project counters and the actor's own work distinct", async () => {
  const root = await overview().load(readPlatform, null, admin);
  assert.equal(row(root, "任务总量").values.value, 142);
  assert.equal(row(root, "失败预测待处理").values.value, 7);
  assert.equal(row(root, "模型服务离线").values.value, "3 / 7");
  assert.equal(row(root, "AI 预标注待接管").values.value, "3 批");
  assert.match(visible(root), /员工: 2 人 · 67%/);
  assert.match(visible(root), /2026-12-23: 邀请 1 · 开放 0/);
  const restricted = await overview().load(readStats, null, manager);
  assert.equal(row(restricted, "任务总量").values.value, 42);
  assert.equal(row(restricted, "AI 派生标注率").values.value, "17.5%");
  assert.match(visible(restricted), /1 周前: 12.5%/);
  assert.doesNotMatch(visible(restricted), /用户总数|模型服务离线/);
  const owner = await row(root, "我的标注工作").link.load(
    (path) => {
      assert.equal(path, "/dashboard/annotator");
      return {
        assigned_tasks: 3,
        today_completed: 0,
        weekly_completed: 10,
        total_completed: 13,
        personal_accuracy: 75.5,
        daily_counts: [0, 1, 2, 3, 4, 0, 0],
        rejected_rate: 0,
        weekly_compare_pct: -25,
        weekly_target: 20,
        hour_buckets: Array(24).fill(0),
        active_minutes_today: 0,
      };
    },
    null,
    admin,
  );
  assert.equal(row(owner, "原创比例").values.value, "75.5%");
  assert.equal(row(owner, "被退回率").values.value, "0%");
  assert.equal(row(owner, "本周目标").values.value, "20 · 进度 50%");
  assert.match(visible(owner), /23:00: 0 分钟/);
  assert.equal(row(owner, "标注周环比").values.value, "-25%");
});

test("离线风险直达模型市场，按注册状态匹配而非池状态或归属", async () => {
  const root = await overview().load(readPlatform, null, admin);
  const offline = row(root, "模型服务离线").link;
  const registry = [
    { id: userId, name: "道路检测", state: "connected" },
    { id: projectId, name: "道路检测", state: "error" },
    { id: taskId, name: "标线", state: "disconnected" },
    { id: "00000000-0000-4000-8000-000000000004", name: "道路分割", state: "unknown" },
  ];
  const read = (...args) => {
    assert.equal(args.length, 1);
    if (args[0] === "/admin/ml-integrations/all") return { items: registry };
    assert.equal(args[0], "/admin/ml-integrations/topology");
    return {
      generated_at: "2026-12-01T00:00:00Z",
      pools: [
        {
          id: taskId,
          name: "离线池",
          status: "offline",
          member_count: 2,
          routable_instances: 0,
          members: registry.slice(0, 2).map((item) => ({ registry_id: item.id, name: item.name })),
        },
      ],
    };
  };
  const page = await offline.load(read, null, admin);
  assert.deepEqual(
    page.items.map((item) => item.id),
    [projectId, taskId, registry[3].id],
  );
  assert.deepEqual(page.items[0].link, { kind: "instance", id: projectId });
  const found = await offline.search.apply("道路检测").load(read, null, admin);
  assert.deepEqual(
    found.items.map((item) => item.id),
    [projectId],
  );
  const all = await option(found, "全部注册实例").load(read, null, admin);
  assert.deepEqual(
    all.items.map((item) => item.id),
    [userId, projectId],
  );
});

test("待接管读取跨项目就绪批次，保留游标并按返回的项目重验明细权限", async () => {
  const root = await overview().load(readPlatform, null, admin);
  const queue = row(root, "AI 预标注待接管").link;
  const cursor = "下页+?%/";
  const read = (...args) => {
    assert.equal(args.length, 1);
    const { pathname, searchParams } = new URL(args[0], "https://test.invalid");
    assert.equal(pathname, "/admin/preannotate-queue");
    assert.equal(searchParams.has("project_id"), false);
    const more = !searchParams.has("cursor");
    if (!more) assert.equal(searchParams.get("cursor"), cursor);
    assert.equal(searchParams.get("include_total"), String(more));
    return {
      items: [
        {
          project_id: more ? projectId : userId,
          project_name: "公路",
          batch_id: more ? taskId : projectId,
          batch_name: "路牌",
          batch_status: "pre_annotated",
          total_tasks: 8,
          failed_count: 0,
          prediction_count: 2,
          can_retry: false,
        },
      ],
      total: more ? 2 : null,
      next_cursor: more ? cursor : null,
      has_more: more,
    };
  };
  const first = await queue.load(read, null, admin);
  assert.equal(first.total, 2);
  assert.equal(first.items[0].values.status, "AI 预标已就绪");
  const next = await queue.load(read, first.nextCursor, admin);
  const link = next.items[0].link;
  assert.equal(link.projectId, userId);
  const access = { projectId, isManager: true, capabilities: ["project.manage"] };
  await assert.rejects(link.load(read, null, admin, access), { status: 403 });
  const detail = await link.load(read, null, admin, { ...access, projectId: userId });
  assert.deepEqual(detail.items[0].link, { kind: "batch", projectId: userId, batchId: projectId });
});

test("missing prediction scope is not zero failures and cannot hide valid platform metrics", async () => {
  const page = await overview().load(
    async (path) => {
      if (path === "/dashboard/admin") return platform;
      throw new HttpFailure(403, "无权访问");
    },
    null,
    admin,
  );
  assert.match(row(page, "失败预测待处理").values.value, /无.*权限/);
  assert.equal(row(page, "项目总数").values.value, 12);
  await assert.rejects(
    overview().load(
      async (path) =>
        path === "/dashboard/admin" ? platform : Promise.reject(new HttpFailure(401, "请重新登录")),
      null,
      admin,
    ),
    /重新登录/,
  );
});

test("role and edition are enforced again on deep links before reading", async () => {
  const view = await overview().load(readStats, null, viewer);
  assert.doesNotMatch(visible(view), /我的标注|我的审核|我的绩效|业务活动/);
  const solo = await overview().load(readStats, null, personal);
  assert.doesNotMatch(visible(solo), /审核|绩效/);
  const soloAdmin = await overview().load(readPlatform, null, { ...admin, edition: "personal" });
  assert.doesNotMatch(visible(soloAdmin), /近期业务活动|我的审核工作|我的绩效|注册来源/);
  const global = await overview().load(readPlatform, null, admin);
  const staff = await overview().load(readStats, null, employee);
  const forbidden = () => assert.fail("unauthorized query");
  for (const [route, actor] of [
    [row(global, "预测成本").link, manager],
    [row(global, "模型服务离线").link, employee],
    [row(global, "AI 预标注待接管").link, viewer],
    [row(global, "近期业务活动").link, employee],
    [row(global, "失败预测待处理").link, viewer],
    [row(staff, "我的标注工作").link, viewer],
    [row(staff, "我的审核工作").link, personal],
    [row(staff, "我的审核工作").link, viewer],
    [performance(), viewer],
    [performance(), personal],
    [overview(), { ...employee, role: "annotator" }],
  ])
    await assert.rejects(route.load(forbidden, null, actor), /无权|只有超级管理员/);
});

test("projects preserve opaque cursors and server-side filters; hidden management facts stay hidden", async () => {
  const root = await overview().load(readPlatform, null, admin);
  const projects = row(root, "进行中").link;
  const first = await projects.load(
    () => ({ items: [project], total: 55, next_cursor: "x+/&?", has_more: true }),
    null,
    manager,
  );
  assert.equal(first.total, 55);
  assert.deepEqual(first.items[0].link, { kind: "project", projectId });
  assert.doesNotMatch(visible(first), /已分派|批次总数/);
  const filtered = option(first, "添加类型：视频").search.apply("  道路 & 雨 ");
  const next = await filtered.load(
    (...args) => {
      assert.equal(args.length, 1);
      const { pathname, searchParams: q } = new URL(args[0], "https://test.invalid");
      assert.equal(pathname, "/projects/query");
      assert.equal(q.get("status"), "in_progress");
      assert.equal(q.get("search"), "道路 & 雨");
      assert.equal(q.get("data_type"), "video");
      assert.equal(q.get("cursor"), "x+/&?");
      assert.equal(q.get("include_total"), "false");
      return { items: [project], total: null, next_cursor: null, has_more: false };
    },
    first.nextCursor,
    admin,
  );
  assert.equal(next.total, null);
  assert.match(visible(next), /批次总数: 8/);
  assert.match(visible(next), /6 \/ 12 · 50%/);
  await assert.rejects(
    projects.load(() => ({ items: [], has_more: true, next_cursor: null }), null, admin),
    /格式/,
  );
  const limited = await row(await overview().load(readStats, null, viewer), "项目列表").link.load(
    () => ({ items: [project], has_more: false }),
    null,
    viewer,
  );
  assert.doesNotMatch(visible(limited), /项目负责人|成员数|已分派/);
});

test("model costs distinguish ratios from percentages, keep null latency and switch ranges", async () => {
  const root = await overview().load(readPlatform, null, admin);
  const route = row(root, "预测成本").link;
  const read = (range) => (path) => {
    assert.equal(path, `/dashboard/admin/prediction-cost-stats?range=${range}`);
    return {
      range,
      total_predictions: 6,
      failed_predictions: 2,
      failure_rate: 0.25,
      total_cost: 0.0035,
      total_tokens: 0,
      avg_inference_time_ms: 0,
      p95_inference_time_ms: null,
      by_backend: [{ backend_name: null, predictions: 6, failures: 2, total_cost: 0.0035 }],
    };
  };
  const cost = await route.load(read("30d"), null, admin);
  const week = await option(cost, "近 7 天").load(read("7d"), null, admin);
  assert.equal(row(week, "失败率").values.value, "25%");
  assert.equal(row(week, "平均").values.value, "0 ms");
  assert.equal(row(week, "P95").values.value, "—");
  assert.match(visible(week), /已移除服务: 6 次 · 失败 2 · \$0.0035/);
});

test("employee checklist uses assigned projects, access, exact project match and real review outcomes", async () => {
  const root = await overview().load(readStats, null, employee);
  const mine = await row(root, "我的标注工作").link.load(
    () => ({
      assigned_tasks: 0,
      today_completed: 0,
      weekly_completed: 0,
      total_completed: 0,
      personal_accuracy: 100,
      daily_counts: [],
    }),
    null,
    employee,
  );
  const directory = await row(mine, "开工清单").link.load(
    (path) => {
      assert.match(path, /project_role=annotator/);
      return { items: [project], total: 1, has_more: false };
    },
    null,
    employee,
  );
  const route = directory.items[0].link;
  assert.equal(route.projectId, projectId);
  const access = { projectId, capabilities: ["project.read"] };
  await assert.rejects(
    route.load(() => assert.fail(), null, employee, { ...access, capabilities: [] }),
    /权限/,
  );
  await assert.rejects(
    route.load(() => ({ project_id: taskId }), null, employee, access),
    /不符/,
  );
  const checklist = await route.load(
    (path) => {
      assert.equal(path, `/dashboard/annotator/projects/${projectId}/onboarding`);
      return {
        project_id: projectId,
        assigned_task_count: 10,
        opened_task_count: 2,
        saved_annotation_count: 1,
        reviewed_task_count: 1,
        reviewed_task_id: taskId,
        reviewed_task_display_id: "T-1",
        reviewed_task_status: "rejected",
        reviewed_task_reason: "边界过宽 https://x.invalid?signature=secret",
      };
    },
    null,
    employee,
    access,
  );
  assert.deepEqual(row(checklist, "最近退回").link, { kind: "task", taskId, projectId });
  assert.match(visible(checklist), /边界过宽/);
  assert.doesNotMatch(visible(checklist), /signature|secret/);
});

test("review backlog total is not preview length; review history labels current state without inventing decisions", async () => {
  const root = await overview().load(readStats, null, employee);
  const read = (path) => {
    assert.equal(path, "/dashboard/reviewer");
    return {
      pending_review_count: 80,
      today_reviewed: 2,
      approval_rate: 75,
      approval_rate_24h: 0,
      total_reviewed: 17,
      reopen_after_approve_rate: 2.5,
      pending_tasks: [
        {
          ...review,
          is_rework: true,
          updated_at: null,
          total_annotations: 0,
          total_predictions: 2,
        },
      ],
    };
  };
  const work = await row(root, "我的审核工作").link.load(read, null, employee);
  assert.equal(row(work, "累计审核通过").values.value, 17);
  assert.equal(row(work, "历史通过率").values.value, "75%");
  assert.equal(row(work, "二次返修率").values.value, "2.5%");
  const preview = await row(work, "待审核任务").link.load(read, null, employee);
  assert.match(preview.summary, /80.*50/);
  assert.match(visible(preview), /返修重提/);
  assert.deepEqual(preview.items[0].link, { kind: "task", taskId, projectId });
  const recent = await row(work, "最近审核").link.load(
    (path) => {
      assert.equal(path, "/dashboard/me/recent-reviews?limit=20");
      return [{ ...review, status: "review", reviewed_at: "2026-01-04T13:51:00Z" }];
    },
    null,
    employee,
  );
  assert.match(visible(recent), /当前状态: 待审核/);
  assert.doesNotMatch(visible(recent), /通过|退回/);
  await assert.rejects(
    row(work, "最近审核").link.load(() => [{ ...review, task_id: "../" }], null, employee),
    /ID/,
  );
});

test("performance uses self-only periods, correct units and unclipped detail distributions", async () => {
  const read =
    (period) =>
    (...args) => {
      assert.deepEqual(args, [`/dashboard/me/performance?period=${period}`]);
      return { ...perf, period };
    };
  const first = await performance().load(read("4w"), null, admin);
  for (const [key, label] of [
    ["today", "今天"],
    ["7d", "近 7 天"],
    ["4w", "近 4 周"],
    ["1m", "近 1 个月"],
  ]) {
    const page = await option(first, label).load(read(key), null, employee);
    assert.match(page.summary, /UTC/);
    assert.equal(row(page, "首过率").values.value, "82.3%");
    assert.equal(row(page, "产出周环比").values.value, "+12.5%");
    assert.equal(row(page, "耗时 P50 / P95").values.value, "0 ms / —");
    assert.equal(row(page, "有效标注产出").values.value, 50);
    assert.equal(row(page, "产出与质量趋势").values.value, "平均质量分 90");
    const trend = await row(page, "产出与质量趋势").link.load(read(key), null, employee);
    assert.deepEqual(
      trend.items.map((p) => p.values.team),
      [0, 5.5, 15, 20.5],
    );
    assert.deepEqual(
      trend.items.map((p) => p.values.mine),
      [1, 4, 10, 15],
    );
    assert.match(trend.summary, /固定近 4 个自然周/);
  }
  const histogram = await row(first, "标注耗时分布").link.load(read("4w"), null, employee);
  assert.deepEqual(
    histogram.items.map((p) => p.values),
    [
      { upper: 200, count: 2 },
      { upper: 400, count: 0 },
    ],
  );
  const reasons = await row(first, "驳回原因").link.load(read("4w"), null, employee);
  assert.deepEqual(reasons.items[0].values, { title: "位置或尺寸不准", count: 2, share: "100%" });
  const classes = await row(first, "类别覆盖").link.load(read("4w"), null, employee);
  assert.match(classes.summary, /其他类别合计约 20%/);
  assert.deepEqual(classes.items[0].values, { title: "路牌", count: 40, share: "80%" });
});

test("missing samples, real zeros and malformed performance responses are distinct", async () => {
  const page = await performance().load(
    () => ({
      ...perf,
      throughput: 0,
      weekly_compare_pct: 0,
      first_pass_yield: null,
      duration_histogram: [],
      class_distribution: [],
      reject_reason_breakdown: [],
      trend_throughput: [],
      trend_quality: [],
      team_trend_throughput: [],
    }),
    null,
    employee,
  );
  assert.equal(row(page, "首过率").values.value, "—");
  assert.equal(row(page, "产出周环比").values.value, "0%");
  assert.equal(row(page, "产出与质量趋势").values.value, "暂无趋势样本");
  assert.doesNotMatch(visible(page), /其他类别合计/);
  for (const invalid of ["30d", "4w&user_id=other", "toString"]) {
    await assert.rejects(
      performance(invalid).load(() => assert.fail(), null, employee),
      /请选择/,
    );
  }
  for (const bad of [
    { user_id: taskId },
    { period: "7d" },
    { trend_throughput: [1, 2] },
    { trend_quality: [1, 2, "3", 4] },
    { weekly_compare_pct: Infinity },
    { quality_score: 101 },
    { first_pass_yield: 60 },
    { duration_histogram: [{ count: 1 }] },
    { class_distribution: [{ class_name: "行人", count: -1, pct: 10 }] },
    { reject_reason_breakdown: [null] },
  ]) {
    await assert.rejects(
      performance().load(() => ({ ...perf, ...bad }), null, employee),
      /格式|不符/,
    );
  }
  await assert.rejects(
    overview().load(() => ({ ...stats, total_data: -1 }), null, manager),
    /格式/,
  );
});
