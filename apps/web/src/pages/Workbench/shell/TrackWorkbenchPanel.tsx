import type { ReactNode } from "react";

import type { AnnotationResponse } from "@/types";
import type { SceneTimelineSnapshot } from "../playback/sceneTrackContext";
import type { StageKind } from "../stages/types";
import {
  SceneCrossFrameWorkbench,
  type SceneCrossFrameCameraOption,
} from "../stages/three-d/CrossFrameJobCenter";
import type { TrackPanelOperation } from "../stages/three-d/TrackOperationsPanel";
import type { MultimodalActiveSurface } from "../state/useWorkbenchState";

export interface TrackWorkbenchOpenRequest {
  view?: "propagate" | "track";
  trackOperation?: TrackPanelOperation;
}

export interface TrackWorkbenchRequest {
  id: number;
  view: "propagate" | "track";
  trackOperation?: TrackPanelOperation;
}

export interface TrackWorkbenchPanelProps {
  stageKind: StageKind;
  taskId: string | null;
  readOnly: boolean;
  sceneTimeline: SceneTimelineSnapshot | null;
  sceneTrackNumbers: ReadonlyMap<string, number>;
  selectedAnnotationIds: string[];
  selectedTrackId: string | null;
  selectedGeometryType: string | null;
  eligibleAnnotationCount: number;
  excludedAnnotationCount: number;
  cameras?: readonly SceneCrossFrameCameraOption[];
  activeCameraRole?: string | null;
  activeSurface?: MultimodalActiveSurface;
  cameraAnnotationsByRole?: Readonly<Record<string, readonly AnnotationResponse[]>>;
  selectedAnnotation?: AnnotationResponse | null;
  allSelectedIds?: readonly string[];
  request: TrackWorkbenchRequest | null;
  renderVideoTrackWorkbench?: () => ReactNode;
}

export function TrackWorkbenchPanel({
  stageKind,
  taskId,
  readOnly,
  sceneTimeline,
  sceneTrackNumbers,
  selectedAnnotationIds,
  selectedTrackId,
  selectedGeometryType,
  eligibleAnnotationCount,
  excludedAnnotationCount,
  cameras,
  activeCameraRole,
  activeSurface,
  cameraAnnotationsByRole,
  selectedAnnotation,
  allSelectedIds,
  request,
  renderVideoTrackWorkbench,
}: TrackWorkbenchPanelProps) {
  if (stageKind === "video") {
    return (
      <div data-testid="track-workbench-panel" className="flex h-full min-h-0 flex-col bg-card">
        {renderVideoTrackWorkbench?.() ?? (
          <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
            请在画布或右侧对象列表中选择一条轨迹
          </div>
        )}
      </div>
    );
  }

  if ((stageKind === "3d" || stageKind === "image") && sceneTimeline && taskId) {
    return (
      <div data-testid="track-workbench-panel" className="flex h-full min-h-0 flex-col bg-card">
        <SceneCrossFrameWorkbench
          active
          layout="dock"
          modality={stageKind === "3d" ? "3d" : "2d"}
          taskId={taskId}
          currentFrame={sceneTimeline.currentFrame}
          sceneStartFrame={sceneTimeline.sceneStart}
          sceneEndFrame={sceneTimeline.sceneEnd}
          selectedAnnotationIds={selectedAnnotationIds}
          selectedTrackId={selectedTrackId}
          selectedGeometryType={selectedGeometryType}
          trackNumbers={sceneTrackNumbers}
          boxCount={eligibleAnnotationCount}
          excludedCount={excludedAnnotationCount}
          cameras={cameras}
          activeCameraRole={activeCameraRole}
          activeSurface={activeSurface}
          cameraAnnotationsByRole={cameraAnnotationsByRole}
          selectedAnnotation={selectedAnnotation}
          allSelectedIds={allSelectedIds}
          readOnly={readOnly}
          initialView={request?.view ?? "propagate"}
          initialTrackOperation={request?.trackOperation}
          requestId={request?.id}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="track-workbench-panel"
      className="flex h-full items-center justify-center bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
    >
      {stageKind === "3d" ? "当前场景时间轴加载中…" : "轨迹操作仅适用于视频与场景任务"}
    </div>
  );
}
