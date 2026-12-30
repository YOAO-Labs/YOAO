import type {
  StorageSourceJob,
  StorageSourceRunHistory,
  StorageSourceSummary,
  StorageSourceSummaryItem,
  StorageSourceUsage,
} from "@yoao/api-types";
import { bytes, requireStorage } from "./data-chain.ts";
import { permits } from "./governance-access.ts";
import { audit } from "./audit.ts";
import {
  check,
  collection,
  count,
  details,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import type { Fact } from "./model.ts";
import { labelOf } from "./project-fields.ts";

const jobStates = {
  pending: "等待中",
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const phases = {
  enumerating: "枚举目录",
  validating: "核对完整性",
  resume_validation: "恢复校验",
  preflight: "内容预检",
  registering: "登记样本",
  unknown: "阶段未知",
};

export function sourceScale(usage: StorageSourceUsage) {
  const total = usage.coverage === "complete" ? usage.total_size_bytes : null;
  const label = total == null ? "总量未知" : bytes(total);
  return {
    label,
    info: facts("可见已采纳源索引", {
      逻辑总量: label,
      已确认大小: bytes(usage.known_size_bytes),
      文件数: count(usage.file_count),
      采纳记录: count(usage.reference_count),
      覆盖范围: labelOf({ complete: "完整", partial: "部分", none: "无" }, usage.coverage),
      是否估算: usage.is_estimate,
      合并的重复引用: usage.duplicate_reference_count,
      证据不足的记录: usage.unknown_reference_count,
      同址内容冲突组: usage.conflict_file_count,
      不可比较组: usage.incomparable_file_count,
      暂停或已注销的保留记录: usage.inactive_reference_count,
      区分对象版本: usage.includes_versions,
      观测起点: usage.observed_from,
      最近观测: usage.observed_through,
      统计时间: usage.measured_at,
      口径: "按本位置冻结地址去重，包括引用和复制接入，不含历史修订、未采纳扫描或缓存。不能与平台对象字节相加，也不代表原件当前可读。",
    }),
  };
}

function runFacts(name: string, history: StorageSourceRunHistory) {
  const info: Fact[] = [];
  if (!history.recent) info.push(...facts(name, { 最近轮次: "暂无记录" }));
  for (const [label, run] of [
    ["最近轮次", history.recent],
    ["上次完整成功", history.last_complete],
  ] as const) {
    if (!run || (label === "上次完整成功" && run.run_id === history.recent?.run_id)) continue;
    info.push(
      ...facts(`${name} · ${label}`, {
        状态: labelOf(jobStates, run.status),
        阶段: labelOf(phases, run.phase),
        是否完整: run.complete,
        匹配当前配置: run.matches_current_config,
        "轮次 ID": uuid(run.run_id),
        "扫描轮次 ID": uuid(run.scan_run_id),
        "后台任务 ID": run.job_id == null ? "未保留" : uuid(run.job_id),
        创建时间: run.created_at,
        完成时间: run.completed_at,
      }),
    );
  }
  return info;
}

function sourceRow(s: StorageSourceSummaryItem, canAudit: boolean): Row {
  const sourceId = uuid(s.source_id);
  const datasetId = s.dataset_id == null ? null : uuid(s.dataset_id);
  const dataset = datasetId === null ? "原数据集已删除" : safe(s.dataset_name ?? datasetId);
  check(typeof s.enabled === "boolean");
  const state = s.unregistered_at ? "已注销" : s.enabled ? "已启用" : "已停用";
  const { scan, preflight, references: ref } = s.diagnostics;
  const original = ref.original_counts;
  const preview = ref.preview_counts;
  const protection = s.external_protection;
  const info = facts("关联来源", {
    来源: s.source_name,
    "来源 ID": sourceId,
    数据集: dataset,
    "数据集 ID": datasetId,
    状态: state,
    注销时间: s.unregistered_at,
  });
  if (protection) {
    info.push(
      ...facts("外部保护记录", {
        责任方: protection.responsible_party,
        恢复方式: labelOf(
          {
            external_backup: "外部备份",
            reacquire: "重新获取",
            unrecoverable: "不可恢复",
            unknown: "未知",
          },
          protection.recovery_method,
        ),
        内部编号: protection.recovery_reference,
        修订: protection.revision,
        登记时间: protection.recorded_at,
        "登记人 ID": protection.recorded_by_id,
      }),
    );
  } else info.push(...facts("外部保护记录", { 状态: "尚未登记" }));
  info.push(
    ...facts("原地引用样本（含保留的历史修订）", {
      引用样本: count(ref.total),
      已核验: original.verified,
      待核验: original.unverified,
      缺失: original.missing,
      内容变化: original.changed,
      仅预览可用: original.preview_only,
      来源不可用: original.unavailable,
      观测起点: ref.observed_from,
      最近观测: ref.observed_through,
    }),
    ...facts("预览与完整原图缓存", {
      预览就绪: preview.ready,
      预览失败: preview.failed,
      未生成或记录失效: preview.unrecorded,
      未启用: preview.not_requested,
      已停用: preview.blocked,
      最近预览记录: ref.preview_recorded_at,
      完整原图缓存记录: ref.original_cache_recorded_count,
      最近缓存登记: ref.original_cache_recorded_at,
      核验范围: "已有记录不保证对象现在可读，完整缓存也不代表来源已恢复。",
    }),
    ...runFacts("扫描", scan),
    ...runFacts("预检 / 登记", preflight),
  );
  return {
    id: sourceId,
    values: {
      name: safe(s.source_name),
      dataset,
      state,
      references: ref.total,
      scan: scan.recent ? labelOf(jobStates, scan.recent.status) : "暂无记录",
    },
    facts: info,
    link: datasetId ? { kind: "source", datasetId, sourceId } : undefined,
    choices: canAudit
      ? [
          {
            label: "此来源故障记录",
            drill: true,
            link: audit({
              action: "storage.fault",
              target_type: "storage_location",
              detail: `source_id=${sourceId}`,
            }),
          },
        ]
      : undefined,
  };
}

function jobRow(job: StorageSourceJob): Row {
  const id = uuid(job.id);
  const kind = labelOf({ dataset_scan: "目录扫描", dataset_registration: "预检 / 登记" }, job.kind);
  const state = labelOf(jobStates, job.status);
  return {
    id,
    values: { kind, state, created: safe(job.created_at), completed: safe(job.completed_at) },
    facts: facts("关联后台任务", {
      "任务 ID": id,
      类型: kind,
      状态: state,
      创建时间: job.created_at,
      完成时间: job.completed_at,
    }),
    link: { kind: "job", id },
  };
}

const modes = { sources: "关联来源诊断", jobs: "关联后台任务", scale: "已采纳源规模" };

export function sourceSummary(id: string, mode: keyof typeof modes): Route {
  return {
    title: modes[mode],
    async load(read, cursor, actor) {
      requireStorage(actor);
      const params = query({
        limit: mode === "sources" ? limit : 1,
        cursor: mode === "sources" ? cursor : null,
        jobs_limit: mode === "jobs" ? limit : 1,
        jobs_cursor: mode === "jobs" ? cursor : null,
        include_total: true,
      });
      const data = (await read(
        `/storage-locations/${uuid(id)}/source-summary${params}`,
      )) as StorageSourceSummary;
      check(data?.location_id === id, "来源摘要与请求的位置不符");
      const summary = `来源 ${safe(data.total)} · 受影响数据集 ${safe(data.dataset_count)} · 后台任务 ${safe(data.jobs.total)}`;
      if (mode === "scale") {
        return details(
          [
            ...facts("位置关联", {
              可见来源: data.total,
              受影响数据集: data.dataset_count,
              保留的后台任务: data.jobs.total,
            }),
            ...sourceScale(data.usage).info,
          ],
          { summary },
        );
      }
      if (mode === "jobs") {
        const pagination = pageInfo(data.jobs, cursor);
        return collection(
          [
            ["kind", "任务"],
            ["state", "状态"],
            ["created", "创建时间"],
            ["completed", "完成时间"],
          ],
          data.jobs.items.map(jobRow),
          { ...pagination, summary, empty: "暂无保留的后台任务" },
        );
      }
      const pagination = pageInfo(data, cursor);
      return collection(
        [
          ["name", "来源"],
          ["dataset", "数据集"],
          ["state", "状态"],
          ["references", "引用样本"],
          ["scan", "最近扫描"],
        ],
        data.items.map((item) => sourceRow(item, permits(actor, "teamRoot"))),
        {
          ...pagination,
          summary,
          empty: "暂无可见来源",
          choices: [
            { label: "受影响数据集", link: { kind: "datasets", locationId: id } },
            { label: modes.jobs, link: sourceSummary(id, "jobs") },
            { label: modes.scale, link: sourceSummary(id, "scale") },
          ],
        },
      );
    },
  };
}
