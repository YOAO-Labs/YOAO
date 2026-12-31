import hashlib
from io import BytesIO
import json
from types import SimpleNamespace
from urllib.parse import urlencode
from zipfile import ZipFile

import pytest

import sdk_native as native


BASE, HEAD, MERGE = "a" * 40, "b" * 40, "c" * 40
BRANCH = "feature/sdk"
GREEN = {"status": "completed", "conclusion": "success"}


def archive(name, data):
    stream = BytesIO()
    with ZipFile(stream, "w") as zipfile:
        zipfile.writestr(name, data)
    return stream.getvalue()


def review(login="reviewer", state="APPROVED", index=1):
    return {
        "databaseId": index,
        "author": {"login": login, "__typename": "User"},
        "authorCanPushToRepository": True,
        "state": state,
        "submittedAt": f"2026-01-01T01:00:0{index}Z",
        "commit": {"oid": HEAD},
    }


def connection(*nodes):
    return {
        "totalCount": len(nodes),
        "nodes": list(nodes),
        "pageInfo": {"hasNextPage": False},
    }


class Evidence:
    def __init__(self, monkeypatch):
        self.responses = {}
        self.revisions = {}
        self.graphql = {}
        for repo, branch in native.BRANCHES.items():
            self.revisions[repo] = {
                "pr": None,
                "base_ref": branch,
                "base_sha": BASE,
                "head_sha": BASE,
                "checkout_sha": BASE,
                "merge_sha": None,
            }
            self.responses[f"YOAO-Labs/{repo}/branches/{branch}"] = {
                "name": branch,
                "commit": {"sha": BASE},
            }
        monkeypatch.setattr(native, "github", self.api)
        monkeypatch.setattr(native.subprocess, "run", self.query)

    def api(self, endpoint, *, accept=None):
        assert endpoint in self.responses, endpoint
        response = self.responses[endpoint]
        if isinstance(response, RuntimeError):
            raise response
        return response

    def query(self, command, *, input, capture_output):
        assert "graphql" in command
        repo = json.loads(input)["variables"]["repo"]
        return SimpleNamespace(returncode=0, stdout=json.dumps(self.graphql[repo]))

    def open(self, repo):
        rev = self.revisions[repo]
        rev.update(pr=12, head_sha=HEAD, checkout_sha=HEAD)
        full = f"YOAO-Labs/{repo}"
        self.pr = {
            "number": 12,
            "state": "OPEN",
            "isDraft": False,
            "mergeable": "MERGEABLE",
            "author": {"login": "Ada"},
            "reviewDecision": None,
            "baseRef": {"target": {"oid": BASE}, "branchProtectionRule": None},
            "baseRefName": rev["base_ref"],
            "baseRefOid": BASE,
            "headRefName": BRANCH,
            "headRefOid": HEAD,
            "headRepository": {"nameWithOwner": full},
            "potentialMergeCommit": {
                "oid": MERGE,
                "parents": {"nodes": [{"oid": BASE}, {"oid": HEAD}]},
            },
            "reviews": connection(review()),
            "reviewThreads": connection(),
        }
        self.graphql[repo] = {
            "data": {"repository": {"nameWithOwner": full, "pullRequest": self.pr}}
        }
        self.rules = []
        self.responses[f"{full}/rules/branches/{rev['base_ref']}?per_page=100"] = (
            self.rules
        )

    def merged(self, repo):
        rev = self.revisions[repo]
        rev.update(pr=12, head_sha=HEAD, merge_sha=MERGE)
        full = f"YOAO-Labs/{repo}"
        self.responses[f"{full}/pulls/12"] = {
            "number": 12,
            "state": "closed",
            "merged": True,
            "merge_commit_sha": MERGE,
            "head": {"sha": HEAD},
            "base": {"ref": rev["base_ref"], "repo": {"full_name": full}},
        }

    def workflow(self, repo, filename, names, run_id=41, *, baseline_event=None):
        full = f"YOAO-Labs/{repo}"
        rev = self.revisions[repo]
        if baseline_event:
            branch, sha, event = rev["base_ref"], rev["base_sha"], baseline_event
        elif rev["merge_sha"]:
            branch, sha, event = rev["base_ref"], MERGE, "push"
        else:
            branch, sha, event = BRANCH, HEAD, "pull_request"
        self.run = {
            **GREEN,
            "repository": {"full_name": full},
            "head_repository": {"full_name": full},
            "path": f".github/workflows/{filename}",
            "id": run_id,
            "run_attempt": 2,
            "check_suite_id": run_id + 10,
            "event": event,
            "head_branch": branch,
            "head_sha": sha,
            "pull_requests": [
                {
                    "number": 12,
                    "head": {"ref": BRANCH, "sha": HEAD},
                    "base": {"ref": rev["base_ref"], "sha": BASE},
                }
            ]
            if event == "pull_request"
            else [],
        }
        query = urlencode(
            {"event": event, "branch": branch, "head_sha": sha, "per_page": 1}
        )
        self.page = {"workflow_runs": [self.run], "total_count": 1}
        self.responses[f"{full}/actions/workflows/{filename}/runs?{query}"] = self.page
        self.jobs, self.checks = [], []
        for i, name in enumerate(names, start=1):
            common = {**GREEN, "id": i, "name": name, "head_sha": sha}
            self.jobs.append({**common, "run_id": run_id, "run_attempt": 2})
            self.checks.append(
                {**common, "app": {"id": 15368}, "check_suite": {"id": run_id + 10}}
            )
        self.responses[f"{full}/actions/runs/{run_id}/attempts/2/jobs?per_page=100"] = {
            "jobs": self.jobs,
            "total_count": len(names),
        }
        self.responses[f"{full}/check-suites/{run_id + 10}/check-runs?per_page=100"] = {
            "check_runs": self.checks,
            "total_count": len(names),
        }

    def plan(self, receipt=f"{MERGE}/41/2"):
        data = archive(
            "ci-plan.json", json.dumps({"event": "pull_request", "receipt": receipt})
        )
        self.artifact = {
            "id": 81,
            "name": "ci-plan-2",
            "expired": False,
            "workflow_run": {"id": 41, "head_sha": HEAD},
            "size_in_bytes": len(data),
            "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
        }
        self.responses["YOAO-Labs/YOAO/actions/runs/41/artifacts?name=ci-plan-2"] = {
            "artifacts": [self.artifact],
            "total_count": 1,
        }
        self.responses["YOAO-Labs/YOAO/actions/artifacts/81/zip"] = data

    def assess(self):
        return native.assess({"repositories": self.revisions})


@pytest.fixture
def facts(monkeypatch):
    return Evidence(monkeypatch)


@pytest.fixture
def root(facts):
    facts.open("YOAO")
    facts.workflow("YOAO", "ci.yml", ["Plan", "Verdict", "Python SDK"])
    facts.plan()
    return facts


def test_accepts_plan_verdict_and_unpaired_baselines_without_fabricated_reviews(root):
    root.jobs[2]["conclusion"] = "skipped"
    assert root.assess() == {
        "YOAO": [],
        "Plugin-SDK": [],
        "YOAO-Plugins": [],
        "YOAO-Docs": [],
    }
    root.responses["YOAO-Labs/YOAO-Docs/branches/main"]["commit"]["sha"] = HEAD
    assert root.assess()["YOAO-Docs"]


@pytest.mark.parametrize(
    "change",
    [
        {"path": ".github/workflows/lookalike.yml"},
        {"repository": {"full_name": "another/YOAO"}},
        {"head_repository": {"full_name": "fork/YOAO"}},
        {"head_sha": BASE},
        {"event": "push"},
        {"pull_requests": []},
        {"status": "in_progress", "conclusion": None},
        {"conclusion": "cancelled"},
    ],
)
def test_rejects_stale_or_untrusted_runs_even_with_green_verdict(root, change):
    root.run.update(change)
    assert root.assess()["YOAO"]


@pytest.mark.parametrize(
    "change",
    [
        {"app": {"id": 99}},
        {"head_sha": BASE},
        {"check_suite": {"id": 50}},
        {"name": "SDK integration"},
        {"conclusion": "skipped"},
    ],
)
def test_same_name_or_success_alone_is_not_a_verdict(root, change):
    root.checks[1].update(change)
    assert root.assess()["YOAO"]


@pytest.mark.parametrize(
    "change",
    [
        {"run_attempt": 1},
        {"run_id": 40},
        {"conclusion": "skipped"},
        {"name": "SDK integration"},
    ],
)
def test_rejects_missing_skipped_and_prior_attempt_jobs(root, change):
    root.jobs[1].update(change)
    assert root.assess()["YOAO"]


@pytest.mark.parametrize(
    "change",
    [
        {"isDraft": True},
        {"state": "CLOSED"},
        {"mergeable": "UNKNOWN"},
        {"headRefOid": BASE},
        {"baseRefOid": HEAD},
        {"potentialMergeCommit": None},
    ],
)
def test_requires_current_mergeable_pr(root, change):
    root.pr.update(change)
    assert root.assess()["YOAO"]


def test_stale_base_association_and_wrong_merge_parents_each_block(root):
    link = root.run["pull_requests"][0]
    link["base"]["sha"] = HEAD
    assert root.assess()["YOAO"]
    link["base"]["sha"] = BASE
    root.pr["potentialMergeCommit"]["parents"]["nodes"].reverse()
    assert root.assess()["YOAO"]


@pytest.mark.parametrize("receipt", [f"{HEAD}/41/2", f"{MERGE}/40/2", f"{MERGE}/41/1"])
def test_plan_receipt_binds_merge_run_and_attempt(root, receipt):
    root.plan(receipt)
    assert root.assess()["YOAO"]


@pytest.mark.parametrize(
    "change",
    [
        {"expired": True},
        {"digest": "sha256:bad"},
        {"workflow_run": {"id": 40, "head_sha": HEAD}},
    ],
)
def test_rejects_invalid_plan_artifact(root, change):
    root.artifact.update(change)
    assert root.assess()["YOAO"]


def require_review(facts, count=1):
    facts.pr["baseRef"]["branchProtectionRule"] = {
        "requiresApprovingReviews": True,
        "requiredApprovingReviewCount": count,
        "requiresCodeOwnerReviews": False,
        "requireLastPushApproval": False,
        "requiresStatusChecks": False,
    }


def test_no_required_approvals_still_checks_blockers_and_native_ci(root):
    root.pr["reviews"] = connection()
    assert root.assess()["YOAO"] == []
    require_review(root, count=0)
    assert root.assess()["YOAO"] == []
    root.pr["reviews"] = connection(review(state="CHANGES_REQUESTED"))
    assert "Outstanding changes requested" in root.assess()["YOAO"]
    root.pr["reviews"] = connection(review(state="DISMISSED"))
    assert root.assess()["YOAO"] == []
    root.pr["reviewThreads"] = connection({"isResolved": False})
    assert "Unresolved review threads" in root.assess()["YOAO"]
    root.pr["reviewThreads"] = connection()
    root.run["conclusion"] = "failure"
    assert root.assess()["YOAO"]


@pytest.mark.parametrize(
    "field", ["requiresCodeOwnerReviews", "requireLastPushApproval"]
)
def test_zero_count_cannot_override_required_github_decision(root, field):
    require_review(root, count=0)
    root.pr["baseRef"]["branchProtectionRule"][field] = True
    assert root.assess()["YOAO"]
    root.pr["reviewDecision"] = "APPROVED"
    assert root.assess()["YOAO"] == []


def test_zero_count_ruleset_does_not_waive_a_classic_minimum(root):
    root.rules.append(
        {
            "type": "pull_request",
            "parameters": {
                "required_approving_review_count": 0,
                "require_code_owner_review": False,
                "require_last_push_approval": False,
            },
        }
    )
    root.pr["reviews"] = connection()
    assert root.assess()["YOAO"] == []
    root.rules[0]["parameters"]["require_last_push_approval"] = True
    assert root.assess()["YOAO"]
    require_review(root)
    root.pr["reviewDecision"] = "APPROVED"
    assert root.assess()["YOAO"]
    root.pr["reviews"] = connection(review())
    assert root.assess()["YOAO"] == []


@pytest.mark.parametrize(
    "vote",
    [
        review("ada"),
        review(state="DISMISSED"),
        {**review(), "commit": {"oid": BASE}},
        {**review(), "authorCanPushToRepository": False},
        {**review(), "author": {"__typename": "Bot", "login": "bot"}},
    ],
)
def test_github_decision_alone_cannot_approve_current_head(root, vote):
    require_review(root)
    root.pr.update(reviewDecision="APPROVED", reviews=connection(vote))
    assert root.assess()["YOAO"]


def test_dismissal_clears_blocker_but_does_not_restore_earlier_approval(root):
    require_review(root)
    root.pr["reviewDecision"] = "APPROVED"
    root.pr["reviews"] = connection(review(), review("other", "CHANGES_REQUESTED"))
    assert root.assess()["YOAO"]
    root.pr["reviews"] = connection(review(), review("other", "DISMISSED"))
    assert root.assess()["YOAO"] == []
    root.pr["reviews"] = connection(review(index=1), review(state="DISMISSED", index=2))
    assert root.assess()["YOAO"]


def test_unresolved_or_incomplete_reviews_never_pass(root):
    root.pr["reviewThreads"] = connection({"isResolved": False})
    assert root.assess()["YOAO"]
    root.pr["reviewThreads"] = connection()
    root.pr["reviews"]["pageInfo"]["hasNextPage"] = True
    assert root.assess()["YOAO"]
    root.graphql["YOAO"]["errors"] = [{"message": "unreadable"}]
    with pytest.raises(RuntimeError, match="incomplete"):
        root.assess()


def test_rules_count_distinct_approvers_and_exclude_only_the_gate_itself(root):
    root.rules.extend(
        [
            {
                "type": "pull_request",
                "parameters": {
                    "required_approving_review_count": 2,
                    "require_code_owner_review": False,
                    "require_last_push_approval": False,
                },
            },
            {
                "type": "required_status_checks",
                "parameters": {
                    "required_status_checks": [
                        {"context": "SDK integration", "integration_id": 200},
                        {"context": "Verdict", "integration_id": 15368},
                    ]
                },
            },
        ]
    )
    root.pr.update(
        reviewDecision="APPROVED", reviews=connection(review(), review(index=2))
    )
    assert root.assess()["YOAO"]
    root.pr["reviews"] = connection(review(), review("other"))
    assert root.assess()["YOAO"] == []
    root.pr["reviewDecision"] = "REVIEW_REQUIRED"
    assert root.assess()["YOAO"]
    root.pr["reviewDecision"] = "APPROVED"
    root.rules[1]["parameters"]["required_status_checks"][1]["integration_id"] = 200
    assert root.assess()["YOAO"]


def test_classic_required_status_cannot_be_assumed_green(root):
    root.pr["baseRef"]["branchProtectionRule"] = {
        "requiresApprovingReviews": False,
        "requiresStatusChecks": True,
        "requiredStatusChecks": [{"context": "security audit", "app": None}],
    }
    assert root.assess()["YOAO"]


def test_unreadable_rules_and_truncated_checks_fail_closed(root):
    root.checks.pop()
    assert root.assess()["YOAO"]
    root.responses["YOAO-Labs/YOAO/rules/branches/dev?per_page=100"] = RuntimeError(
        "forbidden"
    )
    with pytest.raises(RuntimeError, match="forbidden"):
        root.assess()


def test_merged_pr_checks_destination_push_not_head_or_advanced_baseline(facts):
    facts.merged("YOAO")
    facts.workflow("YOAO", "ci.yml", ["Plan", "Verdict"])
    assert facts.assess()["YOAO"] == []
    for change in (
        {"head_sha": HEAD},
        {"head_sha": BASE},
        {"head_sha": MERGE, "head_branch": BRANCH},
    ):
        facts.run.update(change)
        assert facts.assess()["YOAO"]


def test_merged_lock_requires_premerge_approval_and_actual_destination_push(facts):
    facts.open("YOAO")
    facts.merged("YOAO")
    facts.revisions["YOAO"]["checkout_sha"] = BASE
    facts.pr.update(
        state="MERGED", mergedAt="2026-01-01T01:00:02Z", reviews=connection()
    )
    facts.workflow("YOAO", "ci.yml", ["Plan", "Verdict"])
    assert native.verify_updates(facts.revisions)["YOAO"] == []
    require_review(facts)
    facts.pr.update(reviewDecision="APPROVED", reviews=connection(review()))
    assert native.verify_updates(facts.revisions)["YOAO"] == []
    facts.run["head_sha"] = BASE
    assert native.verify_updates(facts.revisions)["YOAO"]
    facts.pr["reviews"] = connection(review(index=3))
    with pytest.raises(ValueError, match="approval"):
        native.verify_updates(facts.revisions)


def test_latest_pushes_required_even_for_unchanged_repositories(facts, monkeypatch):
    calls = []

    def workflows(repo, rev, branch, sha):
        calls.append((repo, branch, sha))
        return ["CI cancelled"] if repo == "YOAO-Docs" else []

    monkeypatch.setattr(native, "_workflows", workflows)
    with pytest.raises(ValueError, match="YOAO-Docs/main: CI cancelled"):
        native.verify_defaults({"repositories": facts.revisions})
    assert set(calls) == {
        (repo, branch, BASE) for repo, branch in native.BRANCHES.items()
    }


@pytest.fixture
def docs_sync(facts):
    repo = "YOAO-Docs"
    full = f"YOAO-Labs/{repo}"
    facts.responses[f"{full}/commits/{BASE}"] = {
        "sha": BASE,
        "committer": {"id": 41898282},
    }
    facts.workflow(
        repo, "docs-validate.yml", ["Docs site validation"], baseline_event="push"
    )
    facts.page.update(total_count=0, workflow_runs=[])
    facts.workflow(
        repo,
        "docs-validate.yml",
        ["Docs site validation"],
        run_id=42,
        baseline_event="repository_dispatch",
    )
    facts.run["actor"] = {"id": 41898282}
    return facts


def test_synchronized_docs_validate_the_exact_baseline_and_job(docs_sync):
    rev = docs_sync.revisions["YOAO-Docs"]
    assert native._workflows("YOAO-Docs", rev, "main", BASE) == []
    docs_sync.jobs[0]["conclusion"] = "skipped"
    assert native._workflows("YOAO-Docs", rev, "main", BASE)


@pytest.mark.parametrize(
    "change",
    [
        {"event": "workflow_dispatch"},
        {"actor": {"id": 42}},
        {"head_sha": HEAD},
        {"path": ".github/workflows/docs-deploy.yml"},
        {"conclusion": "cancelled"},
    ],
)
def test_synchronized_docs_reject_untrusted_receipts(docs_sync, change):
    docs_sync.run.update(change)
    rev = docs_sync.revisions["YOAO-Docs"]
    assert native._workflows("YOAO-Docs", rev, "main", BASE)


def test_docs_dispatch_cannot_replace_a_merge_or_failed_push(docs_sync):
    rev = docs_sync.revisions["YOAO-Docs"]
    rev["merge_sha"] = BASE
    assert native._workflows("YOAO-Docs", rev, "main", BASE)
    rev["merge_sha"] = None
    commit = docs_sync.responses[f"YOAO-Labs/YOAO-Docs/commits/{BASE}"]
    commit["committer"] = None
    assert native._workflows("YOAO-Docs", rev, "main", BASE)
    commit["committer"] = {"id": 41898282}
    docs_sync.workflow(
        "YOAO-Docs",
        "docs-validate.yml",
        ["Docs site validation"],
        baseline_event="push",
    )
    docs_sync.run["conclusion"] = "failure"
    assert native._workflows("YOAO-Docs", rev, "main", BASE)


def test_plugins_must_pass_python_trainer_and_format_adapter(facts):
    repo = "YOAO-Plugins"
    facts.merged(repo)
    facts.workflow(
        repo,
        "plugin-python.yml",
        [
            "Verify uv source contract",
            "Plugin Grounded-SAM2 Python 3.10 CPU",
            "Plugin LibreYOLO Python 3.11 CPU",
            "Plugin ONNXTools Python 3.10 CPU",
            "Plugin RapidOCR Python 3.10 CPU",
            "Plugin Ultralytics YOLO Python 3.12 CPU",
            "Plugin SAM3 Python 3.12 CPU",
        ],
    )
    facts.workflow(
        repo,
        "plugin-trainer.yml",
        [
            "Plugin trainer LibreYOLO Python 3.12 CPU",
            "Plugin trainer Ultralytics YOLO Python 3.12 CPU",
        ],
        42,
    )
    trainer = facts.jobs[0]
    facts.workflow(
        repo, "plugin-format-adapter.yml", ["Plugin LabelMe JSON Node 20"], 43
    )
    assert facts.assess()[repo] == []
    trainer["conclusion"] = "skipped"
    facts.page["workflow_runs"].clear()
    blockers = facts.assess()[repo]
    assert any("plugin-trainer.yml" in b for b in blockers)
    assert any("plugin-format-adapter.yml" in b for b in blockers)


def test_one_missing_plugin_sdk_matrix_combination_blocks(facts):
    repo = "Plugin-SDK"
    facts.merged(repo)
    names = ["JS SDK Node 20"] + [
        f"Python SDK {job} ({version})"
        for job in (
            "core matrix",
            "mask utilities matrix",
            "inference and contract artifacts",
        )
        for version in ("3.10", "3.11", "3.12")
    ]
    facts.workflow(repo, "sdk-verify.yml", names[:-1])
    assert names[-1] in facts.assess()[repo][0]


def test_downstream_checkout_not_just_head_or_current_pr_association(facts):
    repo = "YOAO-Docs"
    facts.open(repo)
    facts.workflow(repo, "docs-validate.yml", ["Docs site validation"])
    for sha in (MERGE, HEAD):
        log = f"t ##[group]Run actions/checkout@v4\nt git fetch +{MERGE}:refs/remotes/pull/12/merge\nt [command]/usr/bin/git log -1 --format=%H\nt {sha}\nt ##[endgroup]\n"
        facts.responses["YOAO-Labs/YOAO-Docs/actions/runs/41/attempts/2/logs"] = (
            archive("Docs site validation/2_Checkout YOAO-Docs.txt", log)
        )
        assert bool(facts.assess()[repo]) == (sha != MERGE)
