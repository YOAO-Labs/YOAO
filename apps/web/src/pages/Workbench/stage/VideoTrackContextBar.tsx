import { Button } from "@/components/ui/Button";
import type { TrackerReviewProjection } from "@/hooks/videoTrackerReviewScope";
import { TrackContextBar, type TrackContextTone } from "../shell/TrackContextBar";
import { VideoStickyTrackHint } from "./VideoStickyTrackHint";

export interface VideoTrackContextBarProps {
  frameIndex: number;
  track: {
    numberLabel?: string | null;
    className: string;
    shortId: string;
    color: string;
    locked: boolean;
    hidden: boolean;
    readOnly: boolean;
  } | null;
  context: {
    state: "keyframe" | "interpolated" | "held" | "outside" | "unavailable";
    source: "manual" | "prediction" | "interpolated" | "unknown";
    sourceFrame: number | null;
    occluded: boolean;
    previousFrame: number | null;
    nextFrame: number | null;
  } | null;
  onSeekFrame: (frame: number) => void;
  actions?: ReadonlyArray<{
    id: string;
    label: string;
    onClick: () => void;
    shortcut?: string;
  }>;
  shortcuts?: ReadonlyArray<{ key: string; label: string }>;
  stickyHint?: { label: string; hasKeyframeAtFrame: boolean } | null;
  trackerReview?: TrackerReviewProjection | null;
  reviewReference?: { instanceIds: string[]; onAdd: () => void; onReplace: () => void };
  inline?: boolean;
}

type FrameContext = NonNullable<VideoTrackContextBarProps["context"]>;

const STATE_LABELS: Record<FrameContext["state"], string> = {
  keyframe: "关键帧",
  interpolated: "插值帧",
  held: "保持帧",
  outside: "目标消失",
  unavailable: "本帧无几何",
};

const STATE_TONES: Record<FrameContext["state"], TrackContextTone> = {
  keyframe: "emerald",
  interpolated: "info",
  held: "amber",
  outside: "rose",
  unavailable: "muted",
};

const SOURCE_LABELS: Record<FrameContext["source"], string> = {
  manual: "人工",
  prediction: "AI预测",
  interpolated: "插值记录",
  unknown: "来源未知",
};

const BUTTON_CLASS = "hover:translate-y-0 transition-none";

export interface VideoTrackContextBannersProps {
  hasTrack: boolean;
  stickyHint?: { label: string; hasKeyframeAtFrame: boolean } | null;
  trackerReview?: TrackerReviewProjection | null;
  reviewReference?: { instanceIds: string[]; onAdd: () => void; onReplace: () => void };
}

export function VideoTrackContextBanners({
  hasTrack,
  stickyHint,
  trackerReview = null,
  reviewReference,
}: VideoTrackContextBannersProps) {
  if (!trackerReview && !(hasTrack && stickyHint)) return null;
  return (
    <div
      data-testid="video-track-context-banners"
      className="relative z-local-5 min-w-0 shrink-0 bg-background text-xs text-foreground"
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {trackerReview && (
        <div
          data-workbench-tracker-review
          className="flex min-h-(--sc-ctrl-h-sm) min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-2.5 text-xs"
        >
          <span
            data-testid="video-track-review-scope"
            data-review-job-id={trackerReview.jobId}
            className="font-sans tabular-nums text-foreground"
          >
            审阅 {trackerReview.scope.instanceIds.length} 个目标 · F{trackerReview.scope.fromFrame}
            –F
            {trackerReview.scope.toFrame} · 所选待审 {trackerReview.selectedPending} · 全部待审{" "}
            {trackerReview.jobPending}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!reviewReference?.instanceIds.length}
            onClick={reviewReference?.onAdd}
            className={BUTTON_CLASS}
          >
            加入审阅目标
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!reviewReference?.instanceIds.length}
            onClick={reviewReference?.onReplace}
            className={BUTTON_CLASS}
          >
            替换审阅目标
          </Button>
          {!reviewReference?.instanceIds.length && (
            <span className="text-muted-foreground">
              {hasTrack ? "当前参考轨迹没有可加入的待审目标" : "选择参考轨迹以加入或替换审阅目标"}
            </span>
          )}
        </div>
      )}
      {hasTrack && stickyHint && (
        <div className="flex min-h-(--sc-ctrl-h-sm) flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border px-2.5 text-xs text-muted-foreground">
          <VideoStickyTrackHint {...stickyHint} inline />
        </div>
      )}
    </div>
  );
}

export function VideoTrackContextBar({
  frameIndex,
  track,
  context,
  onSeekFrame,
  actions = [],
  shortcuts = [],
  stickyHint,
  trackerReview = null,
  reviewReference,
  inline = false,
}: VideoTrackContextBarProps) {
  const state = context?.state ?? "unavailable";
  const source = context?.source ?? "unknown";
  const previousFrame = context?.previousFrame ?? null;
  const nextFrame = context?.nextFrame ?? null;
  const writableActions = track && !track.locked && !track.readOnly ? actions : [];
  const hasSecondaryContent = !inline && Boolean(trackerReview || (track && stickyHint));

  return (
    <TrackContextBar
      id="video-track-context-bar"
      testId="video-track-context-bar"
      ariaLabel="当前视频轨迹"
      inline={inline}
      frameLabel={`源帧 F${frameIndex}`}
      frameTestId="video-track-context-frame"
      track={
        track
          ? {
              numberLabel: track.numberLabel,
              className: track.className,
              shortId: track.shortId,
              color: track.color,
              stateLabel: STATE_LABELS[state],
              stateDataAttr: state,
              stateTone: STATE_TONES[state],
              stateTestId: "video-track-context-state",
              sourceLabel: SOURCE_LABELS[source],
              sourceDetail:
                state === "held" && context?.sourceFrame != null
                  ? `保持自 F${context.sourceFrame}`
                  : null,
              sourceTestId: "video-track-context-source",
              occluded: context?.occluded,
              locked: track.locked,
              hidden: track.hidden,
              readOnly: track.readOnly,
            }
          : null
      }
      emptySummary="选择轨迹查看当前帧状态"
      previousTarget={
        track ? { label: "上一关键帧", frame: previousFrame, onJump: onSeekFrame } : null
      }
      nextTarget={track ? { label: "下一关键帧", frame: nextFrame, onJump: onSeekFrame } : null}
      actions={writableActions}
      shortcuts={shortcuts}
      secondaryContent={
        hasSecondaryContent ? (
          <VideoTrackContextBanners
            hasTrack={Boolean(track)}
            stickyHint={stickyHint}
            trackerReview={trackerReview}
            reviewReference={reviewReference}
          />
        ) : undefined
      }
    />
  );
}
