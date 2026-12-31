import type {
  EvaluationAggregate,
  EvaluationSampleResult,
  EvaluationSpec,
  FrozenEvaluationSample,
  MaskEvaluationAggregate,
} from "@yoao/api-types";
import { check, count, facts, safe, type Row } from "./desk.ts";
import { fact, labelOf, section } from "./project-fields.ts";

export const errors = {
  false_positive: "误检 FP",
  false_negative: "漏检 FN",
  confusion: "类别混淆",
  localization: "定位偏差",
  failed: "样本失败",
};

export function frozenProfile(spec: EvaluationSpec) {
  const { profile, model_ref: model, evaluator, preprocessing } = spec;
  const { imgsz, max_det, nms, agnostic_nms, augment, batch } = profile.options;
  return section(
    "qualification",
    "评估时的推理资格",
    `${safe(profile.implementation)} · ${safe(profile.effective_device)}`,
    [
      fact("口径", "仅本次评估的冻结记录，不代表当前部署资格或可用性"),
      ...facts("候选模型", {
        训练框架: model.framework,
        训练版本: model.framework_version,
        权重SHA256: model.sha256,
        类别摘要: model.classes_digest,
        引用摘要: model.reference_digest,
      }),
      ...facts("推理环境", {
        实现: profile.implementation,
        修订: profile.revision,
        设备: profile.effective_device,
        Ultralytics: profile.ultralytics_version,
        Torch: profile.torch_version,
        Pillow: profile.pillow_version,
        代码摘要: profile.source_digest,
        环境摘要: profile.profile_digest,
      }),
      ...facts("推理设置", {
        输入尺寸: typeof imgsz === "number" ? imgsz : null,
        每图预测上限: typeof max_det === "number" ? max_det : null,
        批量: typeof batch === "number" ? batch : null,
        NMS: typeof nms === "boolean" ? nms : null,
        跨类别抑制: typeof agnostic_nms === "boolean" ? agnostic_nms : null,
        增强: typeof augment === "boolean" ? augment : null,
      }),
      ...facts("评估规则", {
        评估器: evaluator.implementation,
        评估器修订: evaluator.revision,
        匹配规则: evaluator.matching,
        定位诊断最小IoU: evaluator.localization_min_iou,
        预处理: preprocessing.implementation,
        预处理修订: preprocessing.revision,
        图像方向: preprocessing.orientation,
        色彩: preprocessing.color,
        坐标系: preprocessing.coordinates,
      }),
    ],
  );
}

const common = [
  ["tp", "TP"],
  ["fp", "FP"],
  ["fn", "FN"],
  ["precision", "精确率"],
  ["recall", "召回率"],
  ["f1", "F1"],
] as const;
const mask = [
  ["matched_mean_iou", "匹配掩码平均 IoU"],
  ["matched_mean_dice", "匹配掩码平均 Dice"],
] as const;
export type Scores = Pick<EvaluationAggregate, (typeof common)[number][0]> &
  Partial<Pick<MaskEvaluationAggregate, (typeof mask)[number][0]>>;

function metric(value: number | null | undefined) {
  check(value == null || Number.isFinite(value));
  return value == null ? "不可用" : String(value);
}

function scoreFacts(group: string, scores: Scores) {
  const entries = "matched_mean_iou" in scores ? [...common, ...mask] : common;
  return entries.map(([key, label]) => fact(label, metric(scores[key]), group));
}

function summary(scores: Scores) {
  return `TP ${count(scores.tp)} · FP ${count(scores.fp)} · FN ${count(scores.fn)} · F1 ${metric(scores.f1)}`;
}

export function comparisonScores(left: Scores | null, right: Scores | null, delta: Scores | null) {
  const entries =
    (left && "matched_mean_iou" in left) || (right && "matched_mean_iou" in right)
      ? [...common, ...mask]
      : common;
  return entries.map(([key, label]) => {
    const a = metric(left?.[key]),
      b = metric(right?.[key]);
    const fields = [fact("左侧", a, label), fact("右侧", b, label)];
    if (delta) fields.push(fact("右减左", metric(delta[key]), label));
    return section(key, label, `${a} → ${b}${delta ? ` · 差 ${metric(delta[key])}` : ""}`, fields);
  });
}

export function aggregateRows(data: EvaluationAggregate | MaskEvaluationAggregate) {
  const rows = [
    section("overall", "整体指标", summary(data), [
      fact("样本数", data.samples),
      ...scoreFacts("整体", data),
      fact("口径", "固定阈值一对一匹配，不是 AP/mAP；分母为零时指标不可用。"),
    ]),
  ];
  if ("area_groups" in data) {
    const groups = { small: "小（< 1024）", medium: "中（1024–9215）", large: "大（≥ 9216）" };
    rows[0].facts.push(fact("掩码均值", "仅统计已匹配实例，漏检另计 FN。"));
    for (const item of data.area_groups) {
      rows.push(
        section(`area:${item.group}`, `面积 · ${labelOf(groups, item.group)}`, summary(item), [
          fact("原图前景像素", "TP、FN 按真值面积，FP 按预测面积。"),
          ...scoreFacts(labelOf(groups, item.group), item),
        ]),
      );
    }
  }
  const { confusion, localization } = data.diagnostics;
  const fields = facts("诊断", {
    类别混淆: confusion,
    定位偏差: localization,
    口径: "诊断不重复计数",
  });
  for (const pair of data.confusion) {
    const from = data.per_class[count(pair.truth_class_index)];
    const to = data.per_class[count(pair.prediction_class_index)];
    check(from && to);
    fields.push(fact(`${safe(from.name)} → ${safe(to.name)}`, pair.count, "真值 → 预测"));
  }
  rows.push(
    section(
      "diagnostics",
      "误差诊断",
      `混淆 ${safe(confusion)} · 定位偏差 ${safe(localization)}`,
      fields,
    ),
  );
  for (const item of data.per_class) {
    const name = `#${count(item.class_index)} ${safe(item.name)}`;
    rows.push(section(`class:${item.class_index}`, name, summary(item), scoreFacts(name, item)));
  }
  return rows;
}

export function memberFacts(member: FrozenEvaluationSample) {
  return facts("冻结成员", {
    原始序号: member.ordinal,
    任务ID: member.task_id,
    划分: member.split,
    已确认负样本: member.explicit_negative,
    真值数: member.truth.length,
    宽度: member.width,
    高度: member.height,
    字节数: member.size_bytes,
    原图SHA256: member.sha256,
    标签SHA256: member.label_sha256,
  });
}

export function sampleInfo(sample: EvaluationSampleResult, member: FrozenEvaluationSample) {
  const status = labelOf({ succeeded: "成功", failed: "失败", pending: "未完成" }, sample.status);
  const m = sample.matching;
  check((sample.status === "succeeded") === !!m, "评估样本状态与匹配证据不符");
  const fields = [
    ...facts("样本", {
      状态: status,
      错误码: sample.error_code,
      原因: sample.error_message,
      请求ID: sample.request_id,
      证据产生尝试ID: sample.produced_attempt_id,
      归一化图片SHA256: sample.derived_sha256,
      绑定摘要: sample.binding_digest,
      证据摘要: sample.evidence_digest,
    }),
    ...memberFacts(member),
  ];
  if (m)
    fields.push(
      ...scoreFacts("匹配", m),
      ...facts("匹配", {
        预测数: sample.predictions?.length,
        排除预测序号: m.excluded_prediction_indices.map(count).join("、") || "无",
        误检序号: m.false_positive_indices.map(count).join("、") || "无",
        漏检序号: m.false_negative_indices.map(count).join("、") || "无",
      }),
    );
  return {
    status,
    summary: m ? summary(m) : safe(sample.error_message ?? sample.error_code ?? "尚无预测证据"),
    fields,
  };
}

export function objects(sample: EvaluationSampleResult, classes: string[]): Row[] {
  const rows: Row[] = [];
  const matching = sample.matching;
  const misses = new Set(matching?.false_negative_indices);
  const extras = new Set(matching?.false_positive_indices);
  const excluded = new Set(matching?.excluded_prediction_indices);
  const predictions = new Map(
    matching?.matches.map((pair) => [pair.prediction_index, pair] as const),
  );
  const truths = new Map(matching?.matches.map((pair) => [pair.truth_index, pair] as const));
  const diagnostics = new Map(
    matching?.diagnostics.map((pair) => [pair.prediction_index, pair] as const),
  );
  function geometry(
    obj:
      | EvaluationSampleResult["truth"][number]
      | NonNullable<EvaluationSampleResult["predictions"]>[number],
    group: string,
  ) {
    const fields = facts(group, {
      序号: count(obj.index),
      类别索引: count(obj.class_index),
      类别: classes[obj.class_index],
    });
    if ("xyxy" in obj) {
      check(obj.xyxy.length === 4 && obj.xyxy.every(Number.isFinite));
      fields.push(fact("归一化 xyxy", obj.xyxy.join(", "), group));
    } else {
      fields.push(...facts(group, { 面积像素: obj.area_pixels, 掩码SHA256: obj.mask_sha256 }));
      if ("annotation_id" in obj)
        fields.push(
          ...facts(group, {
            标注ID: obj.annotation_id,
            标注版本: obj.annotation_version,
            栅格化: obj.rasterizer,
          }),
        );
    }
    return fields;
  }
  for (const obj of sample.truth) {
    const name = `真值 #${count(obj.index)}`;
    const pair = truths.get(obj.index);
    const result = misses.has(obj.index)
      ? errors.false_negative
      : pair
        ? `TP → 预测 #${count(pair.prediction_index)}`
        : "无匹配证据";
    rows.push(
      section(`truth:${obj.index}`, name, `${safe(classes[obj.class_index])} · ${result}`, [
        fact("匹配", result, name),
        ...geometry(obj, name),
      ]),
    );
  }
  for (const obj of sample.predictions ?? []) {
    const name = `预测 #${count(obj.index)}`;
    const pair = predictions.get(obj.index);
    const diagnostic = diagnostics.get(obj.index);
    const result = excluded.has(obj.index)
      ? "低于固定阈值，已排除"
      : pair
        ? `TP → 真值 #${count(pair.truth_index)}`
        : extras.has(obj.index)
          ? errors.false_positive
          : "无匹配证据";
    const fields = [
      ...facts(name, { 匹配: result, 置信度: obj.score, 原生类别索引: obj.native_class_index }),
      ...geometry(obj, name),
    ];
    if (diagnostic)
      fields.push(
        fact(
          "诊断",
          `${labelOf(errors, diagnostic.kind)} → 真值 #${count(diagnostic.truth_index)}`,
          name,
        ),
      );
    for (const match of [pair, diagnostic]) {
      if (!match) continue;
      const group = match === pair ? "匹配" : "诊断";
      fields.push(fact("dice" in match ? "掩码 IoU" : "IoU", match.iou, group));
      if ("dice" in match) fields.push(fact("Dice", match.dice, group));
    }
    rows.push(
      section(
        `prediction:${obj.index}`,
        name,
        `${safe(classes[obj.class_index])} · ${safe(obj.score)} · ${result}`,
        fields,
      ),
    );
  }
  return rows;
}
