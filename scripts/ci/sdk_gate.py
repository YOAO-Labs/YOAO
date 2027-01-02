# /// script
# requires-python = ">=3.11"
# dependencies = ["PyYAML==6.0.3", "packaging==25.0"]
# ///
"""Observe an exact integration, or reconcile all groups from the protected controller."""

import argparse
from collections import defaultdict
import json
import os
import re
import subprocess
import sys
from zipfile import BadZipFile
import zlib

import yaml

import sdk_delivery as delivery
import sdk_gate_state as store
from sdk_evidence import MissingEvidence, inspect_run
from sdk_integration import (
    BRANCHES,
    commit_sha,
    declaration,
    digest,
    open_records,
    resolve,
)
from sdk_native import assess
from sdk_registry import Missing, github
from sdk_version import SOURCE_DIRS

FAILURES = (
    AttributeError,
    BadZipFile,
    EOFError,
    IndexError,
    zlib.error,
    KeyError,
    TypeError,
    ValueError,
    RuntimeError,
    OSError,
    subprocess.CalledProcessError,
    yaml.YAMLError,
)


def live(root, previous=None):
    coordinator = github(f"{store.ROOT}/git/ref/heads/dev")["object"]["sha"]
    inputs = resolve(root, coordinator, previous=previous)["inputs"]
    if inputs["repositories"]["YOAO"]["base_sha"] != coordinator:
        raise ValueError("dev moved during resolution")
    return inputs, store.history(inputs)


def verify_public_sources(inputs, pins):
    sha = inputs["repositories"]["YOAO"]["checkout_sha"]
    for package, tag, paths in (
        ("yoao-sdk", "sdk-v", {"python-sdk": SOURCE_DIRS}),
        (
            "yoao-plugin-sdk",
            "plugin-sdk-v",
            {
                "plugin-sdk-python": {"src"},
                "plugin-sdk-js": {"src", "examples"},
            },
        ),
    ):
        version = inputs["versions"][package]
        if not re.fullmatch(r"\d+\.\d+\.\d+", version):
            raise ValueError(f"YOAO: expected a stable SDK version for {package}")
        if version != pins["public-python"][package]:
            continue
        for directory, expected in paths.items():

            def tree(ref):
                files = github(
                    f"YOAO-Labs/YOAO/contents/packages/{directory}?ref={ref}"
                )
                sources = {
                    item["name"]: commit_sha(item["sha"])
                    for item in files
                    if item["name"] in expected and item["type"] == "dir"
                }
                if sources.keys() != expected:
                    raise ValueError(f"YOAO: incomplete SDK sources in {directory}")
                return sources

            if tree(sha) != tree(f"refs/tags/{tag}{version}"):
                raise ValueError(
                    f"YOAO: {package} sources differ from the published version; bump it before merging"
                )


def public_lock_waits(packages):
    return tuple(f"Waiting for public locks: {name}" for name in sorted(packages))


def verdicts(inputs, pins, native):
    """Never waive a native, review or track failure to let a provider land first."""
    shared = store.Verdict.from_native(native)
    versions = inputs["versions"]
    public = {**pins["public-python"], **pins["public-javascript"]}
    pending = {name for name in versions if public[name] != versions[name]}
    results = {}
    for repo, rev in inputs["repositories"].items():
        if not rev["pr"] or rev["merge_sha"]:
            continue
        required = set(pending)
        if repo == "YOAO":
            required.clear()
        elif repo == "YOAO-Plugins":
            for row in pins.values():
                required.update(
                    pkg for pkg, version in row.items() if versions[pkg] != version
                )
        results[repo] = store.Verdict(
            shared.failures, public_lock_waits(required), shared.running
        )
    return results


def evaluate(inputs, history, run_id, attempt):
    pins = inspect_run(inputs, run_id, attempt)
    verify_public_sources(inputs, pins)
    native = assess(inputs)
    decisions = verdicts(inputs, pins, native)
    current = live(inputs["root"], inputs)
    if current != (inputs, history):
        raise ValueError("Integration changed while verifying evidence")
    latest = store.run_info(run_id)
    if (
        latest["run_attempt"] != attempt
        or latest["status"] != "completed"
        or latest["conclusion"] != "success"
    ):
        raise ValueError("Attempt changed while verifying evidence")
    return {"native": native, "verdicts": decisions, "released": pins}


def members(inputs):
    revisions = inputs.get("repositories") if isinstance(inputs, dict) else None
    if not isinstance(revisions, dict):
        return {}
    return {
        (repo, rev["pr"]): rev["head_sha"]
        for repo, rev in revisions.items()
        if repo in BRANCHES
        and isinstance(rev, dict)
        and rev.get("pr")
        and not rev.get("merge_sha")
    }


def registration(old, inputs, history, *, renew=False):
    if (
        old
        and not renew
        and not old["invalid"]
        and (old["inputs"], old["history"]) == (inputs, history)
    ):
        return old
    return {
        "inputs": inputs,
        "history": history,
        "generation": old["generation"] + 1 if old else 1,
        "run": None,
        "attempt": None,
        "invalid": False,
        **{k: old[k] for k in ("index_issue", "delivery") if old and k in old},
    }


def publish(targets, key, status, detail):
    errors = []
    for repo, sha in sorted(targets):
        try:
            store.check(repo, sha, key, status, detail)
        except FAILURES as exc:
            errors.append(f"{repo}: {exc}")
    if errors:
        raise RuntimeError("; ".join(errors))


def _heads(revisions):
    return {(repo, sha) for (repo, _), sha in revisions.items()}


def _supersede(root, targets):
    publish(
        targets,
        f"{root}:superseded",
        "cancelled",
        f"YOAO#{root}: this commit is no longer an active SDK validation target.",
    )


def refresh(comment, old, state, targets):
    root = state["inputs"]["root"]
    key = f"{root}:{state['generation']}"
    publish(
        targets,
        key,
        "in_progress",
        f"YOAO#{root}: waiting for the current three-repository integration.",
    )
    try:
        if comment is None and state["inputs"]["origin"] == "pr":
            state = {**state, "index_issue": store.pr_index_issue()}
        comment = store.save(comment, state)
        if old:
            store.cancel(old["run"])
            delivery.stop(old)
        run = store.dispatch(state["inputs"])
        store.save(comment, {**state, "run": run, "attempt": 1})
    except FAILURES:
        publish(
            targets, key, "failure", f"YOAO#{root}: registration or dispatch failed."
        )
        raise


def _publish_verdict(repo, sha, key, link, verdict, passed):
    message = "; ".join(verdict.blockers) or passed
    store.check(repo, sha, key, verdict.status, f"{link}: {message}")


def public_checks(comment, state, targets, key, report):
    inputs = state["inputs"]
    root = inputs["root"]
    current = delivery.plan(state)
    targets.update(current["opened"].items())
    previous = state.get("regression")
    verified = None
    binding = digest(current)
    if not previous or previous["binding"] != binding:
        merged = {
            (repo, rev["head_sha"])
            for repo, rev in current["locks"].items()
            if rev["merge_sha"]
        }
        if merged:
            merged.difference_update(_heads(members(inputs)))
            _supersede(root, merged)
            targets.difference_update(merged)
    else:
        try:
            run = store.run_info(previous["run"], store.REGRESSION)
            if run["run_attempt"] != previous["attempt"]:
                publish(
                    targets,
                    key,
                    "in_progress",
                    "Rechecking the registered public regression.",
                )
            verified = delivery.regression(state, current, run)
        except (Missing, MissingEvidence):
            pass
    if not verified:
        publish(
            targets,
            key,
            "in_progress",
            "Waiting for a fresh regression with published SDKs.",
        )
        delivery.stop(state)
        run = store.dispatch_regression(current["request"])
        record = {"binding": binding, "run": run, "attempt": 1}
        store.save(comment, {**state, "regression": record})
        return
    record, status = verified
    link = f"[Official SDK regression](https://github.com/{store.ROOT}/actions/runs/{record['run']}/attempts/{record['attempt']})"
    key = f"{key}:public:{record['run']}:{record['attempt']}"
    if status != "success":
        publish(
            targets,
            key,
            status,
            f"{link}: both the public regression and native checks are required.",
        )
        if record != state["regression"]:
            store.save(comment, {**state, "regression": record})
        return
    decisions = delivery.verdicts(state, current, report)
    updated = {**state, "regression": record}
    delivery.require_fresh(updated, current)
    if live(root, inputs) != (inputs, state["history"]):
        raise ValueError("Source group moved during public regression")
    if store.current(state) != (comment, state):
        raise ValueError("Superseded public regression")
    if not decisions:
        updated["completed"] = {
            "inputs": digest(inputs),
            "baselines": delivery.baselines(inputs),
            "request": digest(current["request"]),
            "evidence": digest(record["evidence"]),
        }
    if updated != state:
        store.save(comment, updated)
    for (repo, sha), verdict in decisions.items():
        _publish_verdict(
            repo,
            sha,
            key,
            link,
            verdict,
            "Published SDKs, native checks and reviews passed.",
        )


def reconcile(root, record, targets, conflict=False):
    comment, old = record or (None, None)
    if old and store.is_terminal(old):
        if store.is_current_schema(old) or store.is_legacy_terminal(old):
            return
    if old and not store.is_current_schema(old):
        schema = old.get("inputs", {}).get("schema_version")
        policy = old.get("inputs", {}).get("policy_version")
        publish(
            targets,
            f"{root}:unsupported",
            "failure",
            f"YOAO#{root}: active legacy or unsupported SDK registration (schema {schema}, policy {policy}) blocks reconciliation.",
        )
        raise ValueError(
            f"active legacy or unsupported SDK registration (schema={schema}, policy={policy})"
        )
    try:
        if conflict:
            raise ValueError("Conflicting SDK group membership")
        if not old:
            issue = github(f"{store.ROOT}/issues/{root}")
            if issue["author_association"] not in {"OWNER", "MEMBER", "COLLABORATOR"}:
                raise ValueError("A maintainer must register this group")
        inputs, history = live(root, old["inputs"] if old else None)
        actual = members(inputs)
        current = _heads(actual)
        targets.update(current)
        state = registration(old, inputs, history)
        if superseded := targets - current:
            superseded.difference_update(_heads(delivery.registered_updates(state)))
            _supersede(root, superseded)
            targets.difference_update(superseded)
    except FAILURES:
        publish(
            targets,
            f"{root}:invalid",
            "failure",
            f"YOAO#{root}: cannot verify registered membership or live inputs.",
        )
        if old and not old["invalid"]:
            store.save(comment, {**old, "invalid": True})
            store.cancel(old["run"])
            delivery.stop(old)
        raise

    run_id = state["run"]
    if not run_id:
        refresh(comment, old, state, targets)
        return
    key = f"{root}:{state['generation']}:{run_id}"
    try:
        try:
            run = store.run_info(run_id)
        except Missing as exc:
            raise MissingEvidence("Integration run no longer available") from exc
        attempt = run["run_attempt"]
        key += f":{attempt}"
        link = f"[YOAO#{root} · run {run_id}/{attempt}](https://github.com/{store.ROOT}/actions/runs/{run_id}/attempts/{attempt})"
        if attempt != state["attempt"]:
            publish(targets, key, "in_progress", f"{link}: rechecking the new attempt.")
            state = {**state, "attempt": attempt}
            store.save(comment, state)
        if run["status"] != "completed":
            publish(targets, key, "in_progress", f"{link}: waiting for both tracks.")
            return
        if run["conclusion"] != "success":
            publish(
                targets,
                key,
                "failure",
                f"{link}: integration did not pass. Rerun the entire workflow.",
            )
            return
        report = evaluate(inputs, history, run_id, attempt)
    except MissingEvidence:
        if store.current(state) == (comment, state):
            delivery.stop(state)
            refresh(
                comment, None, registration(state, inputs, history, renew=True), targets
            )
        return
    except FAILURES:
        publish(
            targets,
            key,
            "failure",
            f"YOAO#{root}: current evidence could not be verified.",
        )
        raise
    if store.current(state) != (comment, state):
        raise ValueError("Superseded gate generation")
    if state.get("delivery"):
        try:
            public_checks(comment, state, targets, key, report)
        except FAILURES:
            publish(
                targets,
                key,
                "failure",
                f"YOAO#{root}: public lock or regression evidence is no longer valid.",
            )
            raise
        return
    for (repo, _), sha in actual.items():
        _publish_verdict(
            repo,
            sha,
            key,
            link,
            report["verdicts"][repo],
            "Native checks, reviews and both SDK tracks passed for this stage.",
        )


def _tracked_updates(state):
    if not store.is_current_schema(state):
        raw = state.get("delivery", {}).get("updates")
        if not isinstance(raw, dict):
            return {}
        return {
            (repo, update["pr"]): update["head_sha"]
            for repo, update in raw.items()
            if repo in BRANCHES
            and isinstance(update, dict)
            and isinstance(update.get("pr"), int)
            and isinstance(update.get("head_sha"), str)
        }
    return delivery.registered_updates(state)


def discover(index):
    retired = {
        root
        for root, (_, state) in index.items()
        if store.is_terminal(state)
        and (store.is_current_schema(state) or store.is_legacy_terminal(state))
    }
    roots = index.keys() - retired
    claims = defaultdict(set)
    names = defaultdict(set)
    heads = {}
    declared = set()
    for root in roots:
        old = index[root][1]
        decl = old.get("inputs", {}).get("declaration")
        if isinstance(decl, dict) and isinstance(decl.get("id"), str):
            names[decl["id"]].add(root)
        for member in members(old.get("inputs")) | _tracked_updates(old):
            claims[member].add(root)
    for repo in BRANCHES:
        pulls = list(
            store.pages(f"YOAO-Labs/{repo}/pulls?state=open&sort=created&direction=asc")
        )
        for row in pulls:
            if (
                row["base"]["ref"] == BRANCHES[repo]
                and (row["head"]["repo"] or {}).get("full_name") == f"YOAO-Labs/{repo}"
            ):
                heads[repo, row["number"]] = commit_sha(row["head"]["sha"])
        listings = (
            open_records(repo)
            if repo == "YOAO"
            else ((r["number"], r["body"]) for r in pulls)
        )
        for number, body in listings:
            member = (repo, number)
            if repo == "YOAO" and number in retired:
                continue
            if "<!-- sdk-rollout-root:" in (body or ""):
                declared.add(member)
            try:
                marker = declaration(body)
                if marker is None and not re.search(
                    r"^sdk-integration\s*:",
                    re.sub(r"<!--.*?-->", "", body or "", flags=re.S),
                    re.M,
                ):
                    continue
            except (ValueError, yaml.YAMLError):
                marker = None
            declared.add(member)
            if repo == "YOAO":
                roots.add(number)
                claims[member].add(number)
                if marker:
                    names[marker.id].add(number)
                    for downstream, pr in marker.repositories.items():
                        claims[downstream, pr].add(number)
            elif marker:
                claims[member].update(names[marker.id])
    targets = {root: set() for root in roots}
    conflicts = set()
    by_sha = defaultdict(set)
    for member, owners in claims.items():
        if len(owners) > 1:
            conflicts.update(owners)
        if member in heads:
            target = member[0], heads[member]
            by_sha[target].update(owners)
            for root in owners:
                targets[root].add(target)
    for root in index.keys() - retired:
        old = index[root][1]
        for (repo, _), sha in members(old["inputs"]).items():
            targets[root].add((repo, sha))
            by_sha[repo, sha].add(root)
    for owners in by_sha.values():
        if len(owners) > 1:
            conflicts.update(owners)
    ordinary = set()
    orphan = set()
    for member, sha in heads.items():
        target = member[0], sha
        if not by_sha[target]:
            (orphan if member in declared else ordinary).add(target)
    return targets, conflicts, ordinary - orphan, orphan


def accept_rollout(record, run):
    comment, old = record
    proof = delivery.receive(old, run)
    if not proof:
        return record
    current = {**old, "delivery": proof}
    current.pop("regression", None)
    root = old["inputs"]["root"]
    targets = _heads(members(old["inputs"])) | _heads(
        delivery.registered_updates(current)
    )
    publish(
        targets,
        f"{root}:rollout:{proof['run']}",
        "in_progress",
        f"YOAO#{root}: verifying approved dependency updates.",
    )
    if store.current(old) != record:
        raise ValueError("Superseded rollout approval")
    _supersede(root, _heads(delivery.registered_updates(old)) - targets)
    delivery.stop(old)
    store.save(comment, current)
    return comment, current


def reconcile_all():
    if not all(
        os.environ.get(key)
        for key in (
            "GH_TOKEN",
            "SDK_INDEX_TOKEN",
            "SDK_DISPATCH_TOKEN",
            "SDK_GATE_APP_ID",
            "SDK_GATE_APP_SLUG",
            "SDK_GATE_STATE_KEY",
        )
    ):
        raise ValueError("Missing SDK gate credentials")
    if (
        os.environ.get("GITHUB_REPOSITORY") != store.ROOT
        or os.environ.get("GITHUB_REF") != "refs/heads/dev"
        or os.environ.get("GITHUB_REF_PROTECTED") != "true"
    ):
        raise ValueError("Only protected YOAO/dev can reconcile SDK groups")
    index = store.records()
    rejected = {}
    try:
        for root, run in delivery.latest(index).items():
            try:
                index[root] = accept_rollout(index[root], run)
            except FAILURES as exc:
                rejected[root] = exc
        groups, conflicts, ordinary, orphan = discover(index)
    except FAILURES:
        for root, (_, state) in index.items():
            if store.is_terminal(state) and (
                store.is_current_schema(state) or store.is_legacy_terminal(state)
            ):
                continue
            affected = members(state.get("inputs")) | _tracked_updates(state)
            publish(
                {(repo, sha) for (repo, _), sha in affected.items()},
                f"{root}:unknown",
                "failure",
                "SDK group discovery incomplete.",
            )
        raise
    errors = []
    for root, targets in sorted(groups.items()):
        try:
            if root in rejected:
                publish(
                    targets,
                    f"{root}:rollout",
                    "failure",
                    "Cannot verify approved rollout receipt.",
                )
                raise rejected[root]
            reconcile(root, index.get(root), targets, root in conflicts)
        except FAILURES as exc:
            errors.append(f"YOAO#{root}: {exc}")
    publish(
        orphan,
        "unpaired",
        "failure",
        "Missing, malformed or ambiguous SDK registration.",
    )
    publish(
        ordinary,
        "unrelated",
        "success",
        "Not applicable: no registered SDK integration.",
    )
    if errors:
        raise RuntimeError("; ".join(errors))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--root", type=int)
    parser.add_argument("--run", type=int)
    parser.add_argument("--reconcile", action="store_true")
    args = parser.parse_args()
    if args.reconcile:
        if args.root is not None or args.run is not None:
            parser.error("The controller always reconciles all groups")
        reconcile_all()
        return 0
    if not args.root or args.root < 1 or not args.run or args.run < 1:
        parser.error("Observation requires positive --root and --run IDs")
    inputs, history = live(args.root)
    attempt = store.run_info(args.run)["run_attempt"]
    report = evaluate(inputs, history, args.run, attempt)
    blockers = {repo: v.blockers for repo, v in report["verdicts"].items()}
    print(
        json.dumps(
            {
                "root": args.root,
                "run": args.run,
                "attempt": attempt,
                "integration_digest": digest(inputs),
                "native": report["native"],
                "blockers": blockers,
                "released": report["released"],
            },
            indent=2,
        )
    )
    return int(any(report["native"].values()) or any(blockers.values()))


if __name__ == "__main__":
    sys.exit(main())
