import type {
  PluginDeployJobOut,
  PluginDeployJobsPageOut,
  PluginDeployJobSummaryOut,
} from "@yoao/api-types";
import {
  check,
  collection,
  details,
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
  name,
  nodeKey,
  numberOf,
  stamp,
} from "./deployments-fields.ts";
import { deployJobActions } from "./governance-writes.ts";
import { governancePage } from "./governance-access.ts";

const actions: Record<PluginDeployJobOut["action"], string> = {
  open_inference_data_channel: "打开推理数据通道",
  close_inference_data_channel: "关闭推理数据通道",
  open_training_data_channel: "打开训练数据通道",
  close_training_data_channel: "关闭训练数据通道",
  probe_inference_return_path: "推理回程检查",
  inspect_inference_source: "检查推理来源",
  deploy_inference_container: "部署推理容器",
  deploy_inference_uv: "部署 uv 环境",
  deploy_inference_ssh: "SSH 部署推理服务",
  manage_inference_ssh: "管理 SSH 推理服务",
  prepare_inference_weights: "准备模型权重",
  update_inference_plugin: "更新推理插件",
  start_inference_container: "启动推理容器",
  stop_inference_container: "停止推理容器",
  retire_inference_container: "退役推理容器",
  recover_inference_container: "恢复推理容器",
  logs_inference_container: "查询容器日志",
  build_plugin_image: "构建插件镜像",
  run_format_adapter_stdio: "运行格式适配器",
};
export const statuses = {
  queued: "排队中",
  running: "执行中",
  succeeded: "成功",
  failed: "失败",
  interrupted: "已中断",
};
export const phases = {
  queued: "排队",
  validating: "校验",
  pulling: "拉取",
  preparing: "准备",
  building: "构建",
  pushing: "推送",
  describing: "读取描述",
  qualifying: "资格验证",
  activating: "激活",
  stopping: "停止",
  retiring: "退役",
  recovering: "恢复",
  complete: "完成",
};
const guidance = {
  manual_acknowledge: "中断待核查 · 需核实宿主机残留状态",
  ssh_launch_pending: "SSH 启动结果未决 · 需受管恢复或清理",
  cutover_pending: "升级切流未决 · 等待部署器核查路由",
  recovery_governance: "自动恢复异常 · 需实例级治理",
};
const dependencies = {
  docker: "Docker 守护进程",
  nvidia_gpu: "NVIDIA 驱动与 GPU",
  host_boot_id: "宿主机启动标识",
  platform_api: "平台控制面 API",
  token_expiry_high_water: "旧令牌有效期围栏",
};
const blockers = {
  legacy_missing_host_boot_id: "缺少历史宿主机启动 ID",
  evidence_conflict: "离线终止或镜像证据冲突",
  max_attempts_exceeded: "已达重试上限，需人工核查",
  owner_node_mismatch: "实例归属节点不一致",
  container_still_running: "旧容器仍在运行",
  same_boot_exit: "同次开机内异常退出，不自动恢复",
};
const recovery = {
  waiting_dependencies: "等待依赖",
  offline_terminating: "离线终止",
  backing_off: "退避中",
  requires_inspection: "待核查",
};
const outcomes = {
  succeeded: "成功",
  recovered: "已恢复",
  cancelled_desired_stopped: "目标已停止，取消恢复",
  no_change: "无变化",
  deferred_busy: "繁忙，推迟执行",
  switching_routing: "正在切流",
  cutover_abandoned: "已放弃切流",
  cutover_committed: "已提交切流",
  cutover_uncertain: "切流结果未决",
  rolled_back: "已回滚",
  rollback_failed_halted: "回滚失败，已停流",
  rollback_and_halt_failed: "回滚与停流均失败",
};
function reason(labels: Record<string, string>, key?: string | null) {
  return key && Object.hasOwn(labels, key) ? labels[key] : code(key);
}

function jobFacts(job: PluginDeployJobSummaryOut) {
  const request = job.request_summary;
  const inspection =
    job.inspection_kind ||
    (job.action === "recover_inference_container" ? "recovery_governance" : "manual_acknowledge");
  const fields = facts("部署任务", {
    "任务 ID": uuid(job.id),
    操作: label(actions, job.action),
    状态: label(statuses, job.status),
    阶段: label(phases, job.phase),
    部署器: nodeKey(job.deployment),
    创建: stamp(job.created_at),
    更新: stamp(job.updated_at),
    待核查: flag(job.requires_inspection),
    限制: job.requires_inspection ? label(guidance, inspection) : null,
    允许人工确认: flag(job.can_acknowledge),
    允许删除: flag(job.can_delete),
    异常: diagnostic(job.error),
    名称: name(request?.name),
    "目录 ID": code(job.catalog_id ?? request?.catalog_id),
    "插件 ID": code(job.plugin_id ?? request?.plugin_id),
    "安装 ID": idOf(job.installation_id ?? request?.installation_id),
    运行模式: code(request?.runtime_mode),
    结果: reason(outcomes, job.result_outcome),
  });
  if (job.action === "recover_inference_container" || job.blocker_code || job.attempt_count != null)
    fields.push(
      ...facts("恢复", {
        阶段: reason(recovery, job.recovery_stage),
        尝试次数: numberOf(job.attempt_count),
        上限: numberOf(job.max_attempts),
        下次尝试: stamp(job.next_attempt_at),
        等待依赖:
          job.waiting_for == null
            ? null
            : list(job.waiting_for)
                .map((key) => reason(dependencies, key))
                .join("、") || "无",
        阻塞原因: reason(blockers, job.blocker_code),
      }),
    );
  return fields;
}

export function deploymentJob(id: string): Route {
  return governancePage("部署任务进度", "root", async (read, _cursor, actor) => {
    const job = (await read(`${base}/jobs/${uuid(id)}`)) as PluginDeployJobOut;
    check(job?.id === id, "部署任务与所选记录不符");
    const events = list(job.events);
    const fields = jobFacts(job);
    const result = job.result;
    if (result) {
      check(typeof result === "object" && !Array.isArray(result));
      fields.push(
        ...facts("部署结果", {
          结果: typeof result.outcome === "string" ? reason(outcomes, result.outcome) : null,
          "安装 ID": idOf(result.installation_id),
          "插件 ID": code(result.plugin_id),
          版本: code(result.version),
          模型: Array.isArray(result.models) ? codes(result.models) : null,
          设备: code(result.device),
          Python: code(result.python_version),
          试用就绪: flag(result.trial_ready),
          需权重审批: flag(result.needs_asset_approval),
          失败方向: code(result.failed_direction),
          源码摘要: digest(result.source_tree_sha256),
          依赖锁摘要: digest(result.lockfile_sha256),
          可选依赖: Array.isArray(result.selected_extras) ? codes(result.selected_extras) : null,
        }),
      );
    }
    const scope = job.project_authorization_scope;
    if (scope) {
      const targets = list(scope.target_project_ids).map(uuid);
      const authorized = new Set(targets);
      fields.push(
        ...facts("项目授权", {
          发起人: idOf(scope.requested_by_id),
          目标项目: targets.join("、") || "无",
          "安装 ID": idOf(scope.installation_id),
          资源池: idOf(scope.pool_id),
        }),
      );
      for (const item of list(scope.items)) {
        check(authorized.has(uuid(item.project_id)), "授权回执与目标项目不符");
        fields.push(
          ...facts("授权回执", {
            项目: item.project_id,
            状态: label(
              { pending: "等待中", succeeded: "成功", failed: "失败", skipped: "跳过" },
              item.status,
            ),
            异常: diagnostic(item.error),
          }),
        );
      }
    }
    for (const [i, event] of events.entries()) {
      const kind = label({ info: "进度", success: "成功", error: "错误" }, event.kind);
      fields.push(
        ...facts(`时间线 ${i + 1}`, {
          [kind]: `${stamp(event.at)} · ${event.phase == null ? "未注明阶段" : label(phases, event.phase)}`,
        }),
      );
    }
    const actions = deployJobActions(job, actor);
    return details(fields, {
      summary: `${label(statuses, job.status)} · ${label(phases, job.phase)} · ${events.length} 条事件 · 不显示原始日志`,
      ...(actions.length ? { actions } : {}),
    });
  });
}

type Filter = {
  deployment?: string;
  status?: PluginDeployJobOut["status"];
  inspection?: boolean;
  catalog?: string;
};
export function deploymentJobs(filter: Filter = {}, byNode = false): Route {
  const { deployment, status, inspection, catalog } = filter;
  const page = governancePage("部署任务", "root", async (read, cursor) => {
    if (deployment) nodeKey(deployment);
    if (catalog)
      check(
        catalog.length <= 128 && /^[a-z\d][a-z\d._-]*$/i.test(catalog) && safe(catalog) === catalog,
        "请输入有效的目录 ID",
      );
    const jobs = (await read(
      `${base}/jobs${query({ deployment, status, requires_inspection: inspection || undefined, catalog_id: catalog, limit, cursor, include_total: true })}`,
    )) as PluginDeployJobsPageOut;
    const pagination = pageInfo(jobs, cursor);
    const rows = jobs.items.map((job): Row => {
      check(
        (!deployment || deployment === job.deployment) &&
          (!status || status === job.status) &&
          (!inspection || job.requires_inspection === true),
        "部署任务与查询范围不符",
      );
      return {
        id: uuid(job.id),
        values: {
          name: name(job.request_summary?.name || job.catalog_id || job.plugin_id || job.id),
          action: label(actions, job.action),
          status: label(statuses, job.status),
          phase: label(phases, job.phase),
          node: nodeKey(job.deployment),
          inspection: safe(flag(job.requires_inspection)),
          updated: stamp(job.updated_at),
        },
        facts: jobFacts(job),
        link: deploymentJob(job.id),
      };
    });
    const choices: Choice[] = [
      { label: "清空筛选", link: deploymentJobs() },
      { label: "全部状态", link: deploymentJobs({ ...filter, status: undefined }, byNode) },
      ...Object.entries(statuses).map(([value, label]) => ({
        label,
        link: deploymentJobs({ ...filter, status: value as keyof typeof statuses }, byNode),
      })),
      {
        label: inspection ? "不限核查状态" : "仅待核查",
        link: deploymentJobs({ ...filter, inspection: !inspection }, byNode),
      },
      {
        label: byNode ? "按目录 ID 搜索" : "按部署器名称搜索",
        link: deploymentJobs(filter, !byNode),
      },
    ];
    return collection(
      [
        ["name", "插件 / 任务"],
        ["action", "操作"],
        ["status", "状态"],
        ["phase", "阶段"],
        ["node", "部署器"],
        ["inspection", "待核查"],
        ["updated", "更新"],
      ],
      rows,
      {
        ...pagination,
        choices,
        summary: [
          deployment && `部署器 ${deployment}`,
          catalog && `目录 ${catalog}`,
          status ? statuses[status] : "全部状态",
          inspection && "仅待核查",
          byNode ? "/ 查部署器" : "/ 查目录 ID",
        ]
          .filter(Boolean)
          .join(" · "),
        empty: "当前范围没有部署任务",
      },
    );
  });
  return {
    ...page,
    search: {
      label: byNode ? "部署器名称（精确）" : "目录 ID（精确）",
      value: (byNode ? deployment : catalog) || "",
      apply: (text) =>
        deploymentJobs(
          { ...filter, [byNode ? "deployment" : "catalog"]: text.trim() || undefined },
          byNode,
        ),
    },
  };
}
