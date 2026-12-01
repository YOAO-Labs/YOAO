"""_test_seed router 门禁、schema 校验与纯逻辑契约。"""

from __future__ import annotations

import pytest

from tests.identity_e2e_support import owner_fault_http as owner_fault_http

pytestmark = pytest.mark.asyncio


@pytest.mark.parametrize(
    ("environment", "enabled", "database_name", "allowed"),
    [
        ("development", True, "annotation_test", True),
        ("staging", True, "ANNOTATION_E2E", True),
        ("development", False, "annotation_test", False),
        ("production", True, "annotation_test", False),
        ("development", True, "annotation", False),
        ("development", True, "annotation_test_copy", False),
    ],
)
async def test_seed_router_runtime_guard_matrix(
    monkeypatch, environment, enabled, database_name, allowed
):
    from fastapi import HTTPException

    from app.services.test_seed_access import (
        assert_isolated_test_seed_database,
        settings,
    )

    class DatabaseName:
        async def scalar(self, _statement):
            return database_name

    monkeypatch.setattr(settings, "environment", environment)
    monkeypatch.setattr(settings, "e2e_seed_enabled", enabled)
    if allowed:
        await assert_isolated_test_seed_database(DatabaseName())
    else:
        with pytest.raises(HTTPException) as error:
            await assert_isolated_test_seed_database(DatabaseName())
        assert error.value.status_code == 403


async def test_seed_router_uses_configured_test_database(db_session, test_db_url):
    from sqlalchemy import text
    from sqlalchemy.engine import make_url

    from app.services.test_seed_access import assert_isolated_test_seed_database

    await assert_isolated_test_seed_database(db_session)
    database_name = await db_session.scalar(text("SELECT current_database()"))
    assert database_name == make_url(test_db_url).database


@pytest.mark.parametrize(
    ("environment", "enabled"),
    [("development", False), ("production", True)],
)
async def test_seed_router_denies_http_when_disabled(
    owner_fault_http, monkeypatch, environment, enabled
):
    from app.services.test_seed_access import settings

    monkeypatch.setattr(settings, "environment", environment)
    monkeypatch.setattr(settings, "e2e_seed_enabled", enabled)
    response = await owner_fault_http.post(
        "/api/v1/__test/seed/login", json={"email": "guard@e2e.test"}
    )
    assert response.status_code == 403


async def test_owned_routes_stay_hidden_from_openapi(app_module):
    from app.api.v1._test_seed import router

    for suffix in ("/seed/owned", "/seed/owned-cleanup"):
        route = next(
            route for route in router.routes if getattr(route, "path", None) == suffix
        )
        assert route.include_in_schema is False
        assert f"/api/v1/__test{suffix}" not in app_module.openapi()["paths"]


async def test_smart_scribble_masks_use_vehicle_silhouettes():
    from app.api.v1._test_seed import _make_smart_scribble_mask

    for refined in (False, True):
        width, height = 64, 48
        pixels = _make_smart_scribble_mask(width, height, refined=refined)
        foreground = [index for index, value in enumerate(pixels) if value]
        xs = [index % width for index in foreground]
        ys = [index // width for index in foreground]
        bounding_area = (max(xs) - min(xs) + 1) * (max(ys) - min(ys) + 1)

        assert bounding_area * 0.45 < len(foreground) < bounding_area * 0.85


async def test_video_issue_context_history_input_cannot_choose_arbitrary_fields():
    from uuid import uuid4

    from pydantic import ValidationError

    from app.api.v1 import _test_seed

    with pytest.raises(ValidationError):
        _test_seed.SeedVideoIssueContextHistoryRequest(
            namespace="routeguard",
            suite_id=uuid4(),
            run_id=uuid4(),
            feedback_id=uuid4(),
            video_context={"schema_version": 1},
        )
    with pytest.raises(ValidationError):
        _test_seed.SeedVideoWebCodecsRequest(
            namespace="routeguard",
            suite_id=uuid4(),
            run_id=uuid4(),
            project_id=str(uuid4()),
            batch_id="invalid",
        )
