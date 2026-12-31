import assert from "node:assert/strict";
import test from "node:test";
import { overview } from "../src/features/overview.ts";
import { analytics } from "../src/features/insights-analytics.ts";
import { performance } from "../src/features/personal.ts";
import { summaryReport } from "../src/features/reports.ts";
import { services } from "../src/features/health.ts";
import { shortcuts } from "../src/ui/actions.ts";
import {
  barBlocks,
  donutSlices,
  formatCompact,
  heatmapSummary,
  normalizeLineData,
  padEndCells,
  rowVisual,
  statusBadge,
  truncateCells,
  visualBudget,
} from "../src/ui/visuals.ts";

test("visualBudget adapts across narrow, medium, wide, and collapsed viewports while preserving table rows", () => {
  const sample = {
    kpis: [
      { label: "A", value: "1" },
      { label: "B", value: "2" },
      { label: "C", value: "3" },
      { label: "D", value: "4" },
    ],
    charts: [
      { kind: "donut", title: "状态", items: [{ label: "完成", value: 10 }] },
      { kind: "hbar", title: "类别", items: [{ label: "car", value: 10 }] },
    ],
  };
  const wide = visualBudget(140, 36, sample, false);
  assert.equal(wide.showKpis, true);
  assert.equal(wide.kpiMode, "cards");
  assert.equal(wide.kpiColumns, 4);
  assert.equal(wide.showCharts, true);
  assert.equal(wide.chartColumns, 2);
  assert.ok(36 - wide.reservedRows >= 13);

  const narrow = visualBudget(80, 24, sample, false);
  assert.equal(narrow.kpiMode, "strip");
  assert.equal(narrow.chartColumns, 1);
  assert.ok(24 - narrow.reservedRows >= 13);

  const collapsed = visualBudget(140, 36, sample, true);
  assert.equal(collapsed.showKpis, false);
  assert.equal(collapsed.showCharts, false);
  assert.equal(collapsed.reservedRows, 1);

  const empty = visualBudget(140, 36, undefined, false);
  assert.equal(empty.reservedRows, 0);
});

test("chart helpers normalize multi-series lines, cap donut slices, compute heatmap peaks, and respect CJK cell widths", () => {
  const line = normalizeLineData([
    {
      name: "我的产出",
      points: [
        { label: "W1", value: 10 },
        { label: "W2", value: 25 },
      ],
    },
    {
      name: "团队均线",
      points: [
        { label: "W1", value: 12 },
        { label: "W2", value: 18 },
        { label: "W3", value: 22 },
      ],
    },
  ]);
  assert.deepEqual(line.labels, ["W1", "W2", "W3"]);
  assert.equal(line.rows.length, 3);
  assert.equal(line.summaries[0].latest, 25);
  assert.equal(line.summaries[1].latest, 22);

  const donut = donutSlices(
    [
      { label: "a", value: 50 },
      { label: "b", value: 20 },
      { label: "c", value: 15 },
      { label: "d", value: 10 },
      { label: "e", value: 3 },
      { label: "f", value: 2 },
    ],
    4,
  );
  assert.equal(donut.total, 100);
  assert.equal(donut.slices.length, 5);
  assert.equal(donut.slices[4].label, "其他");
  assert.equal(donut.slices[4].value, 5);
  assert.equal(donut.slices[4].pct, 5);

  const heat = heatmapSummary([
    { x: "周一", y: "08–11", value: 4 },
    { x: "周二", y: "12–15", value: 19 },
  ]);
  assert.equal(heat.total, 23);
  assert.equal(heat.max, 19);
  assert.equal(heat.peak?.x, "周二");

  assert.equal(formatCompact(12500), "12.5k");
  assert.equal(formatCompact(2_400_000), "2.4M");
  assert.equal(truncateCells("城市场景检测数据集", 8), "城市场…");
  assert.equal(padEndCells("car", 6), "car   ");
  const bars = barBlocks(0.5, 10);
  assert.equal(bars.filled.length + bars.empty.length, 10);
});

test("rowVisual derives progress bars, breakdowns, status badges, and fact sparklines", () => {
  assert.deepEqual(statusBadge("已完成"), { label: "已完成", glyph: "●", tone: "positive" });
  assert.deepEqual(statusBadge("离线"), { label: "离线", glyph: "✕", tone: "danger" });

  const projectPage = {
    kind: "projects",
    row: 0,
    offset: 0,
    title: "项目",
    columns: [["title", "项目名称"]],
    empty: "",
    history: [],
    cursor: null,
    nextCursor: null,
    hasMore: false,
    total: 1,
    search: "",
    items: [
      {
        id: "p1",
        title: "示例项目",
        typeKey: "object_detection",
        dataType: "image",
        status: "in_progress",
        totalTasks: 100,
        completedTasks: 75,
        reviewTasks: 10,
        inProgressTasks: 5,
        aiCompletedTasks: 30,
        values: {
          title: "示例项目",
          status: "进行中",
          total: 100,
          completed: 75,
          review: 10,
          working: 5,
          ai: 30,
        },
        facts: [],
      },
    ],
  };
  const vis = rowVisual(projectPage);
  assert.equal(vis?.badge?.tone, "accent");
  assert.equal(vis?.progress?.value, 75);
  assert.ok((vis?.breakdown?.length ?? 0) >= 4);

  const sparkPage = {
    ...projectPage,
    kind: "desk",
    items: [
      {
        id: "m1",
        values: { label: "任务总量" },
        facts: [
          { group: "每周快照", label: "3 周前", value: "20" },
          { group: "每周快照", label: "2 周前", value: "35" },
          { group: "每周快照", label: "1 周前", value: "50" },
          { group: "每周快照", label: "当前", value: "65" },
        ],
      },
    ],
  };
  const spark = rowVisual(sparkPage);
  assert.equal(spark?.sparkline?.kind, "line");
  assert.equal(spark?.sparkline?.series[0].points.length, 4);
});

test("domain features emit accurate KPI cards and chart specs without fabricating data", async () => {
  const actor = {
    id: "22222222-2222-4222-8222-222222222222",
    name: "Admin",
    role: "super_admin",
    edition: "team",
  };
  const adminOverview = await overview().load(
    async (path) => {
      if (path === "/dashboard/admin") {
        return {
          total_projects: 10,
          total_tasks: 500,
          total_annotations: 2000,
          ml_backends_total: 4,
          ml_backends_connected: 3,
          pre_annotated_batches: 1,
          projects_in_progress: 5,
          projects_pending_review: 2,
          projects_completed: 2,
          projects_archived: 1,
          total_users: 12,
          active_users: 6,
          role_distribution: { super_admin: 1, employee: 11 },
          registration_by_day: [
            { date: "2026-12-28", invite_count: 2, open_count: 1 },
            { date: "2026-12-29", invite_count: 4, open_count: 0 },
          ],
        };
      }
      return { items: [], total: 0, has_more: false, next_cursor: null };
    },
    null,
    actor,
  );
  assert.equal(adminOverview.visual?.kpis?.length, 4);
  assert.equal(adminOverview.visual?.charts?.length, 2);
  assert.equal(adminOverview.visual?.charts?.[0].kind, "donut");
  assert.equal(adminOverview.visual?.charts?.[1].kind, "line");

  const perf = await performance("4w").load(
    async () => ({
      user_id: actor.id,
      name: "Admin",
      period: "4w",
      throughput: 200,
      first_pass_yield: 0.9,
      quality_score: 95,
      weekly_compare_pct: 5,
      p50_duration_ms: 12000,
      p95_duration_ms: 30000,
      trend_throughput: [40, 50, 55, 60],
      team_trend_throughput: [38, 42, 48, 52],
      trend_quality: [90, 92, 94, 95],
      class_distribution: [{ class_name: "car", count: 120, pct: 60 }],
      reject_reason_breakdown: [],
      duration_histogram: [{ upper_ms: 10000, count: 80 }],
    }),
    null,
    actor,
  );
  assert.equal(perf.visual?.kpis?.length, 4);
  assert.equal(perf.visual?.charts?.length, 2);
  assert.equal(perf.visual?.charts?.[0].kind, "line");
  assert.equal(perf.visual?.charts?.[1].kind, "hbar");

  const dash = await analytics().load(async () => ({}), null, actor);
  const heatRoute = dash.items.find((r) => r.values.name === "工时热力图")?.link;
  const heat = await heatRoute.load(
    async () => ({
      panel: "activity_heatmap",
      data: [
        { weekday: 1, hour: 9, count: 12 },
        { weekday: 3, hour: 15, count: 8 },
      ],
    }),
    null,
    actor,
  );
  assert.equal(heat.visual?.charts?.[0].kind, "heatmap");

  const summary = await summaryReport(
    async () => ({
      scope: { visible_task_total: 20, matched_task_total: 20 },
      annotations: {
        total: 100,
        single_frame: 100,
        tracked: 0,
        distinct_tracks: 0,
        imported: 0,
        by_source: { manual: 80, prediction_based: 20 },
        by_class: { car: 70, bus: 30 },
        by_tool_unit: { bbox: 100 },
        by_type: { bbox: 100 },
      },
      ai_review: {
        prediction_shapes: 15,
        low_confidence_prediction_shapes: 2,
        confidence_threshold: 0.5,
        tracker_jobs: 0,
        by_model_version: {},
        confidence_buckets: { lt_025: 2, "025_049": 3, "050_074": 4, gte_075: 6 },
      },
      task_status: { completed: 15, pending: 5 },
      unresolved_feedback: 1,
      attributes: [],
      kind_metrics: {},
    }),
    "11111111-1111-4111-8111-111111111111",
    {},
  );
  assert.equal(summary.visual.kpis?.length, 4);
  assert.equal(summary.visual.charts?.length, 4);

  const health = await services().load(
    async () => ({
      status: "ok",
      version: "1.0.0",
      components: [{ name: "db", label: "PostgreSQL", status: "ok", latency_ms: 4.2 }],
      celery: {
        active_count: 1,
        queues: [{ name: "default", length: 0, status: "ok" }],
        workers: [{ name: "w1", status: "ok", last_heartbeat_seconds_ago: 2, pool_max: 4 }],
      },
    }),
    null,
    actor,
  );
  assert.equal(health.visual?.kpis?.length, 4);
  assert.equal(health.visual?.charts?.[0].kind, "hbar");

  const help = shortcuts(
    {
      kind: "desk",
      title: "平台概览",
      row: 0,
      offset: 0,
      columns: [],
      items: [],
      empty: "",
      history: [],
      cursor: null,
      nextCursor: null,
      hasMore: false,
      total: 0,
      route: {
        title: "平台概览",
        load: async () => ({ columns: [], items: [], total: 0, nextCursor: null }),
      },
      visual: adminOverview.visual,
    },
    75,
    [],
    true,
    [],
  )
    .flat(2)
    .join("");
  assert.match(help, /展开或收起图表/);
  assert.match(help, /切换下一个图表/);
});
