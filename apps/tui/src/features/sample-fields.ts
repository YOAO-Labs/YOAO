import type { DatasetItemOut, VideoMetadata } from "@yoao/api-types";
import { availability, bytes, storedPath } from "./data-chain.ts";
import { check, facts, isId, safe, uuid, type Row } from "./desk.ts";
import type { Fact } from "./model.ts";
import { labelOf } from "./project-fields.ts";

const fileTypes = {
  image: "图片",
  video: "视频",
  point_cloud: "3D 点云",
  multimodal: "多模态",
  other: "其他文件",
};
const agents = {
  online: "在线",
  offline: "离线",
  revoked: "授权已撤销",
  pending: "待配对",
  expired: "凭据已过期",
  degraded: "服务降级",
  unavailable: "暂不可用",
};
const reasons = {
  verified_observation: "最近一次观测已核验",
  not_seen_in_complete_scan: "完整扫描未发现源文件",
  content_change_requires_review: "内容已变化，待人工确认",
  original_unavailable_preview_retained: "原件不可用，已保留预览",
  source_unavailable: "来源不可用",
  not_verified: "尚未核验内容",
  agent_online: "Agent 在线",
  agent_offline: "Agent 离线",
  agent_revoked: "Agent 授权已撤销",
  agent_unpaired: "Agent 尚未配对",
  agent_unauthorized: "Agent 凭据不可用",
  credential_expired: "Agent 凭据已过期",
  agent_draining: "Agent 暂停接收新操作",
  agent_root_revision_changed: "Agent 目录已变化",
  agent_unavailable: "Agent 暂不可用",
};
const actions = {
  read_original: "核验读取原件",
  read_preview: "只读预览",
  manage_source: "管理来源",
  view_location: "查看存储位置",
};

export function agentState(state?: string | null) {
  return state ? labelOf(agents, state) : "—";
}

function reason(code?: string) {
  if (!code) return "—";
  return Object.hasOwn(reasons, code) ? `${labelOf(reasons, code)}（${code}）` : safe(code);
}

export function reference(item: DatasetItemOut) {
  check(typeof item.file_path === "string");
  if (!item.file_path.startsWith("__aap_reference__/")) return false;
  const match = /^__aap_reference__\/([0-9a-f-]{36})\/[0-9a-f]{64}$/.exec(item.file_path);
  check(match && match[1] === item.id, "引用身份与当前样本不符");
  return true;
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function formatName(value: unknown) {
  return typeof value === "string" && /^[\w.+,-]{1,64}$/.test(value) ? safe(value) : null;
}

function size(width: unknown, height: unknown) {
  return number(width) && number(height) ? `${width}×${height}` : "";
}

function media(item: DatasetItemOut, extra: Fact[]) {
  const meta = item.metadata ?? {};
  if (item.file_type === "image") return size(item.width, item.height) || "尺寸待回填";
  if (item.file_type === "point_cloud") {
    const format = formatName(meta.point_cloud_format);
    const points = number(meta.point_count);
    const fields =
      Array.isArray(meta.point_fields) && meta.point_fields.length <= 64
        ? meta.point_fields.map(formatName).filter(Boolean).join("、")
        : null;
    extra.push(
      ...facts("点云", {
        格式: format,
        点数: points,
        字段: fields,
        二进制布局: formatName(meta.bin_layout),
      }),
    );
    return (
      [format, points == null ? null : `${points} 点`].filter(Boolean).join(" · ") || "元数据未就绪"
    );
  }
  if (item.file_type !== "video") return size(item.width, item.height) || "—";

  const video = meta.video as VideoMetadata | undefined;
  const width = number(video?.width) ?? number(item.width);
  const height = number(video?.height) ?? number(item.height);
  const fps = number(video?.fps) ?? number(meta.fps);
  const frames = number(video?.frame_count);
  const codec = formatName(video?.codec) ?? formatName(meta.codec);
  const duration = number(video?.duration_ms);
  const failures = [];
  if (video?.probe_error) {
    const errors = {
      source_changed: "原件信息已变化",
      content_binding_changed: "原件绑定已变化",
      location_unavailable: "原件存储不可用",
      video_decoder_format_unsupported: "视频封装格式不受支持",
    };
    const code = video.probe_error;
    failures.push(
      typeof code === "string" && Object.hasOwn(errors, code)
        ? `元数据解析失败：${labelOf(errors, code)}（${code}）`
        : "元数据解析失败",
    );
  }
  if (video?.playback_error) failures.push("播放副本生成失败");
  if (video?.frame_timetable_error) failures.push("帧时间表生成失败");
  if (video?.poster_error) failures.push("封面生成失败");
  extra.push(
    ...facts("视频", {
      宽度: width,
      高度: height,
      帧率: fps,
      总帧数: frames,
      "时长（秒）": duration == null ? number(meta.duration_seconds) : duration / 1000,
      编码: codec,
      封装格式: formatName(meta.container),
      播放副本编码: formatName(video?.playback_codec),
      时间表帧数: number(video?.frame_timetable_frame_count),
      已有视频封面: Boolean(item.thumbnail_url),
      处理异常: failures.join("；"),
    }),
  );
  return (
    [
      size(width, height),
      fps == null ? null : `${fps}fps`,
      frames == null ? null : `${frames} 帧`,
      codec,
      ...failures,
    ]
      .filter(Boolean)
      .join(" · ") || "元数据未就绪"
  );
}

export function sampleRow(item: DatasetItemOut, datasetId: string): Row {
  check(item?.dataset_id === datasetId, "返回的样本不属于当前数据集");
  const id = uuid(item.id);
  check(typeof item.file_name === "string" && typeof item.file_type === "string");
  const ref = reference(item);
  const a = item.availability;
  const agent = a?.agent_status;
  const allowed = a?.allowed_actions ?? [];
  check(Array.isArray(allowed));
  const source = a?.source_name ?? (ref ? "引用来源未公开" : "托管原件");
  const state = availability(a?.state ?? "unverified");
  const kind = labelOf(fileTypes, item.file_type);
  const fileSize = bytes(item.file_size);
  const meta = item.metadata;
  const revision = number(meta?.source_revision_number);
  const mediaFacts: Fact[] = [];
  const summary = media(item, mediaFacts);
  const info = [
    ...facts("样本", {
      文件名: item.file_name,
      文件类型: kind,
      媒体信息: summary,
      大小: fileSize,
      字节数: item.file_size,
      宽度: item.width,
      高度: item.height,
      样本ID: id,
      数据集ID: datasetId,
      创建时间: item.created_at,
      原件方式: ref ? "引用原件" : "托管原件",
      "登记摘要（非本次核验）":
        item.content_hash && /^(?:[a-f0-9]{32}|[a-f0-9]{64})$/i.test(item.content_hash)
          ? item.content_hash
          : null,
    }),
    ...mediaFacts,
    ...facts("原件观测", {
      状态: state,
      核验说明: reason(a?.reason_code ?? "not_verified"),
      观测时间: a?.observed_at,
      预览可用: a?.preview_available ?? false,
      完整缓存已登记: a?.original_cache_recorded ?? false,
      缓存登记时间: a?.original_cache_recorded_at,
      缓存到期时间: a?.original_cache_expires_at,
      服务端允许:
        Object.entries(actions)
          .filter(([code]) => allowed.includes(code))
          .map(([, label]) => label)
          .join("、") || "无",
    }),
    ...facts("来源", {
      来源: source,
      来源ID: a?.source_id == null ? null : uuid(a.source_id),
      存储位置ID: a?.location_id == null ? null : uuid(a.location_id),
      修订号: revision,
      修订ID: isId(meta?.source_revision_id) ? meta.source_revision_id : null,
      上一修订样本ID: isId(meta?.previous_source_item_id) ? meta.previous_source_item_id : null,
    }),
  ];
  const relative = meta?.storage_relative_path;
  if (
    a?.source_id &&
    allowed.includes("manage_source") &&
    typeof relative === "string" &&
    !/^(?:[\\/]|[a-z]:)/i.test(relative)
  ) {
    info.push({ group: "来源", label: "来源内相对路径（非本机）", value: storedPath(relative) });
  }
  if (agent) {
    info.push(
      ...facts("来源 Agent", {
        站点: agent.site_name,
        名称: agent.agent_name,
        连接状态: agentState(agent.state),
        原因: reason(agent.reason_code),
        最后心跳: agent.last_seen,
        测量时间: agent.measured_at,
      }),
    );
  }
  if (meta?.calibration || meta?.calib_format) {
    info.push(
      ...facts("标定", {
        格式: formatName(meta.calib_format),
        已登记标定参数: Boolean(meta.calibration),
      }),
    );
  }
  return {
    id,
    values: {
      file_name: safe(item.file_name),
      availability: state,
      summary,
      kind,
      source: safe(source),
      size: fileSize,
      revision: safe(revision),
      cache: safe(a?.original_cache_recorded ?? false),
      agent: agentState(agent?.state),
      created_at: safe(item.created_at),
    },
    facts: info,
    link: { kind: "sample", datasetId, itemId: id },
  };
}
