"""GitHub I/O for the SDK gate. No candidate checkout, imports or shell evaluation."""

import base64
from dataclasses import dataclass
import hmac
import json
import os
import re
import subprocess

from sdk_integration import (
    BRANCHES,
    LEGACY_BRANCHES,
    POLICY_VERSION,
    SCHEMA_VERSION,
    commit_sha,
    digest,
)
from sdk_native import PendingRun
from sdk_registry import Missing, github

ROOT = "YOAO-Labs/YOAO"
CHECK = "SDK integration"
WORKFLOW = "sdk-integration.yml"
REGRESSION = "sdk-regression.yml"
MARKER = "<!-- sdk-gate:v1:"
PR_INDEX = "<!-- sdk-gate:pr-index -->"


@dataclass(frozen=True)
class Verdict:
    failures: tuple[str, ...]
    waiting: tuple[str, ...] = ()
    running: tuple[str, ...] = ()

    @classmethod
    def from_native(cls, native):
        failures, running = [], []
        for repo, reasons in native.items():
            for reason in reasons:
                target = running if isinstance(reason, PendingRun) else failures
                target.append(f"{repo}: {reason}")
        return cls(tuple(failures), running=tuple(running))

    @property
    def status(self):
        if self.failures:
            return "failure"
        return "in_progress" if self.waiting or self.running else "success"

    @property
    def blockers(self):
        return self.failures + self.running + self.waiting


def write(token, endpoint, payload, method="POST"):
    result = subprocess.run(
        [
            "gh",
            "api",
            "--hostname",
            "github.com",
            f"repos/{endpoint}",
            "--method",
            method,
            "--input",
            "-",
        ],
        env={**os.environ, "GH_TOKEN": os.environ[token]},
        input=json.dumps(payload).encode(),
        capture_output=True,
    )
    if result.returncode:
        raise RuntimeError(f"{method} {endpoint}: {result.stderr.decode().strip()}")
    return json.loads(result.stdout) if result.stdout else None


def pages(endpoint):
    seen = set()
    page = 1
    while True:
        rows = github(
            f"{endpoint}{'&' if '?' in endpoint else '?'}per_page=100&page={page}"
        )
        if not isinstance(rows, list):
            raise ValueError(f"Incomplete listing: {endpoint}")
        for row in rows:
            if row["id"] in seen:
                raise ValueError(f"Changed listing: {endpoint}")
            seen.add(row["id"])
            yield row
        if len(rows) < 100:
            return
        page += 1


def sign(data):
    return hmac.digest(os.environ["SDK_GATE_STATE_KEY"].encode(), data, "sha256").hex()


def is_terminal(state):
    return bool(state.get("completed") or state.get("retired"))


def is_current_schema(state):
    inputs = state.get("inputs")
    if not isinstance(inputs, dict):
        return False
    revisions = inputs.get("repositories")
    return (
        inputs.get("schema_version") == SCHEMA_VERSION
        and inputs.get("policy_version") == POLICY_VERSION
        and isinstance(revisions, dict)
        and revisions.keys() == BRANCHES.keys()
    )


def is_legacy_terminal(state):
    inputs = state.get("inputs")
    if not isinstance(inputs, dict) or not is_terminal(state):
        return False
    revisions = inputs.get("repositories")
    return (
        inputs.get("schema_version") == 1
        and isinstance(revisions, dict)
        and revisions.keys() == LEGACY_BRANCHES
    )


def encode(state):
    data = base64.b64encode(
        json.dumps(state, sort_keys=True, separators=(",", ":")).encode()
    )
    run = state["run"]
    link = (
        f"[run {run}](https://github.com/{ROOT}/actions/runs/{run})"
        if run
        else "awaiting verification"
    )
    refs = ", ".join(
        f"{repo}#{rev['pr']}"
        for repo, rev in state["inputs"]["repositories"].items()
        if rev["pr"]
    )
    if delivery := state.get("delivery"):
        refs += "".join(
            f" · [{repo}#{update['pr']}]({update['url']})"
            for repo, update in delivery["updates"].items()
            if update["pr"]
        )
    for name in ("delivery", "regression"):
        if record := state.get(name):
            number = record["run"]
            link += f" · [{name} {number}/{record['attempt']}](https://github.com/{ROOT}/actions/runs/{number})"
    if state.get("completed"):
        status = "completed"
    elif state.get("retired"):
        status = "retired"
    elif state["invalid"]:
        status = "blocked"
    elif state.get("delivery"):
        status = "verifying public dependencies"
    else:
        status = "active"
    return (
        f"**{CHECK}** · {status} · generation {state['generation']} · {link}\n\n"
        f"{refs} · `{digest(state['inputs'])}`\n\n{MARKER}{sign(data)}:{data.decode()} -->"
    )


def pr_index_issue():
    """The issue-only writer cannot post a comment on a pull request."""
    slug = os.environ["SDK_GATE_APP_SLUG"]
    matches = [
        row["number"]
        for row in pages(f"{ROOT}/issues?state=open&creator={slug}%5Bbot%5D")
        if "pull_request" not in row
        and row["user"]["type"] == "Bot"
        and row["user"]["login"] == f"{slug}[bot]"
        and (row["body"] or "").startswith(PR_INDEX)
    ]
    if len(matches) > 1:
        raise ValueError("Multiple SDK PR registration issues")
    if matches:
        return matches[0]
    return write(
        "SDK_INDEX_TOKEN",
        f"{ROOT}/issues",
        {
            "title": "SDK PR registrations",
            "body": (
                f"{PR_INDEX}\nSigned SDK registrations for YOAO pull requests. "
                "Use the original PR number for verification and rollout. "
                "Do not edit or delete registration comments."
            ),
        },
    )["number"]


def registrations(app, *, issue=None, verify_signature=True):
    endpoint = f"{ROOT}/issues/" + (f"{issue}/" if issue else "") + "comments"
    result = {}
    for row in pages(endpoint):
        author = row.get("performed_via_github_app") or {}
        if author.get("id") != app or row["user"]["type"] != "Bot":
            continue
        match = re.search(
            re.escape(MARKER) + r"([0-9a-f]{64}):([A-Za-z0-9+/=]+) -->$", row["body"]
        )
        if not match or (
            verify_signature
            and not hmac.compare_digest(match[1], sign(match[2].encode()))
        ):
            raise ValueError(f"Untrusted SDK gate record: comment {row['id']}")
        state = json.loads(base64.b64decode(match[2], validate=True))
        root = state["inputs"]["root"]
        location = state.get("index_issue", root)
        if (
            ("index_issue" in state and state["inputs"]["origin"] != "pr")
            or row["issue_url"]
            != f"https://api.github.com/repos/{ROOT}/issues/{location}"
            or root in result
        ):
            raise ValueError(f"Duplicate or misplaced SDK gate record: #{root}")
        result[root] = (row, state)
    return result


def records(issue=None):
    rows = registrations(int(os.environ["SDK_GATE_APP_ID"]), issue=issue)
    return {root: (row["id"], state) for root, (row, state) in rows.items()}


def current(state):
    root = state["inputs"]["root"]
    return records(state.get("index_issue", root)).get(root)


def save(comment, state):
    number = state.get("index_issue", state["inputs"]["root"])
    path = f"comments/{comment}" if comment else f"{number}/comments"
    return write(
        "SDK_INDEX_TOKEN",
        f"{ROOT}/issues/{path}",
        {"body": encode(state)},
        "PATCH" if comment else "POST",
    )["id"]


def history(inputs):
    fields = []
    for i, (repo, rev) in enumerate(sorted(inputs["repositories"].items())):
        if rev["pr"] and not rev["merge_sha"]:
            fields.append(f'''r{i}: repository(owner:"YOAO-Labs",name:"{repo}") {{
              pullRequest(number:{rev["pr"]}) {{ headRefOid timelineItems(last:1,
                itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT,BASE_REF_CHANGED_EVENT,CLOSED_EVENT,REOPENED_EVENT]) {{
                  nodes {{ ... on Node {{ id }} }}
                }} }} }}''')
    if not fields:
        return {}
    response = json.loads(
        subprocess.check_output(
            ["gh", "api", "graphql", "-f", "query={" + " ".join(fields) + "}"]
        )
    )
    if response.get("errors"):
        raise ValueError("Incomplete PR history")
    result = {}
    for i, (repo, rev) in enumerate(sorted(inputs["repositories"].items())):
        if rev["pr"] and not rev["merge_sha"]:
            pr = response["data"][f"r{i}"]["pullRequest"]
            if pr["headRefOid"] != rev["head_sha"]:
                raise ValueError(f"{repo}: head moved during resolution")
            result[repo] = [node["id"] for node in pr["timelineItems"]["nodes"]]
    return result


def dispatch(inputs):
    frozen = {"inputs": inputs, "integration_digest": digest(inputs)}
    return _dispatch(
        WORKFLOW,
        {
            "root": str(inputs["root"]),
            "registration": "gate:" + json.dumps(frozen, separators=(",", ":")),
        },
    )


def dispatch_regression(request):
    return _dispatch(
        REGRESSION, {"request": json.dumps(request, separators=(",", ":"))}
    )


def _dispatch(workflow, inputs):
    response = write(
        "SDK_DISPATCH_TOKEN",
        f"{ROOT}/actions/workflows/{workflow}/dispatches",
        {"ref": "dev", "return_run_details": True, "inputs": inputs},
    )
    run_id = response["workflow_run_id"]
    if type(run_id) is not int or run_id < 1:
        raise ValueError("No integration run ID returned")
    return run_id


def run_info(run_id, workflow=WORKFLOW):
    if workflow not in (WORKFLOW, REGRESSION):
        raise ValueError("Only SDK validation workflows can be tracked")
    run = github(f"{ROOT}/actions/runs/{run_id}")
    if (
        run["id"] != run_id
        or run["repository"]["full_name"] != ROOT
        or run["head_repository"]["full_name"] != ROOT
        or run["path"] != f".github/workflows/{workflow}"
        or run["head_branch"] != "dev"
        or run["event"] != "workflow_dispatch"
    ):
        raise ValueError("Not a dev SDK integration run")
    return run


def cancel(run_id, workflow=WORKFLOW):
    if not run_id:
        return
    try:
        current = run_info(run_id, workflow)
    except Missing:
        return
    if current["status"] != "completed":
        write("SDK_DISPATCH_TOKEN", f"{ROOT}/actions/runs/{run_id}/cancel", {})


def check(repo, sha, key, status, message):
    if repo not in BRANCHES or status not in {
        "in_progress",
        "failure",
        "success",
        "cancelled",
    }:
        raise ValueError("Invalid check target")
    base = f"YOAO-Labs/{repo}"
    result = github(
        f"{base}/commits/{commit_sha(sha)}/check-runs?check_name=SDK%20integration&app_id={int(os.environ['SDK_GATE_APP_ID'])}&filter=latest"
    )
    checks = [
        c
        for c in result["check_runs"]
        if c["app"]["id"] == int(os.environ["SDK_GATE_APP_ID"]) and c["name"] == CHECK
    ]
    current = max(checks, key=lambda c: c["id"], default=None)
    if status == "cancelled":
        if not current or current["status"] != "in_progress":
            return
        owner = key.partition(":")[0]
        if not (current["external_id"] or "").startswith(f"{owner}:"):
            return
        key = current["external_id"]
    if (
        current
        and key == "unrelated"
        and re.match(r"^[0-9]+:", current["external_id"] or "")
    ):
        key, status, message = (
            current["external_id"],
            "failure",
            "Registered SDK group missing from the index.",
        )
    if (
        current
        and current["external_id"] == key
        and (current["conclusion"] or current["status"]) == status
        and current["output"]["summary"] == message
    ):
        return
    payload = {
        "name": CHECK,
        "head_sha": sha,
        "external_id": key,
        "output": {"title": CHECK, "summary": message},
        "status": "in_progress",
    }
    if status != "in_progress":
        payload.update(status="completed", conclusion=status)
    if current and current["status"] == "in_progress":
        del payload["head_sha"]
        write("GH_TOKEN", f"{base}/check-runs/{current['id']}", payload, "PATCH")
    else:
        write("GH_TOKEN", f"{base}/check-runs", payload)
