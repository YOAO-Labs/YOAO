import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SceneTracksSection } from "./SceneTracksSection";
import type { SceneTimelineSnapshot } from "../playback/sceneTrackContext";

function makeSnapshot(overrides: Partial<SceneTimelineSnapshot> = {}): SceneTimelineSnapshot {
  return {
    sceneId: "scene-1",
    sceneName: "scene-0061",
    currentFrame: 2,
    sceneStart: 0,
    sceneEnd: 9,
    frameCount: 10,
    frames: [],
    tracks: [
      {
        track_id: "trk-a",
        class_name: "car",
        spans: [{ start_frame: 0, end_frame: 5 }],
        keyframes: [0, 5],
      },
      {
        track_id: "trk-b",
        class_name: "pedestrian",
        spans: [{ start_frame: 6, end_frame: 8 }],
        keyframes: [],
      },
    ],
    seekToFrame: vi.fn(),
    selectTrack: vi.fn(),
    ...overrides,
  };
}

describe("SceneTracksSection", () => {
  it("filters tracks by all vs current frame and routes row clicks + 3D quick actions", () => {
    const selectTrack = vi.fn();
    const onOpenTrackOps = vi.fn();
    const onPlayObjectLoop = vi.fn();
    const snapshot = makeSnapshot({ selectTrack });
    const trackNumbers = new Map([
      ["trk-a", 1],
      ["trk-b", 2],
    ]);

    const { rerender } = render(
      <SceneTracksSection
        snapshot={snapshot}
        trackNumbers={trackNumbers}
        selectedTrackId="trk-a"
        frameFilter="all"
        onOpenTrackOps={onOpenTrackOps}
        onPlayObjectLoop={onPlayObjectLoop}
      />,
    );

    expect(screen.getAllByTestId("scene-track-row")).toHaveLength(2);
    expect(screen.getByText("#1")).toBeInTheDocument();
    expect(screen.getByText("#2")).toBeInTheDocument();

    fireEvent.click(screen.getAllByTestId("scene-track-row")[1]);
    expect(selectTrack).toHaveBeenCalledWith("trk-b");

    fireEvent.click(screen.getAllByRole("button", { name: "轨迹操作" })[0]);
    expect(onOpenTrackOps).toHaveBeenCalledWith("trk-a");

    fireEvent.click(screen.getAllByRole("button", { name: "循环播放该目标" })[0]);
    expect(onPlayObjectLoop).toHaveBeenCalledWith("trk-a");

    rerender(
      <SceneTracksSection
        snapshot={snapshot}
        trackNumbers={trackNumbers}
        selectedTrackId="trk-a"
        frameFilter="current"
        onOpenTrackOps={onOpenTrackOps}
        onPlayObjectLoop={onPlayObjectLoop}
      />,
    );

    expect(screen.getAllByTestId("scene-track-row")).toHaveLength(1);
    expect(screen.getByText("1/2")).toBeInTheDocument();
  });

  it("exposes current-frame member actions, temporal role badge, and E2E box-list-item contract", () => {
    const onSelectAnnotation = vi.fn();
    const onToggleFlag = vi.fn();
    const onChangeClass = vi.fn();
    const onDeleteAnnotation = vi.fn();
    const onUpdateAttributes = vi.fn();
    const snapshot = makeSnapshot();
    const trackNumbers = new Map([
      ["trk-a", 1],
      ["trk-b", 2],
    ]);

    render(
      <SceneTracksSection
        snapshot={snapshot}
        trackNumbers={trackNumbers}
        selectedTrackId="trk-a"
        selectedId="ann-1"
        selectedIds={["ann-1"]}
        currentFrameAnnotations={[
          {
            id: "ann-1",
            task_id: "task-1",
            project_id: "proj-1",
            user_id: "user-1",
            parent_prediction_id: null,
            parent_annotation_id: null,
            annotation_type: "box_3d",
            class_name: "car",
            track_id: "trk-a",
            temporal_role: "keyframe",
            geometry: {
              type: "box_3d",
              center: [1, 2, 0.5],
              size: [4, 2, 1.5],
              rotation: [0, 0, 0],
            },
            attributes: { occluded: "0" },
            confidence: null,
            source: "manual",
            is_hidden: false,
            is_locked: false,
            is_active: true,
            lead_time: null,
            ground_truth: false,
            z_order: 0,
            version: 1,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ]}
        attributeSchema={{
          fields: [
            {
              key: "occluded",
              label: "遮挡",
              type: "select",
              options: [
                { value: "0", label: "无遮挡" },
                { value: "1", label: "部分遮挡" },
              ],
            },
          ],
        }}
        frameFilter="current"
        onSelectAnnotation={onSelectAnnotation}
        onToggleFlag={onToggleFlag}
        onChangeClass={onChangeClass}
        onDeleteAnnotation={onDeleteAnnotation}
        onUpdateAttributes={onUpdateAttributes}
      />,
    );

    const memberHitTarget = screen.getByTestId("box-list-item-ann-1");
    expect(memberHitTarget).toHaveAttribute("data-selected", "true");
    expect(screen.getByTestId("scene-track-temporal-role")).toHaveTextContent("关键帧");
    expect(screen.getByTestId("inline-track-attr-drawer")).toBeInTheDocument();

    fireEvent.click(memberHitTarget, { shiftKey: true });
    expect(onSelectAnnotation).toHaveBeenCalledWith("ann-1", { shift: true });

    fireEvent.click(screen.getByRole("button", { name: "隐藏" }));
    expect(onToggleFlag).toHaveBeenCalledWith("ann-1", "is_hidden");

    fireEvent.click(screen.getByRole("button", { name: "锁定" }));
    expect(onToggleFlag).toHaveBeenCalledWith("ann-1", "is_locked");

    fireEvent.click(screen.getByRole("button", { name: "修改类别" }));
    expect(onChangeClass).toHaveBeenCalledWith("ann-1");

    fireEvent.click(screen.getByRole("button", { name: "删除当前帧标注" }));
    expect(onDeleteAnnotation).toHaveBeenCalledWith("ann-1");
  });

  it("renders 3D and camera 2D modality badges, isolates same track_id per sensor, and routes camera clicks", () => {
    const selectTrack = vi.fn();
    const onSelectAnnotation = vi.fn();
    const onOpenCamera2D = vi.fn();
    const snapshot = makeSnapshot({
      selectTrack,
      tracks: [
        {
          track_id: "trk-shared",
          class_name: "car",
          owner_sensor_role: null,
          spans: [{ start_frame: 0, end_frame: 5 }],
          keyframes: [0, 2],
        },
        {
          track_id: "trk-shared",
          class_name: "car",
          owner_sensor_role: "camera_front",
          spans: [{ start_frame: 0, end_frame: 5 }],
          keyframes: [2],
        },
        {
          track_id: "trk-rear-off-frame",
          class_name: "pedestrian",
          owner_sensor_role: "camera_rear",
          spans: [{ start_frame: 6, end_frame: 8 }],
          keyframes: [6],
        },
      ],
    });
    const trackNumbers = new Map([
      ["trk-shared", 1],
      ["trk-rear-off-frame", 2],
    ]);

    render(
      <SceneTracksSection
        snapshot={snapshot}
        trackNumbers={trackNumbers}
        selectedTrackId={null}
        frameFilter="all"
        modality="3d"
        cameras={[
          { role: "camera_front", name: "前视" },
          { role: "camera_rear", name: "后视" },
        ]}
        currentFrameAnnotations={[
          {
            id: "ann-3d",
            task_id: "task-1",
            project_id: "proj-1",
            user_id: "user-1",
            parent_prediction_id: null,
            parent_annotation_id: null,
            annotation_type: "box_3d",
            class_name: "car",
            track_id: "trk-shared",
            sensor_role: null,
            temporal_role: "keyframe",
            geometry: {
              type: "box_3d",
              center: [1, 2, 0.5],
              size: [4, 2, 1.5],
              rotation: [0, 0, 0],
            },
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
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
          {
            id: "ann-cam-front",
            task_id: "task-1",
            project_id: "proj-1",
            user_id: "user-1",
            parent_prediction_id: null,
            parent_annotation_id: null,
            annotation_type: "bbox",
            class_name: "car",
            track_id: "trk-shared",
            sensor_role: "camera_front",
            temporal_role: "keyframe",
            geometry: { type: "bbox", x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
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
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ]}
        onSelectAnnotation={onSelectAnnotation}
        onOpenCamera2D={onOpenCamera2D}
      />,
    );

    const badges = screen.getAllByTestId("scene-track-modality-badge");
    expect(badges.map((el) => el.textContent)).toEqual(["3D 轨迹", "前视 2D 轨迹", "后视 2D 轨迹"]);

    fireEvent.click(screen.getByTestId("box-list-item-ann-3d"));
    expect(onSelectAnnotation).toHaveBeenCalledWith("ann-3d", { shift: false });
    expect(onOpenCamera2D).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("box-list-item-ann-cam-front"));
    expect(onOpenCamera2D).toHaveBeenCalledWith("camera_front", "ann-cam-front");

    const rows = screen.getAllByTestId("scene-track-row");
    fireEvent.click(rows[2]);
    expect(onOpenCamera2D).toHaveBeenCalledWith("camera_rear");
    expect(selectTrack).toHaveBeenCalledWith("trk-rear-off-frame");
  });
});
