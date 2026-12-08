import type { ComponentProps } from "react";
import { VideoTrackSidebar } from "../stage/VideoTrackSidebar";
import type { VideoTrackAnnotation } from "../stage/videoStageTypes";
import type { TrackerSourceAnnotation } from "../state/useTrackerSeedCollection";

export interface VideoTrackSidebarViewProps extends Omit<
  ComponentProps<typeof VideoTrackSidebar>,
  "onToggleTrackSection" | "onBatchTrack" | "onSelectionChange"
> {
  onSetTrackSectionCollapsed: (collapsed: boolean) => void;
  onOpenPropagateDialog: (source: TrackerSourceAnnotation | TrackerSourceAnnotation[]) => void;
  onVideoBatchTracksChange: (tracks: VideoTrackAnnotation[]) => void;
}

export function VideoTrackSidebarView({
  view = "roster",
  trackSectionCollapsed,
  onSetTrackSectionCollapsed,
  onOpenPropagateDialog,
  onVideoBatchTracksChange,
  ...rest
}: VideoTrackSidebarViewProps) {
  return (
    <VideoTrackSidebar
      {...rest}
      view={view}
      trackSectionCollapsed={trackSectionCollapsed}
      onToggleTrackSection={() => onSetTrackSectionCollapsed(!trackSectionCollapsed)}
      onSelectionChange={view === "roster" ? onVideoBatchTracksChange : undefined}
      onBatchTrack={(annotations) =>
        onOpenPropagateDialog(annotations as TrackerSourceAnnotation[])
      }
    />
  );
}
