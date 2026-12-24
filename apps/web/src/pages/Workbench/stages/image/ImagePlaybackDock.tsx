import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Layers } from "lucide-react";

import type { PlaybackDockPreference } from "@/api/auth";
import { Button } from "@/components/shadcn/ui/button";
import { Tooltip } from "@/components/ui/Tooltip";
import type { TrackWorkbenchOpenRequest } from "../../shell/TrackWorkbenchPanel";

import {
  DEFAULT_PLAYBACK_DOCK_LAYOUT,
  PlaybackDock,
  usePlaybackDockConstraints,
} from "../../playback/PlaybackDock";
import {
  isRunning,
  OVERVIEW_ONLY,
  type PlaybackDockLayout,
  type SceneHeaderContext,
  type TimelineTabs,
} from "../../playback/playbackDockModel";
import type { SceneTimelineSnapshot } from "../../playback/sceneTrackContext";
import { usePlaybackShortcuts } from "../../playback/usePlaybackShortcuts";
import { useScenePlaybackDockModel } from "../../playback/useScenePlaybackDockModel";
import type { TimelineWindow } from "../../stage/timelineCoords";
import type { ScenePlaybackFrameState, ScenePlaybackTarget } from "../three-d/useScenePlayback";
import {
  useImageSceneMediaAdapter,
  type ImageSceneMediaAdapter,
} from "./useImageSceneMediaAdapter";

export interface ImagePlaybackDockProps {
  stageRootRef: RefObject<HTMLElement | null>;
  taskId: string | null;
  trackId: string | null;
  selectedTrackLabel?: string | null;
  frameState: ScenePlaybackFrameState;
  playbackActive?: boolean;
  committingTarget?: { taskId: string; annotationId: string | null } | null;
  onPlaybackActiveChange?: (active: boolean) => void;
  onDisplayPlaybackFrame?: (target: ScenePlaybackTarget) => Promise<boolean>;
  playbackBlockedReason?: string | null;
  onNavigateFrame?: (
    targetTaskId: string,
    annotationId: string | null,
    trackId?: string | null,
  ) => Promise<boolean>;
  onSelectTrack?: (trackId: string) => boolean;
  onRetryFrame?: () => void;
  mediaAdapter?: ImageSceneMediaAdapter;
  dockPreference?: PlaybackDockPreference;
  onDockPreferenceChange?: (next: PlaybackDockPreference) => void;
  onSceneContextChange?: (ctx: SceneHeaderContext | null) => void;
  onSceneTimelineSnapshotChange?: (snapshot: SceneTimelineSnapshot | null) => void;
  onPlaybackToggleChange?: (toggle: (() => void) | null) => void;
  playObjectLoop?: boolean;
  onPlayObjectLoopChange?: (loop: boolean) => void;
  onPlaybackTrackChange?: (trackId: string | null) => void;
  onOpenTrackWorkbench?: (request?: TrackWorkbenchOpenRequest) => void;
}

export function ImagePlaybackDock({
  stageRootRef,
  taskId,
  trackId,
  selectedTrackLabel,
  frameState,
  playbackActive = false,
  committingTarget = null,
  onPlaybackActiveChange,
  onDisplayPlaybackFrame,
  playbackBlockedReason,
  onNavigateFrame,
  onSelectTrack,
  onRetryFrame,
  mediaAdapter: externalMediaAdapter,
  dockPreference,
  onDockPreferenceChange,
  onSceneContextChange,
  onSceneTimelineSnapshotChange,
  onPlaybackToggleChange,
  playObjectLoop = false,
  onPlayObjectLoopChange,
  onPlaybackTrackChange,
  onOpenTrackWorkbench,
}: ImagePlaybackDockProps) {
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
  const fallbackMediaAdapter = useImageSceneMediaAdapter();
  const mediaAdapter = externalMediaAdapter ?? fallbackMediaAdapter;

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
    onNavigateFrame: async (targetTaskId, annotationId, preferredTrackId) =>
      onNavigateFrame ? onNavigateFrame(targetTaskId, annotationId, preferredTrackId) : false,
    onSelectTrack,
    onRetryFrame,
    mediaAdapter,
    visibleWindow,
    emitNavigationTrace: false,
    playObjectLoop,
    onPlayObjectLoopChange,
  });

  const readyModel = scene.source?.kind === "ready" ? scene.source.model : null;
  const readyModelRef = useRef(readyModel);
  readyModelRef.current = readyModel;

  useEffect(() => {
    if (!onSceneContextChange) return;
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
  }, [onSceneContextChange, scene.currentFrame, scene.frameCount, scene.sceneId, scene.sceneName]);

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

  useEffect(() => {
    if (!onSceneTimelineSnapshotChange) return;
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

  const hasReadyModel = Boolean(readyModel);

  useEffect(() => {
    if (!onPlaybackToggleChange) return;
    if (!hasReadyModel) {
      onPlaybackToggleChange(null);
      return;
    }
    onPlaybackToggleChange(() => {
      const model = readyModelRef.current;
      if (!model) return;
      if (isRunning(model.phase)) {
        model.commands.pause();
      } else if (model.playBlockedReason === null && model.error?.stopsPlayback !== true) {
        model.commands.play();
      }
    });
    return () => onPlaybackToggleChange(null);
  }, [onPlaybackToggleChange, hasReadyModel]);

  usePlaybackShortcuts({
    model: readyModel,
    enabled: Boolean(readyModel),
    allowArrowStep: true,
    handleSpace: false,
  });

  const { maxTimelineHeight, constrainedReason } = usePlaybackDockConstraints(stageRootRef);

  if (!scene.source) return null;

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
      testId="image-scene-playback-dock"
      trailing={
        onOpenTrackWorkbench ? (
          <div className="flex items-center gap-1 border-l border-border pl-1.5">
            <Tooltip name="跨帧任务" side="top">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label="跨帧任务"
                data-testid="scene-cross-frame-job-center"
                onClick={() => onOpenTrackWorkbench({ view: "propagate" })}
              >
                <Layers aria-hidden="true" className="size-3.5" />
                <span className="hidden @min-[720px]:inline">跨帧任务</span>
              </Button>
            </Tooltip>
          </div>
        ) : undefined
      }
    />
  );
}
