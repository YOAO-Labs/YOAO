from __future__ import annotations

from uuid import UUID, uuid4

import pytest

from app.services.plugin_removal_orchestrator import (
    QuiesceStepResult,
    RemovalCallbacks,
    RemovalIntentConflictError,
    RemovalOperationStore,
    RemovalSnapshot,
    RunnerStopResult,
    execute_safe_plugin_removal,
)


def _make_state(
    *,
    status: str = "active",
    revision: int = 3,
    execution_mode: str = "direct",
    active_releases: int = 0,
    frozen_executions: int = 0,
    tracker_scopes_retired: bool = True,
    terminal_drain_supported: bool = True,
    launch_identity: dict | None = None,
    owning_runner_id: str | None = None,
) -> dict:
    return {
        "installation_id": uuid4(),
        "registry_id": uuid4(),
        "status": status,
        "revision": revision,
        "execution_mode": execution_mode,
        "active_releases": active_releases,
        "frozen_executions": frozen_executions,
        "tracker_scopes_retired": tracker_scopes_retired,
        "terminal_drain_supported": terminal_drain_supported,
        "launch_identity": launch_identity,
        "owning_runner_id": owning_runner_id,
        "stop_calls": [],
        "retire_calls": 0,
        "cancel_calls": 0,
        "disable_calls": 0,
        "cleaned": False,
    }


def _callbacks(
    state: dict,
    *,
    quiesce_fn=None,
    stop_fn=None,
    disable_error: Exception | None = None,
) -> RemovalCallbacks:
    async def load_snapshot(_id: UUID) -> RemovalSnapshot:
        return RemovalSnapshot(
            installation_id=state["installation_id"],
            registry_id=state["registry_id"],
            status=state["status"],
            revision=state["revision"],
            execution_mode=state["execution_mode"],
            active_releases=state["active_releases"],
            frozen_executions=state["frozen_executions"],
            tracker_scopes_retired=state["tracker_scopes_retired"],
            terminal_drain_supported=state["terminal_drain_supported"],
            launch_identity=state["launch_identity"],
            owning_runner_id=state["owning_runner_id"],
        )

    async def cancel_prepared(_id: UUID, rev: int) -> int:
        state["cancel_calls"] += 1
        state["status"] = "retired"
        state["revision"] = rev + 1
        return state["revision"]

    async def disable(_id: UUID, rev: int) -> int:
        state["disable_calls"] += 1
        if disable_error is not None:
            raise disable_error
        state["status"] = "disabled"
        state["revision"] = rev + 1
        return state["revision"]

    async def quiesce(_id: UUID, rev: int) -> QuiesceStepResult:
        if quiesce_fn is not None:
            return await quiesce_fn(_id, rev)
        state["revision"] = rev + 1
        return QuiesceStepResult(
            ok=True,
            new_revision=state["revision"],
            safe_to_stop=True,
            matched_launch_identity=state["launch_identity"],
        )

    async def stop_managed(
        runner_id: str, inst_id: UUID, launch: dict
    ) -> RunnerStopResult:
        state["stop_calls"].append((runner_id, inst_id, launch))
        if stop_fn is not None:
            return await stop_fn(runner_id, inst_id, launch)
        return RunnerStopResult(ok=True)

    async def retire(_id: UUID, rev: int) -> int:
        state["retire_calls"] += 1
        state["status"] = "retired"
        state["revision"] = rev + 1
        return state["revision"]

    async def cleanup(_reg: UUID) -> bool:
        state["cleaned"] = True
        return True

    return RemovalCallbacks(
        load_snapshot=load_snapshot,
        cancel_prepared=cancel_prepared,
        disable=disable,
        quiesce=quiesce,
        stop_managed_instance=stop_managed,
        retire=retire,
        cleanup_singleton_pool=cleanup,
    )


async def test_prepared_uses_legal_cancel_path_and_idempotent_replay(tmp_path) -> None:
    store = RemovalOperationStore(tmp_path / "removals")
    state = _make_state(status="prepared", revision=1, execution_mode="direct")
    op_id = uuid4()
    actor = uuid4()

    rec = await execute_safe_plugin_removal(
        operation_id=op_id,
        installation_id=state["installation_id"],
        expected_revision=1,
        actor_id=actor,
        callbacks=_callbacks(state),
        store=store,
    )
    assert rec.status == "completed"
    assert state["cancel_calls"] == 1
    assert state["retire_calls"] == 0
    assert state["cleaned"] is True

    replay = await execute_safe_plugin_removal(
        operation_id=op_id,
        installation_id=state["installation_id"],
        expected_revision=1,
        actor_id=actor,
        callbacks=_callbacks(state),
        store=store,
    )
    assert replay.status == "completed"
    assert state["cancel_calls"] == 1

    with pytest.raises(RemovalIntentConflictError):
        await execute_safe_plugin_removal(
            operation_id=op_id,
            installation_id=state["installation_id"],
            expected_revision=2,
            actor_id=actor,
            callbacks=_callbacks(state),
            store=store,
        )


async def test_blockers_prevent_removal_for_releases_frozen_tracker_and_stale_revision(
    tmp_path,
) -> None:
    store = RemovalOperationStore(tmp_path / "removals")
    actor = uuid4()

    for kwargs, expected_code in (
        ({"active_releases": 2}, "plugin_installation_in_use"),
        ({"frozen_executions": 1}, "plugin_installation_in_use"),
        ({"tracker_scopes_retired": False}, "tracker_scopes_active"),
        ({"revision": 9}, "stale_revision"),
    ):
        state = _make_state(**kwargs)
        rec = await execute_safe_plugin_removal(
            operation_id=uuid4(),
            installation_id=state["installation_id"],
            expected_revision=3,
            actor_id=actor,
            callbacks=_callbacks(state),
            store=store,
        )
        assert rec.status == "blocked"
        assert any(b["code"] == expected_code for b in rec.blockers)
        assert state["disable_calls"] == 0
        assert state["retire_calls"] == 0


async def test_disable_rejection_is_not_assumed_to_succeed(tmp_path) -> None:
    store = RemovalOperationStore(tmp_path / "removals")
    state = _make_state(status="active", revision=3)
    rec = await execute_safe_plugin_removal(
        operation_id=uuid4(),
        installation_id=state["installation_id"],
        expected_revision=3,
        actor_id=uuid4(),
        callbacks=_callbacks(state, disable_error=ValueError("tracker scope active")),
        store=store,
    )
    assert rec.status == "blocked"
    assert rec.blockers[0]["code"] == "disable_rejected"
    assert state["retire_calls"] == 0


async def test_drain_timeout_enters_requires_inspection_and_resumes_without_duplicate_retire(
    tmp_path,
) -> None:
    store = RemovalOperationStore(tmp_path / "removals")
    state = _make_state(
        status="active",
        revision=3,
        execution_mode="direct",
        terminal_drain_supported=True,
    )
    op_id = uuid4()
    actor = uuid4()

    async def timeout_quiesce(_id: UUID, rev: int) -> QuiesceStepResult:
        return QuiesceStepResult(
            ok=False,
            new_revision=rev,
            safe_to_stop=False,
            uncertain=True,
            reason="endpoint offline during terminal drain",
        )

    first = await execute_safe_plugin_removal(
        operation_id=op_id,
        installation_id=state["installation_id"],
        expected_revision=3,
        actor_id=actor,
        callbacks=_callbacks(state, quiesce_fn=timeout_quiesce),
        store=store,
    )
    assert first.status == "requires_inspection"
    assert state["status"] == "disabled"
    assert state["retire_calls"] == 0

    resumed = await execute_safe_plugin_removal(
        operation_id=op_id,
        installation_id=state["installation_id"],
        expected_revision=3,
        actor_id=actor,
        callbacks=_callbacks(state),
        store=store,
    )
    assert resumed.status == "completed"
    assert state["retire_calls"] == 1
    assert state["cleaned"] is True

    duplicate_after_reconnect = await execute_safe_plugin_removal(
        operation_id=op_id,
        installation_id=state["installation_id"],
        expected_revision=3,
        actor_id=actor,
        callbacks=_callbacks(state),
        store=store,
    )
    assert duplicate_after_reconnect.status == "completed"
    assert state["retire_calls"] == 1


async def test_managed_container_stops_only_when_safe_to_stop_and_launch_identity_match(
    tmp_path,
) -> None:
    store = RemovalOperationStore(tmp_path / "removals")
    launch = {"container_id": "ctr-123", "boot_id": "boot-999"}
    actor = uuid4()

    mismatch_state = _make_state(
        status="active",
        revision=3,
        execution_mode="container",
        launch_identity=launch,
        owning_runner_id="runner-node-a",
    )

    async def wrong_launch_quiesce(_id: UUID, rev: int) -> QuiesceStepResult:
        mismatch_state["revision"] = rev + 1
        return QuiesceStepResult(
            ok=True,
            new_revision=mismatch_state["revision"],
            safe_to_stop=True,
            matched_launch_identity={
                "container_id": "ctr-OTHER",
                "boot_id": "boot-999",
            },
        )

    mismatch_rec = await execute_safe_plugin_removal(
        operation_id=uuid4(),
        installation_id=mismatch_state["installation_id"],
        expected_revision=3,
        actor_id=actor,
        callbacks=_callbacks(mismatch_state, quiesce_fn=wrong_launch_quiesce),
        store=store,
    )
    assert mismatch_rec.status == "requires_inspection"
    assert mismatch_rec.blockers[0]["code"] == "launch_identity_mismatch"
    assert len(mismatch_state["stop_calls"]) == 0
    assert mismatch_state["retire_calls"] == 0

    good_state = _make_state(
        status="active",
        revision=3,
        execution_mode="container",
        launch_identity=launch,
        owning_runner_id="runner-node-a",
    )
    op_id = uuid4()
    good_rec = await execute_safe_plugin_removal(
        operation_id=op_id,
        installation_id=good_state["installation_id"],
        expected_revision=3,
        actor_id=actor,
        callbacks=_callbacks(good_state),
        store=store,
    )
    assert good_rec.status == "completed"
    assert len(good_state["stop_calls"]) == 1
    assert good_state["stop_calls"][0][0] == "runner-node-a"
    assert good_state["retire_calls"] == 1

    replay = await execute_safe_plugin_removal(
        operation_id=op_id,
        installation_id=good_state["installation_id"],
        expected_revision=3,
        actor_id=actor,
        callbacks=_callbacks(good_state),
        store=store,
    )
    assert replay.status == "completed"
    assert len(good_state["stop_calls"]) == 1
    assert good_state["retire_calls"] == 1
