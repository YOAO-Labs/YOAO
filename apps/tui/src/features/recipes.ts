import type {
  LearningPolicyOut,
  LearningTriggerOut,
  LearningTriggerPage,
  ProjectOut,
} from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
import { learningPolicyActions } from "./ai-writes.ts";
import {
  check,
  collection,
  count,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";
import { lineage, originRows, snapshotRows, versionRow, type Snapshot } from "./recipe-library.ts";
import { parameterFacts, tasks } from "./recipe-options.ts";

export { recipes, recipe } from "./recipe-library.ts";
export { trainingOptions } from "./recipe-options.ts";
export { studies, study } from "./recipe-studies.ts";

type Task = NonNullable<LearningPolicyOut["task"]>;
const statuses = {
  disabled: "已关闭",
  waiting: "等待变化",
  building: "冻结数据中",
  active: "自动实验进行中",
  cooldown: "冷却中",
  invalid_data: "数据需处理",
  suspended: "已停止触发",
  failed: "失败待处理",
  succeeded: "训练完成",
  cancelled: "已取消",
  queued: "实验排队中",
  running: "实验进行中",
  skipped: "未触发训练",
};

async function triggers(read: Request, projectId: string, task: Task, cursor: string | null) {
  const data = (await read(
    `/projects/${projectId}/learning-policy/triggers${query({ task, limit, cursor })}`,
  )) as LearningTriggerPage;
  const info = pageInfo(data, cursor);
  return { items: data.items, info };
}

function triggerFacts(t: LearningTriggerOut, task: Task) {
  return facts("自动触发", {
    任务: tasks[task],
    记录ID: uuid(t.id),
    策略修订: count(t.policy_revision),
    状态: labelOf(statuses, t.status),
    原因: t.message,
    变化样本数: count(t.changed_samples),
    冻结版本ID: uuid(t.dataset_id),
    实验ID: t.run_id == null ? null : uuid(t.run_id),
    候选摘要: t.candidate_digest,
    训练分区摘要: t.train_digest,
    验证分区摘要: t.validation_digest,
    创建时间: t.created_at,
    完成时间: t.completed_at,
  });
}

function trigger(projectId: string, task: Task, cursor: string | null, id: string): Route {
  return learningPage(projectId, "自动触发详情", async (read) => {
    const { items } = await triggers(read, projectId, task, cursor);
    const t = items.find((item) => item.id === id);
    check(t, "触发记录已不在此页，请返回并刷新历史");
    const rows = [
      section("result", "触发结果", safe(t.message), triggerFacts(t, task)),
      versionRow(projectId, t.dataset_id, "冻结数据版本"),
      lineage(projectId, "dataset", t.dataset_id, "数据版本谱系"),
    ];
    if (t.run_id != null) {
      rows.push(
        section("run", "训练实验", t.run_id, facts("实验", { 实验ID: t.run_id }), {
          kind: "run",
          projectId,
          id: t.run_id,
        }),
        lineage(projectId, "run", t.run_id, "实验谱系"),
      );
    }
    return sections(
      rows,
      `${tasks[task]} · 策略修订 ${t.policy_revision} · ${labelOf(statuses, t.status)}`,
    );
  });
}

function history(projectId: string, task: Task): Route {
  return learningPage(projectId, "自动触发记录", async (read, cursor) => {
    const { items, info } = await triggers(read, projectId, task, cursor);
    return collection(
      [
        ["revision", "策略修订"],
        ["status", "状态"],
        ["reason", "原因"],
        ["changed", "变化样本数"],
        ["created_at", "创建时间"],
      ],
      items.map((t) => ({
        id: t.id,
        values: {
          revision: t.policy_revision,
          status: labelOf(statuses, t.status),
          reason: safe(t.message),
          changed: t.changed_samples,
          created_at: safe(t.created_at),
        },
        facts: triggerFacts(t, task),
        link: trigger(projectId, task, cursor, t.id),
      })),
      { ...info, summary: tasks[task], empty: `${tasks[task]}暂无自动触发记录` },
    );
  });
}

function policyRows(projectId: string, task: Task, p: LearningPolicyOut): Row[] {
  check(
    p.project_id === projectId && (p.task ?? "detect") === task,
    "自动训练策略与所选项目或任务不一致",
  );
  const c = p.config;
  const parent = uuid(c.parent_id);
  const batch = c.batch_id == null ? null : uuid(c.batch_id);
  const rows = [
    section(
      "policy",
      "自动训练策略",
      `${labelOf(statuses, p.state)} · ${safe(p.message)}`,
      facts("策略", {
        任务: tasks[task],
        策略ID: uuid(p.id),
        修订号: count(p.revision),
        启用: p.enabled,
        状态: labelOf(statuses, p.state),
        原因: p.message,
        创建人ID: p.creator_id,
        上次检查: p.last_checked_at,
        下次检查: p.next_check_at,
        上次启动: p.last_started_at,
        暂停重试的训练分区摘要: p.blocked_train_digest,
      }),
    ),
    section(
      "scope",
      "触发范围",
      batch ? `批次 ${batch}` : "不限定批次",
      facts("触发条件", {
        范围: batch ?? "不限定批次",
        变化样本门槛: c.min_changed_samples,
        "检查间隔（分钟）": c.check_interval_minutes,
        "冷却时间（分钟）": c.cooldown_minutes,
        数据桥接: c.bridge,
        初始划分版本ID: parent,
        成功基线版本ID: p.baseline_dataset_id ?? "尚无，首轮统计当前合格训练样本",
      }),
      batch ? { kind: "batch", projectId, batchId: batch } : undefined,
    ),
    versionRow(projectId, parent, "初始划分版本"),
  ];
  if (p.baseline_dataset_id != null)
    rows.push(versionRow(projectId, p.baseline_dataset_id, "最近成功基线"));
  rows.push(lineage(projectId, "dataset", p.baseline_dataset_id ?? parent, "当前划分来源谱系"));
  if (c.parameters)
    rows.push(
      section(
        "parameters",
        "基础训练参数",
        "策略保存值",
        parameterFacts("基础训练参数", c.parameters as Record<string, unknown>),
      ),
    );
  return [
    ...rows,
    ...originRows(projectId, c.origin as Record<string, unknown> | undefined),
    ...snapshotRows(
      projectId,
      {
        ...(c.template as Snapshot),
        configuration: c.configuration as Snapshot["configuration"],
        initialization: c.initialization as Snapshot["initialization"],
      },
      p.initialization_model_id,
    ),
  ];
}

function policy(projectId: string, selected?: Task): Route {
  return learningPage(projectId, "自动训练", async (read, _cursor, actor) => {
    const project = (await read(`/projects/${projectId}`)) as ProjectOut;
    check(project?.id === projectId, "项目与当前选择不符");
    const enabled = project.tool_bindings;
    const available = (Object.keys(tasks) as Task[]).filter(
      (task) =>
        (project.data_type ?? "image") === "image" &&
        enabled?.[task === "detect" ? "bbox" : "region"]?.enabled,
    );
    const task = selected ?? available[0];
    if (!available.length) return sections([], "自动训练仅支持已启用目标检测或实例分割的图片项目");
    check(available.includes(task), "当前任务工具已停用，请重新进入自动训练");
    const p = (await read(
      `/projects/${projectId}/learning-policy${query({ task })}`,
    )) as LearningPolicyOut | null;
    const rows = p ? policyRows(projectId, task, p) : [];
    rows.splice(
      p ? 1 : 0,
      0,
      section(
        "history",
        "自动触发记录",
        `${tasks[task]} · 查看各修订的触发结果`,
        facts("范围", { 任务: tasks[task] }),
        history(projectId, task),
      ),
    );
    const actions = learningPolicyActions(projectId, task, p, actor);
    return {
      ...sections(
        rows,
        `${tasks[task]} · ${p ? `修订 ${p.revision} · ${p.enabled ? "已启用" : "已关闭"}` : "尚未配置策略"}`,
      ),
      choices: available
        .filter((key) => key !== task)
        .map((key) => ({ label: tasks[key], link: policy(projectId, key) })),
      ...(actions.length ? { actions } : {}),
    };
  });
}

export function automation(projectId: string): Route {
  return policy(projectId);
}
