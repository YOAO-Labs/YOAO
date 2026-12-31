import type {
  TaskDatasetCapabilities,
  TrainingDatasetInsightComparison,
  TrainingDatasetInsightOverview,
  TrainingDatasetStatisticHeatmap,
  TrainingDatasetValidationIdentity,
} from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
import { check, count, facts, query, safe, uuid, type Route, type Row } from "./desk.ts";
import { changes, classes, samples } from "./frozen-samples.ts";
import { fact, labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

const capabilityNames = {
  create_version: "创建版本",
  qualified_training: "合格训练",
  overview_statistics: "概览统计",
  task_statistics: "任务统计",
  sample_preview: "样本预览",
  semantic_comparison: "语义比较",
};
const availability = { complete: "完整", partial: "部分可用", unavailable: "不可用" };

export function capabilities(data: TaskDatasetCapabilities) {
  return (Object.keys(capabilityNames) as (keyof typeof capabilityNames)[]).map((key) => {
    const value = data[key];
    check(typeof value?.supported === "boolean");
    const status = value.supported ? "可用" : "不可用";
    return fact(
      capabilityNames[key],
      value.reason ? `${status} · ${safe(value.reason)}` : status,
      "平台能力",
    );
  });
}

function validation(label: string, value: TrainingDatasetValidationIdentity) {
  const identity = value.comparison_identity;
  const fields = facts(label, {
    验证清单摘要: value.manifest_digest,
    去重语义摘要: value.semantic_digest,
    含重复次数的评估摘要: value.evaluation_multiset_digest,
    有序类别摘要: value.ordered_classes_digest,
    原始契约摘要: value.raw_contract_digest,
  });
  if (identity)
    fields.push(
      ...facts(`${label} · 规范化比较`, {
        契约摘要: identity.contract_profile_digest,
        去重语义摘要: identity.semantic_digest,
        含重复次数的评估摘要: identity.evaluation_multiset_digest,
        有序类别摘要: identity.ordered_classes_digest,
      }),
    );
  return fields;
}

function heatmap(key: string, title: string, axes: string, map: TrainingDatasetStatisticHeatmap) {
  const unit = map.unit === "member_images" ? "张图片" : "个实例";
  check(map.counts.length === map.y_bins.length);
  const fields = facts(title, {
    计数单位: unit,
    样本量: count(map.population),
    未知成员: count(map.unknown_members),
    横轴与纵轴: axes,
  });
  for (const [i, row] of map.counts.entries()) {
    check(row.length === map.x_bins.length);
    const values = row.map((value, j) => `${safe(map.x_bins[j].label)}：${count(value)}`);
    fields.push(fact(`纵轴 ${safe(map.y_bins[i].label)}`, values.join("；"), "横轴区间与计数"));
  }
  return section(key, title, `${map.population} ${unit} · 未知 ${map.unknown_members} 项`, fields);
}

function taskStatistics(data: TrainingDatasetInsightOverview["task_statistics"]): Row[] {
  if (!data) return [];
  if ("objects_per_member" in data) {
    const density = data.objects_per_member;
    return [
      section("density", "单张图片实例数", `已分析 ${count(density.analyzed_members)} 张`, [
        fact("标注未知的图片", density.unknown_label_members),
        ...density.bins.map((bin) => fact(`${safe(bin.label)} 个实例`, count(bin.count), "图片数")),
      ]),
      heatmap("image_dimensions", "图片尺寸分布", "宽 × 高（px）", data.image_dimensions),
      heatmap("box_centers", "矩形框中心分布", "归一化中心横坐标 × 纵坐标", data.box_centers),
      heatmap("box_dimensions", "矩形框尺寸分布", "归一化宽 × 高", data.box_dimensions),
    ];
  }
  return [
    section(
      "segmentation",
      "分割统计",
      `已知 ${count(data.known_instances)} 个实例`,
      facts("实例分割", {
        几何: data.geometry,
        已知实例: data.known_instances,
        多边形面积之和: data.polygon_area_sum,
        掩码前景像素总数: data.mask_area_pixels_sum,
        归一化掩码面积之和: data.normalized_mask_area_sum,
      }),
    ),
  ];
}

async function readOverview(read: Request, projectId: string, id: string) {
  const overview = (await read(
    `/projects/${projectId}/training-datasets/${uuid(id)}/insights`,
  )) as TrainingDatasetInsightOverview;
  check(overview?.version_id === id, "数据洞察与冻结版本不符");
  return overview;
}

export function insights(projectId: string, id: string): Route {
  return learningPage(projectId, "冻结数据洞察", async (read) => {
    const data = await readOverview(read, projectId, id);
    const {
      counts: c,
      observations: o,
      evidence: e,
      dimensions: d,
      media,
      preparation: prep,
      contract_profile: profile,
    } = data;
    const status = labelOf(availability, data.status);
    const rows = [
      section(
        "samples",
        "训练包图片",
        `${count(c.images)} 张 · 已知 ${count(c.instances)} 个实例`,
        facts("训练包", {
          图片项: c.images,
          已知实例: c.instances,
          已知唯一内容: c.unique_contents,
          重复图片项: c.duplicate_images,
          已知标注图片: c.known_label_images,
          空标注图片: c.negatives,
          明确负样本: c.explicit_negatives,
          空标注确认历史未知: c.negative_confirmation_unknown,
          内容身份未知: o.unknown_contents,
          划分未知: o.unknown_split,
          同内容标注冲突: o.conflicting_content_labels,
        }),
        samples(projectId, id),
      ),
      section(
        "classes",
        "类别分布",
        `定义 ${count(data.classes_total)} 类 · 已知出现 ${safe(c.observed_classes)} 类`,
        facts("仅根据可确认标注统计", {
          定义类别: data.classes_total,
          已观察类别: c.observed_classes,
          训练集未观察到的类别:
            o.classes_with_no_known_train_instances ?? o.classes_absent_from_train,
          验证集未观察到的类别:
            o.classes_with_no_known_validation_instances ?? o.classes_absent_from_validation,
        }),
        classes(projectId, id),
      ),
    ];
    for (const split of ["train", "val"] as const) {
      const s = data.splits[split];
      const name = split === "train" ? "训练集" : "验证集";
      rows.push(
        section(
          split,
          name,
          `${count(s.images)} 张 · 已知 ${count(s.instances)} 个实例`,
          facts(name, {
            图片项: s.images,
            已知实例: s.instances,
            空标注: s.negatives,
            明确负样本: s.explicit_negatives,
            标注未知: s.unknown_labels,
          }),
          samples(projectId, id, { split }),
        ),
      );
    }
    rows.push(
      section(
        "preparation",
        "冻结排除记录",
        prep.recorded
          ? `选中 ${safe(prep.summary?.selected)} · 合格 ${safe(prep.summary?.eligible)} · 排除 ${safe(prep.summary?.excluded)}`
          : "未保留准备记录，仅可核对现存入包记录",
        facts("准备记录", {
          已保留: prep.recorded,
          选中: prep.summary?.selected,
          合格: prep.summary?.eligible,
          排除: prep.summary?.excluded,
          问题数: prep.recorded ? prep.issues : null,
          未独立入包的冻结任务: c.frozen_unpacked_images,
        }),
        samples(projectId, id, { kind: "excluded" }),
      ),
      section(
        "evidence",
        "冻结证据",
        `标注未知 ${safe(e.unknown_label_members)} 张 · 尺寸未知 ${safe(d.unknown)} 张`,
        [
          ...facts("分析", {
            状态: status,
            已分析成员: e.analyzed_members,
            已知实例: e.known_instances,
            标注未知: e.unknown_label_members,
            几何未知: e.geometry_unknown_members,
            任务: data.task,
            媒体: profile?.media_type,
            格式: profile?.format,
            几何: profile?.geometry,
            训练桥接: profile?.bridge,
            适配器: data.adapter?.id,
            适配器修订: data.adapter?.revision,
            分析模式版本: data.schema_version,
            "版本 ID": data.version_id,
            输入摘要: data.input_digest,
            快照摘要: data.snapshot_digest,
            清单摘要: data.manifest_digest,
          }),
          ...capabilities(data.capabilities),
          ...validation("验证基准", data.validation),
        ],
      ),
      section(
        "media",
        "历史媒体读取",
        `已校验 ${safe(media.verified)} · 不可用 ${safe(media.unavailable)} · 未读取 ${safe(media.unchecked)}`,
        facts("仅反映读取时刻", {
          字节已校验: media.verified,
          不可用: media.unavailable,
          尚未读取: media.unchecked,
          最近检查时间: media.last_checked_at,
        }),
      ),
      section("dimensions", "尺寸与面积分布", `已知尺寸 ${safe(d.known)} 张`, [
        ...facts("逻辑尺寸（px）", {
          已知: d.known,
          未知: d.unknown,
          最小宽度: d.min_width,
          最大宽度: d.max_width,
          最小高度: d.min_height,
          最大高度: d.max_height,
        }),
        ...data.dimension_bins.map((b) =>
          fact(safe(b.label), `训练 ${count(b.train)} · 验证 ${count(b.val)}`, "图片尺寸（张）"),
        ),
        ...data.box_area_bins.map((b) =>
          fact(
            safe(b.label),
            `训练 ${count(b.train)} · 验证 ${count(b.val)}`,
            "归一化面积（实例）",
          ),
        ),
      ]),
      ...taskStatistics(data.task_statistics),
    );
    return sections(rows, `冻结证据${status} · 图片项包含重复内容 · 仅统计可确认的数据`);
  });
}

function changed(value: boolean | null) {
  return value == null ? "无法确认" : value ? "已变化" : "相同";
}

export function comparison(projectId: string, id: string, baseline: string): Route {
  return learningPage(projectId, "冻结版本语义比较", async (read) => {
    check(id !== baseline, "当前版本不能作为自身基线");
    const result = (await read(
      `/projects/${projectId}/training-datasets/${uuid(id)}/insights/compare${query({ baseline_id: uuid(baseline) })}`,
    )) as TrainingDatasetInsightComparison;
    check(
      result?.version_id === id &&
        result.baseline_id === baseline &&
        result.count_unit === "unique_contents",
      "比较结果与所选版本或计数口径不符",
    );
    const status = labelOf(availability, result.status);
    const evidence = facts("比较口径", {
      训练语义证据: status,
      来源证据: labelOf(availability, result.source_comparison_status ?? "未知"),
      "基线版本 ID": baseline,
      "当前版本 ID": id,
      基线成员: count(result.baseline_members),
      当前成员: count(result.target_members),
      变化类别可重叠: result.overlapping_changes,
      计数单位: "已知 SHA-256 的唯一内容，成员列表按实际图片项计数",
      来源说明: "冻结来源变化不表示文件已搬迁或来源当前在线",
    });
    if (result.status !== "complete") {
      const [before, after] = await Promise.all([
        readOverview(read, projectId, baseline),
        readOverview(read, projectId, id),
      ]);
      evidence.push(
        ...facts("内容身份未知", {
          基线图片: before.observations.unknown_contents,
          当前图片: after.observations.unknown_contents,
          范围: "新增和移除仅表示已知身份集合的差异，未知成员中仍可能有相同内容",
        }),
      );
    }
    const rows = [
      section(
        "members",
        "基线 → 当前",
        `${result.baseline_members} → ${result.target_members} 个成员`,
        evidence,
        samples(projectId, id, { baseline_id: baseline }),
      ),
      section(
        "validation",
        "验证基准",
        `含重复次数：${changed(result.evaluation_benchmark_changed)}`,
        [
          ...facts("验证基准", {
            含重复次数的评估基准: changed(result.evaluation_benchmark_changed),
            去重验证内容与标签: changed(result.semantic_validation_changed),
            原始契约: changed(result.raw_contract_changed),
            比较依据: result.validation_comparison_basis,
          }),
          ...validation("基线", result.baseline_validation),
          ...validation("当前", result.target_validation),
        ],
      ),
      section(
        "classes",
        "类别映射",
        `新增 ${count(result.classes_added)} · 移除 ${count(result.classes_removed)}`,
        facts("类别名称", {
          新增: result.classes_added,
          移除: result.classes_removed,
          类别顺序变化: result.class_order_changed,
          类别编码变化: result.class_encoding_changed,
          说明: "不能仅凭名称变化判断类别已重命名",
        }),
      ),
    ];
    for (const key of Object.keys(changes) as (keyof typeof changes)[]) {
      const value = result.counts[key];
      const name = changes[key];
      const source = key === "removed" ? "基线版本" : "当前版本";
      rows.push(
        section(
          key,
          name,
          `${safe(value)} 项唯一内容 · ${source}`,
          facts("变化", {
            变化类别: name,
            唯一内容数: value,
            样本来源: source,
            "基线版本 ID": baseline,
            "当前版本 ID": id,
          }),
          samples(projectId, id, { baseline_id: baseline, change: key }),
        ),
      );
    }
    rows.push(
      section("baseline", "基线版本", baseline, facts("比较基线", { "版本 ID": baseline }), {
        kind: "version",
        projectId,
        id: baseline,
      }),
    );
    return sections(
      rows,
      `比较证据${status} · 仅比较已知唯一内容${result.overlapping_changes ? " · 变化可重叠，不可相加" : ""}`,
    );
  });
}
