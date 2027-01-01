"""Connect approved rollout attempts to the registered group and official-only regression."""

import re

from sdk_evidence import _artifacts, _id, _read, _require, _verify_actions
import sdk_gate_state as store
import sdk_lock_proof
import sdk_native
from sdk_registry import github
from sdk_regression import inspect_regression

ROLLOUT = ".github/workflows/sdk-rollout.yml"
STEPS = {
    "Check SDK pair": {"Validate requested snapshots"},
    "Freeze SDK handoff": {"Bind approved sources to production defaults"},
    "Verify SDK releases": {"Resolve public distributions in dependency order"},
    "Resolve public locks": {"Collect approved lock changes"},
    "Propose updates": {
        "Revalidate after approval",
        "Propose verified updates without merging",
        "Seal rollout receipt",
    },
}


def latest(index):
    roots = {
        root
        for root, (_, state) in index.items()
        if state["run"] and not state["invalid"] and not state.get("completed")
    }
    found = {}
    if not roots:
        return found
    path = f"{store.ROOT}/actions/workflows/sdk-rollout.yml/runs?event=workflow_dispatch&branch=dev&status=success&per_page=100"
    page = 1
    while True:
        response = github(f"{path}&page={page}")
        runs = response["workflow_runs"]
        for run in runs:
            match = re.fullmatch(
                r"SDK (publish|refresh) for ([1-9][0-9]*)", run["display_title"]
            )
            if not match or (root := int(match[2])) not in roots:
                continue
            previous = index[root][1].get("delivery")
            if not previous or (_id(run["id"]), _id(run["run_attempt"])) > (
                previous["run"],
                previous["attempt"],
            ):
                found[root] = run
            roots.remove(root)
        if not roots or len(runs) < 100:
            return found
        page += 1


def _verify_package_trees(trees, versions):
    if not isinstance(trees, dict):
        raise ValueError("Invalid SDK handoff package trees")
    if trees.keys() == versions.keys():
        for entry in trees.values():
            if (
                not isinstance(entry, dict)
                or entry.keys() != {"repo", "path", "sha"}
                or not isinstance(entry["repo"], str)
                or not re.fullmatch(
                    r"YOAO-Labs/[A-Za-z0-9][A-Za-z0-9_.-]*", entry["repo"]
                )
                or not isinstance(entry["path"], str)
                or not re.fullmatch(
                    r"packages/[A-Za-z0-9][A-Za-z0-9_.-]*", entry["path"]
                )
                or not isinstance(entry["sha"], str)
                or not re.fullmatch(r"[0-9a-f]{40}", entry["sha"])
            ):
                raise ValueError("Invalid SDK handoff package trees")
        return
    if trees.keys() == {"YOAO", "Plugin-SDK"}:
        expected = {"YOAO": {"python-sdk"}, "Plugin-SDK": {"python", "js"}}
        for repo, dirs in expected.items():
            entry = trees[repo]
            if (
                not isinstance(entry, dict)
                or entry.keys() != dirs
                or any(
                    not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha)
                    for sha in entry.values()
                )
            ):
                raise ValueError("Invalid SDK handoff package trees")
        return
    raise ValueError("Invalid SDK handoff package trees")


def receive(state, run):
    inputs = state["inputs"]
    root = inputs["root"]
    attempt = _id(run["run_attempt"])
    _require(
        run,
        id=_id(run["id"]),
        path=ROLLOUT,
        event="workflow_dispatch",
        head_branch="dev",
        status="completed",
        conclusion="success",
    )
    for key in ("repository", "head_repository"):
        _require(run[key], full_name=store.ROOT, id=_id(run["repository"]["id"]))
    if run["head_sha"] != inputs["coordinator_sha"]:
        return None
    _verify_actions(
        run, attempt, inputs["coordinator_sha"], workflow_path=ROLLOUT, required=STEPS
    )
    name = f"sdk-delivery-{attempt}"
    artifact = _artifacts(run, attempt, wanted={name})[name]
    receipt = _read(artifact, "sdk-delivery.json")
    handoff = receipt["handoff"]
    if any(
        handoff[field] != state[field] for field in ("generation", "run", "attempt")
    ):
        return None
    if run["display_title"] != f"SDK {handoff['mode']} for {root}" or handoff[
        "mode"
    ] not in {"refresh", "publish"}:
        raise ValueError("Rollout identity does not match the approved group")
    candidate = handoff["candidate"]
    _id(candidate["id"])
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", candidate["digest"]):
        raise ValueError("Invalid original SDK bundle digest")
    versions = inputs["versions"]
    _require(
        handoff,
        root=root,
        inputs=inputs,
        versions=versions,
        baselines=baselines(inputs),
    )
    if "package_trees" in handoff:
        _verify_package_trees(handoff["package_trees"], versions)
    hashes = receipt["hashes"]
    if hashes.keys() != versions.keys() or any(
        not re.fullmatch("[0-9a-f]{64}", h) for h in hashes.values()
    ):
        raise ValueError("Invalid official distribution digests")
    updates = receipt["updates"]
    next_prs = sdk_lock_proof.members(updates, versions)
    for repo, update in updates.items():
        if update["base_sha"] != handoff["baselines"][repo]:
            raise ValueError(
                f"{repo}: update was generated against a different baseline"
            )
    if old := state.get("delivery"):
        if (
            handoff["mode"] != "refresh"
            or hashes != old["hashes"]
            or versions != old["versions"]
        ):
            raise ValueError("A refresh cannot replace the approved SDK releases")
        prior = sdk_lock_proof.members(old["updates"], versions)
        if any(
            next_prs[repo] != prior[repo] for repo in prior.keys() & next_prs.keys()
        ):
            raise ValueError("A refresh cannot replace a registered dependency PR")
        if landed := prior.keys() - next_prs.keys():
            revisions = sdk_lock_proof.verify(
                old["updates"],
                versions,
                handoff["baselines"],
                root=root,
                plugin_consumer=inputs["repositories"]["YOAO-Plugins"],
            )
            updates = updates.copy()
            for repo in landed:
                if not revisions[repo]["merge_sha"]:
                    raise ValueError(
                        f"{repo}: a refresh cannot discard an unmerged dependency PR"
                    )
                updates[repo] = old["updates"][repo]
    _require(
        github(f"{store.ROOT}/actions/runs/{run['id']}"),
        id=run["id"],
        run_attempt=attempt,
        status="completed",
        conclusion="success",
    )
    return {
        "run": run["id"],
        "attempt": attempt,
        "receipt": artifact["digest"],
        "candidate": handoff["candidate"],
        "generation": state["generation"],
        "versions": versions,
        "hashes": hashes,
        "updates": updates,
    }


def baselines(inputs):
    return {repo: rev["base_sha"] for repo, rev in inputs["repositories"].items()}


def registered_updates(state):
    delivery = state.get("delivery")
    if not delivery:
        return {}
    return {
        (repo, pr): delivery["updates"][repo]["head_sha"]
        for repo, pr in sdk_lock_proof.members(
            delivery["updates"], delivery["versions"]
        ).items()
    }


def plan(state):
    inputs = state["inputs"]
    delivery = state["delivery"]
    if inputs["versions"] != delivery["versions"]:
        raise ValueError(
            "SDK version changed after rollout; a new approved handoff is required"
        )
    bases = baselines(inputs)
    locks = sdk_lock_proof.verify(
        delivery["updates"],
        inputs["versions"],
        bases,
        root=inputs["root"],
        plugin_consumer=inputs["repositories"]["YOAO-Plugins"],
    )
    opened = {
        repo: rev["head_sha"]
        for repo, rev in locks.items()
        if rev["pr"] and not rev["merge_sha"]
    }
    checkouts = {
        repo: rev["checkout_sha"] for repo, rev in inputs["repositories"].items()
    }
    request = {
        "root": inputs["root"],
        "generation": state["generation"],
        "versions": inputs["versions"],
        "checkouts": {**bases, **opened} if opened else checkouts,
    }
    return {
        "request": request,
        "locks": locks,
        "opened": opened,
        "history": store.history({"repositories": locks}),
    }


def stop(state):
    if regression := state.get("regression"):
        store.cancel(regression["run"], store.REGRESSION)


def regression(state, current, run):
    previous = state["regression"]
    attempt = _id(run["run_attempt"])
    record = {
        "run": previous["run"],
        "attempt": attempt,
        "binding": previous["binding"],
    }
    if run["status"] != "completed":
        return record, "in_progress"
    if run["conclusion"] != "success":
        return record, "failure"
    evidence = inspect_regression(current["request"], previous["run"], attempt)
    if evidence["hashes"] != state["delivery"]["hashes"]:
        raise ValueError("Official distribution hashes changed after rollout")
    return {**record, "evidence": evidence}, "success"


def require_fresh(state, current):
    if current != plan(state):
        raise ValueError("Lock revision changed while verifying public dependencies")
    for proof, workflow in (
        (state["regression"], store.REGRESSION),
        (state, store.WORKFLOW),
    ):
        _require(
            store.run_info(proof["run"], workflow),
            status="completed",
            conclusion="success",
            run_attempt=proof["attempt"],
        )


def verdicts(state, current, report):
    sdk_native.verify_merged_reviews(state["inputs"]["repositories"])
    updates = store.Verdict.from_native(sdk_native.verify_updates(current["locks"]))
    shared = store.Verdict.from_native(report["native"])
    native = store.Verdict(
        shared.failures + updates.failures, running=shared.running + updates.running
    )
    opened = current["opened"]
    results = {(repo, sha): native for repo, sha in opened.items()}
    for repo, source in report["verdicts"].items():
        sha = state["inputs"]["repositories"][repo]["head_sha"]
        failures = source.failures + updates.failures
        if not opened and source.waiting:
            failures += (f"{repo}: locks do not match the delivered SDK versions",)
        results[repo, sha] = store.Verdict(
            failures,
            ("Waiting for the approved lock PRs to merge",) if opened else (),
            source.running + updates.running,
        )
    if not results:
        if native.blockers:
            raise ValueError("; ".join(native.blockers))
        sdk_native.verify_defaults(state["inputs"])
    return results
