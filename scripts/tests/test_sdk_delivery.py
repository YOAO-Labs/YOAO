from copy import deepcopy
from types import SimpleNamespace

import pytest

import sdk_delivery as release
import sdk_gate as gate
import sdk_gate_state as store
import sdk_integration
from test_sdk_integration import Repositories, block
from test_sdk_pr import baseline_files


@pytest.fixture
def flow(monkeypatch):
    data = Repositories()
    data.root["body"] = block(**{"Plugin-SDK": 20, "YOAO-Plugins": 30, "YOAO-Docs": 40})
    for repo in gate.BRANCHES:
        data.merge(repo)
    monkeypatch.setattr(sdk_integration, "github", data.api)
    inputs = sdk_integration.resolve(10, data.bases["YOAO"])["inputs"]
    versions = inputs["versions"]
    hashes = dict.fromkeys(versions, "a" * 64)
    updates = {
        repo: {
            "base_sha": data.bases[repo],
            "versions": versions,
            "files": dict.fromkeys(files, "a" * 64),
            "pr": None,
            "head_sha": None,
            "url": None,
            "status": "already_current",
        }
        for repo, files in baseline_files().items()
    }
    state = {
        **gate.registration(None, inputs, {}),
        "run": 80,
        "attempt": 1,
        "delivery": {
            "run": 90,
            "attempt": 2,
            "hashes": hashes,
            "versions": versions,
            "updates": updates,
        },
    }
    revisions = {
        repo: {
            **inputs["repositories"][repo],
            "pr": None,
            "merge_sha": None,
            "head_sha": data.bases[repo],
        }
        for repo in updates
    }
    ctx = SimpleNamespace(
        state=state,
        inputs=inputs,
        locks=revisions,
        hashes=hashes,
        events=[],
        native=[],
        waits=(),
        changed=False,
        run={"run_attempt": 1, "status": "completed", "conclusion": "success"},
    )

    def save(comment, value):
        ctx.state = value
        ctx.events.append("save")
        return comment

    def dispatch(request):
        ctx.request = request
        ctx.events.append("regression")
        return 92

    def snapshot(*args):
        value = deepcopy(ctx.inputs)
        if ctx.changed:
            value["repositories"]["YOAO-Docs"]["base_sha"] = "e" * 40
        return value, {}

    monkeypatch.setattr(gate, "live", snapshot)
    monkeypatch.setattr(store, "records", lambda root: {root: (55, ctx.state)})
    monkeypatch.setattr(store, "save", save)
    monkeypatch.setattr(
        store,
        "cancel",
        lambda run, workflow: ctx.events.append(("cancel", run, workflow)),
    )
    monkeypatch.setattr(store, "dispatch_regression", dispatch)
    monkeypatch.setattr(store, "history", lambda inputs: {})
    monkeypatch.setattr(
        store,
        "check",
        lambda repo, sha, key, status, message: ctx.events.append((repo, sha, status)),
    )
    monkeypatch.setattr(
        store,
        "run_info",
        lambda run, workflow=store.WORKFLOW: (
            ctx.run.copy()
            if workflow == store.REGRESSION
            else {"run_attempt": 1, "status": "completed", "conclusion": "success"}
        ),
    )
    monkeypatch.setattr(
        release.sdk_lock_proof, "verify", lambda *a, **kw: deepcopy(ctx.locks)
    )
    monkeypatch.setattr(
        release.sdk_native, "verify_updates", lambda locks: {"YOAO": ctx.native}
    )
    monkeypatch.setattr(
        release.sdk_native, "verify_merged_reviews", lambda revisions: None
    )
    monkeypatch.setattr(
        release.sdk_native, "verify_defaults", lambda inputs: ctx.events.append("push")
    )
    monkeypatch.setattr(
        release,
        "inspect_regression",
        lambda req, run, attempt: {
            "hashes": ctx.hashes,
            "run_id": run,
            "attempt": attempt,
        },
    )
    monkeypatch.setattr(
        gate,
        "evaluate",
        lambda *a: {
            "verdicts": {
                repo: store.Verdict((), ctx.waits)
                for repo, _ in gate.members(ctx.inputs)
            },
            "native": {repo: [] for repo in gate.BRANCHES},
        },
    )
    ctx.sync = lambda: gate.reconcile(10, (55, ctx.state), set())
    return ctx


def test_no_changes_still_require_the_official_matrix_and_all_default_pushes(
    flow, monkeypatch
):
    flow.sync()
    assert flow.request["checkouts"] == release.baselines(flow.inputs)
    assert "completed" not in flow.state
    flow.sync()
    assert flow.events == ["regression", "save", "push", "save"]
    assert flow.state["completed"]["baselines"] == release.baselines(flow.inputs)
    assert flow.state["regression"]["evidence"]["hashes"] == flow.hashes
    flow.events.clear()
    flow.sync()
    assert not flow.events
    index = {10: (55, flow.state)}
    monkeypatch.setattr(store, "pages", lambda endpoint: [])
    monkeypatch.setattr(gate, "open_records", lambda repo: [(10, block())])
    assert gate.discover(index)[0] == {}
    assert release.latest(index) == {}


@pytest.mark.parametrize("changed", [("YOAO",), ("YOAO", "Plugin-SDK", "YOAO-Plugins")])
def test_lock_prs_are_tested_together_before_a_separate_consumer_and_final_pass(
    flow, changed
):
    source = flow.inputs["repositories"]["YOAO-Plugins"]
    source.update(merge_sha=None, checkout_sha=source["head_sha"])
    for repo in changed:
        flow.locks[repo].update(pr=99, head_sha="e" * 40, checkout_sha="e" * 40)
    flow.sync()
    assert flow.request["checkouts"] == {
        **release.baselines(flow.inputs),
        **dict.fromkeys(changed, "e" * 40),
    }
    flow.events.clear()
    flow.sync()
    for repo in changed:
        assert (repo, "e" * 40, "success") in flow.events
    assert ("YOAO-Plugins", source["head_sha"], "in_progress") in flow.events
    assert "completed" not in flow.state
    for repo in changed:
        flow.locks[repo].update(
            merge_sha="9" * 40, checkout_sha=flow.locks[repo]["base_sha"]
        )
    flow.sync()
    assert flow.request["checkouts"]["YOAO-Plugins"] == source["head_sha"]
    flow.sync()
    assert ("YOAO-Plugins", source["head_sha"], "success") in flow.events
    assert "completed" not in flow.state and "push" not in flow.events


def test_lock_wait_cannot_hide_failed_ci_or_stale_consumer_pins(flow):
    source = flow.inputs["repositories"]["YOAO-Plugins"]
    source.update(merge_sha=None, checkout_sha=source["head_sha"])
    flow.waits = ("Waiting for public locks: yoao-sdk",)
    lock = flow.locks["YOAO"]
    lock.update(pr=99, head_sha="e" * 40, checkout_sha="e" * 40)
    flow.sync()
    flow.native = [release.sdk_native.PendingRun("queued")]
    flow.events.clear()
    flow.sync()
    assert ("YOAO", lock["head_sha"], "in_progress") in flow.events
    assert ("YOAO-Plugins", source["head_sha"], "in_progress") in flow.events
    flow.native = ["Required check failed"]
    flow.sync()
    assert ("YOAO", lock["head_sha"], "failure") in flow.events
    assert ("YOAO-Plugins", source["head_sha"], "failure") in flow.events
    flow.native = []
    flow.events.clear()
    flow.sync()
    assert ("YOAO", lock["head_sha"], "success") in flow.events
    assert ("YOAO-Plugins", source["head_sha"], "in_progress") in flow.events
    lock.update(merge_sha="9" * 40, checkout_sha=lock["base_sha"])
    flow.sync()
    flow.sync()
    assert ("YOAO-Plugins", source["head_sha"], "failure") in flow.events


def test_inflight_regression_cannot_close_after_baseline_drift(flow, monkeypatch):
    flow.sync()

    def moving(inputs):
        flow.changed = True

    monkeypatch.setattr(release.sdk_native, "verify_defaults", moving)
    with pytest.raises(ValueError, match="moved"):
        flow.sync()
    assert "completed" not in flow.state


def test_lost_or_modified_dependency_receipt_is_never_a_no_change_result(
    flow, monkeypatch
):
    flow.sync()

    def closed(*args, **kwargs):
        raise ValueError("lock PR closed")

    monkeypatch.setattr(release.sdk_lock_proof, "verify", closed)
    with pytest.raises(ValueError, match="lock PR closed"):
        flow.sync()
    assert "completed" not in flow.state
    assert flow.state["delivery"]["run"] == 90


def test_failing_official_regression_requires_successful_retry_of_the_registered_run(
    flow,
):
    flow.run["conclusion"] = "failure"
    flow.sync()
    flow.sync()
    assert flow.events.count("regression") == 1 and "completed" not in flow.state
    flow.run.update(run_attempt=2, status="in_progress", conclusion=None)
    flow.sync()
    assert "completed" not in flow.state
    flow.run.update(status="completed", conclusion="success")
    flow.sync()
    assert flow.state["completed"] and flow.state["regression"]["attempt"] == 2
    assert flow.events.count("regression") == 1


def test_different_public_bytes_and_failed_native_checks_never_retire_a_group(flow):
    flow.sync()
    expected = flow.hashes
    flow.hashes = {**expected, "yoao-sdk": "f" * 64}
    with pytest.raises(ValueError, match="hashes changed"):
        flow.sync()
    flow.hashes = expected
    flow.native = ["required CI failure"]
    with pytest.raises(ValueError, match="required CI failure"):
        flow.sync()
    assert "completed" not in flow.state


def test_expired_public_proof_renews_only_regression(flow, monkeypatch):
    flow.sync()

    def expired(*args):
        raise gate.MissingEvidence("expired")

    monkeypatch.setattr(release, "inspect_regression", expired)
    flow.sync()
    assert flow.events.count("regression") == 2
    assert ("cancel", 92, store.REGRESSION) in flow.events
    assert flow.state["run"] == 80 and flow.state["delivery"]["run"] == 90


def test_late_refresh_cannot_bind_the_wrong_generation_or_base(flow, monkeypatch):
    state = flow.state
    repo = {"id": 10, "full_name": store.ROOT}
    run = {
        "id": 91,
        "run_attempt": 1,
        "display_title": "SDK refresh for 10",
        "head_sha": flow.inputs["coordinator_sha"],
        "head_branch": "dev",
        "repository": repo,
        "head_repository": repo,
        "status": "completed",
        "conclusion": "success",
        "event": "workflow_dispatch",
        "path": release.ROLLOUT,
    }
    handoff = {
        **{key: state[key] for key in ("run", "attempt", "inputs")},
        "root": 10,
        "generation": 0,
        "baselines": release.baselines(flow.inputs),
        "versions": flow.inputs["versions"],
        "candidate": {"id": 3, "digest": "sha256:" + "b" * 64},
    }
    handoff["mode"] = "refresh"
    receipt = {
        "handoff": handoff,
        "hashes": flow.hashes,
        "updates": deepcopy(state["delivery"]["updates"]),
    }
    monkeypatch.setattr(release, "_verify_actions", lambda *a, **kw: None)
    monkeypatch.setattr(
        release,
        "_artifacts",
        lambda *a, **kw: {"sdk-delivery-1": {"digest": "sha256:" + "1" * 64}},
    )
    monkeypatch.setattr(release, "_read", lambda *a: receipt)
    monkeypatch.setattr(
        release,
        "github",
        lambda path: (
            {"workflow_runs": [dict(run, display_title="SDK preview for 10"), run]}
            if "workflows" in path
            else run
        ),
    )
    assert release.latest({10: (55, state)}) == {10: run}
    assert release.receive(state, run) is None
    handoff["generation"] = state["generation"]
    proof = release.receive(state, run)
    assert proof["run"] == 91 and proof["hashes"] == flow.hashes
    assert release.latest({10: (55, {**state, "delivery": proof})}) == {}
    previous = state["delivery"]["updates"]["YOAO"]
    previous.update(
        pr=99,
        head_sha="8" * 40,
        status="proposed",
        url="https://github.com/YOAO-Labs/YOAO/pull/99",
    )
    with pytest.raises(ValueError, match="unmerged"):
        release.receive(state, run)
    flow.locks["YOAO"].update(pr=99, merge_sha="7" * 40)
    assert release.receive(state, run)["updates"]["YOAO"]["pr"] == 99
    receipt["updates"]["YOAO"]["base_sha"] = "9" * 40
    with pytest.raises(ValueError, match="baseline"):
        release.receive(state, run)


def test_rollout_refresh_retires_only_the_replaced_lock_head(flow, monkeypatch):
    prior = flow.state["delivery"]
    prior["updates"]["Plugin-SDK"].update(
        pr=99,
        head_sha="8" * 40,
        status="proposed",
        url="https://github.com/YOAO-Labs/Plugin-SDK/pull/99",
    )
    proof = deepcopy(prior)
    proof["run"] = 91
    proof["updates"]["Plugin-SDK"]["head_sha"] = "9" * 40
    monkeypatch.setattr(release, "receive", lambda old, run: proof)
    gate.accept_rollout((55, flow.state), {"id": 91})
    assert ("Plugin-SDK", "8" * 40, "cancelled") in flow.events
    assert ("Plugin-SDK", "9" * 40, "in_progress") in flow.events
    lock = flow.locks["Plugin-SDK"]
    lock.update(pr=99, head_sha="9" * 40, checkout_sha="9" * 40)
    flow.events.clear()
    gate.reconcile(10, (55, flow.state), {("Plugin-SDK", "9" * 40)})
    assert ("Plugin-SDK", "9" * 40, "cancelled") not in flow.events
    assert ("Plugin-SDK", "9" * 40, "in_progress") in flow.events
    lock.update(merge_sha="7" * 40, checkout_sha=lock["base_sha"])
    flow.events.clear()
    flow.sync()
    assert ("Plugin-SDK", "9" * 40, "cancelled") in flow.events
    assert ("Plugin-SDK", "9" * 40, "in_progress") not in flow.events


def test_new_generation_keeps_delivery_but_not_previous_public_proof(flow):
    flow.sync()
    updated = deepcopy(flow.inputs)
    updated["repositories"]["YOAO"]["base_sha"] = "e" * 40
    new = gate.registration(flow.state, updated, {})
    assert new["delivery"] == flow.state["delivery"] and "regression" not in new
    assert new["run"] is None and new["generation"] == 2


@pytest.mark.parametrize(
    "trees,valid",
    [
        (
            {
                "YOAO": {"python-sdk": "a" * 40},
                "Plugin-SDK": {"python": "b" * 40, "js": "c" * 40},
            },
            True,
        ),
        (
            {
                "yoao-sdk": {
                    "repo": "YOAO-Labs/YOAO",
                    "path": "packages/python-sdk",
                    "sha": "a" * 40,
                },
                "yoao-plugin-sdk": {
                    "repo": "YOAO-Labs/Plugin-SDK",
                    "path": "packages/python",
                    "sha": "b" * 40,
                },
                "@yoao/plugin-sdk": {
                    "repo": "YOAO-Labs/Plugin-SDK",
                    "path": "packages/js",
                    "sha": "c" * 40,
                },
            },
            True,
        ),
        (
            {
                "yoao-sdk": {
                    "repo": "YOAO-Labs/YOAO",
                    "path": "packages/python-sdk",
                    "sha": "a" * 40,
                },
                "yoao-plugin-sdk": {
                    "repo": "YOAO-Labs/YOAO",
                    "path": "packages/plugin-sdk-python",
                    "sha": "b" * 40,
                },
                "@yoao/plugin-sdk": {
                    "repo": "YOAO-Labs/YOAO",
                    "path": "packages/plugin-sdk-js",
                    "sha": "c" * 40,
                },
            },
            True,
        ),
        (
            {"YOAO": {"plugin-sdk-python": "b" * 40, "plugin-sdk-js": "c" * 40}},
            False,
        ),
        (
            {
                "yoao-sdk": {
                    "repo": "YOAO-Labs/YOAO",
                    "path": "packages/python-sdk",
                    "sha": "a" * 40,
                },
                "yoao-plugin-sdk": {
                    "repo": "YOAO-Labs/YOAO",
                    "path": "packages/plugin-sdk-python",
                    "sha": "b" * 40,
                },
            },
            False,
        ),
    ],
)
def test_receive_validates_artifact_and_legacy_package_trees(
    flow, monkeypatch, trees, valid
):
    state = flow.state
    repo = {"id": 10, "full_name": store.ROOT}
    run = {
        "id": 91,
        "run_attempt": 1,
        "display_title": "SDK refresh for 10",
        "head_sha": flow.inputs["coordinator_sha"],
        "head_branch": "dev",
        "repository": repo,
        "head_repository": repo,
        "status": "completed",
        "conclusion": "success",
        "event": "workflow_dispatch",
        "path": release.ROLLOUT,
    }
    handoff = {
        **{key: state[key] for key in ("run", "attempt", "inputs", "generation")},
        "root": 10,
        "mode": "refresh",
        "baselines": release.baselines(flow.inputs),
        "versions": flow.inputs["versions"],
        "package_trees": trees,
        "candidate": {"id": 3, "digest": "sha256:" + "b" * 64},
    }
    receipt = {
        "handoff": handoff,
        "hashes": flow.hashes,
        "updates": deepcopy(state["delivery"]["updates"]),
    }
    monkeypatch.setattr(release, "_verify_actions", lambda *a, **kw: None)
    monkeypatch.setattr(
        release,
        "_artifacts",
        lambda *a, **kw: {"sdk-delivery-1": {"digest": "sha256:" + "1" * 64}},
    )
    monkeypatch.setattr(release, "_read", lambda *a: receipt)
    monkeypatch.setattr(release, "github", lambda path: run)
    if valid:
        assert release.receive(state, run)["run"] == 91
    else:
        with pytest.raises(ValueError, match="package trees"):
            release.receive(state, run)
