import { useMemo, useState, type RefObject } from "react";

import type { PlaybackDockPreference } from "@/api/auth";

import {
  DEFAULT_PLAYBACK_DOCK_LAYOUT,
  PlaybackDock,
  usePlaybackDockConstraints,
} from "../../playback/PlaybackDock";
import {
  OVERVIEW_ONLY,
  type PlaybackDockLayout,
  type TimelineTabs,
} from "../../playback/playbackDockModel";
import { usePlaybackShortcuts } from "../../playback/usePlaybackShortcuts";
import { useScenePlaybackDockModel } from "../../playback/useScenePlaybackDockModel";
import type { TimelineWindow } from "../../stage/timelineCoords";
import type { ScenePlaybackFrameState } from "../three-d/useScenePlayback";
import { useImageSceneMediaAdapter } from "./useImageSceneMediaAdapter";

export interface ImagePlaybackDockProps {
  stageRootRef: RefObject<HTMLElement | null>;
  taskId: string | null;
  hasSelection: boolean;
  frameReady: boolean;
  playbackActive?: boolean;
  onPlaybackActiveChange?: (active: boolean) => void;
  playbackBlockedReason?: string | null;
  onNavigateSceneFrame?: (targetTaskId: string) => Promise<boolean>;
  onRetryFrame?: () => void;
  dockPreference?: PlaybackDockPreference;
  onDockPreferenceChange?: (next: PlaybackDockPreference) => void;
}

export function ImagePlaybackDock({
  stageRootRef,
  taskId,
  hasSelection,
  frameReady,
  playbackActive = false,
  onPlaybackActiveChange,
  playbackBlockedReason,
  onNavigateSceneFrame,
  onRetryFrame,
  dockPreference,
  onDockPreferenceChange,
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
  const mediaAdapter = useImageSceneMediaAdapter();

  const frameState = useMemo<ScenePlaybackFrameState>(
    () => ({ taskId, status: frameReady ? "ready" : "loading" }),
    [frameReady, taskId],
  );

  const scene = useScenePlaybackDockModel({
    taskId,
    trackId: null,
    frameState,
    playbackActive,
    onPlaybackActiveChange,
    playbackBlockedReason,
    onNavigateFrame: async (targetTaskId) =>
      onNavigateSceneFrame ? onNavigateSceneFrame(targetTaskId) : false,
    onRetryFrame,
    mediaAdapter,
    visibleWindow,
    emitNavigationTrace: false,
  });

  usePlaybackShortcuts({
    model: scene.source?.kind === "ready" ? scene.source.model : null,
    enabled: scene.source?.kind === "ready",
    allowArrowStep: !hasSelection,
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
    />
  );
}
