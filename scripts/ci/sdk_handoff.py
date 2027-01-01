import argparse
import hashlib
import json
import os
from pathlib import Path
import re

import sdk_gate as gate
import sdk_gate_state as store
from sdk_integration import (
    BRANCHES,
    POLICY_VERSION,
    SCHEMA_VERSION,
    commit_sha,
    digest,
)
from sdk_native import verify_merged_reviews
from sdk_registry import github, package_trees, releases


def _id(value):
    if type(value) is not int or value < 1:
        raise ValueError("Expected a positive GitHub ID, generation or attempt")
    return value


def _registration(root, app, issue):
    rows = store.registrations(_id(app), issue=_id(issue), verify_signature=False)
    if root not in rows:
        raise ValueError("Missing SDK gate registration")
    row, state = rows[root]
    body = row["body"]
    return {
        "app_id": app,
        "id": _id(row["id"]),
        **({"index_issue": issue} if issue != root else {}),
        "updated_at": row["updated_at"],
        "body_sha256": hashlib.sha256(body.encode()).hexdigest(),
    }, state


def _candidate(run, attempt, sha):
    name = f"sdk-bundle-{attempt}"
    page = github(f"{store.ROOT}/actions/runs/{run}/artifacts?name={name}")
    (bundle,) = page["artifacts"]
    if (
        page["total_count"] != 1
        or bundle["name"] != name
        or bundle["workflow_run"]["id"] != run
        or bundle["workflow_run"]["head_sha"] != sha
        or bundle["expired"] is not False
        or not re.fullmatch("sha256:[a-f0-9]{64}", bundle["digest"])
    ):
        raise ValueError("Invalid candidate archive identity")
    return {"id": _id(bundle["id"]), "digest": bundle["digest"]}


def artifact_trees(release_pair):
    trees = {}
    for release in release_pair:
        bound = package_trees(release, release.sha)
        if duplicate := trees.keys() & bound.keys():
            raise ValueError(
                f"Duplicate SDK artifact tree binding: {', '.join(sorted(duplicate))}"
            )
        trees.update(bound)
    return trees


def _production(root, state):
    inputs = state["inputs"]
    mode = os.environ["MODE"]
    if (
        mode not in {"publish", "refresh"}
        or os.environ["GITHUB_REPOSITORY"] != store.ROOT
        or os.environ["GITHUB_REF"] != "refs/heads/dev"
        or os.environ["GITHUB_REF_PROTECTED"] != "true"
        or os.environ["GITHUB_EVENT_NAME"] != "workflow_dispatch"
        or not os.environ["GH_TOKEN"]
    ):
        raise ValueError(
            "SDK production requires a manual rollout on protected YOAO/dev"
        )
    if (
        _id(inputs["root"]) != root
        or inputs.get("schema_version") != SCHEMA_VERSION
        or inputs.get("policy_version") != POLICY_VERSION
        or state["invalid"] is not False
        or state.get("completed")
        or state.get("retired")
        or (state.get("delivery") and mode != "refresh")
    ):
        raise ValueError("Expected an active SDK group eligible for this rollout")
    revisions = inputs["repositories"]
    if revisions.keys() != BRANCHES.keys():
        raise ValueError("Expected all three SDK repositories")
    baselines = {name: commit_sha(rev["base_sha"]) for name, rev in revisions.items()}
    versions = inputs["versions"]
    if state.get("delivery") and state["delivery"]["versions"] != versions:
        raise ValueError("Cannot refresh a different version of a delivered group")
    if (
        inputs["coordinator_sha"] != baselines["YOAO"]
        or baselines["YOAO"] != os.environ["GITHUB_SHA"]
        or baselines["YOAO-Plugins"] != os.environ["PLUGINS_SHA"]
        or versions
        != {
            "yoao-sdk": os.environ["SDK_VERSION"],
            "yoao-plugin-sdk": os.environ["PLUGIN_VERSION"],
            "@yoao/plugin-sdk": os.environ["PLUGIN_VERSION"],
        }
    ):
        raise ValueError(
            "Staged production sources or versions differ from the registration"
        )
    consumers = {}
    for repo, rev in revisions.items():
        if rev["pr"] is not None and rev["merge_sha"] is None:
            if repo not in {"YOAO-Plugins", "YOAO-Docs"}:
                raise ValueError(f"{repo}: merge the provider before rollout")
            consumers[repo] = {
                "pr": _id(rev["pr"]),
                "head_sha": commit_sha(rev["head_sha"]),
            }
        elif rev["checkout_sha"] != baselines[repo]:
            raise ValueError(f"{repo}: non-production checkout")
        info = github(f"YOAO-Labs/{repo}")
        if (
            info["full_name"] != f"YOAO-Labs/{repo}"
            or info["default_branch"] != BRANCHES[repo]
            or rev["base_ref"] != BRANCHES[repo]
        ):
            raise ValueError(f"{repo}: unexpected default branch")
    trees = artifact_trees(releases(versions, baselines))
    if trees.keys() != versions.keys():
        raise ValueError("SDK package trees must cover every approved artifact")
    return {
        "mode": mode,
        "baselines": baselines,
        "versions": versions,
        "open_consumers": consumers,
        "package_trees": trees,
    }


def _snapshot(root, state, app):
    inputs, history = state["inputs"], state["history"]
    run, attempt = _id(state["run"]), _id(state["attempt"])
    production = _production(root, state)
    if gate.live(root, inputs) != (inputs, history):
        raise ValueError("SDK registration no longer matches live sources")
    verify_merged_reviews(inputs["repositories"])
    report = gate.evaluate(inputs, history, run, attempt)
    decisions = report["verdicts"]
    allowed = set(gate.public_lock_waits(inputs["versions"]))
    if (
        report["native"] != {repo: [] for repo in BRANCHES}
        or decisions.keys() != production["open_consumers"].keys()
        or any(
            v.failures or v.running or set(v.waiting) - allowed
            for v in decisions.values()
        )
    ):
        raise ValueError(
            "SDK rollout blocked by native checks, reviews or gate failures"
        )
    candidate = _candidate(run, attempt, inputs["coordinator_sha"])
    record, current = _registration(root, app, state.get("index_issue", root))
    if digest(current) != digest(state):
        raise ValueError("SDK registration changed during verification")
    return {
        "root": root,
        "generation": _id(state["generation"]),
        "run": run,
        "attempt": attempt,
        "inputs": inputs,
        "integration_digest": digest(inputs),
        "record": record,
        "candidate": candidate,
        **production,
    }


def freeze(root):
    if not os.environ["SDK_GATE_STATE_KEY"]:
        raise ValueError("Missing SDK gate signing key")
    comment, state = store.records()[_id(root)]
    frozen = _snapshot(root, state, _id(int(os.environ["SDK_GATE_APP_ID"])))
    if (
        frozen["record"]["id"] != comment
        or frozen["record"]["body_sha256"]
        != hashlib.sha256(store.encode(state).encode()).hexdigest()
    ):
        raise ValueError("SDK gate comment changed during freeze")
    return frozen


def verify(frozen):
    if os.environ.get("SDK_GATE_STATE_KEY"):
        raise ValueError("Use read-only credentials to recheck a frozen SDK handoff")
    root, app = _id(frozen["root"]), _id(frozen["record"]["app_id"])
    record, state = _registration(root, app, frozen["record"].get("index_issue", root))
    if record != frozen["record"]:
        raise ValueError("SDK gate comment changed after freeze")
    if digest(_snapshot(root, state, app)) != digest(frozen):
        raise ValueError("Approved SDK handoff changed; return to integration")


def main(argv=None):
    parser = argparse.ArgumentParser(allow_abbrev=False)
    commands = parser.add_subparsers(required=True, dest="command")
    create = commands.add_parser("freeze", allow_abbrev=False)
    create.add_argument("--root", type=int, required=True)
    create.add_argument("--output", type=Path, required=True)
    check = commands.add_parser("verify", allow_abbrev=False)
    check.add_argument("--input", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "freeze":
            frozen = freeze(args.root)
            with args.output.open("x", encoding="utf-8") as stream:
                print(json.dumps(frozen, sort_keys=True, indent=2), file=stream)
        else:
            verify(json.loads(args.input.read_text(encoding="utf-8")))
    except gate.FAILURES as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
