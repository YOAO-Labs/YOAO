import type {
  AsyncJobListResponse,
  AsyncJobOut,
  LogPage,
  StorageJobProgressOut,
  TrainingQueuePage,
  TrainingRunDetail,
  TrainingRunOut,
  VideoTrackerJobListItem,
  VideoTrackerJobOut,
  VideoTrackerJobsResponse,
} from "@yoao/api-types";
import { plain } from "../runtime/session.ts";
import { roundAttempt } from "./active-learning.ts";
import { isId, type Route } from "./desk.ts";
import { evaluationAttempt } from "./evaluations.ts";
import type { Column, DataRow, Fact } from "./model.ts";
import type { Request } from "./projects.ts";

type AsyncRef = { kind: "async" | "prediction"; id: string; projectId: string | null };
type VideoRef = { kind: "video"; id: string; projectId: string; taskId: string };
type TrainingRef = { kind: "training"; id: string; projectId: string };
export type JobRef = AsyncRef | VideoRef | TrainingRef;
type LogSource = { kind: "logs"; projectId: string; runId: string; attemptId: string };
type Listing = { kind: JobRef["kind"]; projectId: string | null };
export type JobSource = Listing | LogSource;
export type JobPage = {
  title: string;
  columns: Column[];
  items: (DataRow & { ref?: JobRef })[];
  videoCounts?: Record<string, number | undefined>;
  nextCursor: string | null;
  total: number | null;
};
export type JobDetail = {
  title: string;
  ref: JobRef;
  facts: Fact[];
  active: boolean;
  download?: { url: string; size?: number; name?: string; expiresAt?: string };
  logs?: JobSource;
  target?: Route;
};

const pageSize = 20;
const labels = {
  async: "通用作业",
  prediction: "预标注作业",
  video: "视频跟踪作业",
  training: "训练作业",
};
const predictionKinds = ["batch_predict", "prediction_retry", "predictions_import"];
const kindNames: Record<string, string> = {
  batch_predict: "批量预标注",
  prediction_retry: "失败预测重试",
  predictions_import: "预测导入",
  export: "数据导出",
  create_tasks: "创建任务",
  dataset_import: "数据集导入",
  dataset_scan: "目录扫描",
  dataset_registration: "目录预检与登记",
  media_backfill: "数据集媒体回填",
  dataset_quality: "数据集质检",
  dataset_quality_review: "质量批量复核",
  training_dataset: "训练数据构建",
  training_run: "模型训练",
  training_preview: "增强预览",
  sample_evaluation: "逐样本评估",
  active_learning_round: "主动学习选样",
  video_tracker: "视频跟踪",
  video_correction: "视频掩码纠错",
  video_asset_retry: "视频资产重试",
  video_track_quality: "视频轨迹质检",
  audit_archive: "审计归档",
  mask_qc: "掩码质检",
  mask_repair: "掩码批量修复",
  mask_repair_rollback: "掩码修复回滚",
  mask_format_import: "掩码格式导入",
  point_cloud_cross_frame: "点云跨帧传播",
  scene_cross_frame: "场景跨帧传播",
  point_cloud_quality: "点云质量检查",
  storage_usage: "存储对象盘点",
  storage_migration_inventory: "存储迁移清单",
  storage_migration_copy: "存储迁移复制",
  managed_original_verification: "托管原件核验",
  managed_original_reclaim: "托管原件回收",
  managed_reference_reconciliation: "托管原件引用核对",
};

type State = [label: string, active: boolean];
const asyncStates: Record<AsyncJobOut["status"], State> = {
  pending: ["等待执行", true],
  running: ["运行中", true],
  completed: ["已完成", false],
  failed: ["失败", false],
  cancelled: ["已取消", false],
};
const videoStates: Record<VideoTrackerJobOut["status"], State> = {
  queued: ["排队中", true],
  running: ["跟踪中", true],
  completed: ["已完成", false],
  failed: ["失败", false],
  cancelled: ["已取消", false],
  pending_review: ["待审核", false],
  partially_reviewed: ["部分审核", false],
  accepted: ["已采纳", false],
  discarded: ["已丢弃", false],
};
export function jobStates(kind: "video" | "prediction" | "training"): Record<string, State> {
  return kind === "video" ? videoStates : kind === "training" ? trainingStates : asyncStates;
}

const trainingStates: Record<string, State> = {
  queued: ["排队中", true],
  preparing: ["准备中", true],
  training: ["训练中", true],
  evaluating: ["评估中", true],
  uploading: ["上传中", true],
  cancelling: ["取消中", true],
  lost: ["执行器失联", true],
  succeeded: ["训练成功", false],
  failed: ["训练失败", false],
  cancelled: ["已取消", false],
};

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("服务器返回的作业数据格式不正确或与当前作业不符。");
}

function id(value: unknown): string {
  check(typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value));
  return value;
}

function count(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

const sensitive =
  /[a-z][\w+.-]{0,15}:\/\/|https?%3a|\/\/|\/[^\s]*\?|\?[^\s]*=|\bak_|\beyJ[\w-]+\.|\bbearer\s|(?:token|secret|password|credential|signature|authorization|api[_ -]?key|cookie|x-amz-[\w-]+)["']?\s*[:=]|\{\s*["']/i;
function display(value: unknown): string {
  check(typeof value === "string");
  const sample = plain(value.slice(0, 576).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""));
  const index = sample.search(sensitive);
  if (index >= 0 && index <= 512) return `${sample.slice(0, index)}[已隐藏]`;
  if (value.length <= 512) return sample;
  const end = /[\ud800-\udbff]/.test(sample[511]) ? 511 : 512;
  return `${sample.slice(0, end)}…（已截断）`;
}

function text(value: unknown): string {
  check(typeof value === "string" && value.trim());
  return display(value);
}

function state(states: Record<string, State>, key: string): State {
  check(typeof key === "string" && key.trim());
  return Object.hasOwn(states, key) ? states[key] : [`未知状态（${display(key)}）`, false];
}

export function jobMenu(projectId: string | null): { label: string; source: JobSource }[] {
  return (["async", "prediction", "video", "training"] as const).map((kind) => ({
    label: labels[kind],
    source: { kind, projectId },
  }));
}

export function asyncRef(jobId: string): JobRef {
  return { kind: "async", id: id(jobId), projectId: null };
}

type Job = AsyncJobOut | VideoTrackerJobListItem | VideoTrackerJobOut | TrainingRunOut;
type Receipt = { status: string; active: boolean; facts: Fact[]; created: string; name: string };
function receipt(job: Job, ref: JobRef, [status, active]: State, name: string): Receipt {
  check(job.id === ref.id);
  const facts: Fact[] = [
    { label: "作业 ID", value: ref.id },
    { label: "状态", value: status },
  ];
  if (job.error_message) facts.push({ label: "错误", value: display(job.error_message) });
  if (ref.projectId) facts.push({ label: "项目 ID", value: ref.projectId });
  const created = text(job.created_at);
  facts.push({ label: "创建时间", value: created });
  if ("started_at" in job && job.started_at)
    facts.push({ label: "开始时间", value: text(job.started_at) });
  if (job.completed_at) facts.push({ label: "结束时间", value: text(job.completed_at) });
  return { status, active, facts, created, name };
}

const resultCounts: Record<string, string> = {
  success_count: "成功数",
  failed_count: "失败数",
  skipped_count: "跳过数",
  imported_tasks: "导入任务数",
  created_tasks: "新建任务数",
  file_count: "文件数",
  imported: "导入数",
  skipped: "跳过数",
  error_count: "错误数",
};

type Stage = StorageJobProgressOut["stage"];
type Unit = StorageJobProgressOut["unit"];
const storageSteps: Record<string, [Stage, Unit][]> = {
  dataset_scan: [
    ["scanning", "directories"],
    ["scanning", "pages"],
    ["validating", "directories"],
    ["validating", "pages"],
  ],
  dataset_registration: [
    ["preflight", "entries"],
    ["registering", "entries"],
  ],
  storage_usage: [["enumerating", "pages"]],
  storage_migration_inventory: [
    ["enumerating", "records"],
    ["enumerating", "pages"],
    ["publishing", "records"],
  ],
  storage_migration_copy: [
    ["preparing", "objects"],
    ["copying", "objects"],
    ["verifying", "objects"],
    ["publishing", "objects"],
  ],
};
const stages: Record<Stage, string> = {
  scanning: "扫描目录",
  validating: "校验扫描结果",
  preflight: "登记预检",
  registering: "登记样本",
  enumerating: "读取清单",
  preparing: "准备复制计划",
  copying: "复制对象",
  verifying: "核验对象",
  publishing: "发布结果",
};
const units: Record<Unit, string> = {
  directories: "个目录",
  pages: "页",
  entries: "条登记项",
  records: "条清单记录",
  objects: "个对象",
};

function progressTime(value: unknown) {
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value)
    : NaN;
}

function consistentTimes(job: AsyncJobOut, observedAt: string, idle: number) {
  const last = progressTime(job.last_progress_at);
  const observed = progressTime(observedAt);
  return (
    last >= progressTime(job.created_at) &&
    (job.started_at == null || last >= progressTime(job.started_at)) &&
    observed >= last &&
    Math.abs(Math.floor((observed - last) / 1000) - idle) <= 1
  );
}

function storageProgress(job: AsyncJobOut, facts: Fact[]) {
  const label = "已提交进展";
  if (job.status === "pending") {
    facts.push({ label, value: "等待执行，尚不能确认本轮已提交进展" });
    return "等待执行";
  }
  const p = job.progress_observation;
  if (
    !p ||
    p.schema !== 1 ||
    !isId(p.execution_id) ||
    !storageSteps[job.kind].some(([stage, unit]) => p.stage === stage && p.unit === unit) ||
    !Number.isSafeInteger(p.sequence) ||
    p.sequence <= 0 ||
    !Number.isSafeInteger(p.completed) ||
    p.completed < 0 ||
    p.attention_after_seconds !== 900 ||
    p.idle_seconds == null ||
    !Number.isSafeInteger(p.idle_seconds) ||
    p.idle_seconds < 0 ||
    !job.last_progress_at ||
    !consistentTimes(job, p.observed_at, p.idle_seconds)
  ) {
    facts.push({ label, value: "暂无可核对的记录，不能根据百分比、更新时间或心跳推断进展" });
    return "暂无有效观测";
  }
  const value = `${stages[p.stage]} · ${p.completed} ${units[p.unit]}`;
  facts.push(
    { label, value },
    { label: "最后推进时间", value: job.last_progress_at },
    { label: "服务器观测时间", value: p.observed_at },
  );
  if (job.status === "running") {
    facts.push({ label: "距最后推进", value: `${p.idle_seconds} 秒` });
    if (p.idle_seconds >= p.attention_after_seconds) {
      facts.push({
        label: "进展提醒",
        value: `已 ${Math.floor(p.idle_seconds / 60)} 分钟没有新的已提交进展。请核实来源、队列或执行节点，不能据此判断作业已停止或失败。`,
      });
      return `请核对 · ${value}`;
    }
  } else {
    facts.push({ label: "记录范围", value: "仅保留作业结束前的最后记录，不代表底层操作已收尾" });
  }
  return value;
}

function learningAttempt(job: AsyncJobOut, facts: Fact[]) {
  if (job.kind !== "sample_evaluation" && job.kind !== "active_learning_round") return;
  const evaluation = job.kind === "sample_evaluation";
  const resourceId = job.payload?.[evaluation ? "evaluation_id" : "round_id"];
  const attemptId = job.payload?.attempt_id;
  const hasResource = isId(resourceId);
  const hasAttempt = isId(attemptId);
  if (hasResource) facts.push({ label: evaluation ? "评估 ID" : "轮次 ID", value: resourceId });
  if (hasAttempt) facts.push({ label: "执行尝试 ID", value: attemptId });
  if (!job.project_id || !hasResource || !hasAttempt) {
    facts.push({ label: "关联尝试", value: "缺少有效的项目、资源或尝试 ID，无法定位这次执行" });
    return;
  }
  return {
    open: evaluation ? evaluationAttempt : roundAttempt,
    projectId: job.project_id,
    resourceId,
    attemptId,
  };
}

function predictionFacts(job: AsyncJobOut, facts: Fact[]) {
  const { payload, result } = job;
  const fields = {
    batch_id: "批次 ID",
    batch_display_id: "批次编号",
    task_id: "任务 ID",
    task_display_id: "任务编号",
    failed_prediction_id: "原失败记录 ID",
    model_label: "模型",
    model_id: "模型标识",
    model_key: "模型键",
    prompt: "提示词",
    output_mode: "输出方式",
    error_type: "原错误类型",
    pipeline_id: "管线 ID",
  };
  for (const [key, label] of Object.entries(fields)) {
    const value = payload[key];
    if (typeof value === "string" && value) facts.push({ label, value: display(value) });
  }
  if (job.project_display_id)
    facts.push({ label: "项目编号", value: text(job.project_display_id) });
  if (typeof result.duration_ms === "number" && Number.isFinite(result.duration_ms))
    facts.push({ label: "耗时（ms）", value: String(result.duration_ms) });
  if (typeof payload.total_tasks === "number")
    facts.push({ label: "范围内任务数", value: String(count(payload.total_tasks)) });
  if (Array.isArray(payload.pipeline_stages))
    facts.push({ label: "管线阶段数", value: String(payload.pipeline_stages.length) });
  if (Array.isArray(result.pipeline_stages)) {
    for (const stats of result.pipeline_stages) {
      check(stats && typeof stats === "object");
      const values = [];
      for (const [key, label] of Object.entries({
        detected: "检测",
        targeted: "目标",
        ok: "成功",
        failed: "失败",
        skipped_geometry: "几何跳过",
      })) {
        if (stats[key] != null) values.push(`${label} ${count(stats[key])}`);
      }
      facts.push({ label: `阶段 ${count(stats.stage)}`, value: values.join(" · ") || "无统计" });
    }
  }
  if (Array.isArray(result.failed_prediction_ids)) {
    for (const value of result.failed_prediction_ids) {
      if (isId(value)) facts.push({ label: "失败记录 ID", value });
    }
  }
}

function asyncReceipt(job: AsyncJobOut, ref: AsyncRef) {
  check(job && typeof job.kind === "string" && job.kind.trim());
  check(ref.kind !== "prediction" || predictionKinds.includes(job.kind));
  check(ref.projectId === null || job.project_id === ref.projectId);
  check(job.result && typeof job.result === "object" && !Array.isArray(job.result));
  check(count(job.progress_pct) <= 100);
  const name = Object.hasOwn(kindNames, job.kind) ? kindNames[job.kind] : display(job.kind);
  const info = receipt(job, ref, state(asyncStates, job.status), name);
  info.facts.push({ label: "作业类型", value: name });
  let progress: string;
  if (Object.hasOwn(storageSteps, job.kind)) progress = storageProgress(job, info.facts);
  else {
    progress = `${job.progress_pct}%`;
    info.facts.push({ label: "进度", value: progress });
  }
  if (ref.projectId === null && job.project_id !== null)
    info.facts.push({ label: "项目 ID", value: id(job.project_id) });
  if (job.project_name) info.facts.push({ label: "项目", value: display(job.project_name) });
  if (ref.kind === "prediction") predictionFacts(job, info.facts);
  if (predictionKinds.includes(job.kind)) {
    const raw = job.result.total_cost;
    const cost = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
    if (typeof cost === "number" && Number.isFinite(cost))
      info.facts.push({ label: "成本（美元）", value: cost.toFixed(4) });
  }
  if (info.active && job.result.cancel_requested === true)
    info.facts.push({ label: "取消请求", value: "等待作业停止" });
  for (const key in resultCounts) {
    const value = job.result[key];
    if (typeof value === "number")
      info.facts.push({ label: resultCounts[key], value: String(count(value)) });
  }
  return { info, progress, attempt: learningAttempt(job, info.facts) };
}

function exportResult(result: AsyncJobOut["result"], detail: JobDetail) {
  const { download_url: url, size_bytes: size, expires_at: expiresAt } = result;
  const expiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
  let reason: string;
  if (typeof url !== "string" || !url.trim()) reason = "未提供下载链接";
  else if (typeof expiresAt !== "string" || !Number.isFinite(expiry) || expiry <= Date.now())
    reason = "链接已过期或有效期未知，请重新导出";
  else if (size != null && (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0))
    reason = "文件大小无效";
  else {
    detail.download = { url, expiresAt, name: `yoao-export-${detail.ref.id}.zip` };
    if (typeof size === "number") {
      detail.download.size = size;
      detail.facts.push({ label: "文件大小", value: `${size} 字节` });
    }
    detail.facts.push({ label: "下载有效期至", value: display(expiresAt) });
    return;
  }
  detail.facts.push({ label: "无法下载", value: reason });
}

function videoReceipt(job: VideoTrackerJobListItem | VideoTrackerJobOut, ref: VideoRef) {
  check(job && job.task_id === ref.taskId);
  const info = receipt(job, ref, state(videoStates, job.status), text(job.model_key));
  const range = `${count(job.from_frame)}–${count(job.to_frame)}`;
  info.facts.push(
    { label: "任务 ID", value: ref.taskId },
    { label: "模型", value: info.name },
    { label: "帧范围", value: range },
  );
  if (job.direction)
    info.facts.push({
      label: "跟踪方向",
      value:
        job.direction === "forward"
          ? "向后追踪"
          : job.direction === "backward"
            ? "向前追踪"
            : text(job.direction),
    });
  if (job.dataset_item_id) info.facts.push({ label: "样本 ID", value: id(job.dataset_item_id) });
  if (job.segment_id) info.facts.push({ label: "片段 ID", value: id(job.segment_id) });
  if (job.annotation_id) info.facts.push({ label: "标注 ID", value: id(job.annotation_id) });
  if ("job_kind" in job) {
    if (job.job_kind) info.facts.push({ label: "跟踪类型", value: text(job.job_kind) });
    if (job.correction_frame != null)
      info.facts.push({ label: "纠正帧", value: String(count(job.correction_frame)) });
    if (job.revision != null)
      info.facts.push({ label: "修订", value: String(count(job.revision)) });
    if (job.touched_annotation_ids)
      info.facts.push({ label: "涉及标注数", value: String(job.touched_annotation_ids.length) });
  }
  if ("cancel_requested_at" in job && job.cancel_requested_at)
    info.facts.push({ label: "请求取消时间", value: text(job.cancel_requested_at) });
  return { info, range };
}

function trainingReceipt(run: TrainingRunOut, ref: TrainingRef) {
  check(run && run.project_id === ref.projectId);
  const info = receipt(run, ref, state(trainingStates, run.status), text(run.name));
  info.facts.push({ label: "训练名称", value: info.name });
  if (run.async_job_id) info.facts.push({ label: "关联通用作业 ID", value: id(run.async_job_id) });
  if (run.current_attempt_id !== null)
    info.facts.push({ label: "当前尝试 ID", value: id(run.current_attempt_id) });
  return info;
}

function runPath(projectId: string, runId: string) {
  return `/projects/${projectId}/training-runs/${runId}`;
}

export async function jobDetail(read: Request, ref: JobRef): Promise<JobDetail> {
  id(ref.id);
  if (ref.projectId !== null) id(ref.projectId);
  if (ref.kind === "video") id(ref.taskId);
  const title = labels[ref.kind];
  if (ref.kind === "training") {
    const data = (await read(runPath(ref.projectId, ref.id))) as TrainingRunDetail;
    check(Array.isArray(data?.attempts));
    const { facts, active } = trainingReceipt(data.run, ref);
    const detail: JobDetail = { title, ref, facts, active };
    const attemptId = data.run.current_attempt_id;
    if (attemptId !== null) {
      const current = data.attempts.find((attempt) => attempt?.id === attemptId);
      check(current);
      if (current.error_message && current.error_message !== data.run.error_message)
        facts.push({ label: "尝试错误", value: display(current.error_message) });
      detail.logs = { kind: "logs", projectId: ref.projectId, runId: ref.id, attemptId };
    }
    return detail;
  }
  if (ref.kind === "video") {
    const job = (await read(`/video-tracker-jobs/${ref.id}`)) as VideoTrackerJobOut;
    const { facts, active } = videoReceipt(job, ref).info;
    return { title, ref, facts, active };
  }
  const job = (await read(`/async-jobs/${ref.id}`)) as AsyncJobOut;
  const { info, attempt } = asyncReceipt(job, ref);
  const detail: JobDetail = { title, ref, facts: info.facts, active: info.active };
  if (attempt)
    detail.target = attempt.open(attempt.projectId, attempt.resourceId, attempt.attemptId);
  if (job.kind === "export" && job.status === "completed") exportResult(job.result, detail);
  return detail;
}

function row(
  ref: JobRef,
  info: Receipt,
  project: string | null | undefined,
  extra?: Record<string, string>,
) {
  const values = {
    name: info.name,
    status: info.status,
    job_id: ref.id.slice(0, 8),
    project: project ? display(project) : (ref.projectId ?? "—"),
    created: info.created,
    ...extra,
  };
  return { id: ref.id, ref, values, facts: info.facts };
}

function page<T>(
  source: Listing,
  cursor: string | null,
  data: { items: T[]; next_cursor?: string | null; has_more?: boolean; total?: number | null },
  columns: Column[],
  project: (item: T) => DataRow & { ref: JobRef },
): JobPage {
  check(Array.isArray(data?.items) && data.items.length <= pageSize);
  const nextCursor = data.next_cursor ?? null;
  check(
    nextCursor === null || (typeof nextCursor === "string" && nextCursor && nextCursor !== cursor),
  );
  const video = source.kind === "video";
  if (!video) check(data.has_more === (nextCursor !== null));
  const items = data.items.map((item) => {
    check(item);
    const projected = project(item);
    check(source.projectId === null || projected.ref.projectId === source.projectId);
    return projected;
  });
  columns.push(["job_id", "作业 ID"], ["project", "项目"], ["created", "创建时间"]);
  return {
    title: labels[source.kind],
    columns,
    items,
    nextCursor,
    total: video || data.total == null ? null : count(data.total),
  };
}

async function logPage(read: Request, source: LogSource, cursor: string | null): Promise<JobPage> {
  const { projectId, runId, attemptId } = source;
  const after = cursor === null ? 0 : count(Number(cursor));
  const path = `${runPath(projectId, runId)}/attempts/${attemptId}/logs`;
  const data = (await read(`${path}?after=${after}&limit=${pageSize}`)) as LogPage;
  check(
    data?.attempt_id === attemptId && Array.isArray(data.items) && data.items.length <= pageSize,
  );
  let last = after;
  const items = data.items.map((entry) => {
    check(entry && count(entry.sequence) > last);
    last = entry.sequence;
    const value = display(entry.text);
    const captured = text(entry.captured_at);
    return {
      id: String(last),
      values: { sequence: last, value, captured },
      facts: [
        { label: "日志序号", value: String(last) },
        { label: "采集时间", value: captured },
        { label: "日志", value },
      ],
    };
  });
  const next = count(data.next_cursor);
  check(
    next >= last &&
      next <= 2147483647 &&
      typeof data.has_more === "boolean" &&
      (!data.has_more || next > after),
  );
  return {
    title: "训练日志",
    columns: [
      ["sequence", "序号"],
      ["value", "日志"],
      ["captured", "采集时间"],
    ],
    items,
    nextCursor: data.has_more ? String(next) : null,
    total: null,
  };
}

export async function jobPage(
  read: Request,
  source: JobSource,
  cursor: string | null,
  filter?: { status?: string; search?: string; imports?: boolean; batchId?: string },
): Promise<JobPage> {
  if (source.kind === "logs") return logPage(read, source, cursor);
  let query = `limit=${pageSize}`;
  if (source.kind !== "video") query += `&include_total=${cursor === null}`;
  if (source.projectId !== null) query += `&project_id=${encodeURIComponent(source.projectId)}`;
  if (cursor !== null) query += `&cursor=${encodeURIComponent(cursor)}`;
  if (source.kind === "training") {
    const data = (await read(`/training/runs?state=all&${query}`)) as TrainingQueuePage;
    return page(
      source,
      cursor,
      data,
      [
        ["name", "训练名称"],
        ["status", "状态"],
      ],
      ({ run, project_name }) => {
        check(run);
        const ref: TrainingRef = {
          kind: "training",
          projectId: id(run.project_id),
          id: id(run.id),
        };
        return row(ref, trainingReceipt(run, ref), project_name);
      },
    );
  }
  if (filter?.status) query += `&status=${encodeURIComponent(filter.status)}`;
  if (filter?.search)
    query += `&${source.kind === "video" ? "model_key" : "search"}=${encodeURIComponent(filter.search)}`;
  if (source.kind === "video") {
    const data = (await read(`/video-tracker-jobs?${query}`)) as VideoTrackerJobsResponse;
    const result = page(
      source,
      cursor,
      data,
      [
        ["name", "模型"],
        ["status", "状态"],
        ["range", "帧范围"],
      ],
      (job) => {
        check(!filter?.status || job.status === filter.status);
        check(!filter?.search || job.model_key === filter.search);
        const ref: VideoRef = {
          kind: "video",
          id: id(job.id),
          projectId: id(job.project_id),
          taskId: id(job.task_id),
        };
        const { info, range } = videoReceipt(job, ref);
        return row(ref, info, job.project_name, { range });
      },
    );
    result.videoCounts = data.counts;
    return result;
  }
  const kind = source.kind;
  const onlyKind = filter?.imports
    ? "predictions_import"
    : filter?.batchId
      ? "batch_predict"
      : undefined;
  if (onlyKind) query += `&kind=${onlyKind}`;
  else if (kind === "prediction") for (const value of predictionKinds) query += `&kind=${value}`;
  const data = (await read(`/async-jobs?${query}`)) as AsyncJobListResponse;
  const result = page(
    source,
    cursor,
    data,
    [
      ["name", "作业类型"],
      ["status", "状态"],
      ["progress", "进度"],
    ],
    (job) => {
      check(!filter?.status || job.status === filter.status);
      check(!onlyKind || job.kind === onlyKind);
      const ref: AsyncRef = {
        kind,
        id: id(job.id),
        projectId: job.project_id === null ? null : id(job.project_id),
      };
      const { info, progress } = asyncReceipt(job, ref);
      return row(ref, info, job.project_name, { progress });
    },
  );
  if (filter?.batchId) {
    result.items = result.items.filter((_, i) => {
      const job = data.items[i];
      const ids = job.result.failed_prediction_ids;
      return job.payload.batch_id === filter.batchId && Array.isArray(ids) && ids.some(isId);
    });
    result.total = null;
  }
  return result;
}
