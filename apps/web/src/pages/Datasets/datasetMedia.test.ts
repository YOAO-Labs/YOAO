import { describe, expect, it } from "vitest";
import { mediaBackfillPending, mediaFailureHint, mediaInfo } from "./datasetMedia";

const item = { file_type: "video", width: null, height: null };

describe("dataset video metadata", () => {
  it("does not infer an active job from absent metadata", () => {
    for (const metadata of [{}, { video: null }, { video: {} }])
      expect(mediaInfo({ ...item, metadata })).toBe("元数据未就绪");
    expect(mediaBackfillPending(undefined)).toBe(false);
    for (const status of ["pending", "running"] as const)
      expect(mediaBackfillPending(status)).toBe(true);
    for (const status of ["failed", "ready", "canceled"] as const)
      expect(mediaBackfillPending(status)).toBe(false);
  });

  it("distinguishes a failed probe from a failed playback copy and keeps usable metadata", () => {
    const probe = { video: { probe_error: "location_unavailable" } };
    expect(mediaInfo({ ...item, metadata: probe })).toContain("无法访问原件存储");
    const video = { width: 1920, height: 1080, fps: 25, frame_count: 1500, codec: "hevc" };
    const ready = mediaInfo({ ...item, metadata: { video } });
    expect(ready).toBe("1920×1080 · 25fps · 1500帧 · hevc");
    const metadata = { video: { ...video, playback_error: "playback_transcode_failed" } };
    expect(mediaInfo({ ...item, metadata })).toBe(`${ready} · 播放副本生成失败`);
  });

  it("explains recognized failures without exposing raw worker diagnostics", () => {
    expect(mediaFailureHint("video_decoder_format_unsupported")).toContain("视频封装格式");
    expect(mediaFailureHint("source_changed")).toContain("核验");
    expect(mediaFailureHint("internal/path?token=secret")).not.toContain("secret");
  });
});
