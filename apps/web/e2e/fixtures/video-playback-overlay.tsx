import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import {
  DEFAULT_PLAYBACK_DOCK_LAYOUT,
  PlaybackDock,
  usePlaybackDockConstraints,
} from "@/pages/Workbench/playback/PlaybackDock";
import {
  OVERVIEW_ONLY,
  type PlaybackDockLayout,
  type TimelineTabs,
} from "@/pages/Workbench/playback/playbackDockModel";
import {
  useVideoPlaybackDockModel,
  type VideoDockPlaybackRate,
} from "@/pages/Workbench/playback/useVideoPlaybackDockModel";
import type { VideoLoopRegion } from "@/pages/Workbench/stage/videoNavigationState";
import "@/styles/shadcn.css";

document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches
  ? "dark"
  : "light";
document.documentElement.dataset.density = "workbench";

function Fixture() {
  const rootRef = useRef<HTMLElement>(null);
  const maxFrame = location.search === "?long" ? 987_654 : 100;
  const [frame, setFrame] = useState(maxFrame === 100 ? 50 : maxFrame - 1);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState<VideoDockPlaybackRate>(1);
  const [loop, setLoop] = useState<VideoLoopRegion | null>({ startFrame: 10, endFrame: 20 });
  const [layout, setLayout] = useState<PlaybackDockLayout>({
    ...DEFAULT_PLAYBACK_DOCK_LAYOUT,
    expanded: true,
  });
  const [tabs, setTabs] = useState<TimelineTabs>(OVERVIEW_ONLY);
  const { maxTimelineHeight, constrainedReason } = usePlaybackDockConstraints(rootRef);

  const source = useVideoPlaybackDockModel({
    frameIndex: frame,
    maxFrame,
    largeFrameStep: 10,
    timebase: { fps: 25, frameCount: maxFrame + 1, source: "estimated", ptsMs: null },
    isPlaying: playing,
    jogPlayback: { direction: 0, rate: 1 },
    playbackError: null,
    onRetryPlayback: () => setPlaying(true),
    rate,
    onRateChange: setRate,
    loopRegion: loop,
    propagateRange: { startFrame: 70, endFrame: 90 },
    onSeek: setFrame,
    onSeekByFrames: (delta) => setFrame((n) => Math.max(0, Math.min(maxFrame, n + delta))),
    onTogglePlay: () => setPlaying((value) => !value),
    onSeekKeyframe: () => {},
    onLoopRegionChange: setLoop,
  });

  return (
    <main ref={rootRef} className="relative flex h-screen flex-col bg-background text-foreground">
      <div className="min-h-0 flex-1" />
      <PlaybackDock
        source={source}
        layout={layout}
        onLayoutChange={setLayout}
        tabs={tabs}
        onTabsChange={setTabs}
        maxTimelineHeight={maxTimelineHeight}
        constrainedReason={constrainedReason}
        testId="video-playback-dock"
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
