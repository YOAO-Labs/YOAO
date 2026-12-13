import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Layers, ShieldAlert } from "lucide-react";

import type { PlaybackDockPreference } from "@/api/auth";
import type { SceneTrackOrderEntry } from "./geometry/sceneTrackNumbers";
import { Button } from "@/components/shadcn/ui/button";
import { Tooltip } from "@/components/ui/Tooltip";

import {
  DEFAULT_PLAYBACK_DOCK_LAYOUT,
  PlaybackDock,
  usePlaybackDockConstraints,
} from "../../playback/PlaybackDock";
import {
  OVERVIEW_ONLY,
  type PlaybackDockLayout,
  type SceneHeaderContext,
  type TimelineTabs,
} from "../../playback/playbackDockModel";
import { clearLiveSceneFrame, publishLiveSceneFrame } from "../../playback/liveSceneFrameStore";
import type { SceneTimelineSnapshot } from "../../playback/sceneTrackContext";
import { usePlaybackShortcuts } from "../../playback/usePlaybackShortcuts";
import { useScenePlaybackDockModel } from "../../playback/useScenePlaybackDockModel";
import type { TimelineWindow } from "../../stage/timelineCoords";
import type { TrackWorkbenchOpenRequest } from "../../shell/TrackWorkbenchPanel";
import { usePointCloudSceneMediaAdapter } from "./usePointCloudSceneMediaAdapter";
import type { ScenePlaybackFrameState, ScenePlaybackTarget } from "./useScenePlayback";

export interface ThreeDPlaybackDockProps {
  stageRootRef: RefObject<HTMLElement | null>;
  taskId: string | null;
  trackId: string | null;
  selectedTrackLabel?: string | null;
  prefetchDepthRasters?: boolean;
  prefetchDecimateThreshold?: number;
  visibleCameraRoles?: ReadonlySet<string>;
  onNavigateFrame: (
    taskId: string,
    annotationId: string | null,
    trackId?: string | null,
  ) => Promise<boolean>;
  onSelectTrack?: (trackId: string) => boolean;
  qualityMarkers?: Record<number, "blocker" | "warning" | "info">;
  qualityIssueCount?: number;
  onOpenQuality?: () => void;
  frameState?: ScenePlaybackFrameState;
  playbackActive?: boolean;
  committingTarget?: { taskId: string; annotationId: string | null } | null;
  onPlaybackActiveChange?: (active: boolean) => void;
  onDisplayPlaybackFrame?: (target: ScenePlaybackTarget) => Promise<boolean>;
  playbackBlockedReason?: string | null;
  onPlaybackTrackChange?: (trackId: string | null) => void;
  visible?: boolean;
  onRetryFrame?: () => void;
  enlargedCameraOverlay?: boolean;
  dockPreference?: PlaybackDockPreference;
  onDockPreferenceChange?: (next: PlaybackDockPreference) => void;
  onSceneTracksChange?: (tracks: readonly SceneTrackOrderEntry[] | null) => void;
  onSceneContextChange?: (ctx: SceneHeaderContext | null) => void;
  onSceneTimelineSnapshotChange?: (snapshot: SceneTimelineSnapshot | null) => void;
  playObjectLoop?: boolean;
  onPlayObjectLoopChange?: (loop: boolean) => void;
  onOpenTrackWorkbench?: (request?: TrackWorkbenchOpenRequest) => void;
  activeCameraRole?: string | null;
  activeCameraName?: string | null;
}

export function ThreeDPlaybackDock({
  stageRootRef,
  taskId,
  trackId,
  selectedTrackLabel,
  prefetchDepthRasters = false,
  prefetchDecimateThreshold,
  visibleCameraRoles,
  onNavigateFrame,
  onSelectTrack,
  qualityMarkers,
  qualityIssueCount = 0,
  onOpenQuality,
  frameState,
  playbackActive = false,
  committingTarget = null,
  onPlaybackActiveChange,
  onDisplayPlaybackFrame,
  playbackBlockedReason,
  onPlaybackTrackChange,
  visible = true,
  onRetryFrame,
  enlargedCameraOverlay = false,
  dockPreference,
  onDockPreferenceChange,
  onSceneTracksChange,
  onSceneContextChange,
  onSceneTimelineSnapshotChange,
  playObjectLoop = false,
  onPlayObjectLoopChange,
  onOpenTrackWorkbench,
  activeCameraRole = null,
  activeCameraName = null,
}: ThreeDPlaybackDockProps) {
  const [localLayout, setLocalLayout] = useState<PlaybackDockLayout>(
    dockPreference ?? DEFAULT_PLAYBACK_DOCK_LAYOUT,
  );
  const layout = dockPreference ?? localLayout;
  const handleLayoutChange = (next: PlaybackDockLayout) => {
    setLocalLayout(next);
    onDockPreferenceChange?.({ expanded: next.expanded, height: Math.round(next.height) });
  };

  const [tabs, setTabs] = useState<TimelineTabs>(OVERVIEW_ONLY);
  const [visibleWindow, setVisibleWindow] = useState<TimelineWindow | null>(null);

  const mediaAdapter = usePointCloudSceneMediaAdapter({
    prefetchDepthRasters,
    prefetchDecimateThreshold,
    visibleCameraRoles,
  });

  const scene = useScenePlaybackDockModel({
    taskId,
    trackId,
    selectedTrackLabel,
    frameState,
    playbackActive,
    committingTarget,
    onPlaybackActiveChange,
    onDisplayPlaybackFrame,
    playbackBlockedReason,
    onPlaybackTrackChange,
    visible,
    onNavigateFrame,
    onSelectTrack,
    onRetryFrame,
    qualityMarkers,
    mediaAdapter,
    visibleWindow,
    emitNavigationTrace: true,
    playObjectLoop,
    onPlayObjectLoopChange,
    activeCameraRole,
    activeCameraName,
  });

  useEffect(() => {
    onSceneTracksChange?.(scene.sceneTracks);
  }, [onSceneTracksChange, scene.sceneTracks]);

  useEffect(() => {
    publishLiveSceneFrame(scene.sceneId, scene.currentFrame);
  }, [scene.currentFrame, scene.sceneId]);

  useEffect(() => () => clearLiveSceneFrame(), []);

  const lastSceneContextMetaRef = useRef<{
    sceneId: string | null;
    sceneName: string | null;
    frameCount: number;
  } | null>(null);

  useEffect(() => {
    if (!onSceneContextChange) return;
    const prev = lastSceneContextMetaRef.current;
    const metaChanged =
      !prev ||
      prev.sceneId !== scene.sceneId ||
      prev.sceneName !== scene.sceneName ||
      prev.frameCount !== scene.frameCount;
    if (playbackActive && !metaChanged) return;
    lastSceneContextMetaRef.current = {
      sceneId: scene.sceneId,
      sceneName: scene.sceneName,
      frameCount: scene.frameCount,
    };
    if (scene.sceneId && scene.currentFrame != null && scene.frameCount > 0) {
      onSceneContextChange({
        sceneId: scene.sceneId,
        sceneName: scene.sceneName,
        currentFrame: scene.currentFrame,
        frameCount: scene.frameCount,
      });
    } else {
      onSceneContextChange(null);
    }
  }, [
    onSceneContextChange,
    playbackActive,
    scene.currentFrame,
    scene.frameCount,
    scene.sceneId,
    scene.sceneName,
  ]);

  useEffect(() => () => onSceneContextChange?.(null), [onSceneContextChange]);

  const seekToFrameRef = useRef(scene.seekToFrame);
  seekToFrameRef.current = scene.seekToFrame;
  const selectTrackRef = useRef(scene.selectTrack);
  selectTrackRef.current = scene.selectTrack;
  const stableSeekToFrame = useCallback(
    (frameIndex: number, preferredTrackId?: string | null) =>
      seekToFrameRef.current(frameIndex, preferredTrackId),
    [],
  );
  const stableSelectTrack = useCallback(
    (targetTrackId: string) => selectTrackRef.current(targetTrackId),
    [],
  );

  const lastSnapshotMetaRef = useRef<{
    sceneId: string | null;
    sceneName: string | null;
    sceneStart: number;
    sceneEnd: number;
    frameCount: number;
    frames: typeof scene.timelineFrames;
    tracks: typeof scene.timelineTracks;
  } | null>(null);

  useEffect(() => {
    if (!onSceneTimelineSnapshotChange) return;
    const prev = lastSnapshotMetaRef.current;
    const structuralChanged =
      !prev ||
      prev.sceneId !== scene.sceneId ||
      prev.sceneName !== scene.sceneName ||
      prev.sceneStart !== scene.sceneStart ||
      prev.sceneEnd !== scene.sceneEnd ||
      prev.frameCount !== scene.frameCount ||
      prev.frames !== scene.timelineFrames ||
      prev.tracks !== scene.timelineTracks;
    if (playbackActive && !structuralChanged) return;
    lastSnapshotMetaRef.current = {
      sceneId: scene.sceneId,
      sceneName: scene.sceneName,
      sceneStart: scene.sceneStart,
      sceneEnd: scene.sceneEnd,
      frameCount: scene.frameCount,
      frames: scene.timelineFrames,
      tracks: scene.timelineTracks,
    };
    if (scene.sceneId && scene.currentFrame != null && scene.frameCount > 0) {
      onSceneTimelineSnapshotChange({
        sceneId: scene.sceneId,
        sceneName: scene.sceneName,
        currentFrame: scene.currentFrame,
        sceneStart: scene.sceneStart,
        sceneEnd: scene.sceneEnd,
        frameCount: scene.frameCount,
        frames: scene.timelineFrames,
        tracks: scene.timelineTracks,
        seekToFrame: stableSeekToFrame,
        selectTrack: stableSelectTrack,
      });
    } else {
      onSceneTimelineSnapshotChange(null);
    }
  }, [
    onSceneTimelineSnapshotChange,
    playbackActive,
    scene.currentFrame,
    scene.frameCount,
    scene.sceneEnd,
    scene.sceneId,
    scene.sceneName,
    scene.sceneStart,
    scene.timelineFrames,
    scene.timelineTracks,
    stableSeekToFrame,
    stableSelectTrack,
  ]);

  useEffect(() => () => onSceneTimelineSnapshotChange?.(null), [onSceneTimelineSnapshotChange]);

  usePlaybackShortcuts({
    model: scene.source?.kind === "ready" ? scene.source.model : null,
    enabled: visible && scene.source?.kind === "ready",
    allowArrowStep: !enlargedCameraOverlay,
  });

  const { maxTimelineHeight, constrainedReason } = usePlaybackDockConstraints(stageRootRef);

  if (!scene.source) return null;

  const qualityLabel = `3D 质检${qualityIssueCount > 0 ? ` · ${qualityIssueCount}` : ""}`;

  return (
    <PlaybackDock
      source={scene.source}
      layout={layout}
      onLayoutChange={handleLayoutChange}
      tabs={tabs}
      onTabsChange={setTabs}
      maxTimelineHeight={maxTimelineHeight}
      constrainedReason={constrainedReason}
      onTimelineWindowChange={setVisibleWindow}
      testId="three-d-scene-timeline"
      trailing={
        <div className="flex items-center gap-1 border-l border-border pl-1.5">
          {onOpenQuality && (
            <Tooltip name={qualityLabel} side="top">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label={qualityLabel}
                data-testid="scene-quality-open"
                onClick={onOpenQuality}
              >
                <ShieldAlert aria-hidden="true" className="size-3.5" />
                <span className="hidden @min-[480px]:inline">质检</span>
                {qualityIssueCount > 0 && (
                  <span className="font-sans text-xs tabular-nums">{qualityIssueCount}</span>
                )}
              </Button>
            </Tooltip>
          )}
          <Tooltip name="跨帧任务" side="top">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label="跨帧任务"
              data-testid="scene-cross-frame-job-center"
              onClick={() => onOpenTrackWorkbench?.({ view: "propagate" })}
            >
              <Layers aria-hidden="true" className="size-3.5" />
              <span className="hidden @min-[480px]:inline">跨帧任务</span>
            </Button>
          </Tooltip>
        </div>
      }
    />
  );
}
