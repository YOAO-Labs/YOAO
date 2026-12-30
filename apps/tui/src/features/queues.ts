import type {
  BatchOut,
  MyBatchItem,
  MyBatchListResponse,
  ReviewingBatchItem,
  ReviewingBatchListResponse,
  TaskListResponse,
  TaskOut,
} from "@yoao/api-types";
import type { Identity } from "../runtime/session.ts";
import { batchHistory, batchStates, member, memberFacts, projectBatchRow } from "./batch-info.ts";
import {
  check,
  collection,
  count,
  details,
  facts,
  pageInfo,
  query,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import type { Access } from "./model.ts";
import { batchActions } from "./project-writes.ts";
import type { Request } from "./projects.ts";

type Mode = "annotate" | "review";
type Status = "" | "in_progress" | "rejected" | "review" | "completed";
const taskStates: Record<Status, string> = {
  "": "全部",
  in_progress: "标注中",
  rejected: "待重做",
  review: "待审核",
  completed: "已通过",
};

function statusChoices(apply: (status: Status) => Route): Choice[] {
  return (Object.keys(taskStates) as Status[]).map((key) => ({
    label: taskStates[key],
    link: apply(key),
  }));
}

function checkQueue(mode: Mode, actor: Identity) {
  check(
    ["super_admin", "project_admin", "employee"].includes(actor.role),
    "没有查看个人工作队列的权限",
  );
  check(mode !== "review" || actor.edition !== "personal", "个人版不提供审核队列");
}

function checkTasks(
  access: Access | undefined,
  projectId: string,
  mode: Mode | "project",
  actor: Identity,
) {
  check(
    access?.projectId === projectId && access.capabilities.includes("task.read"),
    "没有查看项目任务的权限",
  );
  if (mode === "project") {
    check(access.capabilities.includes("project.manage"), "没有查看项目批次的权限");
  } else {
    checkQueue(mode, actor);
    check(
      mode === "annotate"
        ? access.capabilities.includes("annotation.write")
        : !access.isPersonal && access.capabilities.includes("review.write"),
      "没有查看此项目工作队列的权限",
    );
  }
}

export function batches(projectId: string): Route {
  return projectBatches(projectId, "", "");
}

function projectBatches(projectId: string, search: string, status: string): Route {
  return {
    title: "项目批次与未归类任务",
    projectId,
    search: {
      label: "批次名或编号",
      value: search,
      apply: (text) => projectBatches(projectId, text.trim(), status),
    },
    async load(read, _cursor, actor, access) {
      check(
        access?.projectId === projectId && access.capabilities.includes("project.manage"),
        "没有查看项目批次的权限",
      );
      const path = `/projects/${uuid(projectId)}/batches`;
      const [all, unclassified] = (await Promise.all([
        read(path),
        read(`${path}/unclassified-count`),
      ])) as [BatchOut[], { count: number }];
      check(Array.isArray(all));
      const unbatched = count(unclassified?.count);
      const needle = search.toLocaleLowerCase();
      const items: Row[] = [];
      const counts = new Map<string, number>();
      let matches = 0;
      for (const batch of all) {
        check(
          batch?.project_id === projectId &&
            typeof batch.name === "string" &&
            typeof batch.display_id === "string" &&
            typeof batch.status === "string",
        );
        if (
          needle &&
          !batch.name.toLocaleLowerCase().includes(needle) &&
          !batch.display_id.toLocaleLowerCase().includes(needle)
        )
          continue;
        matches++;
        counts.set(batch.status, (counts.get(batch.status) ?? 0) + 1);
        if (!status || status === batch.status) {
          const row = projectBatchRow(batch, projectId);
          const actions = batchActions(projectId, batch, actor);
          items.push(actions.length ? { ...row, actions } : row);
        }
      }
      const summary = `项目共 ${all.length} 批 · 未归类 ${unbatched} 个任务${search || status ? ` · ${batchStates.get(status) ?? "全部状态"} ${items.length} 批` : ""}`;
      if (unbatched && !search && !status) {
        items.unshift({
          id: "unbatched",
          values: { name: "未归类任务", total: unbatched },
          facts: facts("未归类", { 项目ID: projectId, 任务数: unbatched }),
          link: taskList({ projectId, batchId: null, mode: "project", title: "未归类任务" }),
        });
      }
      const choices: Choice[] = [
        { label: "全部状态", hint: `${matches} 批`, link: projectBatches(projectId, search, "") },
      ];
      for (const [key, label] of batchStates) {
        choices.push({
          label,
          hint: `${counts.get(key) ?? 0} 批`,
          link: projectBatches(projectId, search, key),
        });
      }
      return collection(
        [
          ["name", "批次"],
          ["status", "状态"],
          ["total", "任务"],
          ["completed", "完成"],
          ["review", "待审"],
          ["rejected", "退回"],
          ["locked", "锁定"],
          ["display_id", "编号"],
          ["annotator", "标注员"],
          ["reviewer", "审核员"],
          ["deadline", "截止日期"],
        ],
        items,
        { summary, choices, empty: search || status ? "没有符合条件的批次" : "暂无批次" },
      );
    },
  };
}

export function batchInfo(projectId: string, batchId: string): Route {
  return {
    title: "批次详情",
    projectId,
    async load(read, _cursor, actor, access) {
      check(access?.projectId === projectId, "没有查看批次的权限");
      const manager = access.capabilities.includes("project.manage");
      const mode = manager
        ? "project"
        : access.capabilities.includes("annotation.write")
          ? "annotate"
          : "review";
      if (!manager) checkTasks(access, projectId, mode, actor);
      const batch = (await read(
        `/projects/${uuid(projectId)}/batches/${uuid(batchId)}`,
      )) as BatchOut;
      check(batch?.id === batchId, "服务器返回的批次与请求不符");
      const row = projectBatchRow(batch, projectId);
      const number = safe(batch.display_id);
      const links: { label: string; link: Route }[] = [];
      if (access.capabilities.includes("task.read")) {
        const title = mode === "review" ? "待审核任务" : "任务列表";
        links.push({
          label: title,
          link: taskList({ mode, projectId, batchId, title: `${title} · ${number}` }),
        });
      }
      if (manager && !access.isPersonal && actor.edition !== "personal") {
        links.push({ label: "操作历史", link: batchHistory(projectId, batchId, number) });
      }
      const actions = manager ? batchActions(projectId, batch, actor) : [];
      const report = details(
        [
          ...links.map(({ label }) => ({ group: "查看", label, value: "按 Enter 打开" })),
          ...row.facts,
        ],
        {
          summary: `${number} · ${row.values.name} · ${row.values.status}`,
          ...(actions.length ? { actions } : {}),
        },
      );
      links.forEach(({ link }, i) => {
        report.items[i].link = link;
      });
      return report;
    },
  };
}

type TaskScope = {
  title: string;
  mode: Mode | "project";
  projectId: string;
  batchId: string | null;
  assignees?: Map<string, string>;
  assignee?: string;
  status?: Status;
  className?: string;
};

function taskRow(task: TaskOut, scope: TaskScope, status: Status): Row {
  check(
    task?.project_id === scope.projectId && (task.batch_id ?? null) === scope.batchId,
    "返回的任务与当前项目或批次不符",
  );
  check(
    typeof task.status === "string" &&
      (!status || status === task.status) &&
      (!scope.assignee || task.assignee_id === scope.assignee),
  );
  check(typeof task.file_name === "string" && typeof task.display_id === "string");
  const id = uuid(task.id);
  const annotations = count(task.total_annotations);
  const predictions = count(task.total_predictions);
  const state =
    task.status === "pending"
      ? "待标注"
      : Object.hasOwn(taskStates, task.status)
        ? taskStates[task.status as Status]
        : safe(task.status);
  const locked = task.status === "review" || task.status === "completed";
  const flags = [];
  if (scope.mode === "annotate" && locked) flags.push("已锁定");
  if (!annotations && predictions) flags.push("AI 已预标");
  if (task.skipped_at || task.skip_reason) flags.push("标注员跳过");
  if (task.reopened_count) flags.push("返修重提");
  const note = flags.join(" · ");
  const assignee = member(task.assignee, task.assignee_id);
  return {
    id,
    link: { kind: "task", taskId: id, projectId: scope.projectId },
    values: {
      file_name: safe(task.file_name),
      display_id: safe(task.display_id),
      status: state,
      annotations,
      predictions,
      note,
      assignee,
    },
    facts: [
      ...facts("任务", {
        编号: task.display_id,
        文件名: task.file_name,
        状态: state,
        提示: note,
        标注数: annotations,
        预测数: predictions,
        任务ID: id,
        批次ID: task.batch_id,
        项目ID: task.project_id,
      }),
      ...facts("分派与审核", {
        标注员: assignee,
        审核员: member(task.reviewer, task.reviewer_id),
        提交时间: task.submitted_at,
        领取审核时间: task.reviewer_claimed_at,
        审核时间: task.reviewed_at,
        跳过时间: task.skipped_at,
        跳过原因: task.skip_reason,
        退回类型: task.reject_reason_type,
        退回原因: task.reject_reason,
        重开次数: task.reopened_count,
        上次重开: task.last_reopened_at,
      }),
    ],
  };
}

function taskList(scope: TaskScope): Route {
  const { mode, projectId, batchId, assignee, assignees, className = "" } = scope;
  const status = mode === "review" ? "review" : (scope.status ?? "");
  return {
    title: scope.title,
    projectId,
    search:
      mode === "project"
        ? undefined
        : {
            label: "精确搜索标注类别",
            value: className,
            apply: (text) => taskList({ ...scope, className: text.trim() }),
          },
    async load(read, cursor, actor, access) {
      checkTasks(access, projectId, mode, actor);
      const params = query({
        project_id: uuid(projectId),
        batch_id: batchId,
        unbatched: batchId === null || undefined,
        status,
        assignee_id: assignee,
        class_name: className,
        limit: 50,
        cursor,
        include_total: cursor === null,
      });
      const page = (await read(`/tasks${params}`)) as TaskListResponse;
      const pagination = pageInfo(page, cursor);
      const choices =
        mode === "annotate" ? statusChoices((key) => taskList({ ...scope, status: key })) : [];
      if (mode === "review" && assignees?.size) {
        choices.push({ label: "全部标注员", link: taskList({ ...scope, assignee: undefined }) });
        for (const [id, name] of assignees) {
          choices.push({ label: name, hint: id, link: taskList({ ...scope, assignee: id }) });
        }
      }
      const summary = `${taskStates[status]}任务${assignee ? ` · 标注员 ${assignees?.get(assignee)}` : ""}${className ? ` · 类别 ${safe(className)}` : ""}`;
      return collection(
        [
          ["file_name", "文件名"],
          ["display_id", "编号"],
          ["status", "状态"],
          ["annotations", "标注"],
          ["predictions", "预测"],
          ["note", "提示"],
          ["assignee", "标注员"],
        ],
        page.items.map((task) => taskRow(task, scope, status)),
        { ...pagination, choices, summary, empty: "当前范围没有符合条件的任务" },
      );
    },
  };
}

type QueueBatch = MyBatchItem | ReviewingBatchItem;

async function queueIndex(read: Request, mode: Mode) {
  const path = `/dashboard/${mode === "annotate" ? "annotator" : "reviewer"}/batches`;
  const index = new Map<string, QueueBatch>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = (await read(path + query({ limit: 200, cursor, include_total: false }))) as
      | MyBatchListResponse
      | ReviewingBatchListResponse;
    cursor = pageInfo(page, cursor).nextCursor;
    if (cursor !== null) {
      check(!seen.has(cursor), "批次分页游标重复，请刷新后重试");
      seen.add(cursor);
    }
    for (const batch of page.items) {
      const id = uuid(batch?.batch_id);
      uuid(batch.project_id);
      check(
        typeof batch.batch_name === "string" &&
          typeof batch.batch_display_id === "string" &&
          typeof batch.project_name === "string",
      );
      check("status" in batch === (mode === "annotate"));
      count(batch.total_tasks);
      count(batch.review_tasks);
      count(batch.completed_tasks);
      if ("status" in batch) {
        check(typeof batch.status === "string");
        count(batch.in_progress_tasks ?? 0);
        count(batch.rejected_tasks);
      }
      index.set(id, batch);
    }
  } while (cursor !== null);
  return index;
}

function remaining(batch: QueueBatch) {
  return Math.max(0, batch.total_tasks - batch.completed_tasks - batch.review_tasks);
}

function queueRow(
  batch: QueueBatch,
  mode: Mode,
  status: Status,
  assignees?: Map<string, string>,
): Row {
  const { project_id: projectId, batch_id: batchId } = batch;
  const title = `${safe(batch.batch_display_id)} · ${safe(batch.batch_name)}`;
  const state =
    "status" in batch ? (batchStates.get(batch.status) ?? safe(batch.status)) : "审核中";
  const info = [
    ...facts("批次", {
      名称: batch.batch_name,
      编号: batch.batch_display_id,
      状态: state,
      项目: batch.project_name,
      批次ID: batchId,
      项目ID: projectId,
    }),
    ...facts("整批任务", {
      总数: batch.total_tasks,
      已通过: batch.completed_tasks,
      待审核: batch.review_tasks,
    }),
  ];
  if ("status" in batch) {
    const active = batch.in_progress_tasks ?? 0;
    const submitted = batch.completed_tasks + batch.review_tasks;
    info.push(
      ...facts("整批任务", {
        未开始: Math.max(0, remaining(batch) - active - batch.rejected_tasks),
        标注中: active,
        待重做: batch.rejected_tasks,
        已开始: active + submitted,
        已送审: submitted,
        "完成率（%）": batch.progress_pct,
      }),
      ...facts("审核", { 驳回反馈: batch.review_feedback, 审核时间: batch.reviewed_at }),
      ...memberFacts("审核员", batch.reviewer),
    );
  } else {
    info.push(
      ...facts("整批任务", { 待提交: remaining(batch) }),
      ...memberFacts("标注员", batch.annotator),
    );
  }
  return {
    id: batchId,
    values: {
      name: safe(batch.batch_name),
      project: safe(batch.project_name),
      display_id: safe(batch.batch_display_id),
      status: state,
      total: batch.total_tasks,
      review: batch.review_tasks,
      completed: batch.completed_tasks,
      remaining: remaining(batch),
      person: "status" in batch ? member(batch.reviewer) : member(batch.annotator),
    },
    facts: info,
    link: taskList({ projectId, batchId, mode, title, status, assignees }),
  };
}

export function queue(mode: Mode): Route {
  return personalBatches(mode, "", "");
}

const priority = ["annotating", "rejected", "active", "reviewing"];

function personalBatches(mode: Mode, search: string, status: Status): Route {
  const annotate = mode === "annotate";
  return {
    title: annotate ? "我的标注" : "我的审核",
    search: {
      label: "批次名、编号或项目",
      value: search,
      apply: (text) => personalBatches(mode, text.trim(), status),
    },
    async load(read, _cursor, actor) {
      checkQueue(mode, actor);
      const index = await queueIndex(read, mode);
      const needle = search.toLocaleLowerCase();
      const statusField = status && (`${status}_tasks` as const);
      let matchingTasks = 0;
      const groups = new Map<
        string,
        { name: string; pending: number; batches: QueueBatch[]; assignees: Map<string, string> }
      >();
      for (const batch of index.values()) {
        let group = groups.get(batch.project_id);
        if (!group) {
          group = { name: batch.project_name, pending: 0, batches: [], assignees: new Map() };
          groups.set(batch.project_id, group);
        }
        if (!("status" in batch) && batch.annotator)
          group.assignees.set(uuid(batch.annotator.id), member(batch.annotator));
        if (
          needle &&
          ![batch.batch_name, batch.batch_display_id, batch.project_name].some((text) =>
            text.toLocaleLowerCase().includes(needle),
          )
        )
          continue;
        if (statusField && "status" in batch) {
          const matched = batch[statusField] ?? 0;
          if (!matched) continue;
          matchingTasks += matched;
        }
        group.pending += annotate ? remaining(batch) : batch.review_tasks;
        group.batches.push(batch);
      }
      const items: Row[] = [];
      let pending = 0;
      for (const group of [...groups.values()].sort(
        (a, b) => b.pending - a.pending || a.name.localeCompare(b.name),
      )) {
        pending += group.pending;
        group.batches.sort((a, b) => {
          const rank =
            "status" in a && "status" in b
              ? priority.indexOf(a.status) - priority.indexOf(b.status)
              : b.review_tasks - a.review_tasks;
          return rank || a.batch_display_id.localeCompare(b.batch_display_id);
        });
        for (const batch of group.batches)
          items.push(queueRow(batch, mode, status, group.assignees));
      }
      return collection(
        [
          ["name", "批次"],
          ["project", "项目"],
          ["status", "状态"],
          ["review", "待审"],
          ["remaining", annotate ? "待标" : "未交"],
          ["completed", "通过"],
          ["total", "总数"],
          ["display_id", "编号"],
          ["person", annotate ? "审核员" : "标注员"],
        ],
        items,
        {
          choices: annotate
            ? statusChoices((key) => personalBatches(mode, search, key))
            : undefined,
          summary: `${items.length}/${index.size} 批 · 所列批次${status ? `${taskStates[status]} ${matchingTasks}` : `${annotate ? "待标" : "待审"} ${pending}`} 项`,
          empty:
            search || status ? "没有符合条件的批次" : annotate ? "暂无分派批次" : "暂无审核批次",
        },
      );
    },
  };
}
