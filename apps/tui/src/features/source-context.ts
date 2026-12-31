import type {
  DatasetOut,
  DatasetRegistrationOut,
  DatasetScanOut,
  DatasetSourceOut,
} from "@yoao/api-types";
import type { Identity } from "../runtime/session.ts";
import { bytes, managedDataset, storedPath } from "./data-chain.ts";
import {
  check,
  count,
  facts,
  limit,
  query,
  safe,
  uuid,
  type Content,
  type Link,
  type Route,
  type Row,
} from "./desk.ts";
import type { Fact } from "./model.ts";
import { labelOf, section } from "./project-fields.ts";
import type { Request } from "./projects.ts";

export type SourceRef = {
  datasetId: string;
  sourceId: string;
  locationId: string;
  pathLabel: string;
};
export type ScanRef = SourceRef & { scanId: string };
export type RegistrationRef = ScanRef & { registrationId: string };

export function pageQuery(
  cursor: string | null,
  filters?: Record<string, string | boolean | undefined>,
) {
  return query({ ...filters, limit, cursor, include_total: cursor === null });
}

export function digest(value: unknown) {
  check(
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    "摘要须为 64 位小写十六进制字符串",
  );
  return value;
}

export function sampleLink(datasetId: string, itemId: string | null | undefined): Link | undefined {
  if (itemId != null) return { kind: "sample", datasetId, itemId: uuid(itemId) };
}

export function pathFact(ref: SourceRef, path: string, group: string): Fact {
  return { group, label: ref.pathLabel, value: storedPath(path) };
}

export async function readSource(
  read: Request,
  actor: Identity,
  datasetId: string,
  sourceId: string,
) {
  const dataset = await managedDataset(read, actor, datasetId, "sources");
  const source = (await read(`/dataset-sources/${uuid(sourceId)}`)) as DatasetSourceOut;
  check(source?.id === sourceId && source.dataset_id === datasetId, "返回的来源与数据集或请求不符");
  return { dataset, source };
}

export function sourceRoute(
  ref: SourceRef,
  title: string,
  load: (
    read: Request,
    cursor: string | null,
    source: DatasetSourceOut,
    dataset: DatasetOut,
  ) => Promise<Content>,
): Route {
  return {
    title,
    async load(read, cursor, actor) {
      const { dataset, source } = await readSource(read, actor, ref.datasetId, ref.sourceId);
      check(source.location_id === ref.locationId, "来源位置已变化，请重新打开来源");
      return load(read, cursor, source, dataset);
    },
  };
}

export function checkRun(run: DatasetScanOut | DatasetRegistrationOut, ref: SourceRef) {
  check(run?.source_id === ref.sourceId, "返回的轮次不属于当前来源");
  uuid(run.id);
  if (run.async_job_id != null) uuid(run.async_job_id);
  check(
    typeof run.status === "string" &&
      typeof run.phase === "string" &&
      run.counts &&
      typeof run.counts === "object",
  );
}

export async function readScan(read: Request, ref: ScanRef) {
  const run = (await read(`/dataset-scans/${uuid(ref.scanId)}`)) as DatasetScanOut;
  checkRun(run, ref);
  check(run.id === ref.scanId && typeof run.complete === "boolean", "返回的扫描轮次与请求不符");
  return run;
}

export async function readRegistration(read: Request, ref: ScanRef, expectedId?: string) {
  const run = (await read(
    `/dataset-scans/${uuid(ref.scanId)}/registration`,
  )) as DatasetRegistrationOut | null;
  if (run !== null) {
    checkRun(run, ref);
    check(run.scan_run_id === ref.scanId, "返回的登记不属于当前扫描");
  }
  check(expectedId === undefined || run?.id === expectedId, "登记轮次已变化，请重新查看扫描");
  return run;
}

export const cacheLabels = { none: "无持久缓存", preview: "仅预览", on_demand: "按需原图" };
export const ownershipLabels = { reference: "原地引用", managed_copy: "托管复制" };
export const runStates = {
  pending: "等待执行",
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
export const phases = {
  enumerating: "枚举",
  resume_validation: "恢复校验",
  validating: "校验",
  preflight: "接入预检",
  registering: "正式登记",
};
const reasons = {
  content_changed: "内容摘要不同，保留旧样本",
  observation_changed: "内容相同，文件观测已变化",
  qualification_changed: "来源资格已变化",
  outside_selection_rules: "不在当前规则范围内",
  not_enumerated: "本轮未枚举，不代表删除",
  not_a_candidate: "不是本轮候选文件",
  permission_denied: "没有读取权限",
  path_unavailable: "路径不可用",
  source_changed: "读取期间来源变化",
  content_mismatch: "与已核验内容不同",
  reference_content_changed: "内容或身份观测变化，保留旧样本",
  filesystem_unavailable: "文件暂不可读",
  content_too_large: "超出读取上限",
  invalid_image: "图片损坏或无法解码",
  image_format_unsupported: "不支持的图片格式",
  image_pixel_budget_exceeded: "图片像素超限",
  invalid_video: "视频损坏或无有效视频流",
  video_format_unsupported: "不支持的视频容器",
  video_codec_unsupported: "视频编码无可用播放路径",
  video_probe_failed: "视频元信息探测失败",
  invalid_point_cloud: "点云文件头或数据长度无效",
  point_cloud_format_unsupported: "不支持的点云格式",
  point_cloud_layout_required: "缺少点云布局或坐标约定",
  invalid_calibration: "标定文件无效",
  dataset_modality_mismatch: "与数据集模态不匹配",
  agent_capability_unsupported: "站点 Agent 不支持此读取预算",
  modality_registration_not_enabled: "该模态尚未开放登记",
  dataset_busy: "数据集繁忙",
  snapshot_capacity_exceeded: "读取繁忙",
  dispatch_unavailable: "派发暂不可用",
  source_busy: "来源有手动任务",
  access_revoked: "执行账号权限已变化",
  api_key_authority_revoked: "执行凭据已撤销、过期或变更",
  configuration_changed: "来源或位置配置已变化",
  root_identity_changed: "存储根身份已变化",
  cancelled_by_user: "用户已取消",
  run_authority_changed: "本轮任务已由其他身份接续",
  schedule_revision_changed: "周期计划已变化",
  worker_anchor_unverified: "工作节点访问能力未确认",
};

export function reason(code: string | null | undefined) {
  if (code == null || !Object.hasOwn(reasons, code)) return safe(code);
  return `${labelOf(reasons, code)}（${code}）`;
}

const scanMetrics = {
  processed_count: "已处理",
  observed_count: "已观测",
  file_count: "已观测文件",
  directory_count: "目录",
  skipped_count: "已跳过",
};
const registrationMetrics = {
  indexed_count: "已索引",
  pending_count: "待核验",
  ready_count: "已核验待登记",
  registered_count: "本轮已登记",
  unchanged_count: "已有样本保留",
  error_count: "异常",
  existing_count: "原已登记路径",
  estimated_new_count: "预计新增",
  skipped_count: "扫描排除",
  indexed_bytes: "扫描观测体量",
  original_estimated_bytes: "预计复制原件",
  original_copy_bytes: "已新增原件",
  preview_estimated_bytes: "预计预览体量",
  preview_retained_bytes: "已存预览体量",
  preview_estimated_count: "预览估算已测",
  preview_estimate_error_count: "预览估算失败",
  preview_failed_count: "预览生成失败",
};

export function runFacts(
  run: DatasetScanOut | DatasetRegistrationOut,
  source: DatasetSourceOut,
): Fact[] {
  const scan = "complete" in run;
  const group = scan ? "扫描" : "预检与登记";
  const result = facts(group, {
    [scan ? "扫描 ID" : "登记 ID"]: run.id,
    来源ID: run.source_id,
    阶段: labelOf(phases, run.phase),
    状态: labelOf(runStates, run.status),
    错误原因: reason(run.error_code),
    代次: count(run.generation),
    轮次来源修订: count(run.source_revision),
    当前来源修订: count(source.config_revision),
    配置一致: run.source_revision === source.config_revision,
    发起方式: run.initiator === "scheduled" ? "周期计划" : "手动",
    创建时间: run.created_at,
    结束时间: run.completed_at,
    后台作业ID: run.async_job_id,
  });
  if (scan) result.push(...facts(group, { 完整扫描: run.complete }));
  else {
    result.push(
      ...facts(group, {
        扫描ID: uuid(run.scan_run_id),
        登记方式: labelOf(ownershipLabels, run.ownership_mode),
        缓存策略: labelOf(cacheLabels, run.cache_policy),
        登记范围: labelOf(
          { all_safe: "所有通过核验的条目", additions_only: "仅新增" },
          run.registration_scope,
        ),
        支持差异比较: run.comparison_available,
        已完成比较: run.comparison_complete,
      }),
    );
    const handoff = run.periodic_sync_handoff;
    if (handoff)
      result.push(
        ...facts("周期同步交接", {
          交接状态:
            handoff.handoff_status === "enabled"
              ? "已启用"
              : handoff.handoff_status === "skipped"
                ? "已跳过"
                : (handoff.handoff_status ?? "待交接"),
          跳过原因: handoff.handoff_error,
          交接完成: handoff.handoff_done,
          计划修订: handoff.handoff_schedule_revision,
          间隔分钟: handoff.interval_minutes,
          时区: handoff.timezone,
          下次执行: handoff.next_run_at,
          新增策略:
            handoff.new_file_policy === "pure_additions"
              ? "纯新增轮次自动登记"
              : handoff.new_file_policy,
        }),
      );
  }
  for (const [key, label] of Object.entries(scan ? scanMetrics : registrationMetrics)) {
    const value = run.counts[key];
    if (value != null)
      result.push({
        group: "本轮统计",
        label,
        value: key.endsWith("_bytes") ? bytes(value) : String(count(value)),
      });
  }
  return result;
}

export function jobRow(run: DatasetScanOut | DatasetRegistrationOut): Row[] {
  if (run.async_job_id == null) return [];
  const id = uuid(run.async_job_id);
  const name = "complete" in run ? "扫描作业" : "预检与登记作业";
  return [section(id, name, id, facts(name, { 作业ID: id, 轮次ID: run.id }), { kind: "job", id })];
}
