import type { AdminPersonDetail, TaskListResponse } from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { check, collection, count, facts, query, uuid, type Route, type Row } from "./desk.ts";
import {
  change,
  dateText,
  label,
  pagination,
  periods,
  reason,
  roleLabel,
  scoped,
  score,
  type Period,
  type Project,
} from "./insights-fields.ts";
import { fraction, metric, percent, report } from "./personal.ts";
import { projectAccess, taskStatus } from "./projects.ts";

type Drill = { status: "review" } | { class_name: string } | { reject_reason_type: string };

function tasks(
  userId: string,
  scope: Project | undefined,
  projectId: string,
  filter: Drill,
): Route {
  const review = "status" in filter;
  const criteria = review
    ? "待审核"
    : "class_name" in filter
      ? `类别 ${filter.class_name}`
      : `驳回原因 ${reason(filter.reject_reason_type)}`;
  return scoped(review ? "成员待审核任务" : "绩效下钻任务", scope, async (read, cursor, actor) => {
    const access = await projectAccess(read, projectId, actor);
    if (!access.isManager || !access.capabilities.includes("task.read"))
      throw new HttpFailure(403, "当前账号没有查看此项目绩效任务的权限");
    const params = query({
      project_id: projectId,
      assignee_id: userId,
      ...filter,
      limit: 50,
      cursor,
      include_total: cursor === null,
    });
    const page = (await read(`/tasks${params}`)) as TaskListResponse;
    const paging = pagination(page, cursor);
    const items = page.items.map((task): Row => {
      check(
        task?.project_id === projectId &&
          task.assignee_id === userId &&
          (!review || task.status === "review") &&
          (!("reject_reason_type" in filter) ||
            task.reject_reason_type === filter.reject_reason_type),
        "任务与项目、成员或筛选条件不符",
      );
      const id = uuid(task.id),
        number = label(task.display_id),
        status = taskStatus(label(task.status));
      return {
        id,
        values: { number, status },
        facts: facts("任务", {
          编号: number,
          状态: status,
          筛选: criteria,
          "任务 ID": id,
          "负责人 ID": userId,
          "项目 ID": projectId,
        }),
        link: { kind: "task", taskId: id, projectId },
      };
    });
    return collection(
      [
        ["number", "任务编号"],
        ["status", "状态"],
      ],
      items,
      {
        ...paging,
        summary: `${criteria} · 按当前负责人筛选，不限绩效时段`,
        empty: "该项目内没有匹配此成员的任务",
      },
    );
  });
}

const weeks = ["前 3 周", "前 2 周", "上周", "本周"];
const actions: Record<string, string> = {
  "task.submit": "提交任务",
  "task.approve": "审核通过",
  "task.reject": "驳回任务",
  "task.reopen": "重开任务",
  "task.create_annotation": "创建标注",
};

function elapsed(value: number | null) {
  return value === null ? "—" : `${count(value) / 1000} 秒（${value} ms）`;
}

function history(data: AdminPersonDetail, rows: Row[]) {
  const { trend_throughput: outputs, trend_quality: scores, duration_histogram: histogram } = data;
  check(
    Array.isArray(outputs) &&
      Array.isArray(scores) &&
      outputs.length === scores.length &&
      (!outputs.length || outputs.length === weeks.length),
  );
  if (!outputs.length) rows.push(metric("4 周趋势", "产能与质量分", "暂无样本"));
  outputs.forEach((output, i) => {
    const n = count(output),
      quality = score(scores[i]);
    rows.push(
      metric(
        "4 周趋势",
        weeks[i],
        `产能 ${n} · 质量 ${quality} 分`,
        undefined,
        facts("自然周 · UTC", {
          有效标注: n,
          质量分: quality,
          口径: "按提交任务的重开比例计分，无提交时记 100 分",
        }),
      ),
    );
  });
  check(Array.isArray(histogram));
  rows.push(
    metric("任务耗时", "中位数 P50", elapsed(data.p50_duration_ms)),
    metric("任务耗时", "P95", elapsed(data.p95_duration_ms)),
  );
  if (!histogram.length) rows.push(metric("任务耗时", "分布", "暂无分桶数据"));
  let previous = 0;
  for (const [i, bucket] of histogram.entries()) {
    const upper = count(bucket?.upper_ms),
      n = count(bucket.count);
    check(upper > previous);
    rows.push(
      metric(
        "任务耗时",
        `分桶上限 ${upper} ms`,
        `${n} 次`,
        undefined,
        facts("耗时分布", {
          下限: `${previous} ms`,
          分桶上限: `${upper} ms`,
          次数: n,
          口径: i === histogram.length - 1 ? "末组包含超出上限的记录" : "含下限，不含上限",
        }),
      ),
    );
    previous = upper;
  }
}

function distributions(data: AdminPersonDetail, project: Project | undefined, rows: Row[]) {
  const {
    user_id: userId,
    project_distribution: projects,
    reject_reason_breakdown: reasons,
    class_distribution: classes,
  } = data;
  check(Array.isArray(projects) && Array.isArray(reasons) && Array.isArray(classes));
  if (!projects.length) rows.push(metric("项目分布", "有效标注", "暂无记录"));
  for (const item of projects) {
    const projectId = uuid(item?.project_id);
    check(!project || project.id === projectId, "返回的绩效与所选项目不符");
    const name = label(item.project_name),
      n = count(item.count);
    rows.push({
      ...metric(
        "项目分布",
        name,
        `${n} 条标注 · 查看待审核任务`,
        tasks(userId, project, projectId, { status: "review" }),
        facts("项目", { "项目 ID": projectId, 有效标注数: n, 查看: "此成员负责的待审核任务" }),
      ),
      id: `project:${projectId}`,
    });
  }
  for (const [key, group, items] of [
    ["reason_type", "驳回原因", reasons],
    ["class_name", "类别覆盖", classes],
  ] as const) {
    const byClass = key === "class_name";
    if (!items.length) rows.push(metric(group, "本期分布", "暂无记录"));
    let totalPct = 0;
    for (const [i, item] of items.entries()) {
      const raw = item?.[key];
      check(typeof raw === "string");
      const display = label(raw),
        name = byClass ? display : reason(raw);
      const n = count(item.count),
        share = percent(item.pct);
      totalPct += Number(item.pct);
      const link =
        project && raw.trim() && display === raw
          ? tasks(
              userId,
              project,
              project.id,
              byClass ? { class_name: display } : { reject_reason_type: display },
            )
          : undefined;
      rows.push({
        ...metric(
          group,
          name,
          `${n} 次 · ${share}`,
          link,
          facts(group, {
            口径: byClass ? "有效标注数前 10 类" : "已记录驳回原因类型的任务",
            查看: link
              ? "按 Enter 查看匹配任务"
              : project
                ? "该标签无法用于筛选"
                : "选定项目后可查看匹配任务",
          }),
        ),
        id: `${key}:${i}`,
      });
    }
    const other = Math.round((100 - totalPct) * 10) / 10;
    if (byClass && items.length && other > 0) rows.push(metric(group, "其他", `约 ${other}%`));
  }
}

function timeline(data: AdminPersonDetail, project: Project | undefined, rows: Row[]) {
  check(Array.isArray(data.timeline));
  if (!data.timeline.length) rows.push(metric("最近活动", "任务动态", "暂无记录"));
  for (const [i, event] of data.timeline.entries()) {
    const key = event?.action;
    check(typeof key === "string" && Object.hasOwn(actions, key));
    const taskId = event.task_id == null ? undefined : uuid(event.task_id);
    const number = event.task_display_id == null ? "—" : label(event.task_display_id);
    const at = event.at === "" ? "—" : dateText(event.at);
    rows.push({
      ...metric(
        "最近活动",
        `${actions[key]} · ${number}`,
        at,
        taskId ? { kind: "task", taskId, projectId: project?.id } : undefined,
        facts("活动", {
          动作: key,
          任务编号: number,
          "任务 ID": taskId,
          范围: "最近 50 条，不限绩效时段",
        }),
      ),
      id: `event:${i}`,
    });
  }
}

export function person(userId: string, period: Period, project?: Project): Route {
  return scoped("成员绩效详情", project, async (read) => {
    const data = (await read(
      `/dashboard/admin/people/${uuid(userId)}${query({ period, project: project?.id })}`,
    )) as AdminPersonDetail;
    check(data?.user_id === userId, "返回的绩效与所选成员不符");
    const name = label(data.name),
      scope = project?.name ?? "全部项目";
    const firstPass = data.first_pass_yield == null ? "—" : fraction(data.first_pass_yield);
    const quality = score(data.quality_score);
    const rows = [
      metric(
        "账号",
        name,
        roleLabel(data.role),
        undefined,
        facts("成员", {
          "账号 ID": userId,
          邮箱: label(data.email),
          项目数: count(data.project_count),
          项目范围: scope,
          "项目 ID": project?.id,
        }),
      ),
      metric("本期", "产能", `${count(data.throughput)} 条有效标注`),
      metric(
        "本期",
        "首过率",
        firstPass,
        undefined,
        facts("口径", { 首过率: "提交任务中未重开的比例" }),
      ),
      metric("本期", "质量分", data.first_pass_yield == null ? "—" : `${quality}/100`),
      metric("本期", "个人综合分", score(data.composite_score)),
      metric(
        "本期",
        "活跃时长",
        data.active_minutes === null ? "—" : `${count(data.active_minutes)} 分钟`,
      ),
      metric("本周", "标注周环比", change(data.weekly_compare_pct)),
    ];
    history(data, rows);
    distributions(data, project, rows);
    timeline(data, project, rows);
    return report(rows, `${name} · ${scope} · ${periods[period]} UTC · 趋势与最近活动不限本期`);
  });
}
