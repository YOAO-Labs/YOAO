import hashlib
from io import BytesIO
import json
import re
import subprocess
from urllib.parse import urlencode
from zipfile import BadZipFile, ZipFile

from sdk_integration import BRANCHES, commit_sha
from sdk_registry import github


ACTIONS_APP = 15368
ACTIONS_BOT = 41898282
WORKFLOWS = {
    "YOAO": {"ci.yml": {"Plan", "Verdict"}},
    "Plugin-SDK": {
        "sdk-verify.yml": {"JS SDK Node 20"}
        | {
            f"Python SDK {job} ({version})"
            for job in (
                "core matrix",
                "mask utilities matrix",
                "inference and contract artifacts",
            )
            for version in ("3.10", "3.11", "3.12")
        }
    },
    "YOAO-Plugins": {
        "plugin-python.yml": {
            "Verify uv source contract",
            "Plugin LibreYOLO Python 3.11 CPU",
            "Plugin Ultralytics YOLO Python 3.12 CPU",
            "Plugin RapidOCR Python 3.10 CPU",
            "Plugin ONNXTools Python 3.10 CPU",
            "Plugin Grounded-SAM2 Python 3.10 CPU",
            "Plugin SAM3 Python 3.12 CPU",
        },
        "plugin-trainer.yml": {
            "Plugin trainer Ultralytics YOLO Python 3.12 CPU",
            "Plugin trainer LibreYOLO Python 3.12 CPU",
        },
        "plugin-format-adapter.yml": {"Plugin LabelMe JSON Node 20"},
    },
    "YOAO-Docs": {"docs-validate.yml": {"Docs site validation"}},
}

PR_QUERY = """
query($repo: String!, $number: Int!) {
  repository(owner: "YOAO-Labs", name: $repo) {
    nameWithOwner
    pullRequest(number: $number) {
      number state isDraft mergeable reviewDecision mergedAt author { login }
      headRefName headRefOid headRepository { nameWithOwner } baseRefName baseRefOid
      baseRef {
        target { oid }
        branchProtectionRule {
          requiresApprovingReviews requiredApprovingReviewCount
          requiresCodeOwnerReviews requireLastPushApproval requiresStatusChecks
          requiredStatusChecks { context app { databaseId } }
        }
      }
      potentialMergeCommit { oid parents(first: 3) { nodes { oid } } }
      reviews(first: 100, states: [APPROVED, CHANGES_REQUESTED, DISMISSED]) {
        totalCount pageInfo { hasNextPage }
        nodes {
          databaseId submittedAt state author { __typename login }
          authorCanPushToRepository commit { oid }
        }
      }
      reviewThreads(first: 100) {
        totalCount pageInfo { hasNextPage } nodes { isResolved }
      }
    }
  }
}
"""


def _pull_request(repo, number):
    query = {"query": PR_QUERY, "variables": {"repo": repo, "number": number}}
    result = subprocess.run(
        ["gh", "api", "--hostname", "github.com", "graphql", "--input", "-"],
        input=json.dumps(query).encode(),
        capture_output=True,
    )
    if result.returncode:
        raise RuntimeError(f"{repo}#{number}: cannot read review state")
    response = json.loads(result.stdout)
    if "errors" in response:
        raise RuntimeError(f"{repo}#{number}: incomplete GraphQL response")
    repository = response["data"]["repository"]
    if repository["nameWithOwner"] != f"YOAO-Labs/{repo}":
        raise ValueError("Wrong review repository")
    return repository["pullRequest"]


def _complete(page, field):
    items = page[field]
    if not isinstance(items, list) or page["total_count"] != len(items):
        raise ValueError(f"Incomplete {field} inventory")
    return items


def _nodes(pr, key):
    page = pr[key]
    nodes = page["nodes"]
    if (
        page["pageInfo"]["hasNextPage"] is not False
        or not isinstance(nodes, list)
        or page["totalCount"] != len(nodes)
    ):
        raise ValueError(f"Incomplete {key} inventory")
    return nodes


def _requirements(repo, pr):
    checks = []
    minimum = 0
    needs_decision = False
    protection = pr["baseRef"]["branchProtectionRule"]
    if protection is not None:
        if protection["requiresApprovingReviews"]:
            minimum = protection["requiredApprovingReviewCount"]
            needs_decision = (
                minimum > 0
                or protection["requiresCodeOwnerReviews"]
                or protection["requireLastPushApproval"]
            )
        if protection["requiresStatusChecks"]:
            for check in protection["requiredStatusChecks"]:
                app = check["app"]
                checks.append((check["context"], app["databaseId"] if app else None))

    rules = github(f"YOAO-Labs/{repo}/rules/branches/{BRANCHES[repo]}?per_page=100")
    if not isinstance(rules, list) or len(rules) >= 100:
        raise ValueError("Incomplete branch rules")
    for rule in rules:
        if rule["type"] == "pull_request":
            params = rule["parameters"]
            minimum = max(minimum, params["required_approving_review_count"])
            needs_decision |= bool(
                minimum
                or params["require_code_owner_review"]
                or params["require_last_push_approval"]
                or params.get("required_reviewers")
            )
        elif rule["type"] == "required_status_checks":
            for check in rule["parameters"]["required_status_checks"]:
                checks.append((check["context"], check.get("integration_id")))
        elif rule["type"] in {"workflows", "required_deployments", "code_scanning"}:
            raise ValueError(f"Unverified branch rule: {rule['type']}")

    known = set().union(*WORKFLOWS[repo].values())
    if repo == "YOAO":
        known.add("CI / Verdict")
    for context, app in checks:
        if context != "SDK integration" and (
            context not in known or app not in (None, -1, ACTIONS_APP)
        ):
            raise ValueError(f"Unverified required check: {context}")
    return minimum, needs_decision


def _reviews(repo, pr):
    minimum, needs_decision = _requirements(repo, pr)
    if pr["reviewDecision"] != "APPROVED" and (
        needs_decision or pr["reviewDecision"] is not None
    ):
        raise ValueError("GitHub review requirements not satisfied")
    if any(t["isResolved"] is not True for t in _nodes(pr, "reviewThreads")):
        raise ValueError("Unresolved review threads")
    latest = {}
    for review in sorted(
        _nodes(pr, "reviews"), key=lambda r: (r["submittedAt"], r["databaseId"])
    ):
        if pr.get("mergedAt") and review["submittedAt"] > pr["mergedAt"]:
            continue
        if review["state"] not in {"APPROVED", "CHANGES_REQUESTED", "DISMISSED"}:
            raise ValueError("Unknown review state")
        latest[review["author"]["login"].casefold()] = review
    if any(r["state"] == "CHANGES_REQUESTED" for r in latest.values()):
        raise ValueError("Outstanding changes requested")
    if not minimum:
        return
    approvals = sum(
        review["state"] == "APPROVED"
        and reviewer != pr["author"]["login"].casefold()
        and review["author"]["__typename"] == "User"
        and review["authorCanPushToRepository"] is True
        and review["commit"]["oid"] == pr["headRefOid"]
        for reviewer, review in latest.items()
    )
    if approvals < minimum:
        raise ValueError(
            f"Need {minimum} trusted non-author approval(s) on current head"
        )


class PendingRun(str):
    """A verified workflow identity awaiting its conclusion."""


def _success(record):
    return record["status"] == "completed" and record["conclusion"] == "success"


def _id(value):
    if type(value) is not int or value <= 0:
        raise ValueError("Invalid GitHub identifier")
    return value


def _run(full, workflow, event, branch, sha, rev):
    query = urlencode(
        {"event": event, "branch": branch, "head_sha": sha, "per_page": 1}
    )
    page = github(f"{full}/actions/workflows/{workflow}/runs?{query}")
    if not page["workflow_runs"]:
        if (
            event == "push"
            and full == "YOAO-Labs/YOAO-Docs"
            and sha != rev["merge_sha"]
            and page["total_count"] == 0
        ):
            commit = github(f"{full}/commits/{sha}")
            if (
                commit["sha"] == sha
                and commit["committer"]
                and commit["committer"]["id"] == ACTIONS_BOT
            ):
                return _run(full, workflow, "repository_dispatch", branch, sha, rev)
        raise ValueError(f"Missing {event} run")
    (run,) = page["workflow_runs"]
    _id(page["total_count"])
    if (
        run["repository"]["full_name"] != full
        or run["head_repository"]["full_name"] != full
        or run["path"] != f".github/workflows/{workflow}"
        or run["event"] != event
        or (event == "repository_dispatch" and run["actor"]["id"] != ACTIONS_BOT)
        or run["head_sha"] != sha
        or run["head_branch"] != branch
    ):
        raise ValueError(f"Latest {event} run has the wrong identity")
    if event == "pull_request" and not any(
        pr["number"] == rev["pr"]
        and pr["head"]["sha"] == sha
        and pr["head"]["ref"] == branch
        and pr["base"]["sha"] == rev["base_sha"]
        and pr["base"]["ref"] == rev["base_ref"]
        for pr in run["pull_requests"]
    ):
        raise ValueError("Run does not match current PR head/base")
    return run


def _jobs(full, run, expected):
    run_id = _id(run["id"])
    attempt = _id(run["run_attempt"])
    suite = _id(run["check_suite_id"])
    jobs = _complete(
        github(f"{full}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100"),
        "jobs",
    )
    checks = _complete(
        github(f"{full}/check-suites/{suite}/check-runs?per_page=100"), "check_runs"
    )
    by_id = {check["id"]: check for check in checks}
    if len(by_id) != len(checks):
        raise ValueError("Duplicate check IDs")
    missing = expected.copy()
    for job in jobs:
        name = job["name"]
        if name not in expected:
            if full != "YOAO-Labs/YOAO":
                raise ValueError(f"Unexpected native job: {name}")
            continue
        check = by_id.get(_id(job["id"]))
        if (
            name not in missing
            or job["run_id"] != run_id
            or job["run_attempt"] != attempt
            or job["head_sha"] != run["head_sha"]
            or not _success(job)
            or not check
            or check["app"]["id"] != ACTIONS_APP
            or check["check_suite"]["id"] != suite
            or check["head_sha"] != run["head_sha"]
            or check["name"] != name
            or not _success(check)
        ):
            raise ValueError(f"Unverified job: {name}")
        missing.remove(name)
    if missing:
        raise ValueError(f"Missing jobs: {', '.join(sorted(missing))}")


def _entry(archive, name):
    if (
        sum(f.filename == name for f in archive.infolist()) != 1
        or archive.getinfo(name).file_size > 262144
    ):
        raise ValueError(f"Missing or invalid {name}")
    return archive.read(name)


def _proof(full, run, expected, number, merge):
    run_id, attempt = run["id"], run["run_attempt"]
    endpoint = f"{full}/actions/runs/{run_id}"
    accept = "application/vnd.github+json"
    if full == "YOAO-Labs/YOAO":
        page = github(f"{endpoint}/artifacts?name=ci-plan-{attempt}")
        (artifact,) = _complete(page, "artifacts")
        if (
            artifact["name"] != f"ci-plan-{attempt}"
            or artifact["expired"] is not False
            or artifact["workflow_run"]["id"] != run_id
            or artifact["workflow_run"]["head_sha"] != run["head_sha"]
            or not 0 < artifact["size_in_bytes"] <= 262144
        ):
            raise ValueError("Invalid CI plan artifact")
        data = github(
            f"{full}/actions/artifacts/{_id(artifact['id'])}/zip", accept=accept
        )
        if artifact["digest"] != "sha256:" + hashlib.sha256(data).hexdigest():
            raise ValueError("CI plan digest mismatch")
        with ZipFile(BytesIO(data)) as archive:
            plan = json.loads(_entry(archive, "ci-plan.json"))
        if (
            plan["event"] != "pull_request"
            or plan["receipt"] != f"{merge}/{run_id}/{attempt}"
        ):
            raise ValueError("CI plan did not test the current merge")
        return

    data = github(f"{endpoint}/attempts/{attempt}/logs", accept=accept)
    step = (
        "Checkout YOAO-Docs"
        if full == "YOAO-Labs/YOAO-Docs"
        else "Run actions_checkout@v4"
    )
    with ZipFile(BytesIO(data)) as archive:
        for name in sorted(expected):
            log = _entry(archive, f"{name}/2_{step}.txt").decode("utf-8-sig")
            tested = re.findall(
                r"/git log -1 --format=%H\r?\n\S+ ([a-f0-9]{40})\r?$", log, re.M
            )
            if (
                not re.match(r"\S+ ##\[group\]Run actions/checkout@v4\r?\n", log)
                or f"+{merge}:refs/remotes/pull/{number}/merge" not in log
                or tested != [merge]
            ):
                raise ValueError(f"{name} did not check out the current merge")


def _member(repo, rev):
    full = f"YOAO-Labs/{repo}"
    branch = BRANCHES[repo]
    base, head = commit_sha(rev["base_sha"]), commit_sha(rev["head_sha"])
    number, merged = rev["pr"], rev["merge_sha"]
    if rev["base_ref"] != branch:
        raise ValueError("Unexpected base branch")
    if number is None or merged is not None:
        current = github(f"{full}/branches/{branch}")
        if (
            current["name"] != branch
            or current["commit"]["sha"] != base
            or rev["checkout_sha"] != base
        ):
            raise ValueError("Frozen baseline changed")
        if number is None:
            if head != base or merged is not None:
                raise ValueError("Invalid baseline without PR")
            return []
        pr = github(f"{full}/pulls/{_id(number)}")
        if (
            pr["number"] != number
            or pr["state"] != "closed"
            or pr["merged"] is not True
            or pr["merge_commit_sha"] != commit_sha(merged)
            or pr["head"]["sha"] != head
            or pr["base"]["ref"] != branch
            or pr["base"]["repo"]["full_name"] != full
        ):
            raise ValueError("Merged PR identity changed")
        event, sha = "push", merged
    else:
        pr = _pull_request(repo, _id(number))
        merge = pr["potentialMergeCommit"]
        if (
            pr["number"] != number
            or pr["state"] != "OPEN"
            or pr["isDraft"] is not False
            or pr["mergeable"] != "MERGEABLE"
            or pr["headRepository"]["nameWithOwner"] != full
            or not pr["headRefName"]
            or pr["headRefOid"] != head
            or rev["checkout_sha"] != head
            or pr["baseRefName"] != branch
            or pr["baseRefOid"] != base
            or pr["baseRef"]["target"]["oid"] != base
            or not merge
            or [p["oid"] for p in merge["parents"]["nodes"]] != [base, head]
        ):
            raise ValueError("PR is not ready or head/base merge is stale")
        commit_sha(merge["oid"])
        event, branch, sha = "pull_request", pr["headRefName"], head

    blockers = []
    if event == "pull_request":
        try:
            _reviews(repo, pr)
        except ValueError as exc:
            blockers.append(str(exc))
    return blockers + _workflows(
        repo, rev, branch, sha, merge["oid"] if event == "pull_request" else None
    )


def _workflows(repo, rev, branch, sha, merge=None):
    full = f"YOAO-Labs/{repo}"
    event = "pull_request" if merge else "push"
    blockers = []
    for workflow, jobs in WORKFLOWS[repo].items():
        try:
            run = _run(full, workflow, event, branch, sha, rev)
            if not _success(run):
                result = run["conclusion"] or run["status"]
                run_id, attempt = _id(run["id"]), _id(run["run_attempt"])
                detail = f"{event} run {run_id}/{attempt}: {result}"
                if run["conclusion"] is None and run["status"] in {
                    "requested",
                    "queued",
                    "pending",
                    "waiting",
                    "in_progress",
                }:
                    blockers.append(PendingRun(f"{workflow}: {detail}"))
                    continue
                raise ValueError(detail)
            _jobs(full, run, jobs)
            if event == "pull_request":
                _proof(full, run, jobs, rev["pr"], merge)
        except ValueError as exc:
            blockers.append(f"{workflow}: {exc}")
    return blockers


def verify_merged_reviews(revisions):
    for repo, rev in revisions.items():
        if not rev["merge_sha"]:
            continue
        pr = _pull_request(repo, rev["pr"])
        if (
            pr["number"] != rev["pr"]
            or pr["state"] != "MERGED"
            or not pr["mergedAt"]
            or pr["headRefOid"] != rev["head_sha"]
            or pr["baseRefName"] != rev["base_ref"]
        ):
            raise ValueError(f"{repo}: merged review identity changed")
        _reviews(repo, pr)


def verify_updates(revisions):
    verify_merged_reviews(revisions)
    return {repo: _member(repo, rev) for repo, rev in revisions.items() if rev["pr"]}


def verify_defaults(inputs):
    for repo, branch in BRANCHES.items():
        rev = inputs["repositories"][repo]
        if rev["pr"] and not rev["merge_sha"]:
            raise ValueError(f"{repo}: source PR is still open")
        blockers = _workflows(repo, rev, branch, rev["base_sha"])
        if blockers:
            raise ValueError(f"{repo}/{branch}: " + "; ".join(blockers))


def assess(inputs) -> dict[str, list[str]]:
    result = {}
    try:
        revisions = inputs["repositories"]
        if revisions.keys() != BRANCHES.keys():
            raise ValueError("Expected all four repository revisions")
        for repo in BRANCHES:
            try:
                result[repo] = _member(repo, revisions[repo])
            except ValueError as exc:
                result[repo] = [str(exc)]
    except (KeyError, TypeError, AttributeError, IndexError, BadZipFile) as exc:
        raise ValueError("Malformed GitHub native evidence") from exc
    return result
