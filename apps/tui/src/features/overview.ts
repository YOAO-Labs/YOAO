import type {
  AdminDashboardStats,
  OnboardingProjectSummary,
  PredictionCostStats,
  ProjectOut,
  ProjectPage,
  ProjectStats,
} from "@yoao/api-types";
import { HttpFailure, type Identity } from "../runtime/session.ts";
import { activity } from "./audit.ts";
import { check, collection, limit, query, safe, uuid } from "./desk.ts";
import type { Choice, Route, Row } from "./desk.ts";
import type { Fact } from "./model.ts";
import type { CategoryDatum, ChartSpec, KpiCard, PageVisual } from "./visual.ts";
import type { Request } from "./projects.ts";
import { instances } from "./market.ts";
import { batchQueue, failedPage, failures } from "./prediction-history.ts";
import {
  amount,
  annotationWork,
  count,
  fraction,
  metric,
  percent,
  performance,
  report,
  reviewWork,
  text,
} from "./personal.ts";

export { performance };

const roles: Record<string, string> = {
  super_admin: "超级管理员",
  project_admin: "项目管理员",
  employee: "员工",
  viewer: "观察者",
};
const projectRoles = { annotator: "标注员", reviewer: "质检员", viewer: "观察者" };
const statuses: Record<string, string> = {
  in_progress: "进行中",
  pending_review: "待审核",
  completed: "已完成",
  archived: "已归档",
};
const dataTypesByName: Record<string, string> = { image: "图片", video: "视频", lidar: "点云" };

function admin(actor: Identity) {
  return actor.role === "super_admin" || actor.role === "project_admin";
}

function requirePlatform(actor: Identity) {
  check(actor.role === "super_admin", "只有超级管理员可以查看全平台统计。");
}

function paging(data: ProjectPage) {
  check(Array.isArray(data?.items) && typeof data.has_more === "boolean");
  const nextCursor = data.next_cursor ?? null;
  check(nextCursor === null || (typeof nextCursor === "string" && nextCursor.length > 0));
  check(data.has_more === (nextCursor !== null));
  return { total: data.total == null ? null : count(data.total), nextCursor };
}

function latency(ms: unknown) {
  return ms == null ? "—" : `${amount(ms)} ms`;
}

function costs(range: PredictionCostStats["range"] = "30d"): Route {
  const label = range === "30d" ? "近 30 天" : "近 7 天";
  return {
    title: `预测成本 · ${label}`,
    async load(read, _, actor) {
      requirePlatform(actor);
      const data = (await read(
        `/dashboard/admin/prediction-cost-stats${query({ range })}`,
      )) as PredictionCostStats;
      check(data?.range === range && Array.isArray(data.by_backend));
      const rows = [
        metric("预测", "预测数", count(data.total_predictions)),
        metric("预测", "失败次数", count(data.failed_predictions)),
        metric("预测", "失败率", fraction(data.failure_rate)),
        metric("预测", "总成本", `$${amount(data.total_cost)}`),
        metric("预测", "Token 总量", count(data.total_tokens)),
        metric("推理耗时", "平均", latency(data.avg_inference_time_ms)),
        metric("推理耗时", "P50", latency(data.p50_inference_time_ms)),
        metric("推理耗时", "P95", latency(data.p95_inference_time_ms)),
        metric("推理耗时", "P99", latency(data.p99_inference_time_ms)),
      ];
      const backendBars: CategoryDatum[] = [];
      for (const backend of data.by_backend) {
        check(backend && typeof backend === "object");
        const name = backend.backend_name ? text(backend.backend_name) : "已移除服务";
        const n = count(backend.predictions),
          failed = count(backend.failures),
          cost = amount(backend.total_cost);
        backendBars.push({ label: name, value: n, detail: `失败 ${failed} · $${cost}` });
        const row = metric("模型服务", name, `${n} 次 · 失败 ${failed} · $${cost}`, undefined, [
          { label: "服务 ID", value: backend.backend_id == null ? "—" : uuid(backend.backend_id) },
          { label: "平均推理耗时", value: latency(backend.avg_inference_time_ms) },
        ]);
        row.id = `backend:${backend.backend_id ?? rows.length}`;
        rows.push(row);
      }
      const latencyBars: CategoryDatum[] = [];
      if (data.avg_inference_time_ms != null)
        latencyBars.push({
          label: "平均",
          value: amount(data.avg_inference_time_ms),
          tone: "accent",
        });
      if (data.p50_inference_time_ms != null)
        latencyBars.push({
          label: "P50",
          value: amount(data.p50_inference_time_ms),
          tone: "positive",
        });
      if (data.p95_inference_time_ms != null)
        latencyBars.push({
          label: "P95",
          value: amount(data.p95_inference_time_ms),
          tone: "warning",
        });
      if (data.p99_inference_time_ms != null)
        latencyBars.push({
          label: "P99",
          value: amount(data.p99_inference_time_ms),
          tone: "danger",
        });
      const charts: ChartSpec[] = [];
      if (latencyBars.length)
        charts.push({
          kind: "bar",
          title: "推理耗时分位",
          subtitle: label,
          unit: "ms",
          items: latencyBars,
        });
      if (backendBars.length)
        charts.push({
          kind: "hbar",
          title: "各模型服务预测次数",
          subtitle: label,
          unit: "次",
          items: backendBars.slice(0, 6),
        });
      const failPct = Math.round(amount(data.failure_rate) * 100);
      return report(
        rows,
        "失败率按预测数与失败次数之和计算",
        [
          { label: "近 7 天", link: costs("7d") },
          { label: "近 30 天", link: costs("30d") },
        ],
        {
          kpis: [
            { label: "预测总数", value: String(count(data.total_predictions)), tone: "accent" },
            {
              label: "失败率",
              value: fraction(data.failure_rate),
              detail: `失败 ${count(data.failed_predictions)}`,
              tone: failPct > 5 ? "danger" : failPct > 0 ? "warning" : "positive",
            },
            {
              label: "总成本",
              value: `$${amount(data.total_cost)}`,
              detail: `Token ${count(data.total_tokens)}`,
            },
            {
              label: "P95 推理耗时",
              value: latency(data.p95_inference_time_ms),
              detail: `平均 ${latency(data.avg_inference_time_ms)}`,
            },
          ],
          charts,
        },
      );
    },
  };
}

function projectChecklist(projectId: string): Route {
  return {
    title: "我的开工清单",
    projectId,
    async load(read, _, actor, access) {
      check(
        actor.role === "employee" &&
          access?.projectId === projectId &&
          access.capabilities.includes("project.read"),
        "没有查看此项目开工清单的权限。",
      );
      const data = (await read(
        `/dashboard/annotator/projects/${projectId}/onboarding`,
      )) as OnboardingProjectSummary;
      check(data?.project_id === projectId, "开工清单与所选项目不符。");
      const rows = [
        metric("项目", "打开项目", projectId, { kind: "project", projectId }),
        metric("任务", "已分派", count(data.assigned_task_count)),
        metric("任务", "已打开", count(data.opened_task_count)),
        metric("标注", "已保存有效标注", count(data.saved_annotation_count)),
      ];
      if (actor.edition === "team") {
        rows.push(metric("审核", "已有审核结果的任务", count(data.reviewed_task_count)));
        if (data.reviewed_task_id != null) {
          const taskId = uuid(data.reviewed_task_id);
          check(
            data.reviewed_task_status === "completed" || data.reviewed_task_status === "rejected",
          );
          const rejected = data.reviewed_task_status === "rejected";
          rows.push(
            metric(
              "审核",
              rejected ? "最近退回" : "最近通过",
              safe(data.reviewed_task_display_id ?? taskId),
              { kind: "task", projectId, taskId },
              [{ label: "任务 ID", value: taskId }],
            ),
          );
          if (rejected) rows.push(metric("审核", "退回原因", safe(data.reviewed_task_reason)));
        }
      }
      return report(rows, "仅本人 · 以服务端记录为准，不含浏览器阅读状态");
    },
  };
}

function projectRow(project: ProjectOut, actor: Identity, checklist: boolean): Row {
  const id = uuid(project?.id),
    title = text(project.name),
    display = text(project.display_id);
  const role = project.my_project_role;
  check(role == null || Object.hasOwn(projectRoles, role));
  if (checklist) check(role === "annotator", "项目职责与标注项目列表不符。");
  const rawStatus = text(project.status);
  const status = Object.hasOwn(statuses, rawStatus) ? statuses[rawStatus] : rawStatus;
  const done = count(project.completed_tasks),
    total = count(project.total_tasks);
  const progress = `${done} / ${total} · ${total ? Math.round((100 * done) / total) : 0}%`;
  const due = safe(project.due_date);
  const duty = actor.edition === "team" && role ? projectRoles[role] : "—";
  check(typeof project.ai_enabled === "boolean");
  const facts: Fact[] = [
    { label: "项目", value: title },
    { label: "项目编号", value: display },
    { label: "项目 ID", value: id },
    { label: "状态", value: status },
    { label: "项目类型", value: text(project.type_label) },
    { label: "数据类型", value: safe(project.data_type) },
    { label: "截止日期", value: due },
    { label: "已完成 / 总量", value: progress },
    {
      label: "进行中",
      value:
        project.in_progress_tasks === undefined ? "—" : String(count(project.in_progress_tasks)),
    },
    {
      label: "AI 模型",
      value: !project.ai_enabled ? "未启用" : project.ml_backend_id ? "已接入模型" : "未接入模型",
    },
    { label: "创建时间", value: text(project.created_at) },
    { label: "更新时间", value: text(project.updated_at) },
  ];
  if (project.ai_enabled && project.ai_completed_tasks !== undefined)
    facts.push({ label: "含 AI 派生标注的任务", value: String(count(project.ai_completed_tasks)) });
  if (checklist)
    facts.push({
      label: "标注指引",
      value: project.annotation_guide?.trim() ? "已发布" : "未发布",
    });
  if (actor.edition === "team") {
    facts.push(
      { label: "待审核", value: String(count(project.review_tasks)) },
      { label: "我的职责", value: duty },
    );
    if (admin(actor))
      facts.push(
        { label: "负责人", value: safe(project.owner_name) },
        {
          label: "成员数",
          value: project.member_count === undefined ? "—" : String(count(project.member_count)),
        },
      );
  }
  const manages =
    actor.role === "super_admin" ||
    (actor.role === "project_admin" && actor.id === project.owner_id);
  const batch = project.batch_summary;
  if (manages && batch) {
    facts.push({ group: "批次", label: "批次总数", value: String(count(batch.total)) });
    if (actor.edition === "team")
      facts.push(
        { group: "批次", label: "已分派", value: String(count(batch.assigned)) },
        { group: "批次", label: "审核中", value: String(count(batch.in_review)) },
      );
  }
  return {
    id,
    values: { title, status, value: progress, display_id: display, due, duty },
    facts,
    link: checklist ? projectChecklist(id) : { kind: "project", projectId: id },
  };
}

type Filters = {
  status?: string;
  dataTypes?: string[];
  search?: string;
  member_id?: string;
  created_from?: string;
  created_to?: string;
  project_role?: string;
};
const inputs = {
  search: "项目名称",
  member_id: "成员 ID",
  created_from: "创建起始日",
  created_to: "创建截止日",
};

function directory(
  filters: Filters = {},
  field: keyof typeof inputs = "search",
  checklist = false,
): Route {
  const {
    status,
    dataTypes = [],
    search,
    member_id,
    created_from,
    created_to,
    project_role,
  } = filters;
  return {
    title: checklist ? "开工清单 · 选择标注项目" : "可访问的项目",
    search: {
      label: inputs[field] + (field.startsWith("created_") ? " (YYYY-MM-DD)" : ""),
      value: filters[field] ?? "",
      apply: (value) =>
        directory({ ...filters, [field]: value.trim() || undefined }, field, checklist),
    },
    async load(read, cursor, actor) {
      check(Object.hasOwn(roles, actor.role), "当前账号无权查看项目。");
      const team = actor.edition === "team";
      check(
        (!checklist || actor.role === "employee") &&
          (team || (status !== "pending_review" && project_role !== "reviewer")),
        "当前账号或版本无权查看此项目范围。",
      );
      if (member_id) {
        check(team && admin(actor), "当前账号或版本无权按成员筛选项目。");
        uuid(member_id);
      }
      for (const date of [created_from, created_to]) {
        if (!date) continue;
        check(
          /^\d{4}-\d{2}-\d{2}$/.test(date) &&
            Number.isFinite(Date.parse(date)) &&
            new Date(date).toISOString().slice(0, 10) === date,
          "请按 YYYY-MM-DD 输入有效日期。",
        );
      }
      check(
        !created_from || !created_to || created_from <= created_to,
        "创建起始日不能晚于截止日。",
      );
      const params = query({
        limit,
        cursor,
        include_total: cursor === null,
        status,
        search,
        member_id,
        created_from,
        created_to,
        project_role,
      });
      const types = dataTypes.map((key) => `&data_type=${key}`).join("");
      const data = (await read(`/projects/query${params}${types}`)) as ProjectPage;
      const page = paging(data);
      const choices: Choice[] = [
        {
          label: "清空筛选",
          link: directory(checklist ? { project_role: "annotator" } : {}, "search", checklist),
        },
      ];
      const reset = (next: Filters) => directory({ ...filters, ...next }, field, checklist);
      const hints = [];
      if (status) hints.push(statuses[status]);
      choices.push({ label: "全部状态", link: reset({ status: undefined }) });
      for (const [key, label] of Object.entries(statuses)) {
        if (!team && key === "pending_review") continue;
        choices.push({ label, link: reset({ status: key }) });
      }
      if (admin(actor)) {
        for (const [key, label] of Object.entries(dataTypesByName)) {
          const selected = dataTypes.includes(key);
          if (selected) hints.push(label);
          choices.push({
            label: `${selected ? "移除" : "添加"}类型：${label}`,
            link: reset({
              dataTypes: selected ? dataTypes.filter((type) => type !== key) : [...dataTypes, key],
            }),
          });
        }
        for (const key of Object.keys(inputs) as (keyof typeof inputs)[]) {
          if (!team && key === "member_id") continue;
          choices.push({
            label: `按${inputs[key]}搜索`,
            hint: safe(filters[key]),
            link: directory(filters, key, checklist),
          });
          if (filters[key]) hints.push(`${inputs[key]} ${safe(filters[key])}`);
        }
      } else if (actor.role === "employee" && !checklist) {
        choices.push({ label: "全部职责", link: reset({ project_role: undefined }) });
        for (const [key, label] of Object.entries(projectRoles)) {
          if (!team && key === "reviewer") continue;
          if (project_role === key) hints.push(label);
          choices.push({ label: `我是${label}`, link: reset({ project_role: key }) });
        }
      }
      return collection(
        [
          ["title", "项目"],
          ["status", "状态"],
          ["value", "已完成 / 任务总量"],
          ["due", "截止日期"],
          ["display_id", "编号"],
          ["duty", "我的职责"],
        ],
        data.items.map((p) => projectRow(p, actor, checklist)),
        {
          ...page,
          choices,
          summary: hints.join(" · ") || "按创建时间倒序",
          empty: cursor ? "此页无项目，请返回上一页。" : "暂无匹配项目。",
        },
      );
    },
  };
}

function snapshots(points: number[] | undefined, rate = false) {
  if (points === undefined) return [];
  check(Array.isArray(points));
  const facts = points.map((point, i) => ({
    group: "每周快照",
    label: i === points.length - 1 ? "当前" : `${points.length - 1 - i} 周前`,
    value: rate ? percent(point) : String(count(point)),
  }));
  if (points.length > 1 && points[0]) {
    const trend = Math.round(((points[points.length - 1] - points[0]) / points[0]) * 100);
    facts.push({ group: "每周快照", label: "首尾变化", value: `${trend > 0 ? "+" : ""}${trend}%` });
  }
  return facts;
}

async function projectMetrics(read: Request, actor: Identity) {
  const stats = (await read("/projects/stats")) as ProjectStats;
  const total = count(stats?.total_data),
    completed = count(stats.completed);
  const donePct = total ? Math.round((completed / total) * 100) : undefined;
  const rows = [
    metric("项目", "项目列表", "查看可访问项目", directory()),
    metric("任务", "任务总量", total, undefined, snapshots(stats.total_data_series)),
    metric("任务", "已完成任务", completed, undefined, snapshots(stats.completed_series)),
    metric("任务", "完成度", total ? `${donePct}%` : "—"),
    metric(
      "标注",
      "AI 派生标注率",
      percent(stats.ai_rate),
      undefined,
      snapshots(stats.ai_rate_series, true),
    ),
  ];
  if (actor.edition === "team")
    rows.push(
      metric(
        "任务",
        "待审核任务",
        count(stats.pending_review),
        undefined,
        snapshots(stats.pending_review_series),
      ),
    );
  if (stats.total_annotations !== undefined)
    rows.push(metric("标注", "有效标注", count(stats.total_annotations)));
  if (stats.ai_derived_annotations !== undefined)
    rows.push(metric("标注", "AI 派生标注", count(stats.ai_derived_annotations)));
  const charts: ChartSpec[] = [];
  const totalSeries = stats.total_data_series ?? [];
  const doneSeries = stats.completed_series ?? [];
  if (totalSeries.length > 1 || doneSeries.length > 1) {
    const len = Math.max(totalSeries.length, doneSeries.length);
    const labelAt = (i: number) => (i === len - 1 ? "当前" : `-${len - 1 - i}w`);
    const series = [];
    if (totalSeries.length > 1)
      series.push({
        name: "任务总量",
        tone: "accent" as const,
        area: true,
        points: totalSeries.map((v, i) => ({ label: labelAt(i), value: count(v) })),
      });
    if (doneSeries.length > 1)
      series.push({
        name: "已完成",
        tone: "positive" as const,
        points: doneSeries.map((v, i) => ({ label: labelAt(i), value: count(v) })),
      });
    charts.push({
      kind: "line",
      title: "任务规模与完成趋势",
      subtitle: "每周快照",
      unit: "个",
      series,
    });
  }
  const aiSeries = stats.ai_rate_series ?? [];
  if (aiSeries.length > 1) {
    charts.push({
      kind: "line",
      title: "AI 派生标注率趋势",
      subtitle: "每周快照",
      unit: "%",
      series: [
        {
          name: "AI 派生率",
          tone: "warning",
          area: true,
          points: aiSeries.map((v, i) => ({
            label: i === aiSeries.length - 1 ? "当前" : `-${aiSeries.length - 1 - i}w`,
            value: amount(v),
          })),
        },
      ],
    });
  }
  const kpis: KpiCard[] = [
    { label: "任务总量", value: String(total), tone: "accent" },
    {
      label: "已完成任务",
      value: String(completed),
      detail: donePct != null ? `${donePct}%` : undefined,
      progress: donePct,
      tone: "positive",
    },
    ...(actor.edition === "team"
      ? [
          {
            label: "待审核任务",
            value: String(count(stats.pending_review)),
            tone: "warning" as const,
          },
        ]
      : []),
    {
      label: "AI 派生标注率",
      value: percent(stats.ai_rate),
      progress: Math.round(amount(stats.ai_rate)),
      tone: "accent",
    },
  ];
  return { rows, visual: { kpis, charts } satisfies PageVisual };
}

async function platform(read: Request, actor: Identity) {
  requirePlatform(actor);
  const [data, failureCount] = await Promise.all([
    read("/dashboard/admin") as Promise<AdminDashboardStats>,
    failedPage(read, null, 1).then(
      ({ page }) => page.total ?? "总数未知",
      (error) => {
        if (error instanceof HttpFailure && error.status === 403) return "无预测读取权限";
        throw error;
      },
    ),
  ]);
  const total = count(data?.ml_backends_total),
    online = count(data.ml_backends_connected);
  check(online <= total);
  const rows = [
    metric("全平台", "项目总数", count(data.total_projects), directory()),
    metric(
      "待处理",
      "AI 预标注待接管",
      data.pre_annotated_batches === undefined ? "—" : `${count(data.pre_annotated_batches)} 批`,
      batchQueue(),
    ),
    metric("待处理", "失败预测待处理", failureCount, failures()),
    metric("待处理", "模型服务离线", `${total - online} / ${total}`, instances("offline"), [
      { label: "在线服务", value: String(online) },
    ]),
    metric("全平台", "任务总量", count(data.total_tasks)),
    metric("全平台", "累计有效标注", count(data.total_annotations)),
    metric(
      "项目",
      "进行中",
      count(data.projects_in_progress),
      directory({ status: "in_progress" }),
    ),
    ...(actor.edition === "team"
      ? [
          metric(
            "项目",
            "待审核",
            count(data.projects_pending_review),
            directory({ status: "pending_review" }),
          ),
        ]
      : []),
    metric("项目", "已完成", count(data.projects_completed), directory({ status: "completed" })),
    metric("项目", "已归档", count(data.projects_archived), directory({ status: "archived" })),
    metric("项目", "任务与标注趋势", "查看项目统计", {
      title: "可访问项目统计",
      async load(request, _, current) {
        requirePlatform(current);
        const { rows, visual } = await projectMetrics(request, current);
        return report(rows, "可访问项目 · 选择指标查看每周快照", undefined, visual);
      },
    }),
    metric("模型服务", "预测成本", "近 7 天 / 近 30 天", costs()),
  ];
  const projectDist: CategoryDatum[] = (
    [
      { label: "进行中", value: count(data.projects_in_progress), tone: "accent" },
      ...(actor.edition === "team"
        ? [
            {
              label: "待审核",
              value: count(data.projects_pending_review),
              tone: "warning" as const,
            },
          ]
        : []),
      { label: "已完成", value: count(data.projects_completed), tone: "positive" },
      { label: "已归档", value: count(data.projects_archived), tone: "muted" },
    ] satisfies CategoryDatum[]
  ).filter((item) => item.value > 0);
  const charts: ChartSpec[] = [];
  if (projectDist.length)
    charts.push({
      kind: "donut",
      title: "项目状态分布",
      subtitle: `共 ${count(data.total_projects)} 个项目`,
      unit: "个",
      items: projectDist,
    });
  if (actor.edition === "team") {
    const users = count(data.total_users);
    check(
      data.role_distribution &&
        typeof data.role_distribution === "object" &&
        !Array.isArray(data.role_distribution),
    );
    const roleItems: CategoryDatum[] = [];
    const composition = Object.entries(data.role_distribution).map(([key, n]) => {
      const label = Object.hasOwn(roles, key) ? roles[key] : safe(key);
      const value = count(n);
      if (value > 0) roleItems.push({ label, value });
      return {
        group: "角色构成",
        label,
        value: `${value} 人${users ? ` · ${Math.round((100 * value) / users)}%` : ""}`,
      };
    });
    rows.push(
      metric(
        "团队",
        "用户总数",
        `${users} 人 · ${count(data.active_users)} 在线`,
        undefined,
        composition,
      ),
    );
    const registrations = data.registration_by_day ?? [];
    check(Array.isArray(registrations));
    let invite = 0,
      open = 0;
    const days = registrations.map((day) => {
      invite += count(day?.invite_count);
      open += count(day.open_count);
      return {
        group: "注册来源",
        label: text(day.date),
        value: `邀请 ${day.invite_count} · 开放 ${day.open_count}`,
      };
    });
    rows.push(
      metric(
        "近 30 天",
        "注册来源",
        days.length ? `共 ${invite + open} · 邀请 ${invite} · 开放 ${open}` : "暂无数据",
        undefined,
        days,
      ),
    );
    if (registrations.length > 1) {
      charts.push({
        kind: "line",
        title: "近 30 天成员注册趋势",
        subtitle: `邀请 ${invite} · 开放 ${open}`,
        unit: "人",
        series: [
          {
            name: "邀请注册",
            tone: "accent",
            area: true,
            points: registrations.map((day) => ({
              label: text(day.date).slice(5),
              value: count(day.invite_count),
            })),
          },
          {
            name: "开放注册",
            tone: "positive",
            points: registrations.map((day) => ({
              label: text(day.date).slice(5),
              value: count(day.open_count),
            })),
          },
        ],
      });
    } else if (roleItems.length) {
      charts.push({
        kind: "hbar",
        title: "团队角色构成",
        subtitle: `${users} 人 · ${count(data.active_users)} 在线`,
        unit: "人",
        items: roleItems,
      });
    }
  }
  const onlinePct = total ? Math.round((online / total) * 100) : undefined;
  const kpis: KpiCard[] = [
    {
      label: "项目总数",
      value: String(count(data.total_projects)),
      detail: `进行中 ${count(data.projects_in_progress)}`,
      tone: "accent",
    },
    { label: "任务总量", value: String(count(data.total_tasks)) },
    { label: "累计有效标注", value: String(count(data.total_annotations)), tone: "positive" },
    {
      label: "模型服务在线",
      value: `${online} / ${total}`,
      detail: total - online > 0 ? `${total - online} 个离线` : total ? "全部在线" : "未配置",
      progress: onlinePct,
      tone: total - online > 0 ? "danger" : total ? "positive" : "muted",
    },
  ];
  return { rows, visual: { kpis, charts } satisfies PageVisual };
}

export function overview(): Route {
  return {
    title: "平台概览",
    async load(read, _, actor) {
      check(Object.hasOwn(roles, actor.role), "当前账号无权查看概览。");
      const global = actor.role === "super_admin";
      const { rows, visual } = global
        ? await platform(read, actor)
        : await projectMetrics(read, actor);
      if (admin(actor) && actor.edition === "team")
        rows.push(metric("业务", "近期业务活动", "查看变更", activity()));
      if (actor.role !== "viewer") {
        rows.push(
          metric(
            "仅本人",
            "我的标注工作",
            "任务、产出与投入",
            annotationWork(directory({ project_role: "annotator" }, "search", true)),
          ),
        );
        if (actor.edition === "team") {
          rows.push(
            metric("仅本人", "我的审核工作", "待审与最近审核", reviewWork()),
            metric("仅本人", "我的绩效", "产出、耗时与质量", performance()),
          );
        }
      }
      return report(
        rows,
        global ? "全平台统计 · 个人工作单独查看" : "仅可访问项目 · 选择统计指标查看每周快照",
        undefined,
        visual,
      );
    },
  };
}
