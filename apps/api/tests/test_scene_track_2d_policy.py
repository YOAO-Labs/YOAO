"""Unit tests for 2D SceneTrack policy, 2D interpolation, and cross-frame job kind."""

from __future__ import annotations

import uuid

import pytest
from pydantic import ValidationError

from app.modules.labeling.cross_frame_write_contract import (
    CrossFrameSceneTrackEnsure,
    CrossFrameSourceFence,
    CrossFrameTargetOverwrite,
    CrossFrameTargetWrite,
    CrossFrameTaskFence,
    CrossFrameWriteUnavailable,
    cross_frame_write_command,
)
from app.modules.labeling.cross_frame_write_policy import (
    INTERPOLATABLE_2D_GEOMETRY_TYPES,
    SCENE_TRACK_2D_GEOMETRY_TYPES,
    SCENE_TRACK_GEOMETRY_TYPES,
    interpolate_2d_geometry,
)
from app.schemas.annotation import AnnotationCreate
from app.services.cross_frame_job import (
    CROSS_FRAME_JOB_KINDS,
    JOB_KIND,
    SCENE_JOB_KIND,
    cross_frame_job_kind_for_project,
)


def test_scene_track_and_interpolatable_geometry_allowlists():
    assert SCENE_TRACK_2D_GEOMETRY_TYPES == frozenset(
        {"bbox", "rotated_bbox", "polygon", "multi_polygon", "keypoint"}
    )
    assert SCENE_TRACK_GEOMETRY_TYPES == SCENE_TRACK_2D_GEOMETRY_TYPES | {"box_3d"}
    assert "polyline" not in SCENE_TRACK_GEOMETRY_TYPES
    assert "raster_mask" not in SCENE_TRACK_GEOMETRY_TYPES
    assert INTERPOLATABLE_2D_GEOMETRY_TYPES == frozenset(
        {"bbox", "rotated_bbox", "keypoint"}
    )


def test_interpolate_bbox_linear():
    out = interpolate_2d_geometry(
        {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.2, "h": 0.4},
        {"type": "bbox", "x": 0.5, "y": 0.6, "w": 0.4, "h": 0.2},
        0.25,
    )
    assert out["type"] == "bbox"
    assert out["x"] == pytest.approx(0.2)
    assert out["y"] == pytest.approx(0.3)
    assert out["w"] == pytest.approx(0.25)
    assert out["h"] == pytest.approx(0.35)


def test_interpolate_rotated_bbox_shortest_arc_wraparound():
    forward = interpolate_2d_geometry(
        {
            "type": "rotated_bbox",
            "cx": 0.2,
            "cy": 0.2,
            "w": 0.1,
            "h": 0.2,
            "angle": 350.0,
        },
        {
            "type": "rotated_bbox",
            "cx": 0.6,
            "cy": 0.4,
            "w": 0.3,
            "h": 0.2,
            "angle": 10.0,
        },
        0.5,
    )
    assert forward["cx"] == pytest.approx(0.4)
    assert forward["cy"] == pytest.approx(0.3)
    assert forward["w"] == pytest.approx(0.2)
    assert forward["angle"] == pytest.approx(0.0)

    backward = interpolate_2d_geometry(
        {
            "type": "rotated_bbox",
            "cx": 0.2,
            "cy": 0.2,
            "w": 0.1,
            "h": 0.2,
            "angle": 10.0,
        },
        {
            "type": "rotated_bbox",
            "cx": 0.6,
            "cy": 0.4,
            "w": 0.1,
            "h": 0.2,
            "angle": 350.0,
        },
        0.25,
    )
    assert backward["angle"] == pytest.approx(5.0)


def test_interpolate_keypoint_visibility_and_validation():
    out = interpolate_2d_geometry(
        {
            "type": "keypoint",
            "points": [
                {"x": 0.1, "y": 0.2, "v": 2},
                {"x": 0.3, "y": 0.4, "v": 2},
                {"x": 0.5, "y": 0.6, "v": 0},
            ],
        },
        {
            "type": "keypoint",
            "points": [
                {"x": 0.5, "y": 0.6, "v": 2},
                {"x": 0.7, "y": 0.8, "v": 1},
                {"x": 0.9, "y": 0.8, "v": 2},
            ],
        },
        0.5,
    )
    assert out["type"] == "keypoint"
    assert out["points"][0] == {
        "x": pytest.approx(0.3),
        "y": pytest.approx(0.4),
        "v": 2,
    }
    assert out["points"][1] == {
        "x": pytest.approx(0.5),
        "y": pytest.approx(0.6),
        "v": 1,
    }
    assert out["points"][2] == {"x": 0.0, "y": 0.0, "v": 0}

    with pytest.raises(ValueError, match="same non-empty point count"):
        interpolate_2d_geometry(
            {"type": "keypoint", "points": [{"x": 0.1, "y": 0.2, "v": 2}]},
            {"type": "keypoint", "points": []},
            0.5,
        )


def test_interpolate_rejects_polygon_and_mismatched_types():
    with pytest.raises(ValueError, match="不支持 2D 关键帧插值"):
        interpolate_2d_geometry(
            {"type": "polygon", "points": [[0, 0], [1, 0], [1, 1]]},
            {"type": "polygon", "points": [[0, 0], [1, 0], [1, 1]]},
            0.5,
        )
    with pytest.raises(ValueError, match="same geometry type"):
        interpolate_2d_geometry(
            {"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2},
            {
                "type": "rotated_bbox",
                "cx": 0.2,
                "cy": 0.2,
                "w": 0.2,
                "h": 0.2,
                "angle": 0,
            },
            0.5,
        )


def test_annotation_create_temporal_scope_validation():
    payload = {
        "annotation_type": "bbox",
        "tool_unit_id": "bbox",
        "class_name": "car",
        "geometry": {"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2},
    }
    assert AnnotationCreate(**payload, temporal_scope="frame").temporal_scope == "frame"
    created = AnnotationCreate(**payload, temporal_scope="track", track_id="trk_abc")
    assert created.temporal_scope == "track"
    assert created.track_id == "trk_abc"

    with pytest.raises(ValidationError):
        AnnotationCreate(**payload, temporal_scope="frame", track_id="trk_abc")


def test_cross_frame_job_kind_routing():
    assert cross_frame_job_kind_for_project("lidar") == JOB_KIND
    assert cross_frame_job_kind_for_project("image") == SCENE_JOB_KIND
    assert cross_frame_job_kind_for_project(None) == SCENE_JOB_KIND
    assert CROSS_FRAME_JOB_KINDS == frozenset(
        {"point_cloud_cross_frame", "scene_cross_frame"}
    )


def test_cross_frame_write_contract_accepts_2d_overwrite_and_interpolation():
    project_id = uuid.uuid4()
    scene_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    task_a = uuid.uuid4()
    task_mid = uuid.uuid4()
    task_b = uuid.uuid4()
    ann_a = uuid.uuid4()
    ann_b = uuid.uuid4()
    target_id = uuid.uuid4()

    overwrite_cmd = cross_frame_write_command(
        "propagate_batch",
        actor_id=actor_id,
        task_fences=[
            CrossFrameTaskFence(
                task_id=task_a, project_id=project_id, expected_version=1
            ),
            CrossFrameTaskFence(
                task_id=task_b, project_id=project_id, expected_version=1
            ),
        ],
        source_annotations=[
            CrossFrameSourceFence(
                annotation_id=ann_a,
                task_id=task_a,
                project_id=project_id,
                expected_version=1,
                geometry_type="polygon",
                class_name="car",
                expected_track_id="trk_2d",
                target_track_id="trk_2d",
                expected_scene_track_id=None,
                expected_temporal_role="keyframe",
            )
        ],
        target_annotations=[],
        target_overwrites=[
            CrossFrameTargetOverwrite(
                annotation_id=target_id,
                source_annotation_id=ann_a,
                task_id=task_b,
                project_id=project_id,
                expected_version=1,
                expected_temporal_role="derived",
                class_name="car",
                geometry={"type": "polygon", "points": [[0, 0], [1, 0], [1, 1]]},
                track_id="trk_2d",
                temporal_role="derived",
            )
        ],
        scene_tracks=[
            CrossFrameSceneTrackEnsure(
                project_id=project_id,
                scene_id=scene_id,
                track_id="trk_2d",
                class_name="car",
                frames=[0, 1],
                interval_source="derived",
            )
        ],
    )
    assert len(overwrite_cmd.target_overwrites) == 1

    interp_cmd = cross_frame_write_command(
        "interpolate_range",
        actor_id=actor_id,
        task_fences=[
            CrossFrameTaskFence(
                task_id=task_a, project_id=project_id, expected_version=1
            ),
            CrossFrameTaskFence(
                task_id=task_mid, project_id=project_id, expected_version=1
            ),
            CrossFrameTaskFence(
                task_id=task_b, project_id=project_id, expected_version=1
            ),
        ],
        source_annotations=[
            CrossFrameSourceFence(
                annotation_id=ann_a,
                task_id=task_a,
                project_id=project_id,
                expected_version=1,
                geometry_type="rotated_bbox",
                class_name="car",
                expected_track_id="trk_rot",
                target_track_id="trk_rot",
                expected_scene_track_id=None,
                expected_temporal_role="keyframe",
            ),
            CrossFrameSourceFence(
                annotation_id=ann_b,
                task_id=task_b,
                project_id=project_id,
                expected_version=1,
                geometry_type="rotated_bbox",
                class_name="car",
                expected_track_id="trk_rot",
                target_track_id="trk_rot",
                expected_scene_track_id=None,
                expected_temporal_role="keyframe",
            ),
        ],
        target_annotations=[
            CrossFrameTargetWrite(
                annotation_id=target_id,
                source_annotation_id=ann_a,
                task_id=task_mid,
                project_id=project_id,
                video_segment_id=None,
                source="interpolated",
                annotation_type="rotated_bbox",
                tool_unit_id="rotated_bbox",
                class_name="car",
                geometry={
                    "type": "rotated_bbox",
                    "cx": 0.4,
                    "cy": 0.4,
                    "w": 0.2,
                    "h": 0.1,
                    "angle": 15.0,
                },
                track_id="trk_rot",
                attributes={},
                temporal_role="derived",
            )
        ],
        scene_tracks=[
            CrossFrameSceneTrackEnsure(
                project_id=project_id,
                scene_id=scene_id,
                track_id="trk_rot",
                class_name="car",
                frames=[0, 1, 2],
                interval_source="derived",
            )
        ],
    )
    assert len(interp_cmd.target_annotations) == 1

    with pytest.raises(CrossFrameWriteUnavailable):
        cross_frame_write_command(
            "interpolate_range",
            actor_id=actor_id,
            task_fences=[
                CrossFrameTaskFence(
                    task_id=task_a, project_id=project_id, expected_version=1
                ),
                CrossFrameTaskFence(
                    task_id=task_b, project_id=project_id, expected_version=1
                ),
            ],
            source_annotations=[
                CrossFrameSourceFence(
                    annotation_id=ann_a,
                    task_id=task_a,
                    project_id=project_id,
                    expected_version=1,
                    geometry_type="polygon",
                    class_name="car",
                    expected_track_id="trk_poly",
                    target_track_id="trk_poly",
                    expected_scene_track_id=None,
                    expected_temporal_role="keyframe",
                ),
                CrossFrameSourceFence(
                    annotation_id=ann_b,
                    task_id=task_b,
                    project_id=project_id,
                    expected_version=1,
                    geometry_type="polygon",
                    class_name="car",
                    expected_track_id="trk_poly",
                    target_track_id="trk_poly",
                    expected_scene_track_id=None,
                    expected_temporal_role="keyframe",
                ),
            ],
            target_annotations=[],
            scene_tracks=[
                CrossFrameSceneTrackEnsure(
                    project_id=project_id,
                    scene_id=scene_id,
                    track_id="trk_poly",
                    class_name="car",
                    frames=[0, 1, 2],
                    interval_source="derived",
                )
            ],
        )
