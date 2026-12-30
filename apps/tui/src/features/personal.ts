import type {
  AnnotatorDashboardStats,
  MyPerformance,
  RecentReviewItem,
  ReviewerDashboardStats,
  ReviewTaskItem,
} from "@yoao/api-types";
import type { Identity } from "../runtime/session.ts";
import { check, collection, limit, query, safe, uuid } from "./desk.ts";
import type { Choice, Link, Route, Row } from "./desk.ts";
import type { Fact } from "./model.ts";
import type { CategoryDatum, ChartSpec, KpiCard, PageVisual } from "./visual.ts";

export function count(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

export function amount(value: unknown): number {
  check(typeof value === "number" && Number.isFinite(value) && value >= 0);
  return value;
}

export function text(value: unknown): string {
  check(typeof value === "string");
  return safe(value);
}

export function percent(value: unknown): string {
  check(amount(value) <= 100);
  return `${value}%`;
}

export function fraction(value: unknown): string {
  const ratio = amount(value);
  check(ratio <= 1);
  return `${Math.round(ratio * 10000) / 100}%`;
}

function change(value: unknown): string {
  if (value === null) return "—";
  check(typeof value === "number" && Number.isFinite(value));
  return `${value > 0 ? "+" : ""}${value}%`;
}

function elapsed(value: unknown): string {
  return value === null ? "—" : `${count(value)} ms`;
}

export function metric(
  group: string,
  label: string,
  value: string | number,
  link?: Link,
  facts: Fact[] = [],
): Row {
  return {
    id: `${group}:${label}`,
    values: { group, label, value },
    facts: [{ group, label, value: String(value) }, ...facts],
    link,
  };
}

export function report(items: Row[], summary: string, choices?: Choice[], visual?: PageVisual) {
  return collection(
    [
      ["label", "指标 / 入口"],
      ["value", "结果"],
      ["group", "范围"],
    ],
    items,
    { summary, choices, visual },
  );
}

const periods: Record<string, string> = {
  today: "今天",
  "7d": "近 7 天",
  "4w": "近 4 周",
  "1m": "近 1 个月",
};
const reasons: Record<string, string> = {
  missing: "漏标",
  extra: "多标",
  wrong_label: "类别错误",
  wrong_geometry: "位置或尺寸不准",
};
const weeks = ["前 3 周", "前 2 周", "上周", "本周"];

function requireStaff(actor: Identity, teamOnly = true) {
  check(
    ["employee", "project_admin", "super_admin"].includes(actor.role) &&
      (!teamOnly || actor.edition === "team"),
    "当前账号或版本无权查看此项个人工作。",
  );
}

function score(value: unknown) {
  const n = count(value);
  check(n <= 100);
  return n;
}

function trends(data: MyPerformance) {
  const { trend_throughput: mine, trend_quality: quality, team_trend_throughput: team } = data;
  check(Array.isArray(mine) && Array.isArray(quality) && Array.isArray(team));
  check(
    (mine.length === 0 || mine.length === weeks.length) &&
      mine.length === quality.length &&
      mine.length === team.length,
  );
  return mine.map((value, i) => {
    const week = weeks[i];
    const values = { week, mine: count(value), team: amount(team[i]), quality: score(quality[i]) };
    return {
      id: week,
      values,
      facts: [
        { group: week, label: "我的产出", value: String(values.mine) },
        { group: week, label: "团队均线", value: String(values.team) },
        { group: week, label: "质量分", value: `${values.quality}/100` },
      ],
    };
  });
}

function distribution(
  source: MyPerformance["class_distribution"],
  key: "class_name" | "reason_type",
  expanded: boolean,
) {
  check(Array.isArray(source));
  const label = key === "class_name" ? "类别" : "驳回原因";
  let total = 0;
  let pct = 0;
  const items: Row[] = [];
  const chartItems: CategoryDatum[] = [];
  for (const item of source) {
    const raw = text(item?.[key]);
    const n = count(item.count);
    const share = percent(item.pct);
    total += n;
    pct += Number(item.pct);
    const title = key === "reason_type" && Object.hasOwn(reasons, raw) ? reasons[raw] : raw;
    chartItems.push({ label: title, value: n, detail: share });
    if (!expanded) continue;
    items.push({
      id: String(items.length),
      values: { title, count: n, share },
      facts: [
        { label, value: title },
        { label: "次数", value: String(n) },
        { label: "占比", value: share },
      ],
    });
  }
  return { items, chartItems, total, other: Math.max(0, Math.round((100 - pct) * 10) / 10) };
}

type Section = "我的绩效" | "产出与质量趋势" | "标注耗时分布" | "驳回原因" | "类别覆盖";

export function performance(period = "4w"): Route {
  return performancePage(period, "我的绩效");
}

function performancePage(period: string, section: Section): Route {
  const range = Object.hasOwn(periods, period) ? periods[period] : undefined;
  return {
    title: section === "产出与质量趋势" || !range ? section : `${section} · ${range}`,
    async load(read, _, actor) {
      requireStaff(actor);
      check(range, "请选择今天、近 7 天、近 4 周或近 1 个月。");
      const data = (await read(`/dashboard/me/performance${query({ period })}`)) as MyPerformance;
      check(
        data?.user_id === actor.id && data.period === period,
        "绩效结果与当前账号或所选时段不符，请刷新后重试。",
      );
      const scope = `${text(data.name)} · UTC`;
      const trendRows = trends(data);
      const trendCharts: ChartSpec[] = trendRows.length
        ? [
            {
              kind: "line",
              title: "近 4 周产出对比",
              subtitle: "我的产出 vs 团队均线（UTC）",
              unit: "条",
              series: [
                {
                  name: "我的产出",
                  tone: "accent",
                  area: true,
                  points: trendRows.map((row) => ({ label: row.id, value: row.values.mine })),
                },
                {
                  name: "团队均线",
                  tone: "warning",
                  points: trendRows.map((row) => ({ label: row.id, value: row.values.team })),
                },
              ],
            },
            {
              kind: "line",
              title: "近 4 周质量分",
              subtitle: "满分 100（UTC）",
              unit: "分",
              series: [
                {
                  name: "质量分",
                  tone: "positive",
                  area: true,
                  points: trendRows.map((row) => ({ label: row.id, value: row.values.quality })),
                },
              ],
            },
          ]
        : [];
      if (section === "产出与质量趋势") {
        return collection(
          [
            ["week", "周次"],
            ["mine", "我的产出"],
            ["team", "团队均线"],
            ["quality", "质量分"],
          ],
          trendRows,
          {
            summary: "固定近 4 个自然周（UTC）· 团队均线按在用标注员账号计算",
            empty: "暂无趋势样本。",
            visual: trendCharts.length ? { charts: trendCharts } : undefined,
          },
        );
      }
      const choices = Object.entries(periods).map(([key, label]) => ({
        label,
        link: performancePage(key, section),
      }));
      const rejected = distribution(
        data.reject_reason_breakdown,
        "reason_type",
        section === "驳回原因",
      );
      const classes = distribution(data.class_distribution, "class_name", section === "类别覆盖");
      const classCount = data.class_distribution.length;
      const other = classCount && classes.other > 0 ? ` · 其他类别合计约 ${classes.other}%` : "";
      if (section === "驳回原因" || section === "类别覆盖") {
        const byClass = section === "类别覆盖";
        const dist = byClass ? classes : rejected;
        const charts: ChartSpec[] = dist.chartItems.length
          ? byClass
            ? [
                {
                  kind: "hbar",
                  title: "类别标注覆盖 Top 10",
                  subtitle: other ? other.slice(3) : scope,
                  unit: "条",
                  items: dist.chartItems,
                },
              ]
            : [
                {
                  kind: "donut",
                  title: "驳回原因占比",
                  subtitle: `已记录 ${rejected.total} 次`,
                  unit: "次",
                  items: dist.chartItems,
                },
                {
                  kind: "hbar",
                  title: "驳回原因次数",
                  unit: "次",
                  items: dist.chartItems,
                },
              ]
          : [];
        return collection(
          [
            ["title", byClass ? "类别" : "原因"],
            ["count", "次数"],
            ["share", "占比"],
          ],
          dist.items,
          {
            summary: byClass
              ? `${scope} · 按标注数取前 10 类${other}`
              : `${scope} · 已记录原因 ${rejected.total} 次`,
            empty: byClass ? "本期暂无类别数据。" : "本期暂无已记录的驳回原因。",
            choices,
            visual: charts.length ? { charts } : undefined,
          },
        );
      }
      check(Array.isArray(data.duration_histogram));
      let samples = 0;
      const durations: Row[] = [];
      const durationBars: CategoryDatum[] = [];
      for (const bucket of data.duration_histogram) {
        const upper = count(bucket?.upper_ms);
        const n = count(bucket.count);
        samples += n;
        durationBars.push({
          label: upper >= 1000 ? `${Math.round(upper / 100) / 10}s` : `${upper}ms`,
          value: n,
        });
        if (section === "标注耗时分布")
          durations.push({
            id: String(durations.length),
            values: { upper, count: n },
            facts: [
              { label: "分桶上限", value: `${upper} ms` },
              { label: "次数", value: String(n) },
            ],
          });
      }
      const p50 = elapsed(data.p50_duration_ms),
        p95 = elapsed(data.p95_duration_ms);
      if (section === "标注耗时分布") {
        return collection(
          [
            ["upper", "分桶上限 (ms)"],
            ["count", "次数"],
          ],
          durations,
          {
            summary: `${scope} · ${samples} 次 · P50 ${p50} · P95 ${p95}`,
            empty: "本期暂无耗时分桶样本。",
            choices,
            visual: durationBars.length
              ? {
                  kpis: [
                    { label: "耗时样本", value: `${samples} 次`, tone: "accent" },
                    { label: "P50 中位耗时", value: p50 },
                    { label: "P95 耗时", value: p95, tone: "warning" },
                  ],
                  charts: [
                    {
                      kind: "bar",
                      title: "标注耗时分桶分布",
                      subtitle: `P50 ${p50} · P95 ${p95}`,
                      unit: "次",
                      items: durationBars,
                    },
                  ],
                }
              : undefined,
          },
        );
      }
      const history = trendRows;
      const latest = history.at(-1)?.values;
      const avg = history.length
        ? Math.round(history.reduce((sum, p) => sum + p.values.quality, 0) / history.length)
        : null;
      const qualityNow = score(data.quality_score);
      const overviewCharts: ChartSpec[] = [];
      if (trendCharts[0]) overviewCharts.push(trendCharts[0]);
      if (classes.chartItems.length)
        overviewCharts.push({
          kind: "hbar",
          title: "类别覆盖",
          subtitle: `前 ${classCount} 类`,
          unit: "条",
          items: classes.chartItems.slice(0, 6),
        });
      else if (rejected.chartItems.length)
        overviewCharts.push({
          kind: "donut",
          title: "驳回原因",
          subtitle: `${rejected.total} 次`,
          unit: "次",
          items: rejected.chartItems,
        });
      const kpis: KpiCard[] = [
        {
          label: "有效标注产出",
          value: String(count(data.throughput)),
          detail: `周环比 ${change(data.weekly_compare_pct)}`,
          tone: "accent",
        },
        {
          label: "首过率",
          value: data.first_pass_yield === null ? "—" : fraction(data.first_pass_yield),
          progress:
            data.first_pass_yield === null
              ? undefined
              : Math.round(amount(data.first_pass_yield) * 100),
          tone: "positive",
        },
        {
          label: "本周质量分",
          value: `${qualityNow}/100`,
          progress: qualityNow,
          tone: qualityNow >= 85 ? "positive" : qualityNow >= 60 ? "warning" : "danger",
        },
        {
          label: "耗时 P50 / P95",
          value: p50,
          detail: `P95 ${p95}`,
        },
      ];
      return report(
        [
          metric("本期", "有效标注产出", count(data.throughput)),
          metric(
            "本期",
            "首过率",
            data.first_pass_yield === null ? "—" : fraction(data.first_pass_yield),
            undefined,
            [{ label: "口径", value: "提交的任务中未重开的比例" }],
          ),
          metric("本期", "驳回原因", `${rejected.total} 次`, performancePage(period, "驳回原因")),
          metric(
            "本期",
            "类别覆盖",
            `前 ${classCount} 类${other}`,
            performancePage(period, "类别覆盖"),
          ),
          metric("本期", "标注耗时分布", `${samples} 次`, performancePage(period, "标注耗时分布")),
          metric("本期", "耗时 P50 / P95", `${p50} / ${p95}`),
          metric("本周", "质量分", `${qualityNow}/100`, undefined, [
            { label: "口径", value: "按本周提交任务重开比例计分；无提交时服务端记 100 分" },
          ]),
          metric("本周", "产出周环比", change(data.weekly_compare_pct)),
          metric("本周", "我的产出 / 团队均线", latest ? `${latest.mine} / ${latest.team}` : "—"),
          metric(
            "近 4 个自然周",
            "产出与质量趋势",
            avg === null ? "暂无趋势样本" : `平均质量分 ${avg}`,
            performancePage(period, "产出与质量趋势"),
          ),
        ],
        `${scope} · 周趋势不随本期范围变化`,
        choices,
        { kpis, charts: overviewCharts },
      );
    },
  };
}

function series(label: string, points: number[], hours = false): Row {
  check(Array.isArray(points) && (!points.length || points.length === (hours ? 24 : 7)));
  const facts = points.map((point, i) => ({
    group: "UTC",
    label: hours ? `${String(i).padStart(2, "0")}:00` : i === 6 ? "今天" : `${6 - i} 天前`,
    value: `${count(point)}${hours ? " 分钟" : ""}`,
  }));
  return metric(
    "趋势",
    label,
    !facts.length ? "暂无样本" : hours ? "按小时查看" : points.join(" · "),
    undefined,
    facts,
  );
}

export function annotationWork(checklist: Route): Route {
  return {
    title: "我的标注工作",
    async load(read, _, actor) {
      requireStaff(actor, false);
      const data = (await read("/dashboard/annotator")) as AnnotatorDashboardStats;
      const pending = count(data?.assigned_tasks);
      const week = count(data.weekly_completed);
      const target = data.weekly_target === undefined ? undefined : count(data.weekly_target);
      const rows = [
        metric("任务", "待标任务", pending),
        metric("产出", "今日完成标注", count(data.today_completed)),
        metric("产出", "本周完成标注", week),
        metric(
          "产出",
          "本周目标",
          target
            ? `${target} · 进度 ${Math.min(100, Math.round((week / target) * 100))}%`
            : safe(target),
        ),
        metric("产出", "标注周环比", change(data.weekly_compare_pct ?? null)),
        metric("产出", "累计标注", count(data.total_completed)),
        metric("近 30 天", "分派至提交耗时中位数", elapsed(data.median_duration_ms ?? null)),
        metric("质量", "原创比例", percent(data.personal_accuracy)),
        metric(
          "投入",
          "今日活跃时长",
          data.active_minutes_today == null ? "—" : `${count(data.active_minutes_today)} 分钟`,
        ),
        metric(
          "投入",
          "连续活跃天数",
          data.streak_days == null ? "—" : `${count(data.streak_days)} 天`,
        ),
        series("近 7 天标注", data.daily_counts),
        series("今日活跃时段", data.hour_buckets ?? [], true),
      ];
      if (actor.edition === "team") {
        rows.unshift(
          metric(
            "任务",
            "退回待重做",
            data.rejected_tasks_count === undefined ? "—" : count(data.rejected_tasks_count),
          ),
        );
        rows.push(
          metric(
            "质量",
            "被退回率",
            data.rejected_rate == null ? "—" : percent(data.rejected_rate),
          ),
          metric(
            "质量",
            "平均重开次数",
            data.reopened_avg == null ? "—" : amount(data.reopened_avg),
          ),
        );
      }
      if (actor.role === "employee")
        rows.unshift(metric("项目", "开工清单", "选择标注项目", checklist));
      const weekProgress = target ? Math.min(100, Math.round((week / target) * 100)) : undefined;
      const charts: ChartSpec[] = [];
      if (data.daily_counts.length)
        charts.push({
          kind: "line",
          title: "近 7 天标注趋势",
          subtitle: "UTC 按日有效标注",
          unit: "条",
          series: [
            {
              name: "完成标注",
              tone: "accent",
              area: true,
              points: data.daily_counts.map((v, i) => ({
                label: i === 6 ? "今天" : `-${6 - i}d`,
                value: count(v),
              })),
            },
          ],
        });
      if ((data.hour_buckets ?? []).some((v) => v > 0)) {
        const buckets = data.hour_buckets ?? [];
        const grouped: CategoryDatum[] = [];
        for (let h = 0; h < 24; h += 3) {
          const sum = count(buckets[h]) + count(buckets[h + 1]) + count(buckets[h + 2]);
          grouped.push({ label: `${String(h).padStart(2, "0")}h`, value: sum });
        }
        charts.push({
          kind: "bar",
          title: "今日活跃时段",
          subtitle: "每 3 小时汇总（UTC 分钟）",
          unit: "分",
          items: grouped,
        });
      }
      const kpis: KpiCard[] = [
        {
          label: "待标任务",
          value: String(pending),
          detail:
            actor.edition === "team" && data.rejected_tasks_count !== undefined
              ? `退回 ${count(data.rejected_tasks_count)}`
              : undefined,
          tone: pending > 0 ? "warning" : "positive",
        },
        {
          label: "今日完成",
          value: String(count(data.today_completed)),
          detail: `累计 ${count(data.total_completed)}`,
          tone: "accent",
        },
        {
          label: "本周进度",
          value: target ? `${week} / ${target}` : String(week),
          detail: `周环比 ${change(data.weekly_compare_pct ?? null)}`,
          progress: weekProgress,
          tone: weekProgress != null && weekProgress >= 100 ? "positive" : "accent",
        },
        {
          label: "原创比例",
          value: percent(data.personal_accuracy),
          progress: Math.round(amount(data.personal_accuracy)),
          tone: "positive",
        },
      ];
      return report(rows, "仅本人 · 时间按 UTC 统计 · 产出按有效标注数计算", undefined, {
        kpis,
        charts,
      });
    },
  };
}

const statuses: Record<string, string> = {
  completed: "已完成",
  rejected: "待重做",
  review: "待审核",
  pending: "待标注",
  in_progress: "标注中",
  uploading: "上传中",
};

function taskRow(task: RecentReviewItem | ReviewTaskItem, recent: boolean): Row {
  const id = uuid(task?.task_id),
    projectId = uuid(task.project_id);
  const display = text(task.task_display_id),
    name = text(task.project_name),
    file = text(task.file_name);
  const facts: Fact[] = [
    { label: "任务编号", value: display },
    { label: "文件名", value: file },
    { label: "项目", value: name },
    { label: "任务 ID", value: id },
    { label: "项目 ID", value: projectId },
  ];
  let status: string;
  let at: string;
  if (recent) {
    check("reviewed_at" in task);
    const raw = text(task.status);
    status = Object.hasOwn(statuses, raw) ? statuses[raw] : raw;
    at = task.reviewed_at === null ? "—" : text(task.reviewed_at);
  } else {
    check(
      "updated_at" in task && (task.is_rework === undefined || typeof task.is_rework === "boolean"),
    );
    status = task.is_rework ? "返修重提" : "待审核";
    at = task.updated_at === null ? "—" : text(task.updated_at);
    facts.push(
      { label: "标注", value: String(count(task.total_annotations)) },
      { label: "预测", value: String(count(task.total_predictions)) },
    );
  }
  facts.push(
    { label: "当前状态", value: status },
    { label: recent ? "审核时间" : "更新时间", value: at },
  );
  return {
    id,
    values: { display_id: display, status, file_name: file, name, updated_at: at },
    facts,
    link: { kind: "task", taskId: id, projectId },
  };
}

function recentReviews(): Route {
  return {
    title: "我的最近审核",
    async load(read, _, actor) {
      requireStaff(actor);
      const data = (await read(
        `/dashboard/me/recent-reviews${query({ limit })}`,
      )) as RecentReviewItem[];
      check(Array.isArray(data));
      return collection(
        [
          ["display_id", "任务"],
          ["status", "当前状态"],
          ["file_name", "文件名"],
          ["name", "项目"],
          ["updated_at", "审核时间"],
        ],
        data.map((task) => taskRow(task, true)),
        {
          summary: `最近 ${limit} 条 · 按审核时间倒序 · 状态为任务当前状态`,
          empty: "暂无审核记录。",
        },
      );
    },
  };
}

export function reviewWork(
  section: "我的审核工作" | "待审核任务" | "审核中批次" = "我的审核工作",
): Route {
  return {
    title: section,
    async load(read, _, actor) {
      requireStaff(actor);
      const data = (await read("/dashboard/reviewer")) as ReviewerDashboardStats;
      const pending = count(data?.pending_review_count);
      const batches = data.reviewing_batches ?? [];
      check(Array.isArray(data.pending_tasks) && Array.isArray(batches));
      if (section === "待审核任务") {
        return collection(
          [
            ["display_id", "任务"],
            ["status", "状态"],
            ["file_name", "文件名"],
            ["name", "项目"],
            ["updated_at", "更新时间"],
          ],
          data.pending_tasks.map((task) => taskRow(task, false)),
          {
            summary: `共 ${pending} 个待审 · 仅列最近更新的 50 个任务`,
            empty: "暂无待审核任务预览。",
          },
        );
      }
      if (section === "审核中批次") {
        return collection(
          [
            ["title", "批次"],
            ["name", "项目"],
            ["pending", "待审"],
            ["done", "已完成"],
            ["total", "任务总量"],
          ],
          batches.map((batch) => {
            const id = uuid(batch?.batch_id),
              projectId = uuid(batch.project_id);
            const values = {
              title: text(batch.batch_name),
              name: text(batch.project_name),
              pending: count(batch.review_tasks),
              done: count(batch.completed_tasks),
              total: count(batch.total_tasks),
            };
            return {
              id,
              values,
              link: { kind: "batch", projectId, batchId: id },
              facts: [
                { label: "批次", value: values.title },
                { label: "批次编号", value: text(batch.batch_display_id) },
                { label: "批次 ID", value: id },
                { label: "项目", value: values.name },
                { label: "项目 ID", value: projectId },
                {
                  label: "标注员",
                  value: batch.annotator == null ? "—" : text(batch.annotator.name),
                },
                { label: "任务总量", value: String(values.total) },
                { label: "待审核", value: String(values.pending) },
                { label: "已完成", value: String(values.done) },
              ],
            };
          }),
          { summary: "概览预览 · 完整列表请查看审核队列", empty: "暂无审核中批次预览。" },
        );
      }
      const dailyReviews = data.daily_review_counts ?? [];
      const charts: ChartSpec[] = dailyReviews.length
        ? [
            {
              kind: "line",
              title: "近 7 天审核趋势",
              subtitle: "UTC 按日审核数",
              unit: "次",
              series: [
                {
                  name: "已审核",
                  tone: "positive",
                  area: true,
                  points: dailyReviews.map((v, i) => ({
                    label: i === 6 ? "今天" : `-${6 - i}d`,
                    value: count(v),
                  })),
                },
              ],
            },
          ]
        : [];
      const kpis: KpiCard[] = [
        {
          label: "待审核任务",
          value: String(pending),
          detail: `审核中 ${batches.length} 批`,
          tone: pending > 0 ? "warning" : "positive",
        },
        {
          label: "今日已审",
          value: String(count(data.today_reviewed)),
          detail: `累计 ${count(data.total_reviewed)}`,
          tone: "accent",
        },
        {
          label: "24h 通过率",
          value: percent(data.approval_rate_24h),
          progress: Math.round(amount(data.approval_rate_24h)),
          tone: "positive",
        },
        {
          label: "历史通过率",
          value: percent(data.approval_rate),
          progress: Math.round(amount(data.approval_rate)),
          detail: `周环比 ${change(data.weekly_compare_pct ?? null)}`,
        },
      ];
      return report(
        [
          metric("队列", "待审核任务", pending, reviewWork("待审核任务")),
          metric("队列", "审核中批次", `预览 ${batches.length} 批`, reviewWork("审核中批次")),
          metric("记录", "最近审核", `最近 ${limit} 条`, recentReviews()),
          metric("产出", "今日已审", count(data.today_reviewed)),
          metric("产出", "累计审核通过", count(data.total_reviewed)),
          metric("产出", "审核周环比", change(data.weekly_compare_pct ?? null)),
          metric("产出", "审核耗时中位数", elapsed(data.median_review_duration_ms ?? null)),
          metric("质量", "24 小时通过率", percent(data.approval_rate_24h)),
          metric("质量", "历史通过率", percent(data.approval_rate)),
          metric(
            "质量",
            "二次返修率",
            data.reopen_after_approve_rate == null ? "—" : percent(data.reopen_after_approve_rate),
          ),
          series("近 7 天审核", dailyReviews),
        ],
        "仅本人 · 待审按可处理范围计算 · 时间按 UTC 统计",
        undefined,
        { kpis, charts },
      );
    },
  };
}
