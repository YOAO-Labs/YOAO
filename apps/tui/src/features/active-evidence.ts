import type { DetectionPrediction, MaskPrediction } from "@yoao/api-types";
import {
  arms,
  checkSnapshot,
  roundPage,
  sampleFor,
  taskLink,
  type ActiveRound,
  type Arm,
  type Sample,
  type Scope,
  type Task,
} from "./active-round.ts";
import { check, collection, count, facts, safe, uuid, type Row } from "./desk.ts";
import { fact, labelOf } from "./project-fields.ts";
import type { Request } from "./projects.ts";

type Features = {
  priority: number | null;
  low_confidence: number | null;
  ambiguity: number | null;
  detections: number;
  possible_truncation: boolean;
  minimum_instance_pixels?: number | null;
  total_instance_pixels_including_overlap?: number;
  overlap_run_visits?: number;
};
type Ranking = {
  ordinal: number;
  task_id: string;
  arm: Arm;
  rank: number;
  recommended: boolean;
  reason: string;
  features: Features;
  evidence_digest: string;
};
type Report = {
  round_id: string;
  attempt_id: string;
  spec_digest: string;
  report_digest: string;
  missing_signal_count: number;
  inference_dispatches: number;
  max_review_tasks: number;
  ranking: Ranking[];
};
type Candidate = {
  ordinal: number;
  task_id: string;
  status: string;
  disposition: "accepted" | "rejected" | null;
  decision_id: string | null;
  error_code: string | null;
  has_image: boolean;
  evidence:
    | (Pick<Sample, "ordinal" | "task_id" | "sha256" | "derived_sha256"> & {
        evidence_digest: string;
        produced_attempt_id: string;
        features: Features;
        predictions: (DetectionPrediction | MaskPrediction)[];
      })
    | null;
};

function sampleFacts(s: Sample) {
  return facts("冻结候选", {
    候选序号: s.ordinal,
    组别: arms[s.arm],
    任务ID: s.task_id,
    场景ID: s.scene_id,
    "原图尺寸（像素）": `${count(s.width)} × ${count(s.height)}`,
    原图字节数: s.size_bytes,
    "原图 SHA-256": s.sha256,
    "预处理 SHA-256": s.derived_sha256,
    同组来源数: s.group_task_ids.length,
    同组任务ID: s.group_task_ids.map(uuid).join("、"),
  });
}

function signalFacts(task: Task, f: Features) {
  const mask = task === "segment";
  const rows = facts("选样信号", {
    优先级: f.priority ?? "未知",
    [mask ? "实例低置信度" : "低置信度"]: f.low_confidence ?? "未知",
    [mask ? "跨类别原图掩码 IoU" : "跨类别框 IoU"]: f.ambiguity ?? "未知",
    [mask ? "实例数" : "检测数"]: count(f.detections),
    输出可能截断: f.possible_truncation,
  });
  if (mask)
    rows.push(
      ...facts("实例分割", {
        "最小实例（像素）": f.minimum_instance_pixels ?? "未知",
        "实例像素合计（含重叠）": f.total_instance_pixels_including_overlap,
        重叠计算游程访问次数: f.overlap_run_visits,
      }),
    );
  return rows;
}

function reason(task: Task, value: string) {
  const mask = task === "segment";
  return labelOf(
    {
      random_control: "随机对照",
      random_exploration: "随机探索",
      random_fallback: mask ? "零实例信号随机补位" : "无信号随机补位",
      overlapping_classes: mask ? "跨类别实例掩码重叠" : "跨类别框重叠",
      low_confidence: mask ? "实例置信度较低" : "低置信度",
    },
    value,
  );
}

function offerFacts(rank: Ranking, task: Task) {
  return facts("选样建议", {
    组内排名: rank.rank,
    建议: rank.recommended ? "计划内" : "备选",
    选样原因: reason(task, rank.reason),
    证据摘要: rank.evidence_digest,
  });
}

async function loadReport(r: ActiveRound, read: Request, path: string, attemptId: string) {
  const attempt = r.attempts.find((a) => a.id === attemptId);
  check(attempt?.has_report, "所选执行尝试不在最近记录中或已无报告，请重新选择");
  const result = (await read(`${path}/attempts/${uuid(attemptId)}/report`)) as Report;
  checkSnapshot(r, result);
  check(result.attempt_id === attemptId, "报告与执行尝试不符，请重新选择");
  check(Array.isArray(result.ranking) && result.ranking.length === r.spec.candidate_count);
  const seen = new Set<number>();
  for (const row of result.ranking) {
    check(
      !seen.has(row.ordinal) &&
        sampleFor(r, row).arm === row.arm &&
        count(row.rank) > 0 &&
        typeof row.recommended === "boolean",
      "报告的候选序号、分组或建议不符，请刷新轮次",
    );
    seen.add(row.ordinal);
  }
  return result;
}

export function report(scope: Scope, attemptId: string) {
  return roundPage(scope, "选样报告", async (r, task, read, path) => {
    const data = await loadReport(r, read, path, attemptId);
    const summary = facts("选样报告", {
      执行尝试ID: attemptId,
      轮次ID: r.id,
      报告摘要: data.report_digest,
      规格摘要: data.spec_digest,
      每组计划数: r.spec.batch_size,
      无信号候选数: count(data.missing_signal_count),
      推理派发次数: count(data.inference_dispatches),
      人工审核任务上限: data.max_review_tasks,
      优先级依据:
        task === "segment"
          ? "取实例低置信度和跨类别原图掩码 IoU 的较大值，不是像素概率或 AP"
          : "取检测框低置信度和跨类别框 IoU 的较大值",
      随机对照: "评分前独立分组；零检测或零实例只表示缺少信号",
      解释范围: "仅解释选样，不是标注真值，也不证明质量或效率收益",
    });
    const rows = data.ranking.map(
      (rank): Row => ({
        id: rank.task_id,
        values: {
          arm: `${arms[rank.arm]} #${rank.rank}`,
          offer: rank.recommended ? "计划内" : "备选",
          reason: reason(task, rank.reason),
          ordinal: rank.ordinal,
          priority: safe(rank.features.priority ?? "未知"),
          detections: count(rank.features.detections),
        },
        facts: [
          ...offerFacts(rank, task),
          ...signalFacts(task, rank.features),
          ...sampleFacts(r.spec.samples[rank.ordinal]),
          ...summary,
        ],
        link: taskLink(r.project_id, rank.task_id),
      }),
    );
    return collection(
      [
        ["arm", "组别 / 排名"],
        ["offer", "建议"],
        ["reason", "选样原因"],
        ["ordinal", "候选序号"],
        ["priority", "优先级"],
        ["detections", task === "segment" ? "实例数" : "检测数"],
      ],
      rows,
      {
        summary: `每组计划 ${r.spec.batch_size} 张 · ${data.missing_signal_count} 个候选无信号 · 计划内不代表已接纳`,
        empty: "本次报告没有候选排名",
      },
    );
  });
}

function evidenceFacts(task: Task, sample: Sample, c: Candidate, rank?: Ranking) {
  const e = c.evidence;
  check((c.status === "succeeded") === (e !== null), "候选状态与证据不符，请刷新轮次");
  if (!e) return [];
  check(
    e.task_id === sample.task_id &&
      e.ordinal === sample.ordinal &&
      e.sha256 === sample.sha256 &&
      e.derived_sha256 === sample.derived_sha256 &&
      (!rank || rank.evidence_digest === e.evidence_digest),
    "候选证据与冻结样本或报告不符，请刷新轮次",
  );
  check(Array.isArray(e.predictions) && e.predictions.length === e.features.detections);
  const result = [
    fact("产生证据的尝试ID", uuid(e.produced_attempt_id)),
    fact("证据摘要", e.evidence_digest),
    ...signalFacts(task, e.features),
  ];
  for (const p of e.predictions) {
    check((task === "segment") === "rle" in p, "候选证据与选样任务不符，请刷新轮次");
    const label = `#${count(p.index)} · 类别 ${count(p.class_index)} · 置信度 ${safe(p.score)}`;
    if ("rle" in p) {
      check(
        p.rle?.size?.[0] === sample.height && p.rle.size[1] === sample.width,
        "实例尺寸与冻结原图不符，请刷新轮次",
      );
      result.push(
        fact(label, `${count(p.area_pixels)} 像素 · SHA-256 ${safe(p.mask_sha256)}`, "实例"),
      );
    } else {
      check(Array.isArray(p.xyxy) && p.xyxy.length === 4 && p.xyxy.every(Number.isFinite));
      result.push(fact(label, p.xyxy.join(", "), "检测框 xyxy"));
    }
  }
  return result;
}

export function candidates(scope: Scope) {
  return roundPage(scope, "候选证据", async (r, task, read, path) => {
    const data = (await read(`${path}/candidates`)) as { items: Candidate[] };
    check(
      Array.isArray(data?.items) && data.items.length === r.spec.candidate_count,
      "候选数与冻结记录不符，请刷新轮次",
    );
    const attempt = r.attempts.find((a) => a.id === r.current_attempt_id);
    const current = attempt?.has_report ? await loadReport(r, read, path, attempt.id) : null;
    const offers = new Map(current?.ranking.map((item) => [item.ordinal, item]));
    const rows = data.items.map((c, index): Row => {
      const s = sampleFor(r, c);
      check(
        index === c.ordinal && typeof c.has_image === "boolean",
        "候选序号或图片记录不符，请刷新轮次",
      );
      const rank = offers.get(c.ordinal);
      const status = labelOf(
        { pending: "等待中", inflight: "推理中", succeeded: "成功", failed: "失败" },
        c.status,
      );
      const decision =
        c.disposition == null
          ? "未决策"
          : labelOf({ accepted: "已接纳", rejected: "已拒绝" }, c.disposition);
      const offer = rank ? (rank.recommended ? "计划内" : "备选") : "暂无报告";
      return {
        id: s.task_id,
        values: {
          ordinal: `序号 ${c.ordinal} · ${arms[s.arm]}`,
          status,
          offer,
          decision,
          error: safe(c.error_code),
        },
        link: taskLink(r.project_id, s.task_id),
        facts: [
          ...facts("候选", {
            候选序号: c.ordinal,
            推理状态: status,
            人工决策: decision,
            决策ID: c.decision_id == null ? null : uuid(c.decision_id),
            错误代码: c.error_code,
            有冻结图片: c.has_image,
            当前报告尝试ID: current?.attempt_id,
          }),
          ...(rank ? offerFacts(rank, task) : [fact("选样建议", offer)]),
          ...sampleFacts(s),
          ...evidenceFacts(task, s, c, rank),
        ],
      };
    });
    return collection(
      [
        ["ordinal", "候选序号 / 组别"],
        ["status", "推理"],
        ["offer", "当前建议"],
        ["decision", "人工决策"],
        ["error", "错误代码"],
      ],
      rows,
      {
        summary: "序号从 0 开始 · 预测仅解释选样 · 接纳后仍须分派、标注与审核",
        empty: "本轮没有冻结候选",
      },
    );
  });
}
