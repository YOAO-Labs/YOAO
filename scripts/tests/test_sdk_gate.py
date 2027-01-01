from copy import deepcopy
import json
import sys

import pytest

import sdk_gate as gate
import sdk_gate_state as store
from test_sdk_integration import Repositories, block
from test_sdk_native import Evidence, connection


@pytest.fixture
def group(monkeypatch):
    import sdk_integration

    data = Repositories()
    monkeypatch.setattr(sdk_integration, "github", data.api)
    return sdk_integration.resolve(10, "1" * 40)["inputs"]


def locks():
    return {
        "public-python": {"yoao-sdk": "1.1.0", "yoao-plugin-sdk": "1.1.0"},
        "public-javascript": {"@yoao/plugin-sdk": "1.1.0"},
    }


@pytest.fixture
def controller(group, monkeypatch):
    class Controller:
        record = (
            11,
            {**gate.registration(None, deepcopy(group), {}), "run": 100, "attempt": 1},
        )
        events = []
        native = {repo: [] for repo in gate.BRANCHES}
        run = {"status": "completed", "conclusion": "success", "run_attempt": 1}

        def save(self, comment, state):
            self.record = (comment, state)
            return comment

        def dispatch(self, inputs):
            self.events.append(("start", inputs["root"]))
            return 100 + self.record[1]["generation"]

        def sync(self):
            old = self.record[1]["inputs"]
            targets = {(r, sha) for (r, _), sha in gate.members(old).items()}
            gate.reconcile(10, self.record, targets)

    c = Controller()
    monkeypatch.setattr(gate, "live", lambda *a: (deepcopy(group), {}))
    monkeypatch.setattr(store, "save", c.save)
    monkeypatch.setattr(store, "records", lambda root: {root: c.record})
    monkeypatch.setattr(store, "dispatch", c.dispatch)
    monkeypatch.setattr(store, "cancel", lambda run: c.events.append(("stop", run)))
    monkeypatch.setattr(
        store,
        "check",
        lambda repo, sha, key, status, text: c.events.append((status, repo, sha)),
    )
    monkeypatch.setattr(
        store, "run_info", lambda run, workflow=store.WORKFLOW: c.run.copy()
    )
    monkeypatch.setattr(gate, "inspect_run", lambda inputs, run, attempt: locks())
    monkeypatch.setattr(gate, "verify_public_sources", lambda *a: None)
    monkeypatch.setattr(gate, "assess", lambda inputs: c.native)
    return c


def test_single_push_revokes_siblings_before_dispatch_and_aba_cannot_reuse_a(
    group, controller
):
    rev = group["repositories"]["YOAO-Plugins"]
    rev.update(head_sha="e" * 40, checkout_sha="e" * 40)
    controller.sync()
    assert set(controller.events[:-2]) == {
        ("cancelled", "YOAO-Plugins", "c" * 40),
        ("in_progress", "YOAO-Plugins", "e" * 40),
        ("in_progress", "YOAO", "a" * 40),
        ("in_progress", "YOAO-Docs", "d" * 40),
    }
    assert controller.events[-2:] == [("stop", 100), ("start", 10)]
    controller.events.clear()
    rev.update(head_sha="c" * 40, checkout_sha="c" * 40)
    controller.sync()
    assert ("cancelled", "YOAO-Plugins", "e" * 40) in controller.events[:-2]
    assert ("in_progress", "YOAO-Plugins", "c" * 40) in controller.events[:-2]
    assert ("in_progress", "YOAO-Plugins", "e" * 40) not in controller.events
    assert controller.events[-2:] == [("stop", 102), ("start", 10)]
    assert controller.record[1]["run"] == 103
    assert controller.record[1]["generation"] == 3
    controller.events.clear()
    controller.sync()
    assert [e[0] for e in controller.events] == ["success"] * 3


def test_merged_source_and_intermediate_head_do_not_wait_for_new_run(group, controller):
    group["repositories"]["YOAO"]["merge_sha"] = "9" * 40
    group["repositories"]["YOAO-Plugins"].update(
        head_sha="e" * 40, checkout_sha="e" * 40
    )
    gate.reconcile(
        10,
        controller.record,
        {("YOAO", "a" * 40), ("YOAO-Plugins", "c" * 40), ("YOAO-Plugins", "f" * 40)},
    )
    assert {event[1:] for event in controller.events if event[0] == "in_progress"} == {
        ("YOAO-Plugins", "e" * 40),
        ("YOAO-Docs", "d" * 40),
    }
    assert ("cancelled", "YOAO", "a" * 40) in controller.events
    assert ("cancelled", "YOAO-Plugins", "f" * 40) in controller.events


def test_cancellation_failure_blocks_dispatch_and_retries_from_previous_registration(
    controller, group, monkeypatch
):
    group["repositories"]["YOAO-Plugins"].update(
        head_sha="e" * 40, checkout_sha="e" * 40
    )
    check = store.check

    def denied(repo, sha, key, status, message):
        if status == "cancelled":
            raise RuntimeError("cannot update check")
        check(repo, sha, key, status, message)

    monkeypatch.setattr(store, "check", denied)
    with pytest.raises(RuntimeError, match="cannot update check"):
        controller.sync()
    assert not any(event[0] == "start" for event in controller.events)
    assert ("failure", "YOAO-Plugins", "e" * 40) in controller.events
    previous = controller.record[1]["inputs"]["repositories"]["YOAO-Plugins"]
    assert previous["head_sha"] == "c" * 40
    monkeypatch.setattr(store, "check", check)
    controller.events.clear()
    controller.sync()
    assert ("cancelled", "YOAO-Plugins", "c" * 40) in controller.events
    assert controller.events[-1] == ("start", 10)


def test_missed_force_push_and_base_movement_revoke_a_matching_digest(group):
    old = gate.registration(None, deepcopy(group), {})
    assert (
        gate.registration(old, group, {"YOAO-Plugins": ["forced-back"]})["generation"]
        == 2
    )
    group["repositories"]["YOAO-Docs"]["base_sha"] = "9" * 40
    assert gate.registration(old, group, {})["generation"] == 2


def test_native_ci_wait_is_pending_only_for_the_current_healthy_pr(
    controller, monkeypatch
):
    evidence = Evidence(monkeypatch)
    evidence.open("YOAO")
    evidence.workflow("YOAO", "ci.yml", ["Plan", "Verdict"])
    evidence.plan()

    def expect(status):
        controller.events.clear()
        controller.native = evidence.assess()
        controller.sync()
        assert [event[0] for event in controller.events] == [status] * 3

    for status in ("requested", "queued", "pending", "waiting", "in_progress"):
        evidence.run.update(status=status, conclusion=None)
        expect("in_progress")
    evidence.pr["reviewThreads"] = connection({"isResolved": False})
    expect("failure")
    evidence.pr["reviewThreads"] = connection()
    base = evidence.run["pull_requests"][0]["base"]
    previous = base["sha"]
    base["sha"] = "e" * 40
    expect("failure")
    base["sha"] = previous
    for result in ("cancelled", "failure", "timed_out"):
        evidence.run.update(status="completed", conclusion=result)
        expect("failure")
    evidence.run.update(status="completed", conclusion="success")
    expect("success")


def test_review_revocation_and_recovery_reuse_exact_artifacts(controller):
    controller.native["YOAO-Plugins"] = ["Approval dismissed"]
    controller.sync()
    assert [e[0] for e in controller.events] == ["failure"] * 3
    controller.events.clear()
    controller.native["YOAO-Plugins"] = []
    controller.sync()
    assert [e[0] for e in controller.events] == ["success"] * 3
    assert controller.record[1]["run"] == 100


@pytest.mark.parametrize("change", ["attempt", "state", "head"])
def test_late_receipt_cannot_approve_a_new_attempt_or_generation(
    controller, group, monkeypatch, change
):
    def changed(inputs):
        if change == "attempt":
            controller.run["run_attempt"] = 2
        elif change == "state":
            controller.record = (
                11,
                {**controller.record[1], "run": 105, "generation": 2},
            )
        else:
            group["repositories"]["YOAO-Docs"]["head_sha"] = "f" * 40
        return controller.native

    monkeypatch.setattr(gate, "assess", changed)
    with pytest.raises(ValueError, match="changed|Superseded"):
        controller.sync()
    assert not any(row[0] == "success" for row in controller.events)
    if change == "state":
        assert not controller.events


def test_expiration_refreshes_the_registered_members_not_a_new_group(
    controller, monkeypatch
):
    def expired(*args):
        raise gate.MissingEvidence("expired")

    before = controller.record[1]["inputs"]
    monkeypatch.setattr(gate, "inspect_run", expired)
    controller.sync()
    assert controller.record[1]["run"] == 102
    assert controller.record[1]["inputs"] == before
    assert controller.events[-1] == ("start", 10)


def test_closed_or_removed_registration_does_not_become_unrelated(
    controller, monkeypatch
):
    def closed(*args):
        raise ValueError("closed")

    monkeypatch.setattr(gate, "live", closed)
    with pytest.raises(ValueError, match="closed"):
        controller.sync()
    assert controller.record[1]["invalid"]
    assert [e[0] for e in controller.events] == ["failure"] * 3 + ["stop"]
    monkeypatch.setattr(gate, "open_records", lambda repo: [(10, None)])
    monkeypatch.setattr(
        store,
        "pages",
        lambda url: [pull(30, "YOAO-Plugins", "f")] if "/YOAO-Plugins/" in url else [],
    )
    groups, conflicts, ordinary, orphan = gate.discover({10: controller.record})
    assert ("YOAO-Plugins", "f" * 40) in groups[10]
    assert not conflicts and not ordinary and not orphan


def pull(number, repo, sha, body=None):
    return {
        "number": number,
        "body": body,
        "base": {"ref": gate.BRANCHES[repo]},
        "head": {"sha": sha * 40, "repo": {"full_name": f"YOAO-Labs/{repo}"}},
    }


def test_registration_needs_a_trusted_author_and_revokes_initial_heads(
    controller, monkeypatch
):
    monkeypatch.setattr(gate, "github", lambda path: {"author_association": "NONE"})
    with pytest.raises(ValueError, match="maintainer"):
        gate.reconcile(10, None, {("YOAO", "a" * 40)})
    assert controller.events == [("failure", "YOAO", "a" * 40)]
    controller.events.clear()
    monkeypatch.setattr(gate, "github", lambda path: {"author_association": "MEMBER"})
    monkeypatch.setattr(store, "pr_index_issue", lambda: 41)
    gate.reconcile(10, None, set())
    assert controller.record[1]["generation"] == 1
    assert [event[0] for event in controller.events] == ["in_progress"] * 3 + ["start"]


def test_lock_marker_is_not_a_second_group_or_an_ordinary_pr(monkeypatch):
    monkeypatch.setattr(gate, "open_records", lambda repo: [])
    rows = [pull(88, "YOAO-Plugins", "a", "<!-- sdk-rollout-root:10 -->")]
    monkeypatch.setattr(
        store, "pages", lambda endpoint: rows if "YOAO-Plugins" in endpoint else []
    )
    assert gate.discover({}) == ({}, set(), set(), {("YOAO-Plugins", "a" * 40)})


def test_ordinary_pr_never_triggers_candidates_and_malformed_or_fork_is_not_success(
    monkeypatch,
):
    fork = pull(4, "YOAO-Docs", "d")
    fork["head"]["repo"]["full_name"] = "elsewhere/YOAO-Docs"
    rows = [
        pull(1, "YOAO-Docs", "a"),
        pull(2, "YOAO-Docs", "b", "```yaml\nsdk-integration: INVALID\n```"),
        pull(3, "YOAO-Docs", "c", block()),
        fork,
    ]
    monkeypatch.setattr(gate, "open_records", lambda repo: [])
    monkeypatch.setattr(store, "pages", lambda url: rows if "YOAO-Docs" in url else [])
    groups, conflicts, ordinary, orphan = gate.discover({})
    assert not groups and not conflicts
    assert ordinary == {("YOAO-Docs", "a" * 40)}
    assert orphan == {("YOAO-Docs", "b" * 40), ("YOAO-Docs", "c" * 40)}


def test_two_independent_groups_cannot_claim_each_others_heads(monkeypatch):
    monkeypatch.setattr(
        gate, "open_records", lambda repo: [(10, block("one")), (11, block("two"))]
    )
    rows = [
        pull(2, "YOAO-Docs", "b", block("one")),
        pull(3, "YOAO-Docs", "c", block("two")),
    ]
    monkeypatch.setattr(store, "pages", lambda url: rows if "YOAO-Docs" in url else [])
    groups, conflicts, _, _ = gate.discover({})
    assert groups == {10: {("YOAO-Docs", "b" * 40)}, 11: {("YOAO-Docs", "c" * 40)}}
    assert not conflicts
    rows[1]["head"]["sha"] = "b" * 40
    assert gate.discover({})[1] == {10, 11}


def test_sole_provider_lands_first_while_red_consumer_and_old_public_pins_block(group):
    native = {repo: [] for repo in gate.BRANCHES}
    native["YOAO-Plugins"] = ["Required check failed"]
    group["versions"] = {name: "1.2.0" for name in group["versions"]}

    def statuses(pins):
        decisions = gate.verdicts(group, pins, native)
        return {repo: v.status for repo, v in decisions.items()}

    assert set(statuses(locks()).values()) == {"failure"}
    native["YOAO-Plugins"] = []
    assert statuses(locks()) == {
        "YOAO": "success",
        "YOAO-Plugins": "in_progress",
        "YOAO-Docs": "in_progress",
    }
    group["repositories"]["YOAO"]["merge_sha"] = "8" * 40
    assert statuses(locks()) == {
        "YOAO-Plugins": "in_progress",
        "YOAO-Docs": "in_progress",
    }
    fresh = {suite: dict.fromkeys(row, "1.2.0") for suite, row in locks().items()}
    assert set(statuses(fresh).values()) == {"success"}
    fresh["trainer-libreyolo-python312"] = {"yoao-plugin-sdk": "1.1.0"}
    assert statuses(fresh)["YOAO-Plugins"] == "in_progress"


def test_publication_wait_keeps_the_check_open_until_locks_catch_up(
    controller, monkeypatch
):
    pins = locks()
    pins["public-python"]["yoao-sdk"] = "1.0.0"
    monkeypatch.setattr(gate, "inspect_run", lambda *a: pins)
    controller.sync()
    assert ("success", "YOAO", "a" * 40) in controller.events
    assert ("in_progress", "YOAO-Plugins", "c" * 40) in controller.events
    assert ("in_progress", "YOAO-Docs", "d" * 40) in controller.events
    controller.events.clear()
    controller.native["YOAO"] = ["Approval dismissed"]
    controller.sync()
    assert [status for status, *_ in controller.events] == ["failure"] * 3
    controller.events.clear()
    controller.native["YOAO"] = []
    pins["public-python"]["yoao-sdk"] = "1.1.0"
    controller.sync()
    assert [status for status, *_ in controller.events] == ["success"] * 3


def test_read_only_gate_still_blocks_while_waiting_for_public_locks(
    controller, monkeypatch, capsys
):
    pins = locks()
    pins["public-python"]["yoao-sdk"] = "1.0.0"
    monkeypatch.setattr(gate, "inspect_run", lambda *a: pins)
    monkeypatch.setattr(sys, "argv", ["sdk_gate.py", "--root", "10", "--run", "100"])
    assert gate.main() == 1
    report = json.loads(capsys.readouterr().out)
    assert not report["blockers"]["YOAO"]
    assert report["blockers"]["YOAO-Docs"] == ["Waiting for public locks: yoao-sdk"]
    assert not controller.events


@pytest.mark.parametrize(
    "changed_pkg", ["python-sdk", "plugin-sdk-python", "plugin-sdk-js"]
)
def test_same_version_cannot_hide_different_contract_sources(
    group, monkeypatch, changed_pkg
):
    def trees(endpoint):
        dirs = {
            "python-sdk": ("src", "contracts"),
            "plugin-sdk-python": ("src",),
            "plugin-sdk-js": ("src", "examples"),
        }
        pkg = endpoint.split("packages/", 1)[1].split("?", 1)[0]
        sha = (
            ("b" if "refs/tags" in endpoint else "c") * 40
            if pkg == changed_pkg
            else "a" * 40
        )
        return [{"name": key, "type": "dir", "sha": sha} for key in dirs[pkg]]

    monkeypatch.setattr(gate, "github", trees)
    with pytest.raises(ValueError, match="published version"):
        gate.verify_public_sources(group, locks())


def test_only_signed_app_state_on_the_registered_root_is_authoritative(
    group, monkeypatch
):
    monkeypatch.setenv("SDK_GATE_APP_ID", "123")
    monkeypatch.setenv("SDK_GATE_STATE_KEY", "unit-test-record-key")
    state = gate.registration(None, group, {})
    row = {
        "id": 15,
        "issue_url": "https://api.github.com/repos/YOAO-Labs/YOAO/issues/10",
        "body": store.encode(state),
        "user": {"type": "Bot"},
        "performed_via_github_app": {"id": 99},
    }
    monkeypatch.setattr(store, "pages", lambda url: [row])
    assert store.records() == {}
    row["performed_via_github_app"]["id"] = 123
    assert store.records() == {10: (15, state)}
    row["issue_url"] += "9"
    with pytest.raises(ValueError, match="misplaced"):
        store.records()
    row["body"] = row["body"][:-8] + "AAAA -->"
    with pytest.raises(ValueError, match="Untrusted"):
        store.records()


def test_pr_index_uses_an_app_issue_and_stays_bound_across_generations(
    group, monkeypatch
):
    monkeypatch.setenv("SDK_GATE_APP_ID", "123")
    monkeypatch.setenv("SDK_GATE_STATE_KEY", "unit-test-record-key")
    monkeypatch.setenv("SDK_GATE_APP_SLUG", "gate")
    bot = {"type": "Bot", "login": "gate[bot]"}
    issues = [
        {"user": bot, "number": 12, "body": store.PR_INDEX, "pull_request": {}},
        {"user": {"type": "User"}, "number": 13, "body": store.PR_INDEX},
    ]
    comments = []

    def pages(endpoint):
        if endpoint == f"{store.ROOT}/issues?state=open&creator=gate%5Bbot%5D":
            return issues
        assert endpoint in {
            f"{store.ROOT}/issues/41/comments",
            f"{store.ROOT}/issues/comments",
        }
        return comments

    def write(token, endpoint, payload, method="POST"):
        assert token == "SDK_INDEX_TOKEN"
        if endpoint == f"{store.ROOT}/issues":
            issues.append({"user": bot, **payload, "number": 41})
            return issues[-1]
        if method == "POST":
            assert endpoint == f"{store.ROOT}/issues/41/comments"
            comments.append(
                {
                    "user": bot,
                    "performed_via_github_app": {"id": 123},
                    **payload,
                    "id": 51,
                    "issue_url": f"https://api.github.com/repos/{store.ROOT}/issues/41",
                }
            )
        else:
            assert endpoint == f"{store.ROOT}/issues/comments/51"
            comments[0].update(payload)
        return comments[0]

    monkeypatch.setattr(store, "pages", pages)
    monkeypatch.setattr(store, "write", write)
    monkeypatch.setattr(store, "dispatch", lambda inputs: 100)
    gate.refresh(None, None, gate.registration(None, group, {}), set())
    comment, state = store.records()[10]
    assert store.current(state) == (51, state)
    assert state["index_issue"] == store.pr_index_issue() == 41
    assert state["run"] == 100
    issues.append({**issues[-1], "number": 42})
    with pytest.raises(ValueError, match="Multiple"):
        store.pr_index_issue()
    group["repositories"]["YOAO-Plugins"]["head_sha"] = "e" * 40
    next_state = gate.registration(state, group, {})
    store.save(comment, next_state)
    assert store.current(next_state) == (51, next_state)
    assert next_state["generation"] == 2
    comments[0]["issue_url"] = f"https://api.github.com/repos/{store.ROOT}/issues/10"
    with pytest.raises(ValueError, match="misplaced"):
        store.records()


def test_tracking_issue_registration_stays_on_the_original_issue(group, monkeypatch):
    group["origin"] = "issue"
    group["repositories"]["YOAO"]["pr"] = None
    writes = []

    def write(token, endpoint, payload, method="POST"):
        writes.append((method, endpoint))
        return {"id": 51}

    monkeypatch.setenv("SDK_GATE_STATE_KEY", "unit-test-record-key")
    monkeypatch.setattr(store, "write", write)
    monkeypatch.setattr(store, "dispatch", lambda inputs: 100)
    gate.refresh(None, None, gate.registration(None, group, {}), set())
    assert writes == [
        ("POST", f"{store.ROOT}/issues/10/comments"),
        ("PATCH", f"{store.ROOT}/issues/comments/51"),
    ]


def test_index_write_failure_does_not_leave_checks_pending(
    controller, group, monkeypatch
):
    def denied():
        raise RuntimeError("HTTP 403")

    monkeypatch.setattr(store, "pr_index_issue", denied)
    with pytest.raises(RuntimeError, match="HTTP 403"):
        gate.refresh(
            None, None, gate.registration(None, group, {}), {("YOAO", "a" * 40)}
        )
    assert controller.events == [
        ("in_progress", "YOAO", "a" * 40),
        ("failure", "YOAO", "a" * 40),
    ]


@pytest.mark.parametrize(
    "previous",
    [
        None,
        ("10:1:100:1", "completed", "failure"),
        ("10:1:100:1", "completed", "success"),
        ("100:1:100:1", "in_progress", None),
        ("unrelated", "in_progress", None),
        ("10:1:100:1", "in_progress", None),
    ],
)
def test_superseding_only_finishes_a_pending_check_owned_by_this_group(
    previous, monkeypatch
):
    monkeypatch.setenv("SDK_GATE_APP_ID", "123")
    checks = []
    if previous:
        key, status, conclusion = previous
        checks.append(
            {
                "app": {"id": 123},
                "id": 91,
                "name": store.CHECK,
                "external_id": key,
                "status": status,
                "conclusion": conclusion,
            }
        )
    monkeypatch.setattr(store, "github", lambda url: {"check_runs": checks})
    writes = []

    def write(token, path, payload, method="POST"):
        writes.append((method, path, payload))
        checks[0].update(payload)

    monkeypatch.setattr(store, "write", write)
    for _ in range(2):
        store.check("YOAO-Plugins", "c" * 40, "10:superseded", "cancelled", "Replaced")
    if previous != ("10:1:100:1", "in_progress", None):
        assert not writes
        return
    [(method, path, payload)] = writes
    assert (method, path) == ("PATCH", "YOAO-Labs/YOAO-Plugins/check-runs/91")
    assert payload["status"] == "completed"
    assert payload["conclusion"] == "cancelled"
    assert payload["external_id"] == "10:1:100:1"


def test_pending_check_has_no_conclusion_and_finishes_on_the_same_head(monkeypatch):
    monkeypatch.setenv("SDK_GATE_APP_ID", "123")
    checks = []
    writes = []
    monkeypatch.setattr(store, "github", lambda url: {"check_runs": checks})

    def write(token, path, payload, method="POST"):
        writes.append((method, path, payload))
        if method == "POST":
            checks.append({"app": {"id": 123}, "id": 91, "conclusion": None, **payload})
        else:
            checks[0].update(payload)

    monkeypatch.setattr(store, "write", write)
    args = ("YOAO-Plugins", "c" * 40, "10:1:100:1", "Integration")
    wait = store.Verdict((), ("Waiting for public locks: yoao-sdk",))
    gate._publish_verdict(*args, wait, "Passed")
    gate._publish_verdict(*args, wait, "Passed")
    gate._publish_verdict(*args, store.Verdict(()), "Passed")
    start, finish = writes
    assert start[2]["status"] == "in_progress" and "conclusion" not in start[2]
    assert "yoao-sdk" in start[2]["output"]["summary"]
    assert finish[:2] == ("PATCH", "YOAO-Labs/YOAO-Plugins/check-runs/91")
    assert finish[2]["status"] == "completed" and finish[2]["conclusion"] == "success"


def test_disappearing_index_cannot_replace_a_previous_group_check_with_na(monkeypatch):
    monkeypatch.setenv("SDK_GATE_APP_ID", "123")
    previous = {
        "app": {"id": 123},
        "id": 1,
        "name": "SDK integration",
        "external_id": "10:1:100:1",
        "status": "completed",
        "conclusion": "success",
    }
    monkeypatch.setattr(store, "github", lambda url: {"check_runs": [previous]})
    writes = []
    monkeypatch.setattr(
        store, "write", lambda token, url, payload: writes.append(payload)
    )
    store.check("YOAO", "a" * 40, "unrelated", "success", "Not applicable")
    assert writes[0]["conclusion"] == "failure"
    assert writes[0]["external_id"] == previous["external_id"]


def test_never_cancel_a_production_workflow(monkeypatch):
    repo = {"full_name": store.ROOT}
    monkeypatch.setattr(
        store,
        "github",
        lambda endpoint: {
            "id": 91,
            "head_repository": repo,
            "repository": repo,
            "path": ".github/workflows/sdk-rollout.yml",
        },
    )
    monkeypatch.setattr(store, "write", lambda *a: pytest.fail("production write"))
    with pytest.raises(ValueError, match="integration run"):
        store.cancel(91)


def test_controller_rejects_missing_credentials_and_unprotected_branches(monkeypatch):
    monkeypatch.delenv("SDK_GATE_STATE_KEY", raising=False)
    with pytest.raises(ValueError, match="credentials"):
        gate.reconcile_all()
    for key in (
        "SDK_GATE_STATE_KEY",
        "SDK_GATE_APP_ID",
        "SDK_GATE_APP_SLUG",
        "SDK_INDEX_TOKEN",
        "SDK_DISPATCH_TOKEN",
        "GH_TOKEN",
    ):
        monkeypatch.setenv(key, "test")
    monkeypatch.setenv("GITHUB_REPOSITORY", store.ROOT)
    monkeypatch.setenv("GITHUB_REF", "refs/heads/dev")
    monkeypatch.setenv("GITHUB_REF_PROTECTED", "false")
    with pytest.raises(ValueError, match="protected"):
        gate.reconcile_all()


@pytest.mark.parametrize("terminal_field", ["completed", "retired"])
def test_historical_signed_v1_terminal_states_are_ignored_without_scheduling(
    group, controller, monkeypatch, terminal_field
):
    legacy = deepcopy(group)
    legacy["schema_version"] = 1
    legacy["policy_version"] = 1
    legacy["repositories"]["Plugin-SDK"] = {
        "pr": 20,
        "base_ref": "main",
        "base_sha": "2" * 40,
        "head_sha": "b" * 40,
        "merge_sha": "2" * 40,
        "checkout_sha": "2" * 40,
    }
    state = {
        **gate.registration(None, legacy, {}),
        "run": 50,
        "attempt": 1,
        terminal_field: {"reason": "archived"},
    }
    monkeypatch.setattr(store, "pages", lambda endpoint: [])
    monkeypatch.setattr(gate, "open_records", lambda repo: [(10, block())])
    groups, conflicts, ordinary, orphan = gate.discover({10: (11, state)})
    assert not groups and not conflicts and not ordinary and not orphan
    gate.reconcile(10, (11, state), set())
    assert not controller.events


@pytest.mark.parametrize("case", ["active-v1", "unknown-schema"])
def test_active_legacy_or_unknown_schema_blocks_and_never_becomes_unrelated(
    group, controller, monkeypatch, case
):
    legacy = deepcopy(group)
    if case == "active-v1":
        legacy["schema_version"] = 1
        legacy["policy_version"] = 1
        legacy["repositories"]["Plugin-SDK"] = {
            "pr": 20,
            "base_ref": "main",
            "base_sha": "2" * 40,
            "head_sha": "b" * 40,
            "merge_sha": None,
            "checkout_sha": "b" * 40,
        }
    else:
        legacy["schema_version"] = 99
    state = {
        **gate.registration(None, legacy, {}),
        "run": 50,
        "attempt": 1,
    }
    rows = [pull(30, "YOAO-Plugins", "c")]
    monkeypatch.setattr(
        store, "pages", lambda url: rows if "/YOAO-Plugins/" in url else []
    )
    monkeypatch.setattr(gate, "open_records", lambda repo: [])
    groups, conflicts, ordinary, orphan = gate.discover({10: (11, state)})
    assert 10 in groups
    assert ("YOAO-Plugins", "c" * 40) in groups[10]
    assert not ordinary and not orphan
    with pytest.raises(ValueError, match="legacy or unsupported"):
        gate.reconcile(10, (11, state), groups[10])
    assert ("failure", "YOAO-Plugins", "c" * 40) in controller.events
