"""Task-local annotation, scene-neighbor, mask-capability, and prediction reads."""

from __future__ import annotations

from uuid import UUID

from pydantic import TypeAdapter

from yoao._http import HttpTransport, _drop_none
from yoao.task_workflow_models import (
    NeighborAnnotations,
    TaskAnnotationPage,
    TaskMaskCapabilities,
    TaskNeighbors,
    TaskPredictionPage,
)

IdLike = str | UUID
_ONLINE_PARTICIPANT_IDS = TypeAdapter(list[UUID])


class TaskContext:
    def __init__(self, http: HttpTransport):
        self._http = http

    def annotations_page(
        self,
        task_id: IdLike,
        *,
        limit: int = 200,
        cursor: str | None = None,
        video_segment_id: IdLike | None = None,
        sensor_role: str | None = None,
        include_camera_members: bool | None = None,
    ) -> TaskAnnotationPage:
        """Read one keyset page; video collaboration callers pass the exact segment."""
        resp = self._http.request(
            "GET",
            f"/tasks/{task_id}/annotations/page",
            params=_drop_none(
                {
                    "limit": limit,
                    "cursor": cursor,
                    "video_segment_id": (
                        str(video_segment_id) if video_segment_id is not None else None
                    ),
                    "sensor_role": sensor_role,
                    "include_camera_members": include_camera_members,
                }
            ),
        )
        return TaskAnnotationPage.model_validate(resp.json())

    def neighbors(self, task_id: IdLike, *, k: int = 1) -> TaskNeighbors:
        resp = self._http.request("GET", f"/tasks/{task_id}/neighbors", params={"k": k})
        return TaskNeighbors.model_validate(resp.json())

    def neighbor_annotations(
        self,
        task_id: IdLike,
        *,
        k: int = 1,
        track_id: str | None = None,
    ) -> NeighborAnnotations:
        resp = self._http.request(
            "GET",
            f"/tasks/{task_id}/neighbor-annotations",
            params=_drop_none({"k": k, "track_id": track_id}),
        )
        return NeighborAnnotations.model_validate(resp.json())

    def mask_capabilities(self, task_id: IdLike) -> TaskMaskCapabilities:
        resp = self._http.request("GET", f"/tasks/{task_id}/mask-capabilities")
        return TaskMaskCapabilities.model_validate(resp.json())

    def participant_presence(self, task_id: IdLike) -> list[UUID]:
        """Return the online participant IDs for a visible task."""
        resp = self._http.request("GET", f"/tasks/{task_id}/participant-presence")
        return _ONLINE_PARTICIPANT_IDS.validate_python(resp.json())

    def predictions(
        self,
        task_id: IdLike,
        *,
        model_version: str | None = None,
        min_confidence: float | None = None,
        limit: int = 500,
        cursor: str | None = None,
        include_total: bool | None = None,
    ) -> TaskPredictionPage:
        resp = self._http.request(
            "GET",
            f"/tasks/{task_id}/predictions",
            params=_drop_none(
                {
                    "model_version": model_version,
                    "min_confidence": min_confidence,
                    "limit": limit,
                    "cursor": cursor,
                    "include_total": include_total,
                }
            ),
        )
        return TaskPredictionPage.model_validate(resp.json())
