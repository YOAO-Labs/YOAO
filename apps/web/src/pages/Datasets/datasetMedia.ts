import type { DatasetItemResponse } from "@/api/datasets";
import type { DatasetImageBackfillResponse } from "@/api/generated";
import type { VideoMetadata } from "@/types";

export function mediaBackfillPending(status: DatasetImageBackfillResponse["status"] | undefined) {
  return status === "pending" || status === "running";
}

export function mediaFailureHint(code: unknown) {
  switch (code) {
    case "location_unavailable":
      return "无法访问原件存储，请检查存储连接后重试";
    case "source_changed":
    case "content_binding_changed":
      return "原件信息已变化，请重新核验原件";
    case "video_decoder_format_unsupported":
      return "视频封装格式不受支持，请转换为 H.264 编码的 MP4 后重新导入";
    default:
      return "请检查原件和视频格式后重试";
  }
}

export function mediaInfo(
  item: Pick<DatasetItemResponse, "file_type" | "width" | "height" | "metadata">,
) {
  if (item.file_type === "image")
    return item.width && item.height ? `${item.width}×${item.height}` : "尺寸待回填";
  if (item.file_type !== "video") return "—";
  const video = item.metadata.video as Partial<VideoMetadata> | undefined;
  if (video?.probe_error) return `元数据解析失败，${mediaFailureHint(video.probe_error)}`;
  const details = [
    video?.width && video.height ? `${video.width}×${video.height}` : "",
    video?.fps ? `${video.fps}fps` : "",
    video?.frame_count ? `${video.frame_count}帧` : "",
    video?.codec,
    video?.playback_error && "播放副本生成失败",
    video?.frame_timetable_error && "帧时间表生成失败",
    video?.poster_error && "封面生成失败",
  ].filter(Boolean);
  return details.join(" · ") || "元数据未就绪";
}
