"""Shared committed Identity E2E replay setup and fenced HTTP fixtures."""

from __future__ import annotations

import json
import os
import tempfile
import uuid
from contextlib import ExitStack, asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import pytest
from app.config import settings
from app.db.models.ml_backend_registry import MLBackendRegistry
from app.db.models.password_reset_token import PasswordResetToken
from app.db.models.project import Project
from app.db.models.user import User
from app.db.models.user_invitation import UserInvitation
from app.deps import get_db
from sqlalchemy import event, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker

from tests import seed_router_scenarios as seed_cases
from tests.seed_owner_support import private_owned_suite
from tests.test_identity_admission_live import _dsn
from tests.test_labeling_counter_deltas_workflows_native import _configure_actual_api
from tests.test_workspace_consumer_profile_native import _grants, _world

ROOT = Path(__file__).resolve().parents[3]
STAMP = datetime(2025, 2, 3, 4, 5, 6, tzinfo=UTC)
IDS = {
    name: uuid.uuid5(uuid.NAMESPACE_URL, "identity-e2e-replay:" + name)
    for name in ("target", "neighbor", "dev", "reset", "invitation")
}


@pytest.fixture
def scenario_rle_bindings(request):
    if request.node.callspec.params["scenario"] in {
        seed_cases.seed_raster_mask_project_opt_in_and_content_fixtures,
        seed_cases.seed_raster_mask_media_canvas_preserves_item_dimensions,
    }:
        request.getfixturevalue("committed_rle_bindings")


@pytest.fixture
async def e2e_consumer(test_engine):
    async with _world(test_engine, apply=True) as (_owner, consumer, role, _url):
        async with test_engine.begin() as db:
            await db.execute(
                text(
                    "GRANT USAGE ON SCHEMA yoao_labeling_v1, yoao_workspace_v1, "
                    "yoao_workspace_configuration_v1, yoao_assets_v1, "
                    "yoao_assets_storage_v1 "
                    f'TO "{role}"'
                )
            )
            await db.execute(
                text(
                    "GRANT SELECT ON yoao_assets_storage_v1.location_metadata, "
                    "yoao_assets_storage_v1.connector_origins, "
                    "yoao_assets_storage_v1.purpose_bindings, "
                    "yoao_assets_storage_v1.agent_facts, "
                    "yoao_assets_storage_v1.site_facts, "
                    "yoao_assets_storage_v1.agent_location_status, "
                    "yoao_assets_storage_v1.probe_health, "
                    "yoao_assets_storage_v1.gate_status, "
                    "yoao_labeling_v1.annotation_comment_facts "
                    f'TO "{role}"'
                )
            )
            await db.execute(
                text(
                    "GRANT EXECUTE ON FUNCTION "
                    "yoao_assets_storage_v1._location_config(jsonb), "
                    "yoao_assets_storage_v1._connector_origin(text,jsonb), "
                    "yoao_assets_storage_v1.initialize_gate(uuid), "
                    "yoao_assets_storage_v1.gate_facts(uuid,text), "
                    "yoao_assets_storage_v1.begin_physical_io(uuid,uuid,text,text,integer), "
                    "yoao_assets_storage_v1.settle_physical_io(uuid,uuid,integer), "
                    "yoao_assets_storage_v1.physical_io_is_open(text,uuid,uuid), "
                    "yoao_assets_storage_v1.physical_io_receipt(uuid), "
                    "yoao_assets_storage_v1.maintenance_status(uuid), "
                    "yoao_assets_storage_v1.maintenance_dependency_snapshot(uuid,boolean), "
                    "yoao_assets_storage_v1.location_storage_referenced(uuid), "
                    "yoao_assets_storage_v1.location_facts(uuid,text,uuid,text,boolean), "
                    "yoao_assets_storage_v1.connector_origin(uuid,text), "
                    "yoao_assets_storage_v1.purpose_binding(text,text), "
                    "yoao_assets_storage_v1.location_visible(uuid,text,uuid), "
                    "yoao_assets_storage_v1.ensure_embedded_targets(jsonb,jsonb), "
                    "yoao_assets_v1.create_spatial_scene(uuid,uuid,uuid,text,text,jsonb,uuid), "
                    "yoao_assets_v1.assign_spatial_items(uuid,uuid,jsonb), "
                    "yoao_assets_v1.upsert_spatial_poses(uuid,uuid,jsonb), "
                    "yoao_workspace_configuration_v1.configuration_policy(), "
                    "yoao_workspace_configuration_v1.configuration_step(jsonb,text,jsonb,text[],text[]), "
                    "yoao_workspace_configuration_v1.guide_assets_step(jsonb,text,jsonb), "
                    "yoao_workspace_v1.guide_clone_snapshot(uuid), "
                    "yoao_workspace_v1.stage_guide_upload(uuid,uuid,uuid,jsonb,text,integer,text,text,timestamptz), "
                    "yoao_workspace_v1.lock_guide_upload(uuid,boolean), "
                    "yoao_workspace_v1.mount_guide_upload(uuid,uuid), "
                    "yoao_workspace_v1.guide_upload_has_reference(uuid), "
                    "yoao_workspace_v1.guide_retirement_candidates(integer), "
                    "yoao_workspace_v1.attempt_guide_retirement(uuid,timestamptz), "
                    "yoao_workspace_v1.settle_guide_retirement(uuid,jsonb), "
                    "yoao_workspace_v1.guide_binding_history(), "
                    "yoao_labeling_v1.discussion_command(jsonb), "
                    "yoao_labeling_v1.stage_comment_attachment(uuid,uuid,uuid,uuid,uuid,jsonb,text,integer,text,text,timestamptz), "
                    "yoao_labeling_v1.lock_comment_attachment(uuid,boolean), "
                    "yoao_labeling_v1.comment_attachment_binding(uuid), "
                    "yoao_labeling_v1.publish_comment_attachment(uuid,jsonb), "
                    "yoao_labeling_v1.bind_comment_attachment(uuid,uuid), "
                    "yoao_labeling_v1.retire_comment_attachments(uuid[],timestamptz), "
                    "yoao_labeling_v1.comment_attachment_retirement_candidates(timestamptz,integer), "
                    "yoao_labeling_v1.attempt_comment_attachment_retirement(uuid,timestamptz), "
                    "yoao_labeling_v1.settle_comment_attachment_retirement(uuid,jsonb,timestamptz), "
                    "yoao_labeling_v1.annotation_binding_history(), "
                    "yoao_labeling_v1.stage_raster_object(uuid,text,text,integer,integer,integer,integer,text,text,integer,jsonb,timestamptz), "
                    "yoao_labeling_v1.ready_raster_owner(text,boolean), "
                    "yoao_labeling_v1.lock_raster_owners(uuid[],boolean), "
                    "yoao_labeling_v1.lock_raster_ready_for_publish(uuid), "
                    "yoao_labeling_v1.publish_raster_object(uuid,jsonb,timestamptz), "
                    "yoao_labeling_v1.touch_ready_raster_object(uuid,jsonb,timestamptz), "
                    "yoao_labeling_v1.retire_raster_object(uuid,text,jsonb,timestamptz,timestamptz), "
                    "yoao_labeling_v1.raster_physical_gc_candidates(timestamptz,integer,boolean), "
                    "yoao_labeling_v1.note_raster_gc_attempts(uuid[],timestamptz[]), "
                    "yoao_labeling_v1.settle_raster_gc(uuid,jsonb), "
                    "yoao_labeling_v1.open_raster_publication(uuid,uuid,integer,timestamptz), "
                    "yoao_labeling_v1.raster_publication_matches(uuid,uuid,integer), "
                    "yoao_labeling_v1.release_raster_publication(uuid,uuid,integer), "
                    "yoao_labeling_v1.lock_raster_publications(uuid[]), "
                    "yoao_labeling_v1.consume_raster_publications(uuid[],uuid[],integer[]), "
                    "yoao_labeling_v1.raster_object_has_publication(uuid), "
                    "yoao_labeling_v1.expire_unlinked_raster_uploads(timestamptz), "
                    "yoao_labeling_v1.raster_physical_reference_keys(text) "
                    f'TO "{role}"'
                )
            )
        yield consumer.kw["bind"]


@pytest.fixture
async def fixture_operator(test_engine):
    """A separate operator LOGIN for explicit fixture capability tests only."""
    async with _world(test_engine, apply=True) as (_owner, consumer, role, _url):
        result = await _grants(
            test_engine,
            ROOT / "infra/docker/identity-grants.sql",
            role,
            capability="e2e_fixture",
        )
        assert result.returncode == 0, result.stderr
        yield consumer.kw["bind"]


@asynccontextmanager
async def accounts(engine):
    async with async_sessionmaker(engine, expire_on_commit=False)() as db:
        db.add_all(
            [
                User(
                    id=IDS["neighbor"],
                    email="admin-probeb@e2e.test",
                    name="Neighbor",
                    password_hash="opaque",
                    role="super_admin",
                    created_at=STAMP + timedelta(days=2),
                ),
                User(
                    id=IDS["dev"],
                    email="keeper@example.test",
                    name="Dev",
                    password_hash="opaque",
                    role="super_admin",
                    is_active=False,
                    created_at=STAMP,
                ),
            ]
        )
        await db.flush()
        db.add(
            User(
                id=IDS["target"],
                email="admin-probea@e2e.test",
                name="原样 🚙",
                password_hash="opaque",
                role="viewer",
                group_name="分组",
                is_active=False,
                disabled_kind="manual",
                disabled_at=STAMP,
                disabled_by=IDS["neighbor"],
                disabled_reason="保留",
                email_verified_at=STAMP,
                last_login_at=STAMP,
                password_admin_reset_at=STAMP,
                deactivation_requested_at=STAMP,
                deactivation_scheduled_at=STAMP + timedelta(days=7),
                avatar_ref="preset:fox",
                created_at=STAMP,
            )
        )
        await db.flush()
        await db.execute(
            text(
                "UPDATE public.identity_account_preferences "
                "SET preferences=CAST(:preferences AS jsonb) WHERE user_id=:id"
            ),
            {
                "id": IDS["target"],
                "preferences": json.dumps(
                    {"unknown": {"unicode": "雪", "nested": [None, False, {}]}}
                ),
            },
        )
        await db.execute(
            text(
                "UPDATE identity_account_presence SET last_seen_at=:seen WHERE user_id=:id"
            ),
            {"seen": STAMP, "id": IDS["target"]},
        )
        db.add_all(
            [
                PasswordResetToken(
                    id=IDS["reset"],
                    user_id=IDS["target"],
                    token_hash="a" * 64,
                    issued_email="admin-probea@e2e.test",
                    expires_at=STAMP,
                ),
                UserInvitation(
                    id=IDS["invitation"],
                    email="pending@example.test",
                    role="reviewer",
                    token="e2e-replay-invitation",
                    expires_at=STAMP,
                    invited_by=IDS["target"],
                ),
            ]
        )
        await db.commit()
    try:
        yield
    finally:
        async with engine.begin() as db:
            await db.execute(
                text("DELETE FROM password_reset_tokens WHERE id=:id"),
                {"id": IDS["reset"]},
            )
            await db.execute(
                text("DELETE FROM user_invitations WHERE id=:id"),
                {"id": IDS["invitation"]},
            )
            await db.execute(
                text("DELETE FROM users WHERE id=ANY(:ids)"),
                {"ids": [IDS["target"], IDS["neighbor"], IDS["dev"]]},
            )


async def snapshot(engine):
    async with engine.connect() as db:
        return {
            "users": [
                dict(row)
                for row in (
                    await db.execute(
                        text(
                            "SELECT users.id,email,name,role,is_active,presence.status,preferences "
                            "FROM users JOIN identity_account_presence AS presence ON presence.user_id=users.id JOIN identity_account_preferences AS prefs ON prefs.user_id=users.id ORDER BY email"
                        )
                    )
                ).mappings()
            ],
            "reset_tokens": [
                dict(row)
                for row in (
                    await db.execute(
                        text(
                            "SELECT id,user_id,issued_email FROM password_reset_tokens ORDER BY id"
                        )
                    )
                ).mappings()
            ],
            "invitations": [
                dict(row)
                for row in (
                    await db.execute(
                        text(
                            "SELECT id,invited_by,email,role FROM user_invitations ORDER BY id"
                        )
                    )
                ).mappings()
            ],
        }


@pytest.fixture
async def fenced_http(
    app_module,
    e2e_consumer,
    test_engine,
    monkeypatch,
    media_dispatcher,
    dataset_dispatcher,
):
    _configure_actual_api(test_engine, monkeypatch)
    monkeypatch.setattr(settings, "identity_invitation_database_url_file", "")
    monkeypatch.setattr(
        settings, "identity_invitation_database_url", _dsn("INVITATION", test_engine)
    )
    original = app_module.dependency_overrides.get(get_db)
    maker = async_sessionmaker(e2e_consumer, expire_on_commit=False)

    async def connection():
        async with maker() as db:
            yield db

    app_module.dependency_overrides[get_db] = connection
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app_module),
        base_url="http://identity-e2e.test",
    ) as client:
        try:
            yield client
        finally:
            if original is None:
                app_module.dependency_overrides.pop(get_db, None)
            else:
                app_module.dependency_overrides[get_db] = original


@asynccontextmanager
async def fixture_routing_owner(test_engine, monkeypatch):
    """Keep the actual function-only routing owner alive through fixture retirement."""
    from app.config import settings

    from tests.inference_health_observation_helpers import observation_provider
    from tests.test_ml_routing_admin_pool_api import _routing_owner_http

    target = test_engine.url
    routing = make_url(os.environ["AAP_MODULE_DATA_INFERENCE_ROUTING_URL"])
    if (routing.host, routing.port or 5432, routing.database) != (
        target.host,
        target.port or 5432,
        target.database,
    ):
        raise RuntimeError("Fixture routing owner targets a different database")
    with monkeypatch.context() as patch:
        patch.setattr(settings, "ml_backend_router_mode", "enforce")
        patch.setenv("ML_BACKEND_ROUTER_MODE", "enforce")
        async with (
            _routing_owner_http(test_engine, patch),
            observation_provider(test_engine.url) as (health_url, health_token),
        ):
            patch.setattr(settings, "inference_health_observation_url", health_url)
            patch.setattr(settings, "inference_health_observation_token", health_token)
            patch.setattr(settings, "inference_health_observation_token_file", "")
            patch.setenv("INFERENCE_HEALTH_OBSERVATION_URL", health_url)
            patch.setenv("INFERENCE_HEALTH_OBSERVATION_TOKEN", health_token)
            patch.setenv("INFERENCE_HEALTH_OBSERVATION_TOKEN_FILE", "")
            patch.setenv("INFERENCE_ROUTING_URL", settings.inference_routing_url)
            patch.setenv("INFERENCE_ROUTING_TOKEN", settings.inference_routing_token)
            patch.setenv("INFERENCE_ROUTING_TOKEN_FILE", "")
            yield


def _fixture_saved_io_server(request, test_engine):
    """Start one Assets Source Saved I/O process per session for registered fixture stores."""
    from tests.saved_io_live import real_source

    encryption_key = (
        os.environ.get("CONNECTOR_ENCRYPTION_KEY") or settings.connector_encryption_key
    )
    key = (
        test_engine.url.host,
        test_engine.url.port,
        test_engine.url.database,
        encryption_key,
    )
    cache = getattr(request.session, "_yoao_fixture_saved_io_cache", None)
    if cache is None:
        cache = {}
        request.session._yoao_fixture_saved_io_cache = cache
    if key in cache:
        return cache[key]

    allowlist: list[str] = []
    raw_allowlist = os.environ.get("CONNECTOR_HOST_ALLOWLIST", "")
    if raw_allowlist:
        for host in json.loads(raw_allowlist):
            if isinstance(host, str) and host and host not in allowlist:
                allowlist.append(host)
    for raw_endpoint in (
        f"{'https' if settings.minio_use_ssl else 'http'}://{settings.minio_endpoint}",
        os.environ.get("AAP_ASSETS_ADDITIONAL_ORIGINAL_ENDPOINT", ""),
    ):
        host = urlsplit(raw_endpoint).hostname if raw_endpoint else None
        if host and host not in allowlist:
            allowlist.append(host)
    stack = ExitStack()
    try:
        directory = Path(
            stack.enter_context(tempfile.TemporaryDirectory(prefix="fixture-saved-io-"))
        )
        source = stack.enter_context(
            real_source(
                test_engine,
                directory,
                s3_credentials=(settings.minio_access_key, settings.minio_secret_key),
                allowlist=allowlist,
                encryption_key=encryption_key or None,
                require_shared_bootstrap=False,
            )
        )
    except BaseException:
        stack.close()
        raise
    request.session.addfinalizer(stack.close)
    cache[key] = source
    return source


@asynccontextmanager
async def fixture_saved_io(request, test_engine, monkeypatch):
    """Point both in-process product HTTP and private seed-request at Saved I/O."""
    source = _fixture_saved_io_server(request, test_engine)
    with monkeypatch.context() as patch:
        patch.setattr(settings, "assets_source_url", source.origin)
        patch.setenv("ASSETS_SOURCE_URL", source.origin)
        for scope in ("read", "write", "cleanup"):
            token = source.tokens[scope]
            patch.setattr(settings, f"assets_source_saved_io_{scope}_token", token)
            patch.setattr(settings, f"assets_source_saved_io_{scope}_token_file", "")
            env_name = f"ASSETS_SOURCE_SAVED_IO_{scope.upper()}_TOKEN"
            patch.setenv(env_name, token)
            patch.setenv(f"{env_name}_FILE", "")
        yield source


@pytest.fixture
async def fixture_and_fenced_http(request, fenced_http, test_engine, monkeypatch):
    """Route only seed requests to the guarded owner process, never on error."""
    owner = make_url(os.environ["PLAYWRIGHT_E2E_DATABASE_URL"])
    target = test_engine.url
    assert (owner.host, owner.port or 5432, owner.database) == (
        target.host,
        target.port or 5432,
        target.database,
    ), "Fixture owner and test engine must use the same disposable database"

    async with (
        fixture_routing_owner(test_engine, monkeypatch),
        fixture_saved_io(request, test_engine, monkeypatch),
        private_owned_suite() as suite,
    ):

        class CompositeClient:
            owner_suite = suite

            async def post(self, path, **kwargs):
                if not path.startswith("/api/v1/__test/seed/"):
                    return await fenced_http.post(path, **kwargs)
                data = kwargs.pop("json", None)
                headers = kwargs.pop("headers", None)
                if kwargs:
                    raise TypeError(
                        f"Unsupported fixture request options: {list(kwargs)}"
                    )
                return await suite.owner.post(path, json=data, headers=headers)

            async def get(self, path, **kwargs):
                if path.startswith("/api/v1/__test/seed/"):
                    raise ValueError("The fixture owner supports POST requests only")
                return await fenced_http.get(path, **kwargs)

            async def delete(self, path, **kwargs):
                if path.startswith("/api/v1/__test/seed/"):
                    raise ValueError("The fixture owner supports POST requests only")
                return await fenced_http.delete(path, **kwargs)

        yield CompositeClient()


@pytest.fixture
async def owner_fault_http(test_engine, monkeypatch):
    """Keep in-process fault injection on a fixture-only app, not business HTTP."""
    from app.api.v1._test_seed import router
    from app.config import settings
    from app.services.e2e_fixture_backend import FixtureBackends
    from fastapi import FastAPI

    monkeypatch.setattr(settings, "storage_maintenance_protocol_enabled", True)

    owner_app = FastAPI()
    owner_app.state.fixture_backends = FixtureBackends()
    owner_app.include_router(router, prefix="/api/v1/__test")
    maker = async_sessionmaker(test_engine, expire_on_commit=False)

    async def connection():
        async with maker() as db:
            yield db

    owner_app.dependency_overrides[get_db] = connection
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=owner_app),
        base_url="http://fixture.local",
    ) as client:
        client.fixture_app = owner_app
        yield client
    await owner_app.state.fixture_backends.close()


@asynccontextmanager
async def _committed_owner(engine, fixture_http):
    created = {}
    models = (User, Project, MLBackendRegistry)

    def inserted(_session, instance):
        if isinstance(instance, models):
            created[instance] = (type(instance), instance.id)

    def rolled_back(_session, instance):
        created.pop(instance, None)

    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            event.listen(db.sync_session, "pending_to_persistent", inserted)
            event.listen(db.sync_session, "persistent_to_transient", rolled_back)
            try:
                yield db
            finally:
                try:
                    await db.rollback()
                finally:
                    event.remove(db.sync_session, "pending_to_persistent", inserted)
                    event.remove(
                        db.sync_session, "persistent_to_transient", rolled_back
                    )
    finally:
        if fixture_http is not None:
            await fixture_http.owner_suite.finish()
        added = {
            model: [id_ for cls, id_ in created.values() if cls is model]
            for model in models
        }
        async with engine.begin() as db:
            await db.execute(text("SET LOCAL app.allow_audit_update='true'"))
            await db.execute(
                text("DELETE FROM projects WHERE id=ANY(:ids)"),
                {"ids": added[Project]},
            )
            await db.execute(
                text(
                    "DELETE FROM ml_backend_service_pools WHERE legacy_instance_id=ANY(:ids)"
                ),
                {"ids": added[MLBackendRegistry]},
            )
            await db.execute(
                text("DELETE FROM ml_backend_registry WHERE id=ANY(:ids)"),
                {"ids": added[MLBackendRegistry]},
            )
            await db.execute(
                text("DELETE FROM users WHERE id=ANY(:ids)"), {"ids": added[User]}
            )


@pytest.fixture
async def committed_db_owner(test_engine):
    async with _committed_owner(test_engine, None) as db:
        yield db


@pytest.fixture
async def committed_owner(fixture_and_fenced_http, test_engine):
    async with _committed_owner(test_engine, fixture_and_fenced_http) as db:
        yield db
