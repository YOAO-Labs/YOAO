import type {
  TrainingDatasetAnalyzedSampleOut as Sample,
  TrainingDatasetClassPage,
  TrainingDatasetSampleDetail,
  TrainingDatasetSamplePage,
  TrainingDatasetSourceLineageEvidence,
} from "@yoao/api-types";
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
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { fact, labelOf, section, sections } from "./project-fields.ts";

export const changes = {
  added: "已知内容新增",
  removed: "已知内容移除",
  labels_changed: "同内容标注修正",
  split_changed: "分区变化",
  multiplicity_changed: "重复次数变化",
  task_ids_changed: "任务 ID 变化",
  reintroduced: "祖先内容重新纳入",
  unchanged: "训练语义未变化",
  unknown: "训练语义变化无法确认",
  source_relation_changed: "来源关系变化",
  source_evidence_updated: "来源证据更新",
  source_unknown: "来源证据不足",
};
const kinds = {
  all: "全部包内样本",
  positive: "有目标",
  negative: "空标注样本",
  excluded: "冻结排除记录",
  unavailable: "标注元数据不可用",
};
const splits = { train: "训练集", val: "验证集" };
const order = { index: "类别序号", images: "图片数降序", instances: "实例数降序" };
const excluded = {
  unsupported_media: "非图片任务",
  unusable_sample: "当时标记为不可用",
  not_completed: "当时任务尚未完成",
  not_reviewed: "当时尚未审核通过",
  unconfirmed_negative: "当时未明确确认无目标",
  package_deduplicated: "入包时合并重复内容",
  not_in_package: "未出现在保留的训练包中",
};
const evidenceReasons = {
  historical_contract_missing: "历史版本未保存来源证据",
  not_reference: "未保存引用来源证据",
  not_in_package: "未进入保留训练包",
  accepted_revision_unknown: "采纳修订证据不完整",
  scan_time_unknown: "扫描完成时间未保留",
  verification_time_unknown: "内容验证时间未保留",
  managed_source_unrecorded: "未保留托管原件证据",
};

type Filters = {
  split?: keyof typeof splits;
  kind?: keyof typeof kinds;
  class_index?: number;
  baseline_id?: string;
  change?: keyof typeof changes;
  content_sha256?: string;
};

function sourceId(id: string, filters: Filters) {
  return uuid(filters.change === "removed" ? filters.baseline_id : id);
}

function endpoint(projectId: string, id: string) {
  return `/projects/${projectId}/training-datasets/${uuid(id)}/insights`;
}

export function classes(
  projectId: string,
  id: string,
  filters: Filters = {},
  order_by: keyof typeof order = "index",
  search = "",
): Route {
  const source = sourceId(id, filters);
  const split = filters.split;
  return {
    ...learningPage(projectId, "冻结类别分布", async (read, cursor) => {
      check(search.length <= 200 || Array.from(search).length <= 200, "类别名称最多 200 个字符");
      const page = (await read(
        `${endpoint(projectId, source)}/classes${query({ limit, cursor, include_total: cursor === null, search, order_by, split })}`,
      )) as TrainingDatasetClassPage;
      const paging = pageInfo(page, cursor);
      check(
        (page.order_by ?? "index") === order_by && (page.split ?? undefined) === split,
        "类别统计与排序范围不符",
      );
      const rows = page.items.map((item): Row => {
        const index = count(item.index);
        return {
          id: String(index),
          values: {
            name: safe(item.name),
            train: count(item.train_images),
            val: count(item.val_images),
            train_instances: count(item.train_instances),
            val_instances: count(item.val_instances),
            index,
          },
          facts: facts("冻结类别", {
            类别: item.name,
            序号: index,
            训练图片: item.train_images,
            验证图片: item.val_images,
            训练实例: item.train_instances,
            验证实例: item.val_instances,
            "版本 ID": source,
          }),
          link: samples(projectId, id, { ...filters, class_index: index }),
        };
      });
      const choices: Choice[] = [];
      for (const key of Object.keys(order) as (keyof typeof order)[])
        choices.push({ label: order[key], link: classes(projectId, id, filters, key, search) });
      for (const key of [undefined, "train", "val"] as const)
        choices.push({
          label: key ? splits[key] : "全部分区",
          hint: "用于排序和查看样本",
          link: classes(projectId, id, { ...filters, split: key }, order_by, search),
        });
      return collection(
        [
          ["name", "类别"],
          ["train", "训练图片"],
          ["val", "验证图片"],
          ["train_instances", "训练实例"],
          ["val_instances", "验证实例"],
          ["index", "序号"],
        ],
        rows,
        {
          ...paging,
          choices,
          summary: `${source === id ? "当前版本" : "基线版本"} · ${split ? splits[split] : "全部分区"} · ${order[order_by]} · 仅统计已知标注${search ? ` · ${safe(search)}` : ""}`,
          empty: "没有符合条件的冻结类别，按 / 调整名称",
        },
      );
    }),
    search: {
      label: "冻结类别名称",
      value: search,
      apply: (text) => classes(projectId, id, filters, order_by, text.trim()),
    },
  };
}

function status(s: Sample) {
  if (!s.included) return labelOf(excluded, s.exclusion_reason ?? "冻结排除");
  if (s.issue || s.instances == null) return "冻结标注不可用";
  if (s.instances) return `${count(s.instances)} 个实例`;
  return s.explicit_negative ? "明确无目标" : "空标注，确认历史未知";
}

function sampleFacts(s: Sample) {
  return facts("冻结样本", {
    "任务 ID": uuid(s.task_id),
    "版本 ID": s.version_id,
    入包: s.included,
    标注: status(s),
    分区: s.split ? splits[s.split] : s.included ? "未知" : "未入包",
    实例数: s.instances,
    空标注: s.is_negative,
    明确负样本: s.explicit_negative,
    类别序号: s.class_ids.map(count).join("、"),
    标注问题: s.issue,
    排除原因: s.exclusion_reason,
    宽度像素: s.width,
    高度像素: s.height,
    字节数: s.size_bytes,
    "图片 SHA-256": s.sha256,
    "标注 SHA-256": s.label_sha256,
    最近媒体读取: labelOf(
      { unchecked: "尚未读取", verified: "字节已校验", unavailable: "不可用" },
      s.media_state,
    ),
    媒体检查时间: s.media_checked_at,
  });
}

export function samples(projectId: string, id: string, filters: Filters = {}): Route {
  const source = sourceId(id, filters);
  const { kind = "all", split, class_index, baseline_id, change, content_sha256 } = filters;
  return learningPage(
    projectId,
    content_sha256 ? "同内容冻结成员" : "冻结样本",
    async (read, cursor) => {
      const page = (await read(
        `${endpoint(projectId, id)}/samples${query({ ...filters, limit, cursor, include_total: cursor === null })}`,
      )) as TrainingDatasetSamplePage;
      const paging = pageInfo(page, cursor);
      check(page.source_version_id === source, "样本来源版本与请求不符");
      const rows = page.items.map((s): Row => {
        check(
          s.version_id === source &&
            s.included === (kind !== "excluded") &&
            (!split || split === s.split) &&
            (class_index == null || s.class_ids.includes(class_index)) &&
            (!content_sha256 || content_sha256 === s.sha256),
          "冻结成员与所选版本或筛选不符",
        );
        return {
          id: uuid(s.task_id),
          values: {
            task: s.task_id,
            status: status(s),
            split: s.split ? splits[s.split] : s.included ? "未知" : "未入包",
            size: `${safe(s.width)} × ${safe(s.height)}`,
            media: s.media_state === "unavailable" ? "最近读取不可用" : safe(s.media_checked_at),
          },
          facts: sampleFacts(s),
          link: member(
            projectId,
            source,
            s.task_id,
            s.sha256,
            baseline_id ? { target: id, baseline: baseline_id } : undefined,
          ),
        };
      });
      const choices: Choice[] = [];
      if (!content_sha256) {
        choices.push(
          { label: "清空样本筛选", link: samples(projectId, id, { baseline_id }) },
          { label: "选择冻结类别", hint: "按类别名称搜索", link: classes(projectId, id, filters) },
        );
        if (class_index != null)
          choices.push({
            label: "全部冻结类别",
            link: samples(projectId, id, { ...filters, class_index: undefined }),
          });
        for (const key of [undefined, "train", "val"] as const)
          choices.push({
            label: key ? splits[key] : "全部分区",
            link: samples(projectId, id, { ...filters, split: key }),
          });
        for (const key of Object.keys(kinds) as (keyof typeof kinds)[])
          choices.push({
            label: kinds[key],
            link: samples(projectId, id, { ...filters, kind: key }),
          });
        if (baseline_id) {
          for (const key of [undefined, ...(Object.keys(changes) as (keyof typeof changes)[])]) {
            const switchingSource = (change === "removed") !== (key === "removed");
            choices.push({
              label: key ? changes[key] : "不限变化类别",
              hint: switchingSource && class_index != null ? "切换版本并清除类别序号" : undefined,
              link: samples(projectId, id, {
                ...filters,
                change: key,
                class_index: switchingSource ? undefined : class_index,
              }),
            });
          }
        }
      }
      const summary = content_sha256
        ? `版本 ${id} · SHA-256 ${content_sha256}`
        : [
            source !== id && "基线版本",
            change && changes[change],
            kinds[kind],
            split && splits[split],
            class_index != null && `类别 #${class_index}`,
            "按实际图片项计数",
          ]
            .filter(Boolean)
            .join(" · ");
      return collection(
        [
          ["task", "任务 ID"],
          ["status", "标注"],
          ["split", "分区"],
          ["size", "尺寸（px）"],
          ["media", "最近媒体检查"],
        ],
        rows,
        {
          ...paging,
          summary,
          choices,
          empty: content_sha256
            ? "已知内容中没有匹配的成员，无法据此排除身份未知的成员"
            : "没有符合条件的冻结样本，按 f 调整筛选",
        },
      );
    },
  );
}

function sourceEvidence(lineage: TrainingDatasetSourceLineageEvidence | null | undefined) {
  const evidence = lineage?.evidence,
    managed = lineage?.managed_evidence;
  const state = lineage
    ? labelOf({ recorded: "已记录", partial: "部分证据", unrecorded: "未记录" }, lineage.status)
    : "未保留";
  const fields = [fact("证据状态", state), fact("范围", "冻结时保存的证据，不表示来源当前在线")];
  for (const reason of lineage?.reasons ?? [])
    fields.push(fact("原因", labelOf(evidenceReasons, reason)));
  if (managed)
    fields.push(
      ...facts("托管原件", {
        原件类型: managed.owner_kind === "dataset_asset" ? "数据集原件" : "任务自有原件",
        "内容 ID": uuid(managed.content_id),
        "位置 ID": uuid(managed.location_id),
        原图字节数: managed.size_bytes,
        "原图 SHA-256": managed.sha256,
      }),
    );
  if (evidence)
    fields.push(
      ...facts("引用来源", {
        "来源 ID": uuid(evidence.source_id),
        "位置 ID": uuid(evidence.location_id),
        路径摘要: evidence.path_digest,
        "扫描轮次 ID": uuid(evidence.scan_run_id),
        "采纳修订 ID": evidence.accepted_revision_id,
        "前一修订 ID": evidence.previous_revision_id,
        采纳修订号: evidence.revision_number,
        来源配置修订: evidence.source_config_revision,
        位置配置修订: evidence.location_config_revision,
        采纳时间: evidence.accepted_at,
        扫描完成时间: evidence.scan_completed_at,
        内容验证时间: evidence.content_verified_at,
      }),
    );
  return section("source", "冻结来源", state, fields);
}

function annotation(label: TrainingDatasetSampleDetail["labels"][number], index: number): Row {
  const name = safe(label.class_name);
  const fields = facts("冻结标注", { 类别: name, 序号: count(label.class_index) });
  let description: string;
  if ("x_center" in label) {
    description = `矩形框 · ${safe(label.width)} × ${safe(label.height)}`;
    fields.push(
      ...facts("归一化矩形框", {
        中心横坐标: label.x_center,
        中心纵坐标: label.y_center,
        宽: label.width,
        高: label.height,
      }),
    );
  } else {
    fields.push(
      ...facts("冻结标注", {
        "标注 ID": uuid(label.annotation_id),
        标注版本: label.annotation_version,
        面积占比: label.area,
      }),
    );
    if (label.type === "polygon") {
      description = `多边形 · ${label.points.length} 个顶点`;
      fields.push(fact("顶点数", label.points.length));
    } else {
      description = `实例掩码 · ${count(label.area_pixels)} 个前景像素`;
      fields.push(
        ...facts("实例掩码", {
          前景像素: label.area_pixels,
          "高 × 宽（px）": label.size.map(count).join(" × "),
          "像素边界（xyxy，右下不含）": label.bbox_xyxy.map(count).join(", "),
          "像素 SHA-256": label.pixel_sha256,
        }),
      );
    }
  }
  return section(`label:${index}`, name, description, fields);
}

function member(
  projectId: string,
  source: string,
  taskId: string,
  sha: string | null,
  pair?: { target: string; baseline: string },
): Route {
  return learningPage(projectId, "冻结成员与标注", async (read, cursor) => {
    const page = (await read(
      `${endpoint(projectId, source)}/samples/${uuid(taskId)}${query({ limit, cursor, include_total: cursor === null })}`,
    )) as TrainingDatasetSampleDetail;
    const s = page?.sample;
    check(
      s?.version_id === source && s.task_id === taskId && s.sha256 === sha,
      "冻结成员与所选版本、任务或内容不符",
    );
    const paging = pageInfo(
      {
        items: page.labels,
        has_more: page.has_more,
        next_cursor: page.next_cursor,
        total: page.total,
      },
      cursor,
    );
    const rows = [
      section("sample", "冻结成员", status(s), sampleFacts(s)),
      sourceEvidence(page.source_lineage),
    ];
    if (pair && s.included && sha) {
      check(/^[a-f0-9]{64}$/.test(sha), "冻结内容摘要无效");
      for (const [name, id] of [
        ["基线", pair.baseline],
        ["当前", pair.target],
      ] as const) {
        rows.push(
          section(
            id,
            `${name}版本同内容成员`,
            id,
            facts("内容对照", { "版本 ID": id, "图片 SHA-256": sha }),
            samples(projectId, id, { content_sha256: sha }),
          ),
        );
      }
    }
    rows.push(...page.labels.map(annotation));
    return {
      ...sections(rows, `任务 ${taskId} · ${status(s)}`),
      ...paging,
      counts: `本页 ${page.labels.length} 条标注 · 共 ${paging.total ?? s.instances ?? "未知"} 条`,
    };
  });
}
