from __future__ import annotations

import asyncio
import hashlib
import uuid
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from cryptography.fernet import Fernet
from httpx import AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api.v1 import format_adapter_plugins as format_adapter_api
from app.config import settings
from app.modules.labeling import format_adapter_security as fa_sec
from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_PROTOCOL_V1,
    FORMAT_ADAPTER_PROTOCOL_V2,
)
from app.modules.labeling.format_adapter_security import (
    FormatAdapterHostDenied,
    FormatAdapterHttpClient,
    FormatAdapterHttpError,
    evaluate_adapter_endpoint,
    normalize_adapter_address,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStoreError,
    FormatAdapterStorePostgresData,
)
from app.services.content_snapshot import ContentError
from app.services.exporting.export_host import resolve_frozen_remote_adapter
from app.services.mask_formats.contracts import (
    FormatDescriptor,
    FormatExportCapability,
    FormatImportCapability,
)
from app.services.mask_formats.dynamic_registry import resolve_format_adapter
from app.services.mask_formats.remote_adapter import RemoteFormatAdapter
from app.services.mask_formats.service import (
    MaskFormatError,
    _verify_import_adapter_identity,
)
from app.services.plugin_egress_settings import (
    get_effective_format_adapter_security_profile,
    normalize_plugin_allowlist,
)


def _v2_setup(format_id: str = "lan-labelme", version: str = "2.0.0") -> dict[str, Any]:
    return {
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
        "format_id": format_id,
        "adapter_version": version,
        "manifest_version": "1",
        "display_name": "LAN LabelMe",
        "description": "Local LabelMe adapter",
        "media_types": ["image"],
        "capabilities": ["import", "export"],
        "group": "labelme",
        "group_label": "LabelMe",
        "import": {"accept": [".json"], "options": {}},
        "export": {"options": {}, "includes_media": False},
    }


def _v1_setup(format_id: str = "lan-v1", version: str = "1.0.0") -> dict[str, Any]:
    return {
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_V1,
        "format_id": format_id,
        "adapter_version": version,
        "manifest_version": "1",
        "display_name": "LAN V1",
        "media_types": ["image"],
        "capabilities": ["import"],
        "option_schema": {},
    }


def test_normalize_adapter_address_and_dual_switch_profile(monkeypatch) -> None:
    assert normalize_adapter_address("127.0.0.1:18092") == "http://127.0.0.1:18092"
    assert normalize_adapter_address("192.168.1.20:8092/") == "http://192.168.1.20:8092"
    assert (
        normalize_adapter_address("https://adapter.example.com/")
        == "https://adapter.example.com"
    )
    with pytest.raises(FormatAdapterHostDenied):
        normalize_adapter_address("http://user:pass@127.0.0.1:8092")
    with pytest.raises(FormatAdapterHostDenied):
        normalize_adapter_address("127.0.0.1:8092?token=1")

    for profile, enabled, expected in [
        ("strict", False, "strict"),
        ("strict", True, "strict"),
        ("lan", False, "strict"),
        ("lan", True, "lan"),
    ]:
        monkeypatch.setattr(settings, "plugin_security_profile", profile)
        monkeypatch.setattr(settings, "plugin_lan_policy_enabled", enabled)
        assert get_effective_format_adapter_security_profile() == expected


def test_egress_policy_strict_vs_lan_and_ssrf_hard_blocks() -> None:
    _, _, _, _, ips, lan_exempt = evaluate_adapter_endpoint(
        "http://127.0.0.1:18092", security_profile="lan"
    )
    assert ips == ["127.0.0.1"]
    assert lan_exempt is True

    _, _, _, _, ips_priv, lan_priv = evaluate_adapter_endpoint(
        "http://192.168.1.20:8092", security_profile="lan"
    )
    assert ips_priv == ["192.168.1.20"]
    assert lan_priv is True

    with pytest.raises(FormatAdapterHostDenied):
        evaluate_adapter_endpoint(
            "http://public.example.com:8092",
            security_profile="lan",
            dns_resolver=lambda _h: ["93.184.216.34"],
        )

    with pytest.raises(FormatAdapterHostDenied):
        evaluate_adapter_endpoint(
            "http://mixed.internal:8092",
            security_profile="lan",
            dns_resolver=lambda _h: ["10.0.0.5", "93.184.216.34"],
        )

    with pytest.raises(FormatAdapterHostDenied):
        evaluate_adapter_endpoint(
            "http://127.0.0.1:18092",
            loopback_host_allowlist=["127.0.0.1"],
            security_profile="strict",
        )

    _, _, _, _, strict_loopback_ips, strict_lan = evaluate_adapter_endpoint(
        "https://127.0.0.1:18092",
        loopback_host_allowlist=["127.0.0.1"],
        security_profile="strict",
    )
    assert strict_loopback_ips == ["127.0.0.1"]
    assert strict_lan is False

    _, _, _, _, strict_http_ips, _ = evaluate_adapter_endpoint(
        "http://127.0.0.1:18092",
        loopback_host_allowlist=["127.0.0.1"],
        allow_insecure_http_hosts=["127.0.0.1"],
        security_profile="strict",
    )
    assert strict_http_ips == ["127.0.0.1"]

    with pytest.raises(FormatAdapterHostDenied):
        evaluate_adapter_endpoint(
            "https://127.0.0.1:18092",
            host_allowlist=["127.0.0.1"],
            security_profile="strict",
        )

    for forbidden in [
        "169.254.169.254",
        "100.100.100.200",
        "0.0.0.1",
        "::ffff:169.254.169.254",
        "::ffff:100.100.100.200",
        "2002:a9fe:a9fe::1",
        "2001:0000:4136:e378:8000:63bf:5601:5601",
        "64:ff9b::169.254.169.254",
        "::ffff:0:169.254.169.254",
    ]:
        for profile in ("strict", "lan"):
            with pytest.raises(FormatAdapterHostDenied):
                evaluate_adapter_endpoint(
                    "https://evil.test:8092",
                    host_allowlist=["evil.test"],
                    loopback_host_allowlist=["evil.test"],
                    allow_insecure_http_hosts=["evil.test"],
                    security_profile=profile,
                    dns_resolver=lambda _h, ip=forbidden: [ip],
                )


@pytest.mark.asyncio
async def test_dial_time_dns_rebinding_redirect_and_container_hint(monkeypatch) -> None:
    calls = {"n": 0}

    def rebinding_dns(_host: str) -> list[str]:
        calls["n"] += 1
        return ["10.0.0.8"] if calls["n"] == 1 else ["169.254.169.254"]

    client = FormatAdapterHttpClient(
        security_profile="lan",
        dns_resolver=rebinding_dns,
    )
    with pytest.raises(FormatAdapterHostDenied):
        await client.fetch_setup("http://rebind.lan:8092", None)
    assert calls["n"] >= 2

    def redirect_handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            302, headers={"Location": "http://169.254.169.254/latest"}
        )

    redirect_client = FormatAdapterHttpClient(
        security_profile="lan",
        dns_resolver=lambda _h: ["127.0.0.1"],
        transport=httpx.MockTransport(redirect_handler),
    )
    with pytest.raises(FormatAdapterHttpError, match="redirect rejected"):
        await redirect_client.fetch_setup("http://127.0.0.1:18092", None)

    monkeypatch.setattr(fa_sec, "is_running_in_container", lambda: True)

    def fail_connect(_req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    hint_client = FormatAdapterHttpClient(
        security_profile="lan",
        dns_resolver=lambda _h: ["127.0.0.1"],
        transport=httpx.MockTransport(fail_connect),
    )
    with pytest.raises(FormatAdapterHttpError, match="host.docker.internal"):
        await hint_client.fetch_setup("http://127.0.0.1:18092", None)


def test_loopback_allowlist_normalization() -> None:
    assert normalize_plugin_allowlist(
        "format_adapter_loopback_host_allowlist", ["127.0.0.1", "localhost", "::1"]
    ) == ["127.0.0.1", "localhost", "::1"]
    with pytest.raises(ValueError):
        normalize_plugin_allowlist("format_adapter_host_allowlist", ["127.0.0.1"])


@pytest.mark.asyncio
async def test_inspect_lan_connect_auth_codes_idempotency_and_strict_fallback(
    httpx_client: AsyncClient,
    auth_headers: dict[str, str],
    db_session: AsyncSession,
    monkeypatch,
) -> None:
    headers = auth_headers
    monkeypatch.setattr(settings, "plugin_security_profile", "lan")
    monkeypatch.setattr(settings, "plugin_lan_policy_enabled", True)
    monkeypatch.setattr(settings, "format_adapter_encryption_key", "")
    monkeypatch.setattr(settings, "format_adapter_encryption_key_file", "")

    observed_auth_headers: list[str | None] = []
    mode_state = {"require_token": None, "setup": _v2_setup("lan-connect-fmt")}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/health":
            return httpx.Response(200, json={"status": "ok"})
        if request.url.path == "/setup":
            auth = request.headers.get("Authorization")
            observed_auth_headers.append(auth)
            required = mode_state["require_token"]
            if required is not None and auth != f"Bearer {required}":
                return httpx.Response(401, json={"detail": "unauthorized"})
            return httpx.Response(200, json=mode_state["setup"])
        return httpx.Response(404)

    monkeypatch.setattr(
        format_adapter_api,
        "build_format_adapter_http_client",
        lambda **kw: FormatAdapterHttpClient(
            host_allowlist=kw.get("host_allowlist") or (),
            loopback_host_allowlist=kw.get("loopback_host_allowlist") or (),
            allow_insecure_http_hosts=kw.get("allow_insecure_http_hosts") or (),
            security_profile=kw.get("security_profile") or "strict",
            dns_resolver=lambda _h: ["127.0.0.1"],
            transport=httpx.MockTransport(handler),
        ),
    )

    inspect_resp = await httpx_client.post(
        "/api/v1/admin/format-adapters/connect/inspect",
        json={"address": "127.0.0.1:18092"},
        headers=headers,
    )
    assert inspect_resp.status_code == 200
    inspect_data = inspect_resp.json()
    assert inspect_data["status"] == "ready"
    assert inspect_data["normalized_url"] == "http://127.0.0.1:18092"
    assert inspect_data["lan_unauthenticated_allowed"] is True
    assert inspect_data["format_id"] == "lan-connect-fmt"
    assert inspect_data["protocol_version"] == FORMAT_ADAPTER_PROTOCOL_V2
    assert observed_auth_headers == [None]

    idem_key = f"idem-{uuid.uuid4().hex}"
    reg_resp = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={
            "endpoint_url": "127.0.0.1:18092",
            "mode": "direct",
            "source_tier": "third_party",
            "activate": True,
            "idempotency_key": idem_key,
        },
        headers=headers,
    )
    assert reg_resp.status_code == 201
    created = reg_resp.json()
    assert created["format_id"] == "lan-connect-fmt"
    assert created["auth_method"] == "none"
    assert created["installation_id"] is not None
    assert created["revision"] == 1
    assert "auth_token_ciphertext" not in created
    assert "auth_token_sha256" not in created

    replay_resp = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={
            "endpoint_url": "127.0.0.1:18092",
            "mode": "direct",
            "source_tier": "third_party",
            "activate": True,
            "idempotency_key": idem_key,
        },
        headers=headers,
    )
    assert replay_resp.status_code == 201
    assert replay_resp.json()["installation_id"] == created["installation_id"]
    assert replay_resp.json()["revision"] == 1

    idem_conflict = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={
            "endpoint_url": "127.0.0.1:18092",
            "display_name": "Different Name",
            "mode": "direct",
            "source_tier": "third_party",
            "activate": True,
            "idempotency_key": idem_key,
        },
        headers=headers,
    )
    assert idem_conflict.status_code == 409

    unauth_overwrite = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={
            "endpoint_url": "127.0.0.1:18093",
            "mode": "direct",
            "source_tier": "third_party",
            "activate": True,
        },
        headers=headers,
    )
    assert unauth_overwrite.status_code == 409

    monkeypatch.setattr(settings, "plugin_security_profile", "strict")
    monkeypatch.setattr(settings, "plugin_lan_policy_enabled", False)
    monkeypatch.setattr(
        settings, "format_adapter_loopback_host_allowlist", ["127.0.0.1"]
    )
    monkeypatch.setattr(
        settings, "format_adapter_allow_insecure_http_hosts", ["127.0.0.1"]
    )

    probe_strict = await httpx_client.post(
        "/api/v1/admin/format-adapters/lan-connect-fmt/probe",
        headers=headers,
    )
    assert probe_strict.status_code == 200
    assert probe_strict.json()["setup_ok"] is False
    assert probe_strict.json()["error_code"] == "strict_mode_requires_auth"

    with pytest.raises(FormatAdapterHostDenied, match="strict_mode_requires_auth"):
        await resolve_format_adapter(db_session, "lan-connect-fmt")

    strict_inspect = await httpx_client.post(
        "/api/v1/admin/format-adapters/connect/inspect",
        json={"address": "127.0.0.1:18092"},
        headers=headers,
    )
    assert strict_inspect.status_code == 200
    assert strict_inspect.json()["status"] == "auth_required"
    assert strict_inspect.json()["error_code"] == "strict_mode_requires_auth"

    strict_reg_no_token = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={"endpoint_url": "127.0.0.1:18092", "mode": "direct"},
        headers=headers,
    )
    assert strict_reg_no_token.status_code == 422
    assert (
        strict_reg_no_token.json()["detail"]["error_code"]
        == "strict_mode_requires_auth"
    )

    monkeypatch.setattr(settings, "plugin_security_profile", "lan")
    monkeypatch.setattr(settings, "plugin_lan_policy_enabled", True)
    mode_state["require_token"] = "s" * 32
    mode_state["setup"] = _v1_setup("lan-auth-v1")

    auth_req_inspect = await httpx_client.post(
        "/api/v1/admin/format-adapters/connect/inspect",
        json={"address": "127.0.0.1:18095"},
        headers=headers,
    )
    assert auth_req_inspect.status_code == 200
    assert auth_req_inspect.json()["status"] == "auth_required"
    assert auth_req_inspect.json()["error_code"] == "plugin_auth_required"

    auth_fail_inspect = await httpx_client.post(
        "/api/v1/admin/format-adapters/connect/inspect",
        json={"address": "127.0.0.1:18095", "auth_token": "w" * 32},
        headers=headers,
    )
    assert auth_fail_inspect.status_code == 200
    assert auth_fail_inspect.json()["status"] == "auth_failed"
    assert auth_fail_inspect.json()["error_code"] == "plugin_auth_failed"

    missing_key_reg = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={"endpoint_url": "127.0.0.1:18095", "auth_token": "s" * 32},
        headers=headers,
    )
    assert missing_key_reg.status_code == 503

    monkeypatch.setattr(
        settings, "format_adapter_encryption_key", Fernet.generate_key().decode("ascii")
    )
    bad_token_reg = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={"endpoint_url": "127.0.0.1:18095", "auth_token": "w" * 32},
        headers=headers,
    )
    assert bad_token_reg.status_code == 401
    assert bad_token_reg.json()["detail"]["error_code"] == "plugin_auth_failed"

    good_v1_reg = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={"endpoint_url": "127.0.0.1:18095", "auth_token": "s" * 32},
        headers=headers,
    )
    assert good_v1_reg.status_code == 201
    v1_rec = good_v1_reg.json()
    assert v1_rec["protocol_version"] == FORMAT_ADAPTER_PROTOCOL_V1
    assert v1_rec["auth_method"] == "token"

    retire_resp = await httpx_client.post(
        "/api/v1/admin/format-adapters/lan-auth-v1/retire",
        json={
            "expected_revision": v1_rec["revision"],
            "expected_installation_id": v1_rec["installation_id"],
        },
        headers=headers,
    )
    assert retire_resp.status_code == 200
    retired = retire_resp.json()
    assert retired["status"] == "retired"

    row = (
        await db_session.execute(
            text(
                "SELECT auth_token_ciphertext, auth_token_sha256 "
                "FROM yoao_labeling_v1.format_adapter_plugins WHERE format_id = 'lan-auth-v1'"
            )
        )
    ).one()
    assert row.auth_token_ciphertext is None
    assert row.auth_token_sha256 is None

    stale_activate = await httpx_client.post(
        "/api/v1/admin/format-adapters/lan-auth-v1/activate",
        json={"expected_revision": retired["revision"]},
        headers=headers,
    )
    assert stale_activate.status_code == 409


@pytest.mark.asyncio
async def test_concurrent_reconnect_has_single_winner_and_new_installation_id(
    test_db_url: str,
) -> None:
    engine = create_async_engine(test_db_url)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    fid = f"race-{uuid.uuid4().hex[:8]}"
    try:
        async with maker() as setup_sess:
            store = FormatAdapterStorePostgresData(setup_sess)
            first = await store.register_plugin(
                {
                    "format_id": fid,
                    "display_name": "Race Format",
                    "source_tier": "third_party",
                    "mode": "direct",
                    "auth_method": "none",
                    "status": "active",
                    "endpoint_url": "http://127.0.0.1:18092",
                    "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                    "adapter_version": "2.0.0",
                    "manifest_version": "1",
                    "media_types": ["image"],
                    "capabilities": ["import", "export"],
                }
            )
            retired = await store.transition_plugin(
                {
                    "format_id": fid,
                    "expected_revision": first.revision,
                    "expected_installation_id": str(first.installation_id),
                    "target_status": "retired",
                }
            )
            await setup_sess.commit()

        async def attempt(port: int):
            async with maker() as sess:
                s = FormatAdapterStorePostgresData(sess)
                try:
                    rec = await s.register_plugin(
                        {
                            "format_id": fid,
                            "display_name": f"Race {port}",
                            "source_tier": "third_party",
                            "mode": "direct",
                            "auth_method": "none",
                            "status": "active",
                            "endpoint_url": f"http://127.0.0.1:{port}",
                            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                            "adapter_version": "2.0.0",
                            "manifest_version": "1",
                            "media_types": ["image"],
                            "capabilities": ["import", "export"],
                            "replace_existing": True,
                            "expected_installation_id": str(retired.installation_id),
                            "expected_revision": retired.revision,
                        }
                    )
                    await sess.commit()
                    return ("ok", rec)
                except FormatAdapterStoreError as exc:
                    await sess.rollback()
                    return ("err", exc.reason)

        r1, r2 = await asyncio.gather(attempt(18093), attempt(18094))
        outcomes = [r1[0], r2[0]]
        assert outcomes.count("ok") == 1
        assert outcomes.count("err") == 1
        winner = r1[1] if r1[0] == "ok" else r2[1]
        assert winner.installation_id != first.installation_id
        assert winner.revision == retired.revision + 1
    finally:
        async with maker() as cleanup_sess:
            await cleanup_sess.execute(
                text(
                    "DELETE FROM yoao_labeling_v1.format_adapter_plugins WHERE format_id = :fid"
                ),
                {"fid": fid},
            )
            await cleanup_sess.commit()
        await engine.dispose()


@pytest.mark.asyncio
async def test_restricted_login_role_table_denied_and_functions_work(
    test_db_url: str,
) -> None:
    admin_engine = create_async_engine(test_db_url)
    admin_maker = async_sessionmaker(admin_engine, expire_on_commit=False)
    role_name = f"yoao_fa_restricted_{uuid.uuid4().hex[:8]}"
    role_pass = "RestrictedRolePass_123!"
    fid = f"rlogin-{uuid.uuid4().hex[:8]}"
    async with admin_maker() as adb:
        await adb.execute(
            text(
                f"CREATE ROLE {role_name} LOGIN PASSWORD '{role_pass}' NOSUPERUSER NOCREATEDB NOCREATEROLE"
            )
        )
        await adb.execute(
            text(f"GRANT USAGE ON SCHEMA yoao_labeling_v1 TO {role_name}")
        )
        for sig in (
            "yoao_labeling_v1.list_format_adapter_plugins(boolean)",
            "yoao_labeling_v1.get_format_adapter_plugin(text)",
            "yoao_labeling_v1.register_format_adapter_plugin(jsonb)",
            "yoao_labeling_v1.transition_format_adapter_plugin(jsonb)",
            "yoao_labeling_v1.open_format_adapter_plugin_secret(text)",
        ):
            await adb.execute(text(f"GRANT EXECUTE ON FUNCTION {sig} TO {role_name}"))
        await adb.commit()

    from sqlalchemy.engine import make_url

    parsed_url = make_url(test_db_url).set(username=role_name, password=role_pass)
    restricted_engine = create_async_engine(parsed_url)
    restricted_maker = async_sessionmaker(restricted_engine, expire_on_commit=False)
    try:
        async with restricted_maker() as rdb:
            with pytest.raises(ProgrammingError):
                await rdb.execute(
                    text("SELECT * FROM yoao_labeling_v1.format_adapter_plugins")
                )
            await rdb.rollback()
            with pytest.raises(ProgrammingError):
                await rdb.execute(
                    text("SELECT * FROM yoao_labeling_v1.format_adapter_idempotency")
                )
            await rdb.rollback()

            rstore = FormatAdapterStorePostgresData(rdb)
            created = await rstore.register_plugin(
                {
                    "format_id": fid,
                    "display_name": "Restricted Test",
                    "source_tier": "third_party",
                    "mode": "direct",
                    "auth_method": "token",
                    "auth_token_ciphertext": "enc-ct",
                    "auth_token_sha256": hashlib.sha256(b"tok").hexdigest(),
                    "status": "active",
                    "endpoint_url": "http://127.0.0.1:18099",
                    "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                    "adapter_version": "2.0.0",
                    "manifest_version": "1",
                    "media_types": ["image"],
                    "capabilities": ["import"],
                }
            )
            assert created.installation_id is not None
            secret = await rstore.open_secret(fid)
            assert secret is not None and secret.auth_token_ciphertext == "enc-ct"
            retired = await rstore.transition_plugin(
                {
                    "format_id": fid,
                    "expected_revision": created.revision,
                    "expected_installation_id": str(created.installation_id),
                    "target_status": "retired",
                }
            )
            assert retired.status == "retired"
            secret_after = await rstore.open_secret(fid)
            assert (
                secret_after is not None and secret_after.auth_token_ciphertext is None
            )
            await rdb.commit()
    finally:
        await restricted_engine.dispose()
        async with admin_maker() as adb:
            await adb.execute(
                text(
                    "DELETE FROM yoao_labeling_v1.format_adapter_plugins WHERE format_id = :fid"
                ),
                {"fid": fid},
            )
            await adb.execute(
                text(
                    f"REVOKE ALL ON ALL FUNCTIONS IN SCHEMA yoao_labeling_v1 FROM {role_name}"
                )
            )
            await adb.execute(
                text(f"REVOKE USAGE ON SCHEMA yoao_labeling_v1 FROM {role_name}")
            )
            await adb.execute(text(f"DROP ROLE IF EXISTS {role_name}"))
            await adb.commit()
        await admin_engine.dispose()


@pytest.mark.asyncio
async def test_same_version_swap_and_missing_identity_rejected_for_import_and_export(
    monkeypatch,
) -> None:
    new_endpoint_calls = 0

    def new_handler(_req: httpx.Request) -> httpx.Response:
        nonlocal new_endpoint_calls
        new_endpoint_calls += 1
        return httpx.Response(
            200, json={"protocol_version": FORMAT_ADAPTER_PROTOCOL_V2, "files": []}
        )

    old_install = uuid.uuid4()
    new_install = uuid.uuid4()
    swapped_adapter = RemoteFormatAdapter(
        FormatDescriptor(
            format_id="swap-fmt",
            label="Swap Format",
            source_tier="third_party",
            runtime="remote",
            adapter_version="2.0.0",
            manifest_version="1",
            media_types=frozenset({"image"}),
            import_capability=FormatImportCapability(targets=["annotations"]),
            export_capability=FormatExportCapability(),
        ),
        endpoint_url="http://127.0.0.1:18099",
        auth_token=None,
        client=FormatAdapterHttpClient(
            security_profile="lan",
            dns_resolver=lambda _h: ["127.0.0.1"],
            transport=httpx.MockTransport(new_handler),
        ),
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V2,
        installation_id=str(new_install),
        installation_revision=2,
    )

    batch_swapped = SimpleNamespace(
        adapter_version="2.0.0",
        manifest_version="1",
        adapter_installation_id=old_install,
        adapter_revision=1,
    )
    with pytest.raises(MaskFormatError) as exc_swap:
        _verify_import_adapter_identity(batch_swapped, swapped_adapter)
    assert exc_swap.value.reason == "format_adapter_installation_changed"

    batch_legacy = SimpleNamespace(
        adapter_version="2.0.0",
        manifest_version="1",
        adapter_installation_id=None,
        adapter_revision=None,
    )
    with pytest.raises(MaskFormatError) as exc_missing:
        _verify_import_adapter_identity(batch_legacy, swapped_adapter)
    assert exc_missing.value.reason == "format_adapter_installation_missing"

    async def fake_resolve(_db, _fid):
        return swapped_adapter

    monkeypatch.setattr(
        "app.services.mask_formats.dynamic_registry.resolve_format_adapter",
        fake_resolve,
    )

    with pytest.raises(ContentError) as exp_swap:
        await resolve_frozen_remote_adapter(
            None,
            {
                "format_id": "swap-fmt",
                "adapter_version": "2.0.0",
                "manifest_version": "1",
                "installation_id": str(old_install),
                "revision": 1,
            },
        )
    assert exp_swap.value.code == "image_export_format_adapter_changed"

    with pytest.raises(ContentError) as exp_missing:
        await resolve_frozen_remote_adapter(
            None,
            {
                "format_id": "swap-fmt",
                "adapter_version": "2.0.0",
                "manifest_version": "1",
            },
        )
    assert exp_missing.value.code == "image_export_format_adapter_installation_missing"
    assert new_endpoint_calls == 0
