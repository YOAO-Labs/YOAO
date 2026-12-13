import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { asyncJobsApi, type AsyncJob } from "@/api/asyncJobs";
import { tasksApi } from "@/api/tasks";
import type { AnnotationResponse } from "@/types";
import { CrossFrameJobCenter, SceneCrossFrameWorkbench } from "./CrossFrameJobCenter";

vi.mock("@/components/ui/LazyModal", () => ({
  LazyModal: ({
    open,
    title,
    children,
  }: {
    open: boolean;
    title: string;
    children: React.ReactNode;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}));

vi.mock("./CrossFrameViewTabs", () => ({
  default: () => null,
}));

function makeJob(overrides: Partial<AsyncJob> = {}): AsyncJob {
  return {
    id: "job-1",
    kind: "point_cloud_cross_frame",
    project_id: "proj-1",
    project_display_id: "P-1",
    project_name: "Scene Project",
    user_id: "user-1",
    status: "completed",
    progress_pct: 100,
    payload: {
      start_frame: 1,
      end_frame: 5,
      direction: "forward",
      scope: "all",
      conflict_policy: "overwrite_derived",
    },
    result: {
      success_count: 3,
      skipped_count: 1,
      failed_count: 0,
      stale_count: 0,
      created_annotation_count: 1,
      updated_annotation_count: 4,
      keyframe_skipped_count: 2,
      sample_skipped_count: 1,
      locked_skipped_count: 1,
    },
    error_message: null,
    celery_task_id: "celery-1",
    started_at: "2026-12-12T00:00:00Z",
    completed_at: "2026-12-12T00:00:05Z",
    created_at: "2026-12-12T00:00:00Z",
    updated_at: "2026-12-12T00:00:05Z",
    ...overrides,
  };
}

function renderCenter(jobs: AsyncJob[] = []) {
  const listSpy = vi
    .spyOn(asyncJobsApi, "listCrossFrame")
    .mockResolvedValue({ items: jobs, total: jobs.length });
  const createSpy = vi
    .spyOn(asyncJobsApi, "createCrossFrame")
    .mockResolvedValue(makeJob({ id: "job-new", status: "pending", progress_pct: 0, result: {} }));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <CrossFrameJobCenter
        open
        onClose={() => {}}
        taskId="task-0"
        currentFrame={0}
        sceneStartFrame={0}
        sceneEndFrame={20}
        selectedAnnotationIds={[]}
        selectedTrackId={null}
        boxCount={3}
        readOnly={false}
      />
    </QueryClientProvider>,
  );
  return { ...utils, listSpy, createSpy };
}

describe("CrossFrameJobCenter conflict_policy", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("enables three conflict policies, explains 2D camera non-sync, and submits overwrite_derived", async () => {
    const { createSpy } = renderCenter();

    const select = screen.getByLabelText("冲突策略") as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("skip_existing");

    fireEvent.change(select, { target: { value: "overwrite_derived" } });
    expect(screen.getByText(/已关联的 2D 相机框不会同步更新/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const startBtn = screen.getByRole("button", { name: "启动任务" });
    expect(startBtn).toBeEnabled();
    fireEvent.click(startBtn);

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledWith("task-0", {
      operation: "propagate",
      scope: "all",
      annotation_ids: [],
      direction: "forward",
      start_frame: 1,
      end_frame: 10,
      conflict_policy: "overwrite_derived",
    });
  });

  it("gates overwrite mode behind explicit confirmation and resets confirmation on policy change", async () => {
    const { createSpy } = renderCenter();

    const select = screen.getByLabelText("冲突策略");
    fireEvent.change(select, { target: { value: "overwrite" } });

    expect(screen.getByRole("alert")).toHaveTextContent(/人工确认的关键帧与导入样本框/);
    const startBtn = screen.getByRole("button", { name: "启动任务" });
    expect(startBtn).toBeDisabled();

    const checkbox = screen.getByRole("checkbox", {
      name: "我已确认覆盖目标帧中的关键帧与样本框",
    });
    fireEvent.click(checkbox);
    expect(startBtn).toBeEnabled();

    fireEvent.change(select, { target: { value: "skip_existing" } });
    fireEvent.change(select, { target: { value: "overwrite" } });
    expect(screen.getByRole("button", { name: "启动任务" })).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "我已确认覆盖目标帧中的关键帧与样本框" }));
    fireEvent.click(screen.getByRole("button", { name: "启动任务" }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0]?.[1].conflict_policy).toBe("overwrite");
  });

  it("renders policy badge and overwrite/protection counts in job summaries", async () => {
    renderCenter([makeJob()]);

    await waitFor(() => expect(screen.getByText("仅覆盖派生")).toBeInTheDocument());
    expect(
      screen.getByText("成功 3 · 覆盖 4 · 跳过 1 · 保护跳过 3 · 锁定跳过 1 · 失败 0 · 过期 0"),
    ).toBeInTheDocument();
  });
});

describe("SceneCrossFrameWorkbench non-blocking 2D dock mode", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function renderDock2D(
    overrides: Partial<React.ComponentProps<typeof SceneCrossFrameWorkbench>> = {},
  ) {
    vi.spyOn(asyncJobsApi, "listCrossFrame").mockResolvedValue({ items: [], total: 0 });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    return render(
      <QueryClientProvider client={queryClient}>
        <SceneCrossFrameWorkbench
          active
          layout="dock"
          modality="2d"
          taskId="task-2d-0"
          currentFrame={0}
          sceneStartFrame={0}
          sceneEndFrame={10}
          selectedAnnotationIds={["ann-1"]}
          selectedTrackId="trk_2d_1"
          selectedGeometryType="polygon"
          boxCount={3}
          excludedCount={2}
          readOnly={false}
          {...overrides}
        />
      </QueryClientProvider>,
    );
  }

  it("renders without a modal dialog, uses 2D copy, reports excluded count, and blocks polygon interpolation", () => {
    renderDock2D();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("传播场景标注")).toBeInTheDocument();
    expect(screen.getByText("当前帧可跨帧标注 (3)")).toBeInTheDocument();
    expect(screen.getByText("另有 2 个折线/栅格掩码标注不参与跨帧传播。")).toBeInTheDocument();
    expect(screen.getByText("多边形轨迹暂不支持自动插值。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "执行插值" })).not.toBeInTheDocument();

    const select = screen.getByLabelText("冲突策略");
    fireEvent.change(select, { target: { value: "overwrite" } });
    expect(screen.getByRole("alert")).not.toHaveTextContent(/2D 相机框/);
  });

  it("enables batch interpolation for 2D bbox tracks", () => {
    renderDock2D({ selectedGeometryType: "bbox" });
    expect(screen.getByRole("button", { name: "执行插值" })).toBeEnabled();
  });
});

describe("SceneCrossFrameWorkbench multimodal sensor_scope", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function makeCamera2DAnnotation(overrides: Partial<AnnotationResponse> = {}): AnnotationResponse {
    return {
      id: "ann-cam-1",
      task_id: "task-3d-0",
      project_id: "proj-1",
      user_id: "user-1",
      parent_prediction_id: null,
      parent_annotation_id: null,
      annotation_type: "bbox",
      class_name: "car",
      track_id: "trk_cam_1",
      sensor_role: "camera_front",
      temporal_role: "keyframe",
      geometry: { type: "bbox", x: 0.1, y: 0.2, w: 0.25, h: 0.2 },
      attributes: {},
      confidence: null,
      source: "manual",
      is_hidden: false,
      is_locked: false,
      is_active: true,
      lead_time: null,
      ground_truth: false,
      z_order: 0,
      version: 1,
      created_at: "2026-12-12T00:00:00Z",
      updated_at: "2026-12-12T00:00:00Z",
      ...overrides,
    };
  }

  function renderMultimodalDock(
    overrides: Partial<React.ComponentProps<typeof SceneCrossFrameWorkbench>> = {},
    jobs: AsyncJob[] = [],
  ) {
    vi.spyOn(asyncJobsApi, "listCrossFrame").mockResolvedValue({ items: jobs, total: jobs.length });
    const createSpy = vi
      .spyOn(asyncJobsApi, "createCrossFrame")
      .mockResolvedValue(
        makeJob({ id: "job-mm-1", status: "pending", progress_pct: 0, result: {} }),
      );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const utils = render(
      <QueryClientProvider client={queryClient}>
        <SceneCrossFrameWorkbench
          active
          layout="dock"
          modality="3d"
          taskId="task-3d-0"
          currentFrame={0}
          sceneStartFrame={0}
          sceneEndFrame={10}
          selectedAnnotationIds={[]}
          selectedTrackId={null}
          selectedGeometryType={null}
          boxCount={0}
          cameras={[
            { role: "camera_front", name: "前视" },
            { role: "camera_rear", name: "后视" },
          ]}
          activeCameraRole="camera_front"
          activeSurface="camera-2d"
          cameraAnnotationsByRole={{
            camera_front: [
              makeCamera2DAnnotation({ id: "ann-cam-1" }),
              makeCamera2DAnnotation({
                id: "ann-cam-poly",
                annotation_type: "polyline",
                geometry: {
                  type: "polyline",
                  points: [
                    [0.1, 0.1],
                    [0.2, 0.2],
                  ],
                },
              }),
            ],
            camera_rear: [makeCamera2DAnnotation({ id: "ann-rear-1", sensor_role: "camera_rear" })],
          }}
          allSelectedIds={["ann-cam-1"]}
          readOnly={false}
          {...overrides}
        />
      </QueryClientProvider>,
    );
    return { ...utils, createSpy };
  }

  it("defaults to camera scope on camera-2d surface, counts camera annotations when 3D boxCount is 0, and forwards sensor_scope + sensor_role", async () => {
    const { createSpy } = renderMultimodalDock();

    const scopeSelect = screen.getByTestId("cross-frame-sensor-scope-select") as HTMLSelectElement;
    expect(scopeSelect.value).toBe("camera");
    expect(scopeSelect).toHaveAttribute("aria-describedby");

    const roleSelect = screen.getByTestId("cross-frame-sensor-role-select") as HTMLSelectElement;
    expect(roleSelect.value).toBe("camera_front");

    expect(screen.getByText("当前相机可跨帧 2D 标注 (1)")).toBeInTheDocument();
    expect(screen.getByText("另有 1 个折线标注不参与跨帧传播。")).toBeInTheDocument();

    const startBtn = screen.getByRole("button", { name: "启动任务" });
    expect(startBtn).toBeEnabled();
    fireEvent.click(startBtn);

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledWith("task-3d-0", {
      operation: "propagate",
      scope: "selected",
      annotation_ids: ["ann-cam-1"],
      direction: "forward",
      start_frame: 1,
      end_frame: 10,
      conflict_policy: "skip_existing",
      sensor_scope: "camera",
      sensor_role: "camera_front",
    });
  });

  it("defaults to primary on 3d surface and supports switching to all scope without sensor_role", async () => {
    const { createSpy } = renderMultimodalDock({
      activeSurface: "3d",
      activeCameraRole: null,
      boxCount: 2,
      selectedAnnotationIds: [],
      allSelectedIds: [],
    });

    const scopeSelect = screen.getByTestId("cross-frame-sensor-scope-select") as HTMLSelectElement;
    expect(scopeSelect.value).toBe("primary");
    expect(screen.queryByTestId("cross-frame-sensor-role-select")).not.toBeInTheDocument();

    fireEvent.change(scopeSelect, { target: { value: "all" } });
    expect(screen.getByText("当前帧全部 3D 与 2D 标注 (4)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "启动任务" }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledWith("task-3d-0", {
      operation: "propagate",
      scope: "all",
      annotation_ids: [],
      direction: "forward",
      start_frame: 1,
      end_frame: 10,
      conflict_policy: "skip_existing",
      sensor_scope: "all",
    });
  });

  it("forwards sensor_scope and sensor_role to interpolateRange and shows sensor scope badges on job history cards", async () => {
    vi.spyOn(tasksApi, "getSceneTimeline").mockResolvedValue({
      scene_id: "scene-1",
      scene_name: "scene-0061",
      current_frame_index: 0,
      scene_start_frame: 0,
      scene_end_frame: 10,
      frames: [
        {
          frame_index: 5,
          state: "available",
          task_id: "task-3d-5",
          task_status: "pending",
          annotation_count: 1,
        },
      ],
      tracks: [],
    });
    const interpSpy = vi.spyOn(tasksApi, "interpolateRange").mockResolvedValue({
      annotations: [],
      skipped_frames: [],
      motion_compensated: false,
    });

    const camAnn = makeCamera2DAnnotation({ id: "ann-cam-1", track_id: "trk_cam_1" });
    renderMultimodalDock(
      {
        selectedTrackId: "trk_cam_1",
        selectedGeometryType: "bbox",
        selectedAnnotation: camAnn,
      },
      [
        makeJob({
          id: "job-cam-history",
          payload: {
            start_frame: 1,
            end_frame: 5,
            direction: "forward",
            scope: "all",
            conflict_policy: "skip_existing",
            sensor_scope: "camera",
            sensor_role: "camera_front",
          },
        }),
        makeJob({
          id: "job-all-history",
          payload: {
            start_frame: 1,
            end_frame: 5,
            direction: "forward",
            scope: "all",
            conflict_policy: "skip_existing",
            sensor_scope: "all",
          },
        }),
      ],
    );

    await waitFor(() =>
      expect(screen.getAllByTestId("cross-frame-job-sensor-scope")).toHaveLength(2),
    );
    expect(
      screen.getAllByTestId("cross-frame-job-sensor-scope").map((el) => el.textContent),
    ).toEqual(["前视 2D", "3D + 相机 2D"]);

    fireEvent.click(screen.getByRole("button", { name: "执行插值" }));
    await waitFor(() => expect(interpSpy).toHaveBeenCalledTimes(1));
    expect(interpSpy).toHaveBeenCalledWith("task-3d-0", "trk_cam_1", "task-3d-5", {
      sensor_scope: "camera",
      sensor_role: "camera_front",
    });
  });
});
