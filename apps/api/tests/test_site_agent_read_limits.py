"""Site-agent capability negotiation, extended read limits, and runner acceptance."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import uuid

import pytest
from yoao_site_agent_contract import (
    CAPABILITY_EXTENDED_READS,
    EXTENDED_MAX_CONTENT_BYTES,
    MAX_CONTENT_BYTES,
)

from app.db.models.dataset_asset import StorageLocation
from app.db.models.site_agent import AgentCredential, AgentRegistration, Site
from app.services import agent_transport, content_snapshot as snapshots
from app.services.dataset_source_capabilities import (
    READ_BUDGETS,
)
from app.services.storage_registry_data import get_location


from tests.multimodal_intake_fixtures import _make_mp4_bytes


import json
import os
from pathlib import Path


def _headers(user_fixture) -> dict[str, str]:
    return {"Authorization": f"Bearer {user_fixture[1]}"}


@pytest.mark.asyncio
async def test_agent_capability_negotiation_rejects_legacy_agent_before_enqueue(
    db_session, super_admin
):
    actor = super_admin[0]
    site = Site(
        id=uuid.uuid4(), name=f"site-{uuid.uuid4().hex[:6]}", created_by=actor.id
    )
    legacy_agent = AgentRegistration(
        id=uuid.uuid4(),
        site_id=site.id,
        name="legacy-v1",
        protocol_version=1,
        credential_revision=1,
        last_seen=datetime.now(timezone.utc),
        limits={
            "max_bytes": MAX_CONTENT_BYTES,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 8 * 1024 * 1024,
        },
        reported_limits={
            "max_bytes": MAX_CONTENT_BYTES,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 8 * 1024 * 1024,
        },
        roots=[{"root_handle": "edge", "root_revision": 1}],
        created_by=actor.id,
    )
    modern_agent = AgentRegistration(
        id=uuid.uuid4(),
        site_id=site.id,
        name="modern-ext",
        protocol_version=1,
        credential_revision=1,
        last_seen=datetime.now(timezone.utc),
        limits={
            "max_bytes": EXTENDED_MAX_CONTENT_BYTES,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 32 * 1024 * 1024,
            "capabilities": [CAPABILITY_EXTENDED_READS],
        },
        reported_limits={
            "max_bytes": 512 * 1024 * 1024,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 32 * 1024 * 1024,
            "capabilities": [CAPABILITY_EXTENDED_READS],
        },
        roots=[{"root_handle": "edge", "root_revision": 1}],
        created_by=actor.id,
    )
    db_session.add(site)
    await db_session.flush()
    db_session.add_all([legacy_agent, modern_agent])
    await db_session.flush()
    for ag in (legacy_agent, modern_agent):
        db_session.add(
            AgentCredential(
                agent_id=ag.id,
                revision=1,
                token_digest=uuid.uuid4().hex * 2,
                expires_at=datetime.now(timezone.utc) + timedelta(days=10),
            )
        )
    legacy_loc = StorageLocation(
        id=uuid.uuid4(),
        name="legacy-agent-loc",
        kind="agent",
        config_revision=1,
        enabled=True,
        config={
            "site_id": str(site.id),
            "agent_id": str(legacy_agent.id),
            "root_handle": "edge",
            "root_revision": 1,
            "relative_path": "",
            "scope": "global",
            "use_user_ids": [],
        },
    )
    modern_loc = StorageLocation(
        id=uuid.uuid4(),
        name="modern-agent-loc",
        kind="agent",
        config_revision=1,
        enabled=True,
        config={
            "site_id": str(site.id),
            "agent_id": str(modern_agent.id),
            "root_handle": "edge",
            "root_revision": 1,
            "relative_path": "",
            "scope": "global",
            "use_user_ids": [],
        },
    )
    db_session.add_all([legacy_loc, modern_loc])
    await db_session.flush()

    legacy_facts = await get_location(db_session, legacy_loc.id)
    with pytest.raises(snapshots.ContentError) as exc:
        await agent_transport.enqueue(
            db_session,
            legacy_facts,
            "read",
            {"path": "big.pcd", "expected_size": 100 * 1024 * 1024},
            fence={"purpose": "scan_content", "maintenance_revision": 1},
            operation_id=uuid.uuid4(),
            max_bytes=512 * 1024 * 1024,
            timeout_seconds=90,
            ttl_seconds=180,
        )
    assert exc.value.code == "agent_capability_unsupported"

    modern_facts = await get_location(db_session, modern_loc.id)
    with pytest.raises(snapshots.ContentError) as exc:
        await agent_transport.enqueue(
            db_session,
            modern_facts,
            "read",
            {"path": "huge.mp4", "expected_size": 600 * 1024 * 1024},
            fence={"purpose": "scan_content", "maintenance_revision": 1},
            operation_id=uuid.uuid4(),
            max_bytes=512 * 1024 * 1024,
            timeout_seconds=90,
            ttl_seconds=180,
        )
    assert exc.value.code == "content_too_large"


@pytest.mark.asyncio
async def test_site_agent_extended_reads_runner_and_center_acceptance_e2e(
    db_session, super_admin, tmp_path, monkeypatch
):
    """P1 #3: Extended 5 GiB video budget passes enqueue -> Runner.execute -> receive_chunk -> receive_result."""
    monkeypatch.syspath_prepend(Path(__file__).resolve().parents[2] / "storage-agent")
    from storage_agent.config import Config, Credentials
    from storage_agent.journal import Journal
    from storage_agent.runner import Runner

    actor = super_admin[0]
    data_root = tmp_path / "edge_root"
    data_root.mkdir()
    sample_file = data_root / "clip.mp4"
    sample_bytes = _make_mp4_bytes()
    sample_file.write_bytes(sample_bytes)
    expected_sha = hashlib.sha256(sample_bytes).hexdigest()

    site = Site(
        id=uuid.uuid4(), name=f"site-{uuid.uuid4().hex[:6]}", created_by=actor.id
    )
    agent = AgentRegistration(
        id=uuid.uuid4(),
        site_id=site.id,
        name="extended-agent",
        protocol_version=1,
        credential_revision=1,
        session_id=uuid.uuid4(),
        last_seen=datetime.now(timezone.utc),
        limits={
            "max_bytes": 5 * 1024**3,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 32 * 1024 * 1024,
        },
        reported_limits={
            "max_bytes": 1024**3,
            "max_concurrency": 1,
            "bandwidth_bytes_per_second": 32 * 1024 * 1024,
            "capabilities": [CAPABILITY_EXTENDED_READS],
        },
        roots=[{"root_handle": "edge", "root_revision": 1}],
        created_by=actor.id,
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"agent-loc-{uuid.uuid4().hex[:6]}",
        kind="agent",
        enabled=True,
        config={
            "site_id": str(site.id),
            "agent_id": str(agent.id),
            "root_handle": "edge",
            "root_revision": 1,
            "relative_path": "",
            "cache_policy": "preview",
            "scope": "global",
        },
        config_revision=1,
    )
    from app.db.models.site_agent import AgentCredential

    db_session.add(site)
    await db_session.flush()
    db_session.add(agent)
    await db_session.flush()
    cred_row = AgentCredential(
        agent_id=agent.id,
        revision=1,
        token_digest=hashlib.sha256(b"tok-ext").hexdigest(),
        expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )
    db_session.add(cred_row)
    await db_session.flush()
    db_session.add(loc)
    await db_session.flush()

    state_dir = tmp_path / "agent_state"
    state_dir.mkdir(mode=0o700)
    cred_file = state_dir / "cred.json"
    expires_at = int(datetime.now(timezone.utc).timestamp()) + 3600
    cred_file.write_text("{}")
    os.chmod(cred_file, 0o600)
    cfg_file = state_dir / "config.json"
    cfg_file.write_text(
        json.dumps(
            {
                "center_url": "https://center.invalid",
                "state_dir": str(state_dir),
                "credential_file": str(cred_file),
                "max_state_bytes": 2 * 1024**3,
                "roots": {
                    "edge": {
                        "path": str(data_root),
                        "revision": 1,
                    }
                },
            }
        )
    )
    os.chmod(cfg_file, 0o600)
    agent_cfg = Config.load(cfg_file)
    assert CAPABILITY_EXTENDED_READS in agent_cfg.public_limits()["capabilities"]
    creds = Credentials(
        agent_id=str(agent.id),
        credential_revision=1,
        token="tok-ext",
        expires_at=expires_at,
    )
    with Journal(state_dir) as journal:
        runner = Runner(agent_cfg, creds, journal)

        monkeypatch.setattr(agent_transport, "validate_current", lambda a, c: None)

        from app.services import storage_access

        video_budget = READ_BUDGETS["video"]
        permit = await storage_access.acquire(
            db_session, loc.id, "scan_content", expected_revision=1
        )
        async with permit:
            cmd_row = await agent_transport.enqueue(
                db_session,
                loc,
                "read",
                {
                    "relative_path": "",
                    "source_path": "",
                    "path": "clip.mp4",
                    "expected_anchor": None,
                    "expected": None,
                    "expected_source_identity": None,
                    "expected_sha256": expected_sha,
                    "expected_size": len(sample_bytes),
                },
                fence={
                    "purpose": "scan_content",
                    "maintenance_revision": 1,
                },
                operation_id=permit.id,
                max_bytes=video_budget.max_bytes,
                timeout_seconds=video_budget.copy_seconds,
                ttl_seconds=video_budget.response_seconds,
            )
        assert cmd_row.payload["max_bytes"] == 1024**3
        assert cmd_row.payload["timeout_seconds"] == 600

        result = runner.execute(cmd_row.payload)
        assert result["status"] == "completed", result
        assert result["result"]["sha256"] == expected_sha
        assert result["result"]["size_bytes"] == len(sample_bytes)

        agent_transport.validate_payload(
            cmd_row.payload, result, allow_extended_limits=True
        )
        with pytest.raises(Exception):
            agent_transport.validate_payload(
                cmd_row.payload, result, allow_extended_limits=False
            )


@pytest.mark.asyncio
@pytest.mark.parametrize("limit_mib", [16, 64])
async def test_live_e2e_agent_default_center_limits_negotiates_extended_reads(
    db_session, super_admin, limit_mib
):
    """Only an omitted center limit can negotiate above the legacy default."""
    admin, _ = super_admin
    site = Site(
        id=uuid.uuid4(),
        name=f"site-def-{uuid.uuid4().hex[:6]}",
        created_by=admin.id,
    )
    db_session.add(site)
    await db_session.flush()

    from app.schemas.site_agent import AgentCreate, AgentPairRequest
    from app.services import site_agents

    async def _register(limits):
        payload = AgentCreate(name=f"agent-{uuid.uuid4().hex[:6]}", limits=limits)
        created = await site_agents.create_agent(db_session, site.id, payload, admin)
        ag_id = created["agent_id"]
        await site_agents.pair(
            db_session,
            AgentPairRequest(
                agent_id=ag_id, pair_code=created["pair_code"], protocol_version=1
            ),
        )
        agent = await db_session.get(AgentRegistration, ag_id)
        agent.session_id = uuid.uuid4()
        agent.last_seen = datetime.now(timezone.utc)
        agent.roots = [{"root_handle": "media", "root_revision": 1}]
        agent.reported_limits = {
            "max_concurrency": 2,
            "bandwidth_bytes_per_second": 8 * 1024 * 1024,
            "max_bytes": 1024**3,
            "capabilities": [CAPABILITY_EXTENDED_READS],
        }
        await db_session.flush()
        return ag_id

    default_agent_id = await _register({})
    tight_agent_id = await _register({"max_bytes": limit_mib * 1024**2})

    def _make_loc(ag_id: uuid.UUID) -> StorageLocation:
        return StorageLocation(
            id=uuid.uuid4(),
            name=f"ag-loc-{ag_id.hex[:6]}",
            kind="agent",
            enabled=True,
            config={
                "site_id": str(site.id),
                "agent_id": str(ag_id),
                "root_handle": "media",
                "root_revision": 1,
                "relative_path": "",
                "cache_policy": "none",
                "scope": "global",
            },
            config_revision=1,
        )

    loc_default = _make_loc(default_agent_id)
    loc_tight = _make_loc(tight_agent_id)
    db_session.add_all([loc_default, loc_tight])
    await db_session.commit()

    from app.services import storage_access

    video_budget = READ_BUDGETS["video"]
    permit_default = await storage_access.acquire(
        db_session, loc_default.id, "scan_content", expected_revision=1
    )
    async with permit_default:
        cmd_row = await agent_transport.enqueue(
            db_session,
            loc_default,
            "read",
            {"path": "clip.mp4", "relative_path": ""},
            fence={"purpose": "scan_content", "maintenance_revision": 1},
            operation_id=permit_default.id,
            max_bytes=video_budget.max_bytes,
            timeout_seconds=video_budget.copy_seconds,
            ttl_seconds=video_budget.response_seconds,
        )
    assert cmd_row.payload["max_bytes"] == 1024**3

    from app.services.content_errors import ContentError

    permit_tight = await storage_access.acquire(
        db_session, loc_tight.id, "scan_content", expected_revision=1
    )
    async with permit_tight:
        with pytest.raises(ContentError) as exc:
            await agent_transport.enqueue(
                db_session,
                loc_tight,
                "read",
                {"path": "clip.mp4", "relative_path": ""},
                fence={"purpose": "scan_content", "maintenance_revision": 1},
                operation_id=permit_tight.id,
                max_bytes=video_budget.max_bytes,
                timeout_seconds=video_budget.copy_seconds,
                ttl_seconds=video_budget.response_seconds,
            )
        assert exc.value.code == "agent_capability_unsupported"
