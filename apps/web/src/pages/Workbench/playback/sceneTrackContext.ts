import type { SceneTimelineFrameSummary, SceneTimelineTrackSummary } from "@/api/generated";

export interface SceneTimelineSnapshot {
  sceneId: string;
  sceneName: string | null;
  currentFrame: number;
  sceneStart: number;
  sceneEnd: number;
  frameCount: number;
  frames: readonly SceneTimelineFrameSummary[];
  tracks: readonly SceneTimelineTrackSummary[];
  seekToFrame: (frameIndex: number, preferredTrackId?: string | null) => void;
  selectTrack: (trackId: string) => void;
}

export interface SceneTrackJumpTargets {
  previousFrame: number | null;
  nextFrame: number | null;
  usesKeyframes: boolean;
}

export function resolveSceneTrackJumpTargets(
  track: SceneTimelineTrackSummary | null | undefined,
  currentFrame: number | null,
): SceneTrackJumpTargets {
  if (!track || currentFrame === null) {
    return { previousFrame: null, nextFrame: null, usesKeyframes: false };
  }

  const keyframes = [...(track.keyframes ?? [])].sort((a, b) => a - b);
  if (keyframes.length > 0) {
    let previousFrame: number | null = null;
    let nextFrame: number | null = null;
    for (const frame of keyframes) {
      if (frame < currentFrame) previousFrame = frame;
      else if (frame > currentFrame && nextFrame === null) {
        nextFrame = frame;
        break;
      }
    }
    return { previousFrame, nextFrame, usesKeyframes: true };
  }

  const spans = [...(track.spans ?? [])].sort((a, b) => a.start_frame - b.start_frame);
  if (spans.length === 0) {
    return { previousFrame: null, nextFrame: null, usesKeyframes: false };
  }

  let previousFrame: number | null = null;
  let nextFrame: number | null = null;

  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i];
    if (span.start_frame >= currentFrame) continue;
    previousFrame = currentFrame <= span.end_frame ? currentFrame - 1 : span.end_frame;
    break;
  }

  for (const span of spans) {
    if (span.end_frame <= currentFrame) continue;
    nextFrame = currentFrame >= span.start_frame ? currentFrame + 1 : span.start_frame;
    break;
  }

  return { previousFrame, nextFrame, usesKeyframes: false };
}
