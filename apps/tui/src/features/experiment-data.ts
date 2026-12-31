import type { TrainingAttemptOut, TrainingRunDetail, TrainingRunOut } from "@yoao/api-types";
import { parameters } from "./ai-access.ts";
import { check, count, facts, isId, safe, uuid } from "./desk.ts";
import type { Fact } from "./model.ts";
import { fact, labelOf } from "./project-fields.ts";
import type { Request } from "./projects.ts";

export type Selection = { runId: string; attemptId: string };
export type Execution = TrainingRunDetail & { attempt: TrainingAttemptOut };
export const states = {
  queued: "排队中",
  preparing: "准备数据",
  training: "训练中",
  evaluating: "评估中",
  uploading: "保存产物",
  cancelling: "正在停止",
  lost: "执行器失联",
  succeeded: "训练成功",
  failed: "失败",
  cancelled: "已取消",
};
export const tasks = { detect: "目标检测", segment: "实例分割" };

export function record(value: unknown): Record<string, unknown> {
  if (value == null) return {};
  check(typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function task(run: TrainingRunOut) {
  const frozen = run.config.task ?? record(record(run.config.configuration).identity).task;
  const value = frozen ?? run.task;
  if (value === "instance-segmentation" || value === "segmentation") return "segment";
  return value === "detection" ? "detect" : safe(value);
}

export function runPath(projectId: string, runId: string) {
  return `/projects/${uuid(projectId)}/training-runs/${uuid(runId)}`;
}

export function checkRun(run: TrainingRunOut, projectId: string, id?: string) {
  check(
    run?.project_id === projectId && isId(run.id) && (id === undefined || run.id === id),
    "实验归属已变化，请重新选择",
  );
  check(
    isId(run.dataset_id) &&
      (run.current_attempt_id === null || isId(run.current_attempt_id)) &&
      typeof run.name === "string" &&
      typeof run.status === "string" &&
      run.config &&
      run.metrics,
  );
  check(
    run.config.dataset_id == null || run.config.dataset_id === run.dataset_id,
    "冻结配置与实验的数据版本不符",
  );
}

export async function readRun(read: Request, projectId: string, runId: string) {
  const data = (await read(runPath(projectId, runId))) as TrainingRunDetail;
  checkRun(data?.run, projectId, runId);
  check(Array.isArray(data.attempts));
  const ids = new Set<string>();
  for (const attempt of data.attempts) {
    check(
      isId(attempt?.id) &&
        !ids.has(attempt.id) &&
        count(attempt.ordinal) > 0 &&
        typeof attempt.status === "string",
    );
    ids.add(attempt.id);
  }
  check(
    !data.run.current_attempt_id || ids.has(data.run.current_attempt_id),
    "当前执行不属于此实验，请刷新",
  );
  for (const model of data.registered_models ?? []) {
    check(isId(model.id) && ids.has(model.attempt_id), "注册模型的来源执行不属于此实验");
  }
  return data;
}

export async function readExecution(
  read: Request,
  projectId: string,
  selected: Selection,
): Promise<Execution> {
  const data = await readRun(read, projectId, selected.runId);
  const attempt = data.attempts.find((item) => item.id === selected.attemptId);
  check(attempt, "所选执行不存在或不属于此实验，请重新选择");
  return { ...data, attempt };
}

export function metricFacts(group: string, values: unknown): Fact[] {
  const rows: Fact[] = [];
  for (const [key, value] of Object.entries(record(values))) {
    check(value === null || Number.isFinite(value));
    rows.push(fact(safe(key), value, group));
  }
  return rows;
}

export function description(run: TrainingRunOut) {
  const config = run.config;
  const framework =
    [config.framework, config.framework_version]
      .filter((v) => v != null)
      .map(safe)
      .join(" ") || "—";
  const base = safe(
    typeof config.base_model === "string" ? config.base_model : record(config.base_model).id,
  );
  const values = {
    name: safe(run.name),
    status: labelOf(states, run.status),
    task: labelOf(tasks, task(run)),
    framework,
    base,
    progress: `${safe(run.metrics.epoch)} / ${safe(record(config.parameters).epochs)}`,
    created_at: safe(run.created_at),
  };
  const info = facts("训练实验", {
    实验名称: run.name,
    实验ID: run.id,
    状态: values.status,
    任务: values.task,
    训练框架: framework,
    基础权重: base,
    "上报轮次 / 计划": values.progress,
    当前执行ID: run.current_attempt_id,
    训练数据版本: run.dataset_id,
    配置摘要: run.config_digest,
    创建人ID: run.creator_id,
    创建时间: run.created_at,
    完成时间: run.completed_at,
    自动触发ID: run.auto_trigger_id,
    参数搜索ID: run.study_id,
    作业ID: run.async_job_id,
    错误: run.error_message,
  });
  if (run.status === "lost") info.push(fact("资源状态", "等待核对进程退出；失联不表示已释放资源"));
  if (run.status === "cancelling") info.push(fact("停止请求", "等待执行器确认退出"));
  info.push(...metricFacts("当前执行最近上报", run.metrics.values));
  return { values, facts: info };
}

export function attemptFacts(attempt: TrainingAttemptOut) {
  const { failure, native_budget: budget, native_accounting: accounting } = attempt;
  const elapsed = attempt.started_at
    ? (attempt.completed_at ? Date.parse(attempt.completed_at) : Date.now()) -
      Date.parse(attempt.started_at)
    : NaN;
  const info = facts(`执行 #${attempt.ordinal}`, {
    执行ID: attempt.id,
    状态: labelOf(states, attempt.status),
    续训来源执行: attempt.resume_from_id,
    执行器: attempt.executor_id,
    资源标识: attempt.resource_id,
    开始时间: attempt.started_at,
    最近心跳: attempt.heartbeat_at,
    完成时间: attempt.completed_at,
    [attempt.completed_at ? "墙钟耗时（秒）" : "至查询时已过（秒）"]:
      elapsed >= 0 ? elapsed / 1000 : null,
    错误: attempt.error_message,
  });
  if (failure)
    info.push(
      ...facts("失败诊断", {
        原因码: failure.code,
        阶段: labelOf(states, failure.stage),
        来源: failure.source,
        异常类型: failure.exception_type,
        脱敏诊断: failure.diagnostic,
        配置摘要: failure.config_digest,
      }),
    );
  if (budget || accounting)
    info.push(
      ...facts("原生计时", {
        "预留额度（秒）": budget?.allowance_seconds,
        计时状态: accounting?.state,
        "原生耗时（秒）": accounting?.native_seconds,
        "超额（秒）": accounting?.overrun_seconds,
        已触发时限: accounting?.deadline_triggered,
        停止原因: accounting?.stop_reason,
        已确认退出: accounting?.exit_confirmed,
        退出码: accounting?.exit_code,
      }),
    );
  return info;
}

const origins = {
  user: "自行设置",
  platform: "平台管理",
  native_default: "原生默认值",
  default: "受控默认值",
  inactive: "未生效",
};
export type Input = Fact & { origin?: string };

export function effective(run: TrainingRunOut) {
  return record(record(run.config.configuration).effective_values);
}

function parameterInputs(run: TrainingRunOut): Input[] {
  const c = run.config;
  if (!c.configuration)
    return parameters("旧配置已保存参数", { ...record(c.fixed_options), ...record(c.parameters) });
  const config = record(c.configuration);
  const source = record(config.origins);
  const inactive = config.inactive_fields;
  const reasons = Array.isArray(inactive)
    ? Object.fromEntries(inactive.map((key) => [safe(key), "未生效"]))
    : record(inactive);
  const rows: Input[] = parameters("生效参数", effective(run));
  for (const row of rows) {
    const key = row.label.split(/[.[]/, 1)[0];
    const origin = source[key];
    row.origin = typeof origin === "string" ? labelOf(origins, origin) : "来源未知";
    if (Object.hasOwn(reasons, key) || origin === "inactive") row.group = "未生效参数";
  }
  rows.push(...parameters("未生效说明", reasons));
  return rows;
}

export function frozen(run: TrainingRunOut): Input[] {
  const c = run.config;
  const base: Record<string, unknown> =
    typeof c.base_model === "string" ? { id: c.base_model } : record(c.base_model);
  const plugin = record(c.trainer_plugin);
  const init = record(c.initialization);
  const weights = record(init.artifact);
  const identity = record(record(c.configuration).identity);
  return [
    ...facts("冻结数据", {
      数据版本: run.dataset_id,
      训练任务: labelOf(tasks, task(run)),
      数据桥接: record(c.data_contract).bridge,
      数据契约: c.dataset_contract,
      格式: c.format,
      训练包摘要: c.dataset_digest,
      "训练包 SHA256": c.dataset_sha256,
      验证集摘要: c.validation_digest,
      原生类别顺序: Array.isArray(c.classes) ? c.classes.map(safe).join("、") : null,
    }),
    ...facts("训练器", {
      框架: c.framework,
      框架版本: c.framework_version,
      适配器修订: c.adapter_revision,
      协议: c.trainer_protocol,
      插件: plugin.plugin_id,
      插件版本: plugin.version,
      执行模式: plugin.execution_mode,
      能力摘要: plugin.capabilities_digest,
      需要GPU: plugin.requires_gpu,
      镜像摘要: c.image_digest,
      基础权重: base.id,
      模型系列: base.family,
      "基础权重 SHA256": base.sha256,
    }),
    ...facts("原始初始化", {
      来源: init.kind === "trained_model" ? "项目模型 · 仅权重" : (init.kind ?? "目录权重"),
      模型名称: init.model_name,
      模型版本: init.model_version_id ?? run.initialization_model_id,
      来源实验: init.run_id,
      来源执行: init.attempt_id,
      来源摘要: init.source_digest,
      来源验证集摘要: init.validation_digest,
      "权重 SHA256": weights.sha256 ?? base.sha256,
      权重字节数: weights.size_bytes,
    }),
    ...facts("参数定义", {
      标识: c.configuration ? identity.schema_id : "旧配置，未保存的默认值未知",
      摘要: identity.schema_digest,
      框架: identity.framework,
      框架版本: identity.framework_version,
      任务: identity.task,
      模型系列: identity.model_family,
      适配器修订: identity.adapter_revision,
    }),
    ...parameterInputs(run),
  ];
}

export function executionInputs({ run, attempt, attempts }: Execution) {
  const runtime = attempt.runtime;
  const parent = attempts.find((a) => a.id === attempt.resume_from_id);
  const checkpoint = Object.values(parent?.artifacts ?? {})
    .map(record)
    .find((item) => item.role === "checkpoint");
  return [
    ...facts("本次初始化", {
      方式: attempt.resume_from_id
        ? "完整检查点续训"
        : record(run.config.initialization).kind === "trained_model"
          ? "项目模型权重 · 全新训练"
          : "基础模型",
      续训来源执行: attempt.resume_from_id,
      "续训检查点 SHA256": checkpoint?.sha256,
      续训检查点轮次: checkpoint?.epoch,
    }),
    ...facts("运行环境", {
      执行器协议: runtime.executor_protocol,
      设备类型: runtime.device_kind,
      配置设备: runtime.configured_device,
      实际设备: runtime.effective_device,
      GPU标识: runtime.gpu_uuid,
      "统一内存（MB）": runtime.unified_memory_mb,
      初始化策略摘要: runtime.initialization_policy_digest,
      原生计时策略摘要: runtime.native_budget_policy_digest,
      输入回执策略摘要: runtime.input_receipt_policy_digest,
    }),
  ];
}
