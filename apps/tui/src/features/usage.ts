import type {
  BucketsResponse,
  StorageUsageAccountingSummary,
  StorageUsageReconciliationSummary,
  VideoAssetFailureItem,
  VideoAssetFailuresResponse,
} from "@yoao/api-types";
import { bytes, requireStorage } from "./data-chain.ts";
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
  type Link,
  type Route,
  type Row,
} from "./desk.ts";
import { label, reason, state } from "./usage-reasons.ts";
import type { CategoryDatum, ChartSpec, KpiCard } from "./visual.ts";

export { reclamation } from "./usage-reclamation.ts";

const purposes = {
  annotations: "标注资产",
  datasets: "数据集原件",
  "bug-reports": "问题附件",
  "media-cache": "派生媒体",
  "audit-archive": "审计归档",
  import: "导入中转",
  export: "导出产物",
  avatars: "头像",
  training: "训练资产",
};
const categories = {
  managed_original: "托管原件",
  preview_cache: "预览与缓存",
  training_version: "训练版本文件",
  temporary: "临时产物",
  other_platform: "其他平台对象",
  unclassified: "未归类",
};
const producers = {
  prediction_inputs: "临时输入写入与清理",
  managed_original_creation: "托管原件新增",
  thumbnail_outputs: "缩略图新增",
  thumbnail_removals: "缩略图版本删除",
  original_cache: "完整原图缓存新增",
  original_cache_removals: "完整原图缓存按键删除",
  image_pyramid_outputs: "图像金字塔新增",
  image_pyramid_removals: "图像金字塔按键删除",
  video_derivative_outputs: "视频派生物新增",
  video_derivative_removals: "视频派生物按键删除",
  export_media_outputs: "独立导出媒体新增",
  export_media_removals: "独立导出媒体版本删除",
  export_zip_outputs: "导出 ZIP 写入",
  export_zip_removals: "导出 ZIP 按键删除",
  bug_attachment_uploads: "报告附件新增",
  bug_attachment_removals: "报告附件版本删除",
  avatar_uploads: "头像新增",
  avatar_removals: "头像版本删除",
  comment_attachment_uploads: "评论附件新增",
  guide_asset_uploads: "指南图片新增",
  raster_mask_objects: "持久掩码新增",
  audit_archive_outputs: "审计归档新增",
  training_dataset_outputs: "冻结训练文件写入",
  active_learning_media: "主动学习保留图片写入",
  sample_evaluation_reports: "样本评估报告写入",
  training_redacted_logs: "训练脱敏日志写入",
};
const coverage = { none: "未统计", partial: "部分覆盖", complete: "完整" };
const bucketStates = { stale: "已过期", ok: "已统计", unknown: "未统计" };
const scheduleStates = { off: "已关闭", active: "已启用", paused: "已暂停" };

function names(values: string[], labels: Record<string, string>) {
  check(Array.isArray(values));
  return values.map((key) => label(labels, key)).join("、");
}

function change(value: number | null | undefined) {
  if (value == null) return "未知";
  check(Number.isSafeInteger(value));
  return `${value < 0 ? "−" : value > 0 ? "+" : ""}${bytes(Math.abs(value))}`;
}

function measured(value: number | null | undefined) {
  return value == null ? "未统计" : bytes(value);
}

function row(
  id: string,
  title: string,
  status: string,
  amount: string,
  fields: Record<string, unknown>,
  link?: Link,
): Row {
  return { id, values: { title, status, amount }, facts: facts(title, fields), link };
}

function ledger(data?: StorageUsageAccountingSummary | null) {
  if (!data)
    return row("accounting", "增量账目", "尚无摘要", "—", { 说明: "已有盘点快照仍然保留" });
  const net = change(data.net_change_bytes);
  return row("accounting", "增量账目", "部分覆盖", net, {
    确认净变化: net,
    确认增加: change(data.confirmed_added_bytes),
    确认减少: change(
      data.confirmed_removed_bytes == null ? null : -count(data.confirmed_removed_bytes),
    ),
    待确认操作: data.pending_operation_count,
    结果未知操作: data.unknown_operation_count,
    已接入计量: names(data.producers ?? [], producers),
    范围: "仅计当前可见内容。未知不按零计，不能推算平台总占用或物理释放量。",
    口径: "按删除前后当前内容计净变化，可能显露旧版本。按键删除仍保留历史版本；退役、清理记录不证明已移除。",
    未覆盖: "外部变动、训练执行器直传和训练清理等；重试、版本或收尾证据不明保持未知。",
  });
}

function reconciliation(data?: StorageUsageReconciliationSummary | null) {
  if (!data)
    return row("comparison", "最近对账", "暂无完整对账", "—", { 说明: "首轮完整盘点建立基准" });
  const baseline = data.status === "no_baseline";
  const status = baseline ? "首次基准，无前次可比" : "部分覆盖";
  return row(
    "comparison",
    "最近对账",
    status,
    baseline ? "—" : change(data.confirmed_change_bytes),
    {
      状态: status,
      对账时间: data.measured_at,
      桶数: count(data.bucket_count),
      比较对象: count(data.compared_object_count),
      不确定对象: count(data.uncertain_object_count),
      未解释对象: count(data.unexplained_object_count),
      ...(!baseline && {
        已确认净变化: change(data.confirmed_change_bytes),
        未解释净变化: change(data.unexplained_change_bytes),
        可核对部分未解释净变化: change(data.known_unexplained_change_bytes),
      }),
      口径: "跨采样窗口、未决操作和版本歧义保留为不确定。未解释变化不代表账目损坏。",
    },
  );
}

function usageRows(data: BucketsResponse) {
  const locationId = uuid(data.location_id);
  const scheduled = data.usage_schedule;
  const job = data.inventory_job_id == null ? null : uuid(data.inventory_job_id);
  const uncovered = names(data.uncovered_binding_purposes ?? [], purposes);
  const measuredBuckets = `${count(data.measured_bucket_count)} / ${count(data.bucket_count)} 个桶`;
  const schedule = scheduled ? label(scheduleStates, scheduled.status) : "未提供";
  const inventory = data.inventory_status == null ? "尚无记录" : state(data.inventory_status);
  const rows = [
    row(
      "usage",
      "部署范围小计",
      measuredBuckets,
      measured(data.total_size_bytes),
      {
        已统计: measuredBuckets,
        对象数: data.total_object_count ?? "未统计",
        对象占用: measured(data.total_size_bytes),
        未覆盖写入用途: uncovered || "无",
        位置: locationId,
        物理容量: bytes(data.physical_total_bytes),
        可用空间: bytes(data.physical_available_bytes),
        配额: bytes(data.quota_bytes),
        范围: "部署配置的平台桶去重，仅当前对象。用途标签不是当前写入绑定，旧桶保留对象仍计入。",
        不含: "未覆盖位置、外部源、历史版本、未完成分片、临时目录和磁盘开销。",
      },
      { kind: "location", locationId },
    ),
    row(
      "inventory",
      "最近盘点",
      inventory,
      "—",
      {
        状态: inventory,
        作业: job,
        含过期快照: data.items.some((item) => item.status === "stale"),
        采样: "分页列举的窗口估算，并非同一时点。超过 24 小时或最近失败、取消会标为过期，保留上次成功值。",
      },
      job ? { kind: "job", id: job } : undefined,
    ),
    row(
      "schedule",
      "周期盘点",
      schedule,
      scheduled?.interval_hours == null ? "—" : `${count(scheduled.interval_hours)} 小时`,
      {
        状态: schedule,
        启用: scheduled?.enabled,
        间隔小时: scheduled?.interval_hours,
        最近启动: scheduled?.last_started_at,
        下次到期: scheduled?.next_due_at,
        暂停原因: reason(scheduled?.pause_reason),
      },
    ),
    ledger(data.accounting),
    reconciliation(data.reconciliation),
  ];
  const parts = data.breakdown;
  if (parts && parts.coverage !== "none") {
    const status = label(coverage, parts.coverage);
    rows.push(
      row("breakdown", "对象分类", status, bytes(parts.sampled_size_bytes), {
        覆盖: status,
        已测桶数: count(parts.measured_bucket_count),
        范围桶数: count(parts.bucket_count),
        采样对象: count(parts.sampled_object_count),
        采样占用: bytes(parts.sampled_size_bytes),
        分类总量: measured(parts.total_size_bytes),
        冲突对象: count(parts.conflict_object_count),
        含过期快照: parts.has_stale_data,
        采样开始: parts.measured_from,
        采样结束: parts.measured_through,
        历史版本计入: parts.includes_versions,
        是否估算: parts.is_estimate,
        口径: "按已保存的归属分类，同一端点、桶和键只计一次。未测部分未知，未归类仍在总量中，不能再次相加。",
        限制: "训练版本包括准备中和保留文件。分类不证明文件可用，也不表示允许删除。",
      }),
    );
    for (const item of parts.categories) {
      const name = label(categories, item.category);
      rows.push(
        row(
          `category:${name}`,
          name,
          `${count(item.object_count)} 个对象`,
          bytes(item.size_bytes),
          {
            所属: "对象分类",
            对象数: item.object_count,
            采样占用: bytes(item.size_bytes),
            覆盖: status,
            含过期快照: parts.has_stale_data,
          },
        ),
      );
    }
  } else {
    rows.push(
      row("breakdown", "对象分类", "尚未统计", "—", {
        说明: "分项未测不代表零占用，已有对象总量继续保留。",
      }),
    );
  }
  for (const bucket of data.items) {
    const name = safe(bucket.name);
    const status = label(bucketStates, bucket.status);
    const size = measured(bucket.total_size_bytes);
    rows.push(
      row(`bucket:${name}`, `桶 · ${name}`, status, size, {
        部署用途: names(bucket.roles, purposes),
        采样状态: status,
        对象数: bucket.object_count ?? "未统计",
        对象占用: size,
        最近成功开始: bucket.measurement_started_at,
        最近成功结束: bucket.measured_at,
        最近尝试: state(bucket.attempt_status),
        尝试时间: bucket.attempted_at,
        失败原因: reason(bucket.error),
        覆盖: label(coverage, bucket.coverage),
        是否估算: bucket.is_estimate,
      }),
    );
  }
  const charts: ChartSpec[] = [];
  if (parts && parts.coverage !== "none") {
    const categoryItems: CategoryDatum[] = parts.categories
      .filter((item) => count(item.size_bytes) > 0)
      .sort((a, b) => b.size_bytes - a.size_bytes)
      .map((item) => ({
        label: label(categories, item.category),
        value: Math.max(1, Math.round(item.size_bytes / (1024 * 1024))),
        detail: `${bytes(item.size_bytes)} · ${count(item.object_count)} 对象`,
      }));
    if (categoryItems.length)
      charts.push({
        kind: "donut",
        title: "对象分类占用",
        subtitle: `采样 ${bytes(parts.sampled_size_bytes)}（MiB）`,
        unit: "MiB",
        items: categoryItems,
      });
  }
  const bucketBars: CategoryDatum[] = data.items
    .filter((b) => typeof b.total_size_bytes === "number" && b.total_size_bytes > 0)
    .sort((a, b) => (b.total_size_bytes ?? 0) - (a.total_size_bytes ?? 0))
    .slice(0, 6)
    .map((b) => ({
      label: safe(b.name),
      value: Math.max(1, Math.round((b.total_size_bytes ?? 0) / (1024 * 1024))),
      detail: bytes(b.total_size_bytes),
    }));
  if (bucketBars.length)
    charts.push({
      kind: "hbar",
      title: "存储桶占用排行",
      subtitle: "按已统计桶（MiB）",
      unit: "MiB",
      items: bucketBars,
    });
  const usedPct =
    typeof data.physical_total_bytes === "number" &&
    data.physical_total_bytes > 0 &&
    typeof data.physical_available_bytes === "number"
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(
              ((data.physical_total_bytes - data.physical_available_bytes) /
                data.physical_total_bytes) *
                100,
            ),
          ),
        )
      : undefined;
  const kpis: KpiCard[] = [
    {
      label: "部署对象占用",
      value: measured(data.total_size_bytes),
      detail:
        data.total_object_count != null ? `${count(data.total_object_count)} 个对象` : undefined,
      tone: "accent",
    },
    {
      label: "物理空间已用",
      value: usedPct != null ? `${usedPct}%` : "—",
      detail:
        data.physical_available_bytes != null
          ? `可用 ${bytes(data.physical_available_bytes)}`
          : undefined,
      progress: usedPct,
      tone:
        usedPct != null && usedPct >= 85
          ? "danger"
          : usedPct != null && usedPct >= 70
            ? "warning"
            : "positive",
    },
    {
      label: "已统计存储桶",
      value: measuredBuckets,
      progress: data.bucket_count
        ? Math.round((count(data.measured_bucket_count) / count(data.bucket_count)) * 100)
        : undefined,
      tone: data.items.some((item) => item.status === "stale") ? "warning" : "positive",
    },
  ];
  return collection(
    [
      ["title", "范围 / 项目"],
      ["status", "状态 / 数量"],
      ["amount", "占用 / 变化 / 间隔"],
    ],
    rows,
    {
      summary: uncovered ? `写入目标未覆盖：${uncovered}` : "当前对象估算，非物理容量",
      counts: `已统计 ${measuredBuckets} · 部署小计 ${measured(data.total_size_bytes)}`,
      visual: { kpis, charts },
    },
  );
}

export function usage(): Route {
  return {
    title: "平台对象占用",
    async load(read, _cursor, actor) {
      requireStorage(actor, true);
      const data = (await read("/storage/buckets")) as BucketsResponse;
      check(
        Array.isArray(data?.items) &&
          count(data.bucket_count) === data.items.length &&
          count(data.measured_bucket_count) <= data.bucket_count,
      );
      return usageRows(data);
    },
  };
}

const videoTypes = {
  probe: "视频信息",
  poster: "视频预览",
  frame_timetable: "帧时间表",
  chunk: "视频分块",
  frame: "帧缓存",
};
const mediaReasons: Record<string, string> = {
  frame_timetable_failed: "生成帧时间表失败",
  poster_extraction_failed: "提取预览失败",
  "Video metadata probe failed": "视频信息读取失败",
  "Chunk generation failed": "生成视频分块失败",
  "Frame extraction failed": "提取视频帧失败",
};

function mediaReason(error: string) {
  check(typeof error === "string");
  if (Object.hasOwn(mediaReasons, error)) return mediaReasons[error];
  if (error.length > 200 || /[\r\n\[\]{}\\]|traceback|\bstderr\b/i.test(error))
    return "已隐藏处理日志";
  const text = safe(error);
  return /[/@=]/.test(text) ? "已隐藏内部诊断" : text;
}

function videoRow(item: VideoAssetFailureItem): Row {
  const itemId = uuid(item.dataset_item_id);
  const projectId = item.project_id == null ? undefined : uuid(item.project_id);
  const taskId = item.task_id == null ? undefined : uuid(item.task_id);
  const type = label(videoTypes, item.asset_type);
  const file = safe(item.file_name);
  const error = mediaReason(item.error);
  const format = safe(item.format);
  const chunk = item.chunk_id == null ? "—" : count(item.chunk_id);
  const frame = item.frame_index == null ? "—" : count(item.frame_index);
  const width = item.width == null ? "—" : count(item.width);
  return {
    id: `${itemId}:${type}:${chunk}:${frame}:${width}:${format}`,
    values: {
      file,
      type,
      error,
      project: safe(item.project_name),
      task: safe(item.task_display_id),
      time: safe(item.updated_at),
    },
    facts: facts("视频资产失败", {
      文件名: file,
      资产类型: type,
      失败原因: error,
      更新时间: item.updated_at,
      样本: itemId,
      项目名: item.project_name,
      项目: projectId,
      任务编号: item.task_display_id,
      任务: taskId,
      分块编号: chunk,
      帧序号: frame,
      像素宽度: width,
      格式: format,
    }),
    link: taskId
      ? { kind: "task", taskId, projectId }
      : projectId
        ? { kind: "project", projectId }
        : undefined,
  };
}

export function videoFailures(): Route {
  return {
    title: "视频资产失败",
    async load(read, cursor, actor) {
      requireStorage(actor);
      const page = (await read(
        `/storage/video-assets/failures${query({ limit, cursor })}`,
      )) as VideoAssetFailuresResponse;
      const paging = pageInfo(page, cursor);
      return collection(
        [
          ["file", "文件名"],
          ["type", "资产类型"],
          ["error", "失败原因"],
          ["project", "项目"],
          ["task", "任务"],
          ["time", "更新时间"],
        ],
        page.items.map(videoRow),
        {
          ...paging,
          empty: "当前权限范围内没有视频资产失败记录",
        },
      );
    },
  };
}
