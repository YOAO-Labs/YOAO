import type {
  PluginInstallationUpdateStatusOut,
  PluginUpdatesStatusListOut,
} from "@yoao/api-types";
import {
  check,
  collection,
  details,
  facts,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import {
  base,
  code,
  codes,
  diagnostic,
  digest,
  flag,
  idOf,
  label,
  list,
  matches,
  numberOf,
  stamp,
} from "./deployments-fields.ts";
import { deploymentJob, phases, statuses } from "./deployments-jobs.ts";
import { governancePage } from "./governance-access.ts";
import type { Request } from "./projects.ts";

const policy = {
  notify_only: "仅提示",
  auto_compatible_idle: "兼容且空闲时自动更新",
  follow_dev: "跟随开发分支",
  pinned: "固定版本",
  external_manual: "外部维护",
};
const changes = {
  none: "无变化",
  metadata_only: "仅元数据",
  new_version: "新版本",
  tag_digest_drift: "同标签摘要漂移",
  incompatible: "需人工核准",
};
const outcome = {
  succeeded: "成功",
  no_change: "无变化",
  deferred_busy: "繁忙，已推迟",
  rolled_back: "已回滚",
  rollback_failed_halted: "回滚失败，已停流",
  failed: "失败",
};
const trigger = { manual: "手动", scheduled: "定时" };
const filters = {
  all: "全部安装",
  available: "有更新",
  offline: "上游离线",
  halted: "已停流",
  approval: "需审批或重新确认",
  replaced: "已被替换",
};

function businessReason(value?: string | null) {
  if (!value) return "—";
  if (value.startsWith("上游检查未通过")) return "上游检查未通过";
  return typeof value === "string" &&
    /[\u3400-\u9fff]/.test(value) &&
    /^[\p{L}\p{N} _，,。；：（）()-]{1,220}$/u.test(value) &&
    !/\b(?:ssh|curl|docker|bash|sudo|python|wget|cookie|password|authorization|token|secret)\b|--/i.test(
      value,
    )
    ? safe(value)
    : "原因包含诊断信息，已隐藏";
}

function bindings(installation: string): Route {
  return governancePage("安装项目绑定", "root", async (read) => {
    const response = (await read(`${base}/updates/${uuid(installation)}/bindings`)) as Record<
      string,
      string[]
    >;
    const enabled = new Set(list(response?.enabled).map(uuid));
    const primary = new Set(list(response?.primary).map(uuid));
    const rows = Array.from(
      new Set([...enabled, ...primary]),
      (projectId): Row => ({
        id: projectId,
        values: {
          project: projectId,
          enabled: safe(enabled.has(projectId)),
          primary: safe(primary.has(projectId)),
        },
        facts: facts("项目绑定", {
          "安装 ID": installation,
          "项目 ID": projectId,
          已启用: enabled.has(projectId),
          主资源池: primary.has(projectId),
        }),
        link: { kind: "project", projectId },
      }),
    );
    return collection(
      [
        ["project", "项目 ID"],
        ["enabled", "已启用"],
        ["primary", "主资源池"],
      ],
      rows,
      {
        summary: `已启用 ${enabled.size} · 设为主池 ${primary.size} · Enter 打开项目`,
        empty: "当前资源池没有项目绑定",
      },
    );
  });
}

async function readUpdates(read: Request) {
  const response = (await read(`${base}/updates/status`)) as PluginUpdatesStatusListOut;
  const items = list(response?.items);
  const identities = new Set<string>();
  for (const item of items) {
    const id = uuid(item?.installation_id);
    check(!identities.has(id) && typeof item.plugin_id === "string" && !!item.plugin_id);
    identities.add(id);
  }
  return { items, checked: stamp(response.checked_at) };
}

function updateFields(item: PluginInstallationUpdateStatusOut) {
  const fields = [
    ...facts("安装", {
      "插件 ID": code(item.plugin_id),
      "安装 ID": uuid(item.installation_id),
      模式: code(item.execution_mode),
      SSH托管: flag(item.is_ssh_managed),
      前一安装: idOf(item.supersedes_installation_id),
      替代安装: idOf(item.superseded_by_installation_id),
    }),
    ...facts("更新决策", {
      策略: label(policy, item.policy),
      变化: item.change_classification && label(changes, item.change_classification),
      有更新: flag(item.update_available),
      兼容: flag(item.compatible),
      不兼容原因: businessReason(item.incompatibility_reason),
      平台可更新: flag(item.can_platform_update),
      可自动执行: flag(item.can_auto_execute),
      建议方式:
        item.recommended_strategy &&
        label(
          { blue_green: "蓝绿切换", drain_and_replace: "排空后替换" },
          item.recommended_strategy,
        ),
      预计中断: flag(item.interruption_expected),
      已停流: flag(item.traffic_halted),
      需审批: flag(item.requires_approval),
      需重新确认: flag(item.requires_reconfirmation),
      支持当前目标: flag(item.target_supported),
      不支持原因: businessReason(item.target_unsupported_reason),
      上游离线: flag(item.offline),
      上次检查: stamp(item.last_checked_at),
      上次成功: stamp(item.last_successful_check_at),
      检查异常: diagnostic(item.last_check_error),
    }),
    ...facts("版本", {
      已安装: code(item.installed_version),
      运行中: code(item.running_version),
      上游: code(item.upstream_available_version),
      安装摘要: digest(item.installed_digest),
      运行摘要: digest(item.running_digest),
      上游摘要: digest(item.upstream_digest),
      安装源码: digest(item.installed_source_tree_sha256),
      上游源码: digest(item.upstream_source_tree_sha256),
      安装提交: digest(item.installed_commit_sha),
      上游提交: digest(item.upstream_commit_sha),
    }),
  ];
  for (const reason of item.blocked_reasons ?? [])
    fields.push(...facts("更新决策", { 阻塞原因: businessReason(reason) }));
  for (const reason of item.reconfirmation_reasons ?? [])
    fields.push(...facts("更新决策", { 重确认原因: businessReason(reason) }));
  for (const [i, target] of (item.supported_targets ?? []).entries())
    fields.push(
      ...facts(`支持目标 ${i + 1}`, {
        系统: code(target.os),
        架构: code(target.arch),
        设备: code(target.device),
        Python: code(target.python_version),
        模式: code(target.execution_mode),
      }),
    );
  const diff = item.ui_approval_diff;
  if (diff) {
    const missingCaps = diff.missing_capabilities ?? [];
    const uiUnverified = missingCaps.includes("ui_manifest_unverified");
    const realMissingCaps = missingCaps.filter((cap) => cap !== "ui_manifest_unverified");
    fields.push(
      ...facts("界面权限变化", {
        UI声明核验: uiUnverified ? "候选 UI 声明尚未核实，已暂停自动升级" : undefined,
        兼容: flag(diff.compatible),
        有变化: flag(diff.has_changes),
        权限扩大: flag(diff.permissions_expanded),
        已安装摘要: digest(diff.installed_artifact_digest),
        候选摘要: digest(diff.candidate_artifact_digest),
        缺失能力: codes(realMissingCaps),
        不支持的功能: codes(diff.unsupported_features),
        新增面板: codes(diff.panels_added?.map((p) => p.id)),
        删除面板: codes(diff.panels_removed?.map((p) => p.id)),
        新增方法: codes(diff.methods_added?.map((m) => m.name)),
        删除方法: codes(diff.methods_removed?.map((m) => m.name)),
      }),
    );
    for (const reason of diff.expansion_reasons ?? [])
      fields.push(...facts("界面权限变化", { 权限扩大原因: businessReason(reason) }));
    for (const err of diff.compatibility_errors ?? [])
      fields.push(...facts("界面权限变化", { 兼容异常: businessReason(err) }));
    for (const panel of diff.panels_changed ?? [])
      fields.push(
        ...facts("面板变化", {
          面板: code(panel.id),
          仅文案: flag(panel.copy_only),
          新增上下文: codes(panel.contexts_added),
          删除上下文: codes(panel.contexts_removed),
          新增方法: codes(panel.methods_added),
          删除方法: codes(panel.methods_removed),
          新增提议方法: codes(panel.proposal_methods_added),
          删除提议方法: codes(panel.proposal_methods_removed),
          初始方法变化: flag(panel.initial_method_changed),
        }),
      );
    for (const method of diff.methods_changed ?? [])
      fields.push(
        ...facts("方法变化", {
          方法: code(method.name),
          输入范围扩大: flag(method.input_scope_expanded),
          输入结构变更: flag(method.input_schema_changed),
          原输入: codes(method.old_input_fields),
          新输入: codes(method.new_input_fields),
          原输出: code(method.old_output_kind),
          新输出: code(method.new_output_kind),
          原只读: flag(method.old_read_only),
          新只读: flag(method.new_read_only),
          "原超时 (ms)": numberOf(method.old_timeout_ms),
          "新超时 (ms)": numberOf(method.new_timeout_ms),
        }),
      );
  }
  const job = item.active_job;
  if (job)
    fields.push(
      ...facts("当前任务", {
        任务: uuid(job.id),
        状态: label(statuses, job.status),
        阶段: label(phases, job.phase),
        触发方式: job.trigger && label(trigger, job.trigger),
        创建: stamp(job.created_at),
      }),
    );
  const last = item.last_result;
  if (last)
    fields.push(
      ...facts("上次更新", {
        任务: uuid(last.job_id),
        结果: label(outcome, last.status),
        触发方式: last.trigger && label(trigger, last.trigger),
        时间: stamp(last.at),
        原安装: uuid(last.previous_installation_id),
        候选安装: idOf(last.candidate_installation_id),
      }),
    );
  return fields;
}

function updateDetail(id: string): Route {
  return governancePage("插件更新详情", "root", async (read) => {
    const { items } = await readUpdates(read);
    const item = items.find((row) => row.installation_id === id);
    check(item, "安装记录已变化，请刷新列表");
    const choices: Choice[] = [{ label: "项目绑定", link: bindings(id) }];
    if (item.active_job)
      choices.push({ label: "当前更新任务", link: deploymentJob(uuid(item.active_job.id)) });
    if (item.last_result)
      choices.push({ label: "上次更新任务", link: deploymentJob(uuid(item.last_result.job_id)) });
    return details(updateFields(item), {
      summary: `${code(item.plugin_id)} · f 查看项目绑定或更新任务`,
      choices,
    });
  });
}

export function updates(filter: keyof typeof filters = "all", search = ""): Route {
  const page = governancePage("插件更新状态", "root", async (read) => {
    const { items, checked } = await readUpdates(read);
    const rows: Row[] = [];
    for (const item of items) {
      const plugin = code(item.plugin_id);
      const id = item.installation_id;
      if (!matches(search, id, plugin)) continue;
      if (
        (filter === "available" && !item.update_available) ||
        (filter === "offline" && !item.offline) ||
        (filter === "halted" && !item.traffic_halted) ||
        (filter === "approval" && !item.requires_approval && !item.requires_reconfirmation) ||
        (filter === "replaced" && !item.superseded_by_installation_id)
      )
        continue;
      const strategy = label(policy, item.policy);
      const change = item.change_classification ? label(changes, item.change_classification) : "—";
      rows.push({
        id,
        values: {
          name: plugin,
          change,
          status: safe(flag(item.update_available)),
          installed: code(item.installed_version),
          running: code(item.running_version),
          upstream: code(item.upstream_available_version),
          strategy,
        },
        facts: facts("更新状态", {
          "插件 ID": plugin,
          "安装 ID": id,
          策略: strategy,
          变化: change,
          需审批: flag(item.requires_approval),
          上游离线: flag(item.offline),
          已停流: flag(item.traffic_halted),
          上次检查: stamp(item.last_checked_at),
        }),
        link: updateDetail(id),
      });
    }
    return collection(
      [
        ["name", "插件"],
        ["change", "变化"],
        ["status", "有更新"],
        ["installed", "安装"],
        ["running", "运行"],
        ["upstream", "上游"],
        ["strategy", "策略"],
      ],
      rows,
      {
        summary: `${filters[filter]} · 最近检查 ${checked} · 只读缓存，不检查上游`,
        empty: "当前范围没有安装记录",
        choices: Object.entries(filters).map(([key, label]) => ({
          label,
          link: updates(key as keyof typeof filters, search),
        })),
      },
    );
  });
  return {
    ...page,
    search: {
      label: "插件或安装 ID",
      value: search,
      apply: (text) => updates(filter, text.trim()),
    },
  };
}
