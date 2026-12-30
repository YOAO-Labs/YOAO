"""Controlled routing never selects another physical model instance."""

import uuid

import pytest
from fastapi import HTTPException

from yoao.contracts.inference.execution import ModelTaskResult
from app.services import trained_models
from app.services.trained_model_reference_contract import FreezeModelReferenceError
from tests.factory import create_project


async def test_controlled_route_rejects_unpooled_registry(db_session, super_admin):
    user, _ = super_admin
    project = await create_project(db_session, owner_id=user.id)
    with pytest.raises(HTTPException) as error:
        await trained_models.assert_routable_backend(
            db_session, project.id, uuid.uuid4()
        )
    assert error.value.status_code == 409


def test_controlled_result_mapping_preserves_task_identity_and_immutability():
    ref = {
        "model_version_id": str(uuid.uuid4()),
        "sha256": "a" * 64,
        "classes_digest": "b" * 64,
        "classes": ["car"],
        "bindings": ["vehicle"],
    }
    result = ModelTaskResult(
        task_id="wanted",
        result=(
            {
                "type": "rectanglelabels",
                "native_class_index": 0,
                "score": 0.8,
                "value": {
                    "x": 1,
                    "y": 2,
                    "width": 3,
                    "height": 4,
                    "rectanglelabels": ["car"],
                },
            },
        ),
        meta={
            "trained_model": {
                key: ref[key]
                for key in ("model_version_id", "sha256", "classes_digest")
            }
        },
    )
    mapped = trained_models.validate_and_map_results((result,), ref)[0]

    assert mapped.task_id == "wanted"
    assert result.result[0]["value"]["rectanglelabels"] == ("car",)
    assert mapped.result[0]["value"]["rectanglelabels"] == ("vehicle",)
    assert mapped.model_version == f"trained:{ref['model_version_id']}"


def test_frozen_reference_forbidden_error_keeps_http_projection():
    error = FreezeModelReferenceError(
        "project_access_changed",
        "permission changed",
        status_code=403,
        detail={"reason": "permission_changed"},
    )

    with pytest.raises(HTTPException) as failure:
        trained_models.raise_frozen_model_reference_error(error)

    assert failure.value.status_code == 403
    assert failure.value.detail == {"reason": "permission_changed"}
