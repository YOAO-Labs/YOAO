import type { DecisionCreate, EvaluationAggregate, EvaluationReference } from "@yoao/api-types";
import {
  arms,
  checkSnapshot,
  readPage,
  roundPage,
  sampleFor,
  taskLink,
  type ActiveRound,
  type Arm,
  type Scope,
} from "./active-round.ts";
import { check, collection, count, facts, safe, uuid, type Route, type Row } from "./desk.ts";
import { fact, labelOf, section, sections } from "./project-fields.ts";

type Receipt<T> = {
  id: string;
  request_id: string;
  created_at: string;
  snapshot_digest: string;
  snapshot: T & { round_id: string; spec_digest: string };
};
type Decision = Receipt<{
  attempt_id: string;
  report_digest: string;
  ordinals: number[];
  tasks: { ordinal: number; task_id: string; sha256: string; arm: Arm }[];
  batch: { id: string; display_id: string; name: string } | null;
  current_exclusions: {
    references: { kind: "dataset" | "evaluation"; id: string; digest: string }[];
  } | null;
}> &
  Pick<DecisionCreate, "action"> & { accepted_batch_id: string | null };

type Time = { recorded_ms: number | null; coverage: string };
type Observation = {
  arm: Arm;
  planned_tasks: number;
  accepted_tasks: number;
  reviewed_tasks: number;
  reviewer_rejection_count: number;
  correction_count: number | null;
  effort: {
    annotate: Time;
    review: Time;
    qualified_event_count: number;
    ignored_event_count: number;
  };
  tasks: {
    task_id: string;
    status: string;
    reviewed: boolean;
    reviewed_at: string | null;
    annotation_count: number;
  }[];
};
type Metrics = Pick<EvaluationAggregate, "tp" | "fp" | "fn" | "precision" | "recall" | "f1">;
type Feedback = Receipt<{
  observed_at: string;
  arms: Observation[];
  evaluations: {
    comparable: boolean;
    reasons: string[];
    references: (EvaluationReference & {
      name: string;
      status: string;
      complete: boolean;
      role: string;
      report_sha256: string;
      model_ref: { project_id: string };
      aggregate: Metrics | null;
    })[];
    delta_second_minus_first: Metrics | null;
  };
  limitations: string[];
}>;

const boundary = "接纳只将任务加入普通草稿批次，仍须分派、标注与审核";
const limits = "会话时间仅为部分记录，不能据此判断效率或因果收益";

function receiptFacts(item: Decision | Feedback) {
  return facts("快照", {
    记录ID: uuid(item.id),
    请求ID: uuid(item.request_id),
    记录时间: item.created_at,
    轮次ID: item.snapshot.round_id,
    规格摘要: item.snapshot.spec_digest,
    快照摘要: item.snapshot_digest,
  });
}

function decisionRow(r: ActiveRound, item: Decision): Row {
  const s = item.snapshot;
  const accepted = item.action === "accept";
  check(
    (accepted || item.action === "reject") &&
      accepted === (s.batch !== null) &&
      (item.accepted_batch_id === null || item.accepted_batch_id === s.batch?.id),
    "决策与批次不符，请刷新记录",
  );
  check(Array.isArray(s.tasks) && s.tasks.length > 0 && s.tasks.length === s.ordinals.length);
  const action = accepted ? "接纳" : "拒绝";
  const batch = s.batch
    ? `${safe(s.batch.display_id)} · ${safe(s.batch.name)}${item.accepted_batch_id ? "" : "（已删除）"}`
    : "—";
  const fields = facts("人工决策", {
    决策: action,
    任务数: s.tasks.length,
    批次: batch,
    历史批次ID: s.batch && uuid(s.batch.id),
    执行尝试ID: uuid(s.attempt_id),
    报告摘要: s.report_digest,
    接纳范围: boundary,
  });
  for (const [index, t] of s.tasks.entries()) {
    const sample = sampleFor(r, t);
    check(
      s.ordinals[index] === t.ordinal && sample.sha256 === t.sha256 && sample.arm === t.arm,
      "决策任务与冻结候选不符，请刷新轮次",
    );
    fields.push(fact(`序号 ${t.ordinal} · ${arms[t.arm]}`, t.task_id, "涉及任务"));
  }
  return {
    id: item.id,
    values: { action, tasks: s.tasks.length, batch, created_at: safe(item.created_at) },
    facts: [...fields, ...receiptFacts(item)],
  };
}

function decisionLinks(projectId: string, item: Decision) {
  const s = item.snapshot;
  const rows: Row[] = [];
  if (s.batch)
    rows.push(
      section(
        "batch",
        item.accepted_batch_id ? "接纳批次" : "历史批次（已删除）",
        `${safe(s.batch.display_id)} · ${safe(s.batch.name)}`,
        facts("决策时批次", {
          批次ID: s.batch.id,
          批次编号: s.batch.display_id,
          名称: s.batch.name,
        }),
        item.accepted_batch_id
          ? { kind: "batch", projectId, batchId: uuid(item.accepted_batch_id) }
          : undefined,
      ),
    );
  for (const t of s.tasks)
    rows.push(
      section(
        t.task_id,
        `序号 ${t.ordinal} · ${arms[t.arm]}`,
        t.task_id,
        facts("决策任务", {
          任务ID: t.task_id,
          候选序号: t.ordinal,
          组别: arms[t.arm],
          "原图 SHA-256": t.sha256,
        }),
        taskLink(projectId, t.task_id),
      ),
    );
  for (const ref of s.current_exclusions?.references ?? []) {
    check(ref.kind === "dataset" || ref.kind === "evaluation");
    const version = ref.kind === "dataset";
    const id = uuid(ref.id);
    rows.push(
      section(
        `${ref.kind}:${id}`,
        version ? "排除依据 · 训练版本" : "排除依据 · 独立评估",
        id,
        facts("接纳时排除依据", { 来源ID: id, 来源摘要: ref.digest }),
        { kind: version ? "version" : "evaluation", projectId, id },
      ),
    );
  }
  return rows;
}

function metrics(group: string, value: Metrics) {
  return facts(group, {
    TP: value.tp ?? "未知",
    FP: value.fp ?? "未知",
    FN: value.fn ?? "未知",
    精确率: value.precision ?? "未知",
    召回率: value.recall ?? "未知",
    F1: value.f1 ?? "未知",
  });
}

function observedTime(t: Time) {
  const coverage = labelOf({ partial: "部分记录", unknown: "未知" }, t.coverage);
  return `${t.recorded_ms === null ? "未知" : `${count(t.recorded_ms)} ms`}（${coverage}）`;
}

function feedbackRow(r: ActiveRound, item: Feedback): Row {
  const s = item.snapshot;
  const e = s.evaluations;
  check(Array.isArray(s.arms) && Array.isArray(e?.references) && typeof e.comparable === "boolean");
  const fields = facts("观察", { 观察时间: s.observed_at, 统计范围: limits });
  const values: Row["values"] = { observed: safe(s.observed_at), comparable: safe(e.comparable) };
  for (const a of s.arms) {
    check(
      Object.hasOwn(arms, a.arm) &&
        Array.isArray(a.tasks) &&
        count(a.accepted_tasks) === a.tasks.length,
    );
    for (const t of a.tasks)
      check(
        r.spec.samples.some((sample) => sample.task_id === t.task_id && sample.arm === a.arm),
        "反馈任务与冻结分组不符，请刷新轮次",
      );
    values[a.arm] =
      `${a.accepted_tasks}/${count(a.planned_tasks)} · 审核 ${count(a.reviewed_tasks)}`;
    fields.push(
      ...facts(arms[a.arm], {
        接纳任务数: a.accepted_tasks,
        计划任务数: a.planned_tasks,
        已审核任务数: a.reviewed_tasks,
        审核驳回记录数: count(a.reviewer_rejection_count),
        纠正次数: a.correction_count ?? "未知",
        记录标注时间: observedTime(a.effort.annotate),
        记录审核时间: observedTime(a.effort.review),
        有效会话记录数: a.effort.qualified_event_count,
        忽略会话记录数: a.effort.ignored_event_count,
      }),
    );
  }
  fields.push(fact("后续评估可比", e.comparable));
  for (const reason of e.reasons) fields.push(fact("比较说明", reason));
  for (const [i, ref] of e.references.entries()) {
    check(ref.model_ref?.project_id === r.project_id, "后续评估与项目不符，请刷新记录");
    fields.push(
      ...facts(`后续评估 ${i + 1}`, {
        名称: ref.name,
        评估ID: uuid(ref.evaluation_id),
        执行尝试ID: uuid(ref.attempt_id),
      }),
    );
  }
  if (e.delta_second_minus_first) {
    check(e.comparable && e.references.length === 2, "评估不满足比较条件，请刷新记录");
    fields.push(...metrics("变化（第二份减第一份）", e.delta_second_minus_first));
  }
  for (const note of s.limitations) fields.push(fact("统计限制", note));
  return { id: item.id, values, facts: [...fields, ...receiptFacts(item)] };
}

function feedbackLinks(projectId: string, item: Feedback) {
  const rows: Row[] = [];
  for (const a of item.snapshot.arms) {
    for (const t of a.tasks) {
      const status = labelOf(
        {
          pending: "待标注",
          in_progress: "标注中",
          review: "待审核",
          rejected: "待重做",
          completed: "已完成",
          skipped: "已跳过",
        },
        t.status,
      );
      rows.push(
        section(
          t.task_id,
          `${arms[a.arm]} · 任务`,
          `${status} · 审核 ${safe(t.reviewed)} · 标注数 ${count(t.annotation_count)}`,
          facts("观察时任务", {
            任务ID: t.task_id,
            状态: status,
            是否已审核: t.reviewed,
            审核时间: t.reviewed_at,
            标注数: t.annotation_count,
            观察时间: item.snapshot.observed_at,
          }),
          taskLink(projectId, t.task_id),
        ),
      );
    }
  }
  for (const [i, ref] of item.snapshot.evaluations.references.entries()) {
    rows.push(
      section(
        `evaluation:${i}`,
        `后续评估 ${i + 1}`,
        safe(ref.name),
        [
          ...facts("观察时评估", {
            名称: ref.name,
            评估ID: ref.evaluation_id,
            执行尝试ID: ref.attempt_id,
            状态: ref.status,
            用途: ref.role,
            完整: ref.complete,
            "报告 SHA-256": ref.report_sha256,
          }),
          ...(ref.aggregate ? metrics("评估指标", ref.aggregate) : []),
        ],
        { kind: "evaluation", projectId, id: ref.evaluation_id },
      ),
    );
  }
  return rows;
}

export function history(
  scope: Scope,
  kind: "decisions" | "feedback",
  selected?: { cursor: string | null; id: string; digest: string },
): Route {
  const decisions = kind === "decisions";
  const title = decisions ? "人工决策" : "人工反馈";
  const summary = decisions ? boundary : limits;
  return roundPage(
    scope,
    selected ? `${title}详情` : `${title}记录`,
    async (r, _task, read, path, cursor) => {
      const { items, page } = await readPage<Decision | Feedback>(
        read,
        `${path}/${kind}`,
        selected ? selected.cursor : cursor,
      );
      function project(item: Decision | Feedback) {
        checkSnapshot(r, item.snapshot);
        check(decisions === "action" in item && typeof item.snapshot_digest === "string");
        return "action" in item ? decisionRow(r, item) : feedbackRow(r, item);
      }
      if (selected) {
        const item = items.find((value) => value.id === selected.id);
        check(item?.snapshot_digest === selected.digest, "记录已变化或移出本页，请返回并刷新列表");
        const row = project(item);
        const links =
          "action" in item ? decisionLinks(r.project_id, item) : feedbackLinks(r.project_id, item);
        return sections(
          [section("snapshot", `${title}快照`, safe(item.created_at), row.facts), ...links],
          summary,
        );
      }
      const rows = items.map((item) => {
        const row = project(item);
        row.link = history(scope, kind, { cursor, id: row.id, digest: item.snapshot_digest });
        return row;
      });
      return collection(
        decisions
          ? [
              ["action", "决策"],
              ["tasks", "任务数"],
              ["batch", "批次"],
              ["created_at", "决策时间"],
            ]
          : [
              ["observed", "观察时间"],
              ["active", "主动建议"],
              ["random_control", "随机对照"],
              ["comparable", "评估可比"],
            ],
        rows,
        {
          ...page,
          summary: decisions ? summary : `接纳/计划 · ${summary}`,
          empty: decisions ? "尚未接纳或拒绝候选" : "尚无人工反馈快照，不能推断收益",
        },
      );
    },
  );
}
