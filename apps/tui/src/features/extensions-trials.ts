import type { TrainerPluginRecord, TrainerTrialJobOut } from "@yoao/api-types";
import {
  check,
  collection,
  details,
  facts,
  limit,
  query,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import {
  code,
  flag,
  modes,
  named,
  number,
  object,
  sha,
  stamp,
  tiers,
  trainerId,
  trainerStates,
} from "./extensions-common.ts";
import { governancePage } from "./governance-access.ts";
import { section } from "./project-fields.ts";

const path = "/admin/trainer-plugins/trials";
const statuses = {
  queued: "排队中",
  running: "试训中",
  succeeded: "已成功",
  failed: "已失败",
  cancelled: "已取消",
};
const phases = {
  queued: "等待训练执行器领单",
  preparing: "准备隔离试训目录",
  describing: "提取能力快照",
  validating_config: "校验训练配置契约",
  training: "执行固定样本试训",
  verifying: "核验事件、权重与成员回执",
  finishing: "提交试训结果",
  completed: "试训核验通过",
  failed: "试训未通过",
  cancelled: "试训已取消",
};
const reasons = {
  trial_oom: "试训内存不足",
  trial_cancelled: "试训已取消",
  trial_input_mismatch: "输入成员与试训要求不符",
  trial_verification_failed: "试训回执或产物未通过核验",
  trial_execution_failed: "执行器试训失败",
  trial_qualification_rejected: "平台拒绝试训资格报告",
  trainer_executor_heartbeat_expired: "执行器心跳已过期",
  trainer_local_plugin_not_discovered: "执行器未发现匹配的本机训练器",
};

function slot(value: unknown) {
  if (typeof value === "string" && /^[\w.-]+\/(?:cpu|gpu)-\d+$/.test(value)) {
    const [node, device] = value.split("/");
    return `${code(node)} · ${device}`;
  }
  return code(value);
}

export function artifactFacts(
  pluginId: string | null,
  artifact: string | null | undefined,
  identity: unknown,
) {
  const local = identity == null ? undefined : object(identity);
  if (local?.plugin_id != null && pluginId != null)
    check(local.plugin_id === pluginId, "本机制品与训练器标识不符");
  const match = typeof artifact === "string" ? /@sha256:([a-f0-9]{64})$/.exec(artifact) : null;
  if (!local) return facts("制品", { "镜像 SHA-256": match?.[1] });
  return facts("本机制品", {
    节点: code(local.node_id),
    训练槽: slot(local.resource_id),
    版本: code(local.version),
    "包 SHA-256": sha(local.package_digest),
    "清单 SHA-256": sha(local.manifest_sha256),
    "入口文件 SHA-256": sha(local.entrypoint_sha256),
    "锁文件 SHA-256": sha(local.lockfile_sha256),
  });
}

function keyOrder(a: string, b: string) {
  for (let i = 0; i < Math.min(a.length, b.length); ) {
    const left = a.codePointAt(i)!,
      right = b.codePointAt(i)!;
    if (left !== right) return left - right;
    i += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function canonical(value: unknown, depth = 0): string {
  check(depth < 32, "资格报告嵌套过深");
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item, depth + 1)).join(",")}]`;
  const fields = object(value);
  return `{${Object.keys(fields)
    .sort(keyOrder)
    .map((key) => `${JSON.stringify(key)}:${canonical(fields[key], depth + 1)}`)
    .join(",")}}`;
}

async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(bytes), (part) => part.toString(16).padStart(2, "0")).join("");
}

function evidence(value: unknown) {
  const trial = object(value);
  const fields = facts("真实试训", {
    配置校验通过: flag(trial.validate_config_ok),
    真实训练通过: flag(trial.real_train_ok),
    退出码: number(trial.exit_code),
    试训产物已发布: flag(trial.trial_published),
    输入只读: flag(trial.input_readonly),
    网络模式: code(trial.network_mode),
    参数定义: code(trial.schema_id),
    参数定义摘要: sha(trial.schema_digest),
    事件数: number(trial.events_count),
    "事件 SHA-256": sha(trial.events_sha256),
    "结果 SHA-256": sha(trial.result_sha256),
    加载成员数: Array.isArray(trial.loaded_members) ? trial.loaded_members.length : null,
    成员摘要: sha(trial.members_digest),
  });
  const issues: string[] = [];
  if (trial.validate_config_ok !== true || trial.real_train_ok !== true || trial.exit_code !== 0)
    issues.push("配置校验或真实训练未通过");
  if (trial.trial_published !== false) issues.push("未确认试训产物禁止发布");
  const isDigest = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  if (
    typeof trial.events_count !== "number" ||
    !Number.isSafeInteger(trial.events_count) ||
    trial.events_count < 1 ||
    !isDigest(trial.events_sha256) ||
    !isDigest(trial.result_sha256)
  )
    issues.push("缺少有效事件或结果摘要");
  if (
    trial.loaded_members != null &&
    (!Array.isArray(trial.loaded_members) ||
      !trial.loaded_members.length ||
      !trial.loaded_members.every((item) => typeof item === "string" && item.trim()))
  )
    issues.push("输入成员证据无效");
  for (const [key, label] of [
    ["weights", "权重"],
    ["checkpoints", "检查点"],
  ] as const) {
    const artifacts = trial[key];
    if (key === "weights" && (!Array.isArray(artifacts) || !artifacts.length))
      issues.push("缺少权重证据");
    if (artifacts == null) continue;
    check(Array.isArray(artifacts));
    fields.push(...facts("真实试训", { [`${label}数`]: artifacts.length }));
    for (const [i, item] of artifacts.entries()) {
      const a = object(item);
      if (
        typeof a.path !== "string" ||
        !a.path.trim() ||
        a.path.startsWith("/") ||
        a.path.split("/").includes("..") ||
        !isDigest(a.sha256) ||
        !Number.isSafeInteger(a.size_bytes) ||
        Number(a.size_bytes) <= 0
      )
        issues.push(`${label} ${i + 1} 的制品证据无效`);
      fields.push(
        ...facts(`${label} ${i + 1}`, {
          "大小（字节）": number(a.size_bytes),
          "SHA-256": sha(a.sha256),
        }),
      );
    }
  }
  return { fields, issues };
}

export async function qualification(record: TrainerPluginRecord) {
  const report =
    record.qualification_report == null ? undefined : object(record.qualification_report);
  const expected = record.qualification_report_sha256;
  const problems: string[] = [];
  if (!expected) problems.push("未提供资格报告摘要");
  if (!report) problems.push("未提供资格报告正文");
  const trial = report?.trial_run == null ? undefined : evidence(report.trial_run);
  if (report) {
    if (expected && (await digest(report)) !== expected) problems.push("报告正文与规范摘要不一致");
    if (report.passed !== true) problems.push("报告未标记通过");
    if (report.plugin_id !== record.plugin_id || report.version !== record.version)
      problems.push("插件标识或版本不符");
    if (report.execution_mode !== record.execution_mode) problems.push("执行方式不符");
    if (report.capabilities_digest !== record.capabilities_digest)
      problems.push("能力快照摘要不符");
    const caps = report.capabilities;
    if (
      caps != null &&
      (!Array.isArray(caps) ||
        caps.length !== record.capabilities.length ||
        caps.some((item, i) => item !== record.capabilities[i]))
    )
      problems.push("能力列表不符");
    if (record.execution_mode === "container") {
      if (
        !record.artifact ||
        !/@sha256:[a-f0-9]{64}$/.test(record.artifact) ||
        report.artifact !== record.artifact
      )
        problems.push("容器镜像与登记制品不符");
    } else if (
      !Array.isArray(record.entrypoint) ||
      !record.entrypoint.length ||
      !record.entrypoint.every((v) => typeof v === "string" && v) ||
      report.entrypoint_digest !== (await digest({ entrypoint: record.entrypoint }))
    )
      problems.push("本机执行入口摘要不符");
    if (trial) problems.push(...trial.issues);
    else problems.push("报告缺少真实试训证据");
  }
  const summary = problems.length ? "证据缺失或不一致" : "报告与登记信息一致";
  return section("qualification", "资格核验", summary, [
    ...facts("已存报告", {
      核验结果: summary,
      问题: problems.join("；") || "无",
      报告标记通过: flag(report?.passed),
      核验时间: stamp(report?.verified_at),
      "报告 SHA-256": sha(expected),
      "入口 SHA-256": sha(report?.entrypoint_digest),
      说明: "仅核对已存报告和登记信息，不代表当前可启用或可执行",
    }),
    ...(trial?.fields ?? []),
  ]);
}

function trialInfo(item: TrainerTrialJobOut, filter?: string) {
  const id = uuid(item?.id),
    plugin = item.plugin_id == null ? null : trainerId(item.plugin_id);
  check(!filter || filter === plugin, "试训与所选训练器不符");
  const status = named(statuses, item.status);
  check(typeof item.phase === "string" && item.phase && typeof item.auto_enable === "boolean");
  const phase = Object.hasOwn(phases, item.phase) ? named(phases, item.phase) : code(item.phase);
  const mode = named(modes, item.execution_mode);
  const created = stamp(item.created_at);
  const reason =
    item.error_code && Object.hasOwn(reasons, item.error_code)
      ? named(reasons, item.error_code)
      : item.status === "failed"
        ? "没有可显示的标准失败原因"
        : null;
  const fields = facts("试训", {
    "试训 ID": id,
    "插件 ID": plugin ?? "尚未识别",
    状态: status,
    阶段: phase,
    失败或取消原因: reason,
    错误码: code(item.error_code),
    退出码: number(item.exit_code),
    取消请求: flag(item.cancel_requested),
    运行方式: mode,
    来源: named(tiers, item.source_tier),
    安全策略: named({ strict: "严格", default: "默认" }, item.security_profile),
    请求自动启用: item.auto_enable,
    目标槽: slot(item.target_resource_id),
    执行槽: slot(item.resource_id),
    执行器: code(item.executor_id),
    创建时间: created,
    开始时间: stamp(item.started_at),
    心跳时间: stamp(item.heartbeat_at),
    完成时间: stamp(item.completed_at),
    更新时间: stamp(item.updated_at),
  });
  return { id, plugin, status, phase, mode, created, fields };
}

function trialDetail(id: string, plugin?: string) {
  return governancePage("试训详情", "root", async (read) => {
    const item = (await read(`${path}/${id}`)) as TrainerTrialJobOut;
    check(item?.id === id, "试训 ID 与所选记录不符");
    const info = trialInfo(item, plugin);
    const result = item.result_plugin;
    if (result) {
      check(
        result.plugin_id === info.plugin &&
          result.execution_mode === item.execution_mode &&
          (item.execution_mode !== "container" || result.artifact === item.artifact) &&
          result.qualification_report_sha256 === item.qualification_report_sha256,
        "试训结果与训练器身份或资格摘要不符",
      );
    }
    const trial = item.trial_evidence == null ? undefined : evidence(item.trial_evidence);
    return details(
      [
        ...info.fields,
        ...artifactFacts(info.plugin, item.artifact, item.artifact_identity),
        ...facts("结果", {
          试训产物已发布: flag(item.trial_published),
          "报告 SHA-256": sha(item.qualification_report_sha256),
          试训证据: trial ? trial.issues.join("；") || "试训证据完整" : "未返回",
          试训结束时状态: result ? named(trainerStates, result.status) : null,
          插件版本: code(result?.version),
          登记修订: number(result?.revision),
          能力摘要: sha(result?.capabilities_digest),
        }),
        ...(trial?.fields ?? []),
      ],
      { summary: `${info.status} · ${info.phase} · 仅历史回执，不显示执行日志` },
    );
  });
}

export function trials(plugin?: string, size = limit): Route {
  return governancePage("试训历史", "root", async (read) => {
    const data = (await read(
      `${path}${query({ plugin_id: plugin, limit: size })}`,
    )) as TrainerTrialJobOut[];
    check(Array.isArray(data) && data.length <= size);
    let failed = 0,
      running = 0;
    const items = data.map((item): Row => {
      const info = trialInfo(item, plugin);
      if (item.status === "failed") failed++;
      if (item.status === "running" || item.status === "queued") running++;
      return {
        id: info.id,
        values: {
          name: info.plugin ?? "尚未识别",
          status: info.status,
          phase: info.phase,
          mode: info.mode,
          created: info.created,
        },
        facts: info.fields,
        link: trialDetail(info.id, info.plugin ?? undefined),
      };
    });
    check(new Set(items.map((row) => row.id)).size === items.length);
    const other = size === limit ? 100 : limit;
    return collection(
      [
        ["name", "插件"],
        ["status", "状态"],
        ["phase", "试训阶段"],
        ["mode", "运行方式"],
        ["created", "创建时间"],
      ],
      items,
      {
        summary: `${plugin ?? "所有训练器"} · 最近 ${size} 条 · 接口最多返回 100 条，不提供翻页`,
        counts: `本次返回 ${items.length} · 排队或试训中 ${running} · 失败 ${failed}`,
        total: data.length === size ? null : data.length,
        choices: [{ label: `最近 ${other} 条`, link: trials(plugin, other) }],
        empty: "未返回试训记录",
      },
    );
  });
}
