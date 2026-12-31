import json
import re

from sdk_integration import BRANCHES, commit_sha
import sdk_pr
import sdk_registry


FIELDS = {"base_sha", "versions", "files", "status", "pr", "head_sha", "url"}
CATALOG = "catalog-index.json"


def members(updates, versions) -> dict[str, int]:
    sdk_pr.version_pair(versions)
    if not isinstance(updates, dict) or updates.keys() != sdk_pr.TARGETS.keys():
        raise ValueError("Expected one SDK update receipt per code repository")
    result = {}
    for repo, update in updates.items():
        if (
            not isinstance(update, dict)
            or update.keys() != FIELDS
            or update["versions"] != versions
        ):
            raise ValueError(f"{repo}: invalid SDK update receipt or target versions")
        commit_sha(update["base_sha"])
        files = update["files"]
        if (
            not isinstance(files, dict)
            or not files
            or not all(
                isinstance(path, str)
                and sdk_pr.managed(repo, path)
                and isinstance(digest, str)
                and re.fullmatch("[0-9a-f]{64}", digest)
                for path, digest in files.items()
            )
        ):
            raise ValueError(f"{repo}: invalid SDK update fingerprints")
        number, head, url = update["pr"], update["head_sha"], update["url"]
        if update["status"] == "already_current":
            if any(value is not None for value in (number, head, url)):
                raise ValueError(f"{repo}: unexpected PR for unchanged locks")
            sdk_pr.inventory(repo, files)
        elif (
            update["status"] == "proposed"
            and type(number) is int
            and number > 0
            and url == f"https://github.com/YOAO-Labs/{repo}/pull/{number}"
            and commit_sha(head) != update["base_sha"]
        ):
            result[repo] = number
        else:
            raise ValueError(f"{repo}: invalid SDK update PR")
    return result


def _ancestor(repo, ancestor, revision):
    if ancestor != revision:
        comparison = sdk_registry.github(
            f"YOAO-Labs/{repo}/compare/{ancestor}...{revision}?per_page=1"
        )
        if comparison["merge_base_commit"]["sha"] != ancestor:
            raise ValueError(f"{repo}: {revision} does not include {ancestor}")


def _verify_source_snapshot(repo, approved_sha, current, blob, consumer):
    # The public locks suite rebuilds the catalog from the frozen checkout.
    # Only the registered consumer may change the two source-derived digests.
    merged = consumer["merge_sha"]
    _ancestor(repo, approved_sha, merged)
    for sha in {consumer["head_sha"], merged} - {current}:
        _, tree = sdk_pr.tree(repo, sha)
        if tree.get(CATALOG) != blob:
            raise ValueError("Catalog differs from the registered consumer")

    expected = json.loads(sdk_pr.contents(repo, approved_sha, CATALOG))
    actual = sdk_pr.contents(repo, current, CATALOG)
    for before, after in zip(
        expected["plugins"], json.loads(actual)["plugins"], strict=True
    ):
        if "submodule_snapshot" not in before:
            continue
        for key in ("base_sha256", "source_tree_sha256"):
            digest = after["submodule_snapshot"][key]
            if key not in before["submodule_snapshot"] or not re.fullmatch(
                "[0-9a-f]{64}", digest
            ):
                raise ValueError("Invalid plugin source digest")
            before["submodule_snapshot"][key] = digest
    if actual != (json.dumps(expected, indent=2, ensure_ascii=False) + "\n").encode():
        raise ValueError("Plugin catalog changed beyond source digests")


def _revision(repo, update, pair, current, root, plugin_consumer):
    full = f"YOAO-Labs/{repo}"
    base, number, files = update["base_sha"], update["pr"], update["files"]
    head = checkout = current
    merged = None
    if number is not None:
        head = update["head_sha"]
        pull = sdk_registry.github(f"{full}/pulls/{number}")
        sdk_pr.check_pull(repo, pull, number, head, pair, root)
        if pull["merged"] is True and pull["state"] == "closed":
            merged = commit_sha(pull["merge_commit_sha"])
            _ancestor(repo, merged, current)
        elif pull["merged"] is False and pull["state"] == "open":
            branch = sdk_registry.github(f"{full}/git/ref/heads/{pull['head']['ref']}")
            if branch["object"]["sha"] != head or pull["base"]["sha"] != current:
                raise ValueError(f"{repo}#{number}: stale update PR")
            checkout = head
        else:
            raise ValueError(f"{repo}#{number} closed without merging")
    _ancestor(repo, base, merged or current)
    _, original = sdk_pr.tree(repo, base)
    approved = original
    if number is not None:
        commit = sdk_registry.github(f"{full}/git/commits/{head}")
        if [p["sha"] for p in commit["parents"]] != [base]:
            raise ValueError(f"{repo}#{number}: wrong update parent")
        _, approved = sdk_pr.tree(repo, commit["tree"]["sha"])
        if sdk_pr.changes(repo, original, approved) != files.keys():
            raise ValueError(f"{repo}#{number}: changed file set differs from receipt")
    elif sdk_pr.inventory(repo, original) != files.keys():
        raise ValueError(f"{repo}: incomplete lock proof")
    landed = set()
    if merged is not None:
        landed = {merged, current}
    elif number is None and current != base:
        landed.add(current)
    proof_sha = checkout
    for revision in landed:
        _, live = sdk_pr.tree(repo, revision)
        if number is None and sdk_pr.inventory(repo, live) != files.keys():
            raise ValueError(
                f"{repo}: approved lock inventory changed on the default branch"
            )
        changed = {path for path in files if live.get(path) != approved[path]}
        if not changed:
            continue
        if not (
            repo == "YOAO-Plugins"
            and root
            and plugin_consumer
            and plugin_consumer["pr"]
            and plugin_consumer["merge_sha"]
            and revision == current != (merged or base)
            and changed == {CATALOG}
            and CATALOG in live
            and live[CATALOG][0] == "100644"
        ):
            raise ValueError(f"{repo}: approved locks changed on the default branch")
        proof_sha = merged or base
        _verify_source_snapshot(
            repo, proof_sha, current, live[CATALOG], plugin_consumer
        )
    if (
        any(approved[path][0] != "100644" for path in files)
        or sdk_pr.fingerprints(
            repo,
            proof_sha,
            files,
            base_sha=base,
            current_versions=update["versions"] if number is None else None,
        )
        != files
    ):
        raise ValueError(f"{repo}: SDK lock fingerprints differ from receipt")
    return {
        "pr": number,
        "base_ref": BRANCHES[repo],
        "base_sha": current,
        "checkout_sha": checkout,
        "head_sha": head,
        "merge_sha": merged,
    }


def verify(
    updates, versions, baselines, *, root=None, plugin_consumer=None
) -> dict[str, dict]:
    members(updates, versions)
    if not isinstance(baselines, dict) or baselines.keys() != BRANCHES.keys():
        raise ValueError("Expected baselines for all four SDK repositories")
    for sha in baselines.values():
        commit_sha(sha)
    pair = sdk_pr.version_pair(versions)
    revisions = {
        repo: _revision(repo, update, pair, baselines[repo], root, plugin_consumer)
        for repo, update in updates.items()
    }
    for repo in revisions:
        sdk_pr.check_base(repo, baselines[repo])
    return revisions
