"""Regression tests for ISM-10 API: chunk RETURNING received_bytes, relay_epoch retransmit, and CHECKs."""

from __future__ import annotations

from datetime import timedelta
import hashlib
import uuid

import pytest
from sqlalchemy.exc import IntegrityError

from app.db.models.dataset_asset import StorageLocation
from app.db.models.site_agent_command import SiteAgentCommand
from app.services import agent_transport as transport
from app.services import site_agents as svc

pytestmark = pytest.mark.asyncio


async def _provision_agent_and_location(db, httpx_client, super_admin):
    from app.db.models.site_agent import AgentRegistration
    from tests.test_site_agents import provision

    _, _, creds = await provision(httpx_client, super_admin)
    agent_row = await db.get(AgentRegistration, uuid.UUID(creds["agent_id"]))
    agent_row.roots = [{"root_handle": "images", "root_revision": 1}]
    agent_row.reported_limits = {
        "max_concurrency": 1,
        "bandwidth_bytes_per_second": 8 * 1024 * 1024,
        "max_bytes": transport.MAX_BYTES,
    }
    await db.flush()
    agent, credential = await svc.authenticate(db, creds["token"])
    location = StorageLocation(
        id=uuid.uuid4(),
        name=f"ism10-loc-{uuid.uuid4().hex[:8]}",
        kind="agent",
        config={
            "agent_id": str(agent.id),
            "root_handle": "images",
            "root_revision": 1,
            "relative_path": "",
        },
        config_revision=1,
        enabled=True,
    )
    db.add(location)
    await db.flush()
    return agent, credential, location


async def test_receive_chunk_returns_db_returning_offset_and_read_stage_requeues_on_redis_loss(
    db_session, httpx_client, super_admin, monkeypatch
):
    store: dict[str, dict[str, bytes]] = {}

    class FakeRedis:
        async def hget(self, key, field):
            return store.get(key, {}).get(str(field))

        async def hset(self, key, field, value):
            store.setdefault(key, {})[str(field)] = bytes(value)
            return 1

        async def expire(self, key, ttl):
            return True

        async def expireat(self, key, ts):
            return True

        async def hgetall(self, key):
            return dict(store.get(key, {}))

        async def delete(self, *keys):
            for k in keys:
                store.pop(k, None)
            return len(keys)

        async def aclose(self):
            return None

    monkeypatch.setattr(transport, "redis_client", lambda: FakeRedis())

    agent, credential, location = await _provision_agent_and_location(
        db_session, httpx_client, super_admin
    )
    now = await svc.now(db_session)
    content = b"hello-ism10-relay-payload"
    digest = hashlib.sha256(content).hexdigest()
    part1, part2 = content[:10], content[10:]

    cmd = SiteAgentCommand(
        id=uuid.uuid4(),
        agent_id=agent.id,
        credential_revision=credential.revision,
        location_id=location.id,
        payload={
            "operation": "read",
            "max_bytes": 1024,
            "root_handle": "images",
            "root_revision": 1,
            "relative_path": "a.bin",
            "fence": {
                "location_id": str(location.id),
                "location_revision": 1,
                "maintenance_revision": 1,
            },
        },
        command_digest="c" * 64,
        state="leased",
        priority=0,
        lease_session_id=uuid.uuid4(),
        expires_at=now + timedelta(minutes=5),
    )
    db_session.add(cmd)
    await db_session.flush()

    res1 = await transport.receive_chunk(
        db_session,
        cmd.id,
        agent,
        credential,
        cmd.command_digest,
        0,
        hashlib.sha256(part1).hexdigest(),
        part1,
    )
    assert res1["offset"] == len(part1)
    assert cmd.received_bytes == len(part1)

    res2 = await transport.receive_chunk(
        db_session,
        cmd.id,
        agent,
        credential,
        cmd.command_digest,
        len(part1),
        hashlib.sha256(part2).hexdigest(),
        part2,
    )
    assert res2["offset"] == len(content)
    assert cmd.received_bytes == len(content)

    cmd.state = "received"
    cmd.result = {
        "command_id": str(cmd.id),
        "command_digest": cmd.command_digest,
        "status": "completed",
        "closed": True,
        "result": {"size_bytes": len(content), "sha256": digest, "observation": {}},
    }
    cmd.result_digest = "d" * 64
    cmd.closed = True
    await db_session.flush()

    store.clear()
    requeued_states = []

    async def fake_wait(db, command_id):
        reloaded = await db.get(SiteAgentCommand, command_id)
        await db.refresh(reloaded)
        requeued_states.append(
            (reloaded.state, reloaded.relay_epoch, reloaded.received_bytes)
        )
        res_retry = await transport.receive_chunk(
            db,
            reloaded.id,
            agent,
            credential,
            reloaded.command_digest,
            0,
            digest,
            content,
        )
        assert res_retry["offset"] == len(content)
        assert transport.relay_key(reloaded.id, 1) in store
        await db.refresh(reloaded)
        reloaded.state = "received"
        reloaded.result = {
            "command_id": str(reloaded.id),
            "command_digest": reloaded.command_digest,
            "status": "completed",
            "closed": True,
            "result": {"size_bytes": len(content), "sha256": digest, "observation": {}},
        }
        reloaded.result_digest = "d" * 64
        reloaded.closed = True
        await db.flush()
        return reloaded

    monkeypatch.setattr(transport, "wait", fake_wait)
    staged = await transport.read_stage(cmd, db=db_session)
    try:
        assert requeued_states == [("leased", 1, 0)]
        assert staged.file.read() == content
        assert staged.sha256 == digest
        assert staged.size == len(content)
    finally:
        staged.close()


async def test_site_agent_command_check_constraints(
    db_session, httpx_client, super_admin
):
    agent, credential, location = await _provision_agent_and_location(
        db_session, httpx_client, super_admin
    )
    now = await svc.now(db_session)

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                SiteAgentCommand(
                    id=uuid.uuid4(),
                    agent_id=agent.id,
                    credential_revision=credential.revision,
                    location_id=location.id,
                    payload={},
                    command_digest="e" * 64,
                    state="queued",
                    priority=0,
                    relay_epoch=-1,
                    expires_at=now + timedelta(minutes=5),
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                SiteAgentCommand(
                    id=uuid.uuid4(),
                    agent_id=agent.id,
                    credential_revision=credential.revision,
                    location_id=location.id,
                    payload={},
                    command_digest="f" * 64,
                    state="leased",
                    priority=0,
                    lease_session_id=None,
                    expires_at=now + timedelta(minutes=5),
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                SiteAgentCommand(
                    id=uuid.uuid4(),
                    agent_id=agent.id,
                    credential_revision=credential.revision,
                    location_id=location.id,
                    payload={},
                    command_digest="1" * 64,
                    state="applied",
                    priority=0,
                    lease_session_id=uuid.uuid4(),
                    result={"ok": True},
                    result_digest="2" * 64,
                    closed=True,
                    error_code="should_not_exist",
                    expires_at=now + timedelta(minutes=5),
                )
            )
            await db_session.flush()
