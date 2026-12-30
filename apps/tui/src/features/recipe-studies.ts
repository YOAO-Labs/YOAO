import type { TrainingStudyCreate } from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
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
import { labelOf, section } from "./project-fields.ts";
import { lineage, originRows, versionRow } from "./recipe-library.ts";
import { parameterFacts } from "./recipe-options.ts";

type Summary = {
  id: string;
  name: string;
  status: string;
  message: string | null;
  scheduling: boolean;
  created_at: string;
};
type StudyPage = {
  items: (Summary & { trial_count: number })[];
  total?: number | null;
  next_cursor?: string | null;
  has_more: boolean;
};
type Planned = {
  id: string;
  ordinal: number;
  config_digest: string;
  values: Record<string, unknown>;
};
type Trial = Planned & {
  planned_epochs: number;
  run_id: string | null;
  status: string;
  actual_epochs: number | null;
  completion: "unknown" | "target_reached" | "early_stopped" | null;
  queue_seconds: number | null;
  lease_seconds: number | null;
  native_seconds: number;
  native_time_unknown: boolean;
  result_error: string | null;
  result: {
    value: number;
    compatibility_digest: string;
    attempt_id: string;
    report_sha256: string;
    weights_sha256: string;
  } | null;
};
type Study = Summary & {
  project_id: string;
  plan_digest: string;
  plan: Pick<TrainingStudyCreate, "objective" | "direction" | "budgets" | "grid"> & {
    study_id: string;
    policy_digest: string;
    planned_epochs: number;
    origin: Record<string, unknown> | null;
    trials: (Planned & {
      config: {
        dataset_id: string;
        framework: string;
        framework_version: string;
        base_model: { id: string };
      };
    })[];
  };
  accounting: {
    consumed_seconds: number;
    reserved_seconds: number;
    remaining_seconds: number;
    overrun_seconds: number;
    unknown_attempt_ids: string[];
  };
  trials: Trial[];
  rankings: { compatibility_digest: string; trial_ids: string[] }[];
};

const statuses = {
  active: "进行中",
  completed: "已完成",
  cancelled: "已取消",
  cancelling: "正在停止",
  blocked: "已暂停",
  budget_exhausted: "预算已用尽",
  pending: "尚未放行",
  skipped: "已跳过",
  queued: "排队中",
  preparing: "准备数据",
  training: "训练中",
  evaluating: "评估中",
  uploading: "保存产物",
  lost: "执行器失联",
  succeeded: "训练完成",
  failed: "训练失败",
};

function studyFacts(item: Summary, trialCount: number) {
  return facts("参数搜索", {
    名称: item.name,
    搜索ID: item.id,
    状态: labelOf(statuses, item.status),
    继续调度: item.scheduling,
    说明: item.message,
    组合数: trialCount,
    创建时间: item.created_at,
  });
}

export function studies(projectId: string): Route {
  return learningPage(projectId, "参数搜索", async (read, cursor) => {
    const data = (await read(
      `/projects/${projectId}/training-studies${query({ limit, cursor })}`,
    )) as StudyPage;
    const info = pageInfo(data, cursor);
    return collection(
      [
        ["name", "搜索名称"],
        ["status", "状态"],
        ["trials", "组合数"],
        ["reason", "说明"],
        ["created_at", "创建时间"],
      ],
      data.items.map(
        (s): Row => ({
          id: uuid(s.id),
          values: {
            name: safe(s.name),
            status: labelOf(statuses, s.status),
            trials: count(s.trial_count),
            reason: safe(s.message),
            created_at: safe(s.created_at),
          },
          facts: studyFacts(s, s.trial_count),
          link: { kind: "study", projectId, id: s.id },
        }),
      ),
      { ...info, empty: "此项目暂无参数搜索" },
    );
  });
}

function nativeTime(t: Trial) {
  if (t.native_time_unknown) return "未知，不能按零结算";
  if (t.status === "pending" || t.status === "skipped") return "尚未启动";
  if (!["succeeded", "failed", "cancelled"].includes(t.status)) return "等待退出结算";
  return `${safe(t.native_seconds)} 秒`;
}

function trialRow(projectId: string, t: Trial, objective: string, rank?: string): Row {
  const { result } = t;
  const status = labelOf(statuses, t.status);
  const target = result ? `${safe(result.value)}${rank ? ` · ${rank}` : ""}` : safe(t.result_error);
  const runId = t.run_id == null ? null : uuid(t.run_id);
  const time = nativeTime(t);
  return {
    id: uuid(t.id),
    values: {
      name: `试验 ${count(t.ordinal)}`,
      status,
      summary: target,
      planned: count(t.planned_epochs),
      actual: safe(t.actual_epochs),
      time,
    },
    facts: [
      ...facts("试验", {
        序号: t.ordinal,
        试验ID: t.id,
        实验ID: runId,
        状态: status,
        配置摘要: t.config_digest,
        计划轮数: t.planned_epochs,
        最新完成轮次: t.actual_epochs ?? "未知",
        完成情况:
          t.completion &&
          labelOf(
            { unknown: "未知", target_reached: "达到目标轮数", early_stopped: "提前停止" },
            t.completion,
          ),
        "累计排队（秒）": t.queue_seconds,
        "累计占用（秒）": t.lease_seconds,
        原生时间: time,
      }),
      ...parameterFacts("试验参数", t.values),
      ...facts("最终评估", {
        目标指标: objective,
        原始值: result?.value,
        组内排名: rank,
        无法排名原因: t.result_error,
      }),
      ...(result
        ? facts("评估身份", {
            尝试ID: uuid(result.attempt_id),
            兼容性摘要: result.compatibility_digest,
            报告摘要: result.report_sha256,
            权重摘要: result.weights_sha256,
          })
        : []),
    ],
    link: runId ? { kind: "run", projectId, id: runId } : undefined,
  };
}

export function study(projectId: string, id: string): Route {
  return learningPage(projectId, "参数搜索详情", async (read) => {
    const s = (await read(`/projects/${projectId}/training-studies/${uuid(id)}`)) as Study;
    check(
      s?.id === id && s.project_id === projectId && s.plan?.study_id === id,
      "参数搜索与当前项目或计划不符",
    );
    const { plan, accounting: time } = s;
    const { budgets } = plan;
    const trials = new Map(s.trials.map((t) => [t.id, t]));
    check(
      trials.size === s.trials.length && trials.size === plan.trials.length && trials.size > 0,
      "试验与搜索计划不符",
    );
    const config = plan.trials[0].config;
    for (const planned of plan.trials) {
      const t = trials.get(planned.id);
      check(
        t &&
          t.ordinal === planned.ordinal &&
          t.config_digest === planned.config_digest &&
          planned.config.dataset_id === config.dataset_id,
        "试验与冻结计划不符，请刷新搜索详情",
      );
    }
    const rank = new Map<string, string>();
    for (const [index, group] of s.rankings.entries()) {
      for (const [place, trialId] of group.trial_ids.entries()) {
        const result = trials.get(trialId)?.result;
        check(
          result &&
            Number.isFinite(result.value) &&
            result.compatibility_digest === group.compatibility_digest &&
            !rank.has(trialId),
          "排名与试验评估身份不一致",
        );
        rank.set(trialId, `第 ${index + 1} 组 · 第 ${place + 1} 名`);
      }
    }
    const unknown = time.unknown_attempt_ids.map(uuid);
    const status = labelOf(statuses, s.status);
    const rows: Row[] = [
      {
        id: "plan",
        values: {
          name: "搜索计划",
          status,
          summary: safe(s.message),
          planned: count(plan.planned_epochs),
        },
        facts: [
          ...studyFacts(s, trials.size),
          ...facts("计划", {
            目标指标: plan.objective,
            方向: labelOf({ maximize: "最大化" }, plan.direction),
            计划总轮数: plan.planned_epochs,
            计划摘要: s.plan_digest,
            预算策略摘要: plan.policy_digest,
            训练器: config.framework,
            版本: config.framework_version,
            基础模型: config.base_model.id,
            数据版本ID: config.dataset_id,
            可比组数: s.rankings.length,
            入榜试验数: rank.size,
          }),
          ...parameterFacts("搜索网格", plan.grid),
        ],
      },
      section(
        "accounting",
        "原生时间预算",
        unknown.length
          ? `${unknown.length} 次执行时间未知`
          : `余额 ${safe(time.remaining_seconds)} 秒`,
        [
          ...facts("上限", {
            试验数: budgets.max_trials,
            计划轮数: budgets.max_planned_epochs,
            "原生时间（秒）": budgets.max_native_seconds,
          }),
          ...facts("原生时间（秒）", {
            已结算: time.consumed_seconds,
            已预留: time.reserved_seconds,
            余额: time.remaining_seconds,
            已超出: time.overrun_seconds,
            时间未知的尝试ID: unknown.join("、"),
          }),
        ],
      ),
      ...s.trials.map((t) => trialRow(projectId, t, plan.objective, rank.get(t.id))),
      versionRow(projectId, config.dataset_id, "冻结数据版本"),
      lineage(projectId, "dataset", config.dataset_id, "数据版本谱系"),
      ...originRows(projectId, plan.origin),
    ];
    for (const t of s.trials) {
      if (t.result)
        rows.push(
          lineage(projectId, "attempt", t.result.attempt_id, `试验 ${t.ordinal} 的尝试谱系`),
        );
    }
    return collection(
      [
        ["name", "栏目 / 试验"],
        ["status", "状态"],
        ["summary", "目标值与组内排名 / 说明"],
        ["planned", "计划轮数"],
        ["actual", "完成轮次"],
        ["time", "原生时间"],
      ],
      rows,
      {
        summary: `${safe(s.name)} · ${safe(plan.objective)} · ${rank.size ? "仅在兼容组内排名" : "暂无可排名结果"}`,
      },
    );
  });
}
