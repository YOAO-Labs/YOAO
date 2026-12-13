import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { asyncJobsApi } from "@/api/asyncJobs";
import type { SceneTimelineSnapshot } from "../playback/sceneTrackContext";
import { TrackWorkbenchPanel } from "./TrackWorkbenchPanel";

vi.mock("../stages/three-d/CrossFrameViewTabs", () => ({
  default: () => null,
}));

const SAMPLE_TIMELINE: SceneTimelineSnapshot = {
  sceneId: "scene-1",
  sceneName: "Demo Scene",
  currentFrame: 2,
  sceneStart: 0,
  sceneEnd: 9,
  frameCount: 10,
  frames: [],
  tracks: [],
  seekToFrame: () => {},
  selectTrack: () => {},
};

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("TrackWorkbenchPanel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(asyncJobsApi, "listCrossFrame").mockResolvedValue({ items: [], total: 0 });
  });

  it("renders non-blocking 3D cross-frame workbench for 3D scenes", () => {
    renderWithQuery(
      <TrackWorkbenchPanel
        stageKind="3d"
        taskId="task-3d"
        readOnly={false}
        sceneTimeline={SAMPLE_TIMELINE}
        sceneTrackNumbers={new Map()}
        selectedAnnotationIds={[]}
        selectedTrackId={null}
        selectedGeometryType={null}
        eligibleAnnotationCount={4}
        excludedAnnotationCount={0}
        request={null}
      />,
    );
    expect(screen.getByTestId("scene-cross-frame-workbench")).toBeInTheDocument();
    expect(screen.getByText("传播 3D 框")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("renders non-blocking 2D cross-frame workbench for image scenes", () => {
    renderWithQuery(
      <TrackWorkbenchPanel
        stageKind="image"
        taskId="task-2d"
        readOnly={false}
        sceneTimeline={SAMPLE_TIMELINE}
        sceneTrackNumbers={new Map()}
        selectedAnnotationIds={[]}
        selectedTrackId={null}
        selectedGeometryType={null}
        eligibleAnnotationCount={5}
        excludedAnnotationCount={1}
        request={null}
      />,
    );
    expect(screen.getByText("传播场景标注")).toBeInTheDocument();
    expect(screen.getByText("另有 1 个折线/栅格掩码标注不参与跨帧传播。")).toBeInTheDocument();
  });

  it("renders empty guidance for non-scene single images", () => {
    renderWithQuery(
      <TrackWorkbenchPanel
        stageKind="image"
        taskId="task-single"
        readOnly={false}
        sceneTimeline={null}
        sceneTrackNumbers={new Map()}
        selectedAnnotationIds={[]}
        selectedTrackId={null}
        selectedGeometryType={null}
        eligibleAnnotationCount={0}
        excludedAnnotationCount={0}
        request={null}
      />,
    );
    expect(screen.getByText("轨迹操作仅适用于视频与场景任务")).toBeInTheDocument();
  });

  it("renders video track workbench slot for video tasks", () => {
    renderWithQuery(
      <TrackWorkbenchPanel
        stageKind="video"
        taskId="task-video"
        readOnly={false}
        sceneTimeline={null}
        sceneTrackNumbers={new Map()}
        selectedAnnotationIds={[]}
        selectedTrackId={null}
        selectedGeometryType={null}
        eligibleAnnotationCount={0}
        excludedAnnotationCount={0}
        request={null}
        renderVideoTrackWorkbench={() => <div>视频轨迹工作区</div>}
      />,
    );
    expect(screen.getByText("视频轨迹工作区")).toBeInTheDocument();
  });

  it("forwards multimodal camera context into SceneCrossFrameWorkbench", () => {
    renderWithQuery(
      <TrackWorkbenchPanel
        stageKind="3d"
        taskId="task-3d-mm"
        readOnly={false}
        sceneTimeline={SAMPLE_TIMELINE}
        sceneTrackNumbers={new Map()}
        selectedAnnotationIds={[]}
        selectedTrackId={null}
        selectedGeometryType={null}
        eligibleAnnotationCount={0}
        excludedAnnotationCount={0}
        cameras={[
          { role: "camera_front", name: "前视" },
          { role: "camera_rear", name: "后视" },
        ]}
        activeCameraRole="camera_front"
        activeSurface="camera-2d"
        cameraAnnotationsByRole={{ camera_front: [] }}
        request={null}
      />,
    );
    const scopeSelect = screen.getByTestId("cross-frame-sensor-scope-select") as HTMLSelectElement;
    const roleSelect = screen.getByTestId("cross-frame-sensor-role-select") as HTMLSelectElement;
    expect(scopeSelect.value).toBe("camera");
    expect(roleSelect.value).toBe("camera_front");
  });
});
