import type { ConnectorAllowlistOut, Job, ManagerStatus, PluginSettingsOut } from "@yoao/api-types";
import {
  check,
  collection,
  count,
  details,
  facts,
  isId,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import { identifier } from "./settings-baseline.ts";
import { timestamp, toggle } from "./settings-values.ts";

function destination(value: string, networksOnly = false) {
  check(typeof value === "string");
  const network = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]*:[0-9a-f:.]+)(?:\/\d{1,3})?$/i.test(value);
  const host = !networksOnly && /^\.?[a-z\d-]+(?:\.[a-z\d-]+)*\.?$/i.test(value);
  return network || host ? safe(value) : "[格式异常，已隐藏]";
}

export function allowlist(): Route {
  return governancePage("连接器出网白名单", "root", async (read) => {
    const data = (await read("/storage-connections/allowlist")) as ConnectorAllowlistOut;
    check(
      Array.isArray(data?.entries) && (data.source === "database" || data.source === "environment"),
    );
    const source = data.source === "database" ? "数据库覆盖" : "部署默认";
    const rows = data.entries.map((entry, i): Row => {
      const target = destination(entry);
      const kind = target.startsWith("[")
        ? "未知"
        : target.startsWith(".")
          ? "域名后缀"
          : target.includes("/")
            ? "网段"
            : "主机";
      return {
        id: `host:${i}`,
        values: { target, kind, source },
        facts: facts("存储连接器", {
          目标: target,
          类型: kind,
          来源: source,
          适用范围: "S3、OSS 与 SFTP；不验证连通性",
        }),
      };
    });
    return collection(
      [
        ["target", "目标"],
        ["kind", "类型"],
        ["source", "来源"],
      ],
      rows,
      {
        summary: `${source} · 环回、链路本地、多播、未指定与保留地址始终禁止访问`,
        empty: "白名单为空，拒绝全部连接器出网",
      },
    );
  });
}

export function pluginReadiness(): Route {
  return governancePage("插件运行状态", "root", async (read) => {
    const data = (await read("/settings/plugins")) as PluginSettingsOut;
    const state = data?.readiness;
    check(typeof state?.training_enabled === "boolean");
    const mode = state.plugin_security_profile;
    check(mode === "strict" || mode === "default" || mode === undefined);
    const fields = [
      ...facts("训练执行器", {
        在线学习与训练: toggle(state.training_enabled),
        训练心跳超时: `${count(state.training_heartbeat_timeout_seconds)} 秒`,
      }),
      ...facts("通知渠道", {
        地址验证限流: `${count(state.notification_channel_verify_rate_limit_per_minute)} 次/分钟`,
        投递巡检间隔: `${count(state.notification_channel_sweep_interval_seconds)} 秒`,
      }),
      ...facts("外部推理服务", {
        安全模式: mode === "strict" ? "严格" : mode === "default" ? "默认" : "未返回",
      }),
    ];
    if (mode === "strict") {
      const networks = state.trusted_internal_networks;
      check(Array.isArray(networks), "服务器未返回严格模式的可信网段");
      fields.push(
        ...facts("外部推理服务", {
          接入要求: "需提供访问令牌，仅放行已配置的可信内网网段",
          可信内网网段:
            networks.map((network) => destination(network, true)).join("、") ||
            "未配置额外可信内网网段",
        }),
      );
    }
    return details(fields, { summary: "部署运行参数 · 不检查实例连通性" });
  });
}

const providers = {
  gsam2: "Grounded SAM 2",
  sam3: "SAM 3",
  yolo: "YOLO",
  onnxtools: "ONNX Tools",
  rapidocr: "RapidOCR",
};
const statuses = {
  queued: "排队中",
  running: "执行中",
  succeeded: "维护完成",
  failed: "维护失败",
  interrupted: "维护已中断",
};
const phases = {
  queued: "等待执行",
  validating: "检查部署配置",
  building: "重建镜像",
  pulling: "拉取并核验镜像",
  stopping: "停止原容器",
  recreating: "重建容器",
  checking: "检查容器",
  complete: "任务结束",
};

const reasons: Record<string, string> = {
  "维护队列损坏或权限异常，请部署管理员检查私有目录。": "维护队列损坏或权限异常，请联系部署管理员",
  "维护队列不可用。": "维护队列不可用",
  "宿主机维护程序未运行或心跳已过期；请先由部署管理员安装并启动。":
    "宿主机维护程序未运行或心跳已过期",
  "存在待核查的中断任务，请在宿主机确认容器状态后恢复维护程序。":
    "存在待核查的中断任务，请联系部署管理员确认容器状态",
  "已有维护任务正在进行。": "已有维护任务正在进行",
  "宿主机尚未登记可维护的服务容器。": "宿主机尚未登记可维护的服务容器",
  "正在核对宿主机部署。": "正在核对宿主机部署",
  "未找到可安全维护的当前部署容器，请检查容器、启动状态和进程配置。":
    "未找到可安全维护的容器，请检查启动状态和进程配置",
  "宿主机维护程序曾中断；未自动重试，请先核查实际容器。": "维护程序曾中断，未自动重试",
  "未执行的请求已安全取消，可重新提交。": "未执行的请求已取消",
  "请求已过期或不属于当前维护进程，请重新提交。": "请求已过期或不属于当前维护进程",
  "维护结果待核查：等待超时或停止后的步骤失败。未强制终止容器，请部署管理员核查后恢复。":
    "等待超时或停止后的步骤失败，需由部署管理员核查",
  "镜像准备或安全校验失败，未停止原容器。旧服务若不具备已验证的优雅退出能力，需部署管理员首次升级；详细诊断保存在宿主机私有日志。":
    "镜像准备或安全校验失败，未停止原容器",
  "请求未完成审计提交，已安全取消；可重新提交。": "未完成审计提交，请求已取消",
};

function reason(text?: string | null) {
  if (!text) return "未提供原因";
  check(typeof text === "string");
  return Object.hasOwn(reasons, text) ? reasons[text] : "详细诊断已隐藏，请联系部署管理员";
}

function jobFields(job: Job) {
  const id = uuid(job?.id);
  check(
    Object.hasOwn(providers, job.provider) &&
      Object.hasOwn(statuses, job.status) &&
      Object.hasOwn(phases, job.phase) &&
      Array.isArray(job.events),
  );
  const name = providers[job.provider];
  const status = statuses[job.status];
  const phase = phases[job.phase];
  const fields = facts("镜像与容器维护", {
    服务: name,
    "作业 ID": id,
    部署: identifier(job.deployment),
    状态: status,
    当前阶段: phase,
    创建时间: timestamp(job.created_at),
    更新时间: timestamp(job.updated_at),
    阶段事件数: job.events.length,
  });
  if (job.status === "failed" || job.status === "interrupted")
    fields.push(...facts("维护结果", { 原因: reason(job.error) }));
  return { id, name, status, phase, fields };
}

function jobDetail(id: string, provider: Job["provider"]): Route {
  return governancePage("模型维护作业", "root", async (read) => {
    const job = (await read(`/admin/ml-backend-operations/jobs/${id}`)) as Job;
    check(job?.id === id && job.provider === provider, "维护作业与所选记录不符，请返回列表刷新");
    const { fields } = jobFields(job);
    for (const event of job.events) {
      check(event?.kind === "error" || event?.kind === "success" || event?.kind === "info");
      const kind = event.kind === "error" ? "错误" : event.kind === "success" ? "成功" : "进度";
      fields.push({ group: "阶段事件（不显示日志正文）", label: kind, value: timestamp(event.at) });
    }
    return details(fields, {
      summary:
        job.status === "interrupted"
          ? "请联系部署管理员核实宿主机上的容器状态"
          : job.status === "succeeded"
            ? "容器维护完成，模型就绪状态请在模型市场查看"
            : "手动刷新查看进度，不执行或重试维护",
    });
  });
}

export function operations(): Route {
  return governancePage("模型运维", "root", async (read) => {
    const status = (await read("/admin/ml-backend-operations/status")) as ManagerStatus;
    check(
      typeof status?.available === "boolean" &&
        Array.isArray(status.services) &&
        Array.isArray(status.jobs),
    );
    const deployment = status.deployment == null ? "未标识" : identifier(status.deployment);
    const ready = status.available && !!status.deployment && isId(status.runner_id);
    const state = ready
      ? "维护程序已连接"
      : !status.available
        ? reason(status.reason)
        : "维护目标或执行器身份不完整";
    const rows = status.services.map((service): Row => {
      check(
        typeof service?.can_maintain === "boolean" && Object.hasOwn(providers, service.provider),
      );
      const name = providers[service.provider];
      const available = ready && service.can_maintain;
      const why = !ready ? state : available ? "每次只可维护一个服务" : reason(service.reason);
      const capability = available ? "支持维护" : "维护不可用";
      return {
        id: `service:${service.provider}`,
        values: { kind: "服务", name, status: capability, info: why },
        facts: facts("镜像与容器维护", {
          服务: name,
          部署: deployment,
          维护程序: state,
          能力: capability,
          说明: why,
        }),
      };
    });
    for (const job of status.jobs) {
      const { id, name, status: progress, phase, fields } = jobFields(job);
      rows.push({
        id,
        values: { kind: "作业", name, status: progress, info: phase },
        facts: fields,
        link: jobDetail(id, job.provider),
      });
    }
    return collection(
      [
        ["kind", "类别"],
        ["name", "服务"],
        ["status", "状态"],
        ["info", "阶段或原因"],
      ],
      rows,
      {
        summary: `${deployment} · ${state} · 仅查看本机 Compose 维护状态`,
        counts: `服务 ${status.services.length} · 近期作业 ${status.jobs.length}（最多 30 条）`,
        empty: "服务器未列出维护服务或近期作业",
      },
    );
  });
}
