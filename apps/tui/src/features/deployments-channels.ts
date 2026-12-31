import type {
  InferenceDataChannelListOut,
  ReachabilitySplitOut,
  TrainingNodeOut,
  TrainingNodeSlotOut,
} from "@yoao/api-types";
import {
  check,
  collection,
  count,
  details,
  facts,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import {
  code,
  codes,
  diagnostic,
  flag,
  idOf,
  label,
  list,
  matches,
  name,
  nodeKey,
  numberOf,
  stamp,
} from "./deployments-fields.ts";
import { governancePage } from "./governance-access.ts";
import type { Request } from "./projects.ts";

const modes = {
  colocated: "同机 / 内部网络",
  direct_url: "直连存储",
  ssh_data_channel: "受限 SSH 通道",
  blocked: "已阻塞",
};
const states = {
  authorized: "已授权，等待连接",
  connecting: "连接中",
  connected: "已连接",
  disconnected: "已断开",
  revoked: "已撤销",
  expired: "已过期",
};
const connections = {
  colocated: "同机",
  bidirectional: "双向可达",
  channel_authorized: "通道已授权",
  channel_connecting: "通道连接中",
  channel_ready: "通道就绪",
  channel_connected: "通道已连接",
  channel_disconnected: "通道已断开",
  channel_expired: "通道已过期",
  channel_revoked: "通道已撤销",
  return_unreachable: "回程不可达",
};
const lifecycle = {
  registered: "已登记",
  installed: "已安装",
  online: "在线",
  claimable: "可领取",
  revoked: "已吊销",
};
const installation = { local: "本机", ssh: "远端 SSH", manual: "手动" };
const trainingBase = "/admin/training/nodes";

function disconnectReason(raw: unknown) {
  if (typeof raw !== "string" || !raw) return "—";
  if (raw.includes("心跳失效")) return "通道心跳失效";
  if (raw.includes("缺少有效")) return "缺少有效的 Runner、代次或转发端口";
  if (raw.includes("转发进程")) return "无活跃转发进程";
  if (raw.includes("控制回程")) return "控制回程未认证";
  if (raw.includes("消费端")) return "消费端读取未验证";
  if (raw.includes("过期")) return "授权已过期";
  if (raw.includes("撤销")) return "授权已撤销";
  if (raw.includes("断开")) return "通道已断开";
  return "断开详情已隐藏";
}

export function inferenceChannels(remoteOnly = true, search = ""): Route {
  const page = governancePage("推理数据通道", "root", async (read) => {
    const response = (await read(
      `/admin/inference-data-channels?remote_only=${remoteOnly}`,
    )) as InferenceDataChannelListOut;
    const rows: Row[] = [];
    for (const item of list(response?.items)) {
      const id = uuid(item?.registry_id);
      const service = name(item.name);
      check(!remoteOnly || item.is_remote === true, "返回的实例不属于远端范围");
      if (!matches(search, service, id)) continue;
      const reach = item.reachability;
      check(
        typeof reach?.platform_to_model_ok === "boolean" &&
          typeof reach.model_to_input_ok === "boolean",
      );
      const status = label(connections, item.connection_state);
      const mode = label(modes, reach.model_to_input_mode);
      const forward = reach.platform_to_model_ok;
      const backward = reach.model_to_input_ok;
      rows.push({
        id,
        values: {
          name: service,
          status,
          mode,
          forward: safe(forward),
          backward: safe(backward),
          grants: safe(numberOf(item.active_input_grants)),
        },
        facts: [
          ...facts("实例", {
            名称: service,
            "实例 ID": id,
            安装: idOf(item.installation_id),
            远端: flag(item.is_remote),
            已配置SSH目标: flag(item.has_ssh_target),
          }),
          ...facts("已有可达性记录", {
            状态: status,
            平台到模型: forward,
            模型到输入: backward,
            输入模式: mode,
            限制:
              !forward && !backward
                ? "双向均未就绪"
                : !forward
                  ? "平台访问模型未就绪"
                  : !backward
                    ? "模型读取输入未就绪"
                    : "无",
          }),
          ...facts("受限通道", {
            通道状态: item.channel_state ? label(states, item.channel_state) : null,
            代次: count(item.channel_epoch),
            活跃输入授权数: numberOf(item.active_input_grants),
            授权: stamp(item.authorized_at),
            到期: stamp(item.grant_expires_at),
            断开: stamp(item.disconnected_at),
            断开原因: disconnectReason(item.disconnect_reason),
          }),
        ],
        link: { kind: "instance", id },
      });
    }
    return collection(
      [
        ["name", "推理服务"],
        ["status", "连接状态"],
        ["mode", "输入模式"],
        ["forward", "平台到模型"],
        ["backward", "模型到输入"],
        ["grants", "活跃授权"],
      ],
      rows,
      {
        summary: `${remoteOnly ? "远端实例" : "全部实例"} · 平台记录，不发起连通性探测`,
        empty: "没有匹配的推理通道记录",
        choices: [
          {
            label: remoteOnly ? "全部实例" : "仅远端实例",
            link: inferenceChannels(!remoteOnly, search),
          },
        ],
      },
    );
  });
  return {
    ...page,
    search: {
      label: "实例名称或 ID",
      value: search,
      apply: (text) => inferenceChannels(remoteOnly, text.trim()),
    },
  };
}

type TrainingTransport = {
  node_id: string;
  mode: ReachabilitySplitOut["model_to_input_mode"];
  channel_epoch?: number | null;
  channel: null | {
    node_id: string;
    state: keyof typeof states;
    channel_epoch: number;
    authorized_at?: string | null;
    expires_at?: string | null;
    disconnected_at?: string | null;
    last_heartbeat_at?: string | null;
    disconnect_reason?: string | null;
    control_path_verified?: boolean;
    consumer_probe_ok?: boolean;
  };
};

async function readTraining(read: Request) {
  const nodes = list((await read(trainingBase)) as TrainingNodeOut[]);
  const seen = new Set<string>();
  for (const node of nodes) {
    const id = nodeKey(node?.node_id);
    check(!seen.has(id), "训练节点 ID 重复");
    seen.add(id);
    list(node.slots);
    idOf(node.ssh_target?.remote_node_id);
  }
  return nodes;
}

function nodeFields(node: TrainingNodeOut) {
  return facts("训练节点", {
    节点: node.node_id,
    安装方式: label(installation, node.install_mode),
    生命周期: node.lifecycle_state && label(lifecycle, node.lifecycle_state),
    排空中: flag(node.draining),
    已吊销: flag(node.revoked),
    远端节点: idOf(node.ssh_target?.remote_node_id),
    预览槽: code(node.preview_slot_id),
    安装异常: diagnostic(node.last_install_error),
    创建: stamp(node.created_at),
    更新: stamp(node.updated_at),
  });
}

function slotFields(node: string, slot: TrainingNodeSlotOut, index: number) {
  const group = `${label({ training: "训练", preview: "预览" }, slot.purpose)}槽 ${index + 1}`;
  const resource = slot.resource_id;
  check(
    typeof resource === "string" &&
      resource.startsWith(`${node}/`) &&
      /^(?:[a-z0-9_-]+)\/(?:augmentation-preview\/)?(?:cpu-\d+|mps-\d+|GPU-[\w-]+)$/i.test(
        resource,
      ),
    "资源槽与训练节点不符",
  );
  return facts(group, {
    槽位: code(slot.slot_id),
    资源: resource,
    代次: numberOf(slot.generation),
    状态: slot.lifecycle_state && label(lifecycle, slot.lifecycle_state),
    已安装: flag(slot.installed),
    在线: flag(slot.online),
    可领取: flag(slot.claimable),
    忙碌: flag(slot.busy),
    排空中: flag(slot.draining),
    已吊销: flag(slot.revoked),
    活动任务: code(slot.active_subject_id),
    设备: label({ cpu: "CPU", gpu: "GPU", cuda: "CUDA", mps: "MPS" }, slot.device_kind),
    配置设备: code(slot.configured_device),
    生效设备: code(slot.effective_device),
    可用设备: codes(slot.available_devices),
    "物理 GPU UUID": code(slot.physical_gpu_uuid),
    "CPU 槽号": numberOf(slot.cpu_slot),
    "统一内存 (MB)": numberOf(slot.unified_memory_mb),
    上报执行模式: codes(slot.execution_modes),
    最近心跳: stamp(slot.last_seen_at),
    创建: stamp(slot.created_at),
    安装: stamp(slot.installed_at),
    吊销: stamp(slot.revoked_at),
  });
}

function trainingDetail(id: string, remote?: string): Route {
  return governancePage("训练节点与数据通道", "root", async (read) => {
    const nodes = await readTraining(read);
    const node = nodes.find((n) => n.node_id === id);
    check(
      node && (!remote || node.ssh_target?.remote_node_id === remote),
      "训练节点或远端归属已变化，请刷新列表",
    );
    const transport = (await read(
      `${trainingBase}/${nodeKey(id)}/data-channel`,
    )) as TrainingTransport;
    check(transport?.node_id === id, "数据通道与训练节点不符");
    const mode = label(modes, transport.mode);
    const channel = transport.channel;
    check(channel === null || channel?.node_id === id, "通道记录与训练节点不符");
    if (transport.mode === "ssh_data_channel")
      check(
        channel?.state === "connected" &&
          (transport.channel_epoch == null || transport.channel_epoch === channel.channel_epoch),
        "SSH 通道状态或代次不一致，请刷新",
      );
    const fields = [
      ...nodeFields(node),
      ...facts("训练数据", {
        传输方式: mode,
        传输就绪: transport.mode !== "blocked",
        限制:
          transport.mode === "blocked"
            ? channel
              ? "受限通道未就绪"
              : "没有可用的直连存储或受限通道"
            : "无",
      }),
    ];
    if (channel)
      fields.push(
        ...facts("SSH 通道", {
          状态: label(states, channel.state),
          代次: count(channel.channel_epoch),
          控制回程已核验: flag(channel.control_path_verified),
          数据读取已核验: flag(channel.consumer_probe_ok),
          授权: stamp(channel.authorized_at),
          到期: stamp(channel.expires_at),
          最近心跳: stamp(channel.last_heartbeat_at),
          断开: stamp(channel.disconnected_at),
          断开原因: disconnectReason(channel.disconnect_reason),
        }),
      );
    for (const [i, slot] of list(node.slots).entries()) fields.push(...slotFields(id, slot, i));
    return details(fields, { summary: `${id} · ${mode} · 传输就绪不代表槽位可领取任务` });
  });
}

export function trainingNodes(remote?: string, search = ""): Route {
  const page = governancePage("训练节点", "root", async (read) => {
    const nodes = await readTraining(read);
    const rows: Row[] = [];
    for (const node of nodes) {
      const id = node.node_id;
      if (remote && node.ssh_target?.remote_node_id !== remote) continue;
      if (!matches(search, id, node.ssh_target?.remote_node_id ?? "")) continue;
      const slots = list(node.slots);
      const training = slots.filter((slot) => slot.purpose === "training");
      const available = training.every((slot) => typeof slot.claimable === "boolean")
        ? training.filter((slot) => slot.claimable).length
        : null;
      const busy = training.every((slot) => typeof slot.busy === "boolean")
        ? training.filter((slot) => slot.busy).length
        : null;
      rows.push({
        id,
        values: {
          name: id,
          status: node.lifecycle_state ? label(lifecycle, node.lifecycle_state) : "—",
          mode: label(installation, node.install_mode),
          training: training.length,
          available: safe(available),
          busy: safe(busy),
          preview: slots.filter((slot) => slot.purpose === "preview").length,
        },
        facts: nodeFields(node),
        link: trainingDetail(id, remote),
      });
    }
    return collection(
      [
        ["name", "节点"],
        ["status", "状态"],
        ["mode", "安装"],
        ["training", "训练槽"],
        ["available", "可领取"],
        ["busy", "忙碌"],
        ["preview", "预览槽"],
      ],
      rows,
      {
        summary: `${remote ? `远端节点 ${remote}` : "全部训练节点"} · Enter 查看槽位和通道`,
        empty: "没有匹配的训练节点",
        choices: remote ? [{ label: "全部训练节点", link: trainingNodes() }] : [],
      },
    );
  });
  return {
    ...page,
    search: {
      label: "训练或远端节点 ID",
      value: search,
      apply: (text) => trainingNodes(remote, text.trim()),
    },
  };
}
