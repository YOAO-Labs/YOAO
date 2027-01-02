from copy import deepcopy
import json

import pytest

import sdk_lock_proof as proof
import sdk_pr
import sdk_registry
from test_sdk_pr import (
    BASES,
    DOCKERFILE,
    LOCK,
    MANIFEST,
    PLUGIN_LOCK,
    VERSIONS,
    Repositories,
    digest,
    manifest,
)


@pytest.fixture
def repos(monkeypatch):
    service = Repositories()
    monkeypatch.setattr(sdk_registry, "github", service.api)
    return service


def proposals(repos, **changes):
    receipts = {
        "YOAO-Plugins": sdk_pr.propose(
            "YOAO-Plugins",
            BASES["YOAO-Plugins"],
            changes.get("YOAO-Plugins", {}),
            VERSIONS.copy(),
            root=123,
        )
    }
    repos.writes.clear()
    return receipts


def advance(repos, repo, sha, *, merge=False):
    previous = repos.bases[repo]
    source = previous
    if merge:
        repos.pulls[repo].update(merged=True, state="closed", merge_commit_sha=sha)
        source = repos.branches.pop(repo)
    elif repo in repos.branches:
        repos.pulls[repo]["base"]["sha"] = sha
    repos.comparisons[f"compare/{previous}...{sha}?per_page=1"] = previous
    repos.files[sha] = repos.files[source].copy()
    repos.bases[repo] = sha


def test_all_current_proves_actual_files_again_after_unrelated_push(repos):
    updates = proposals(repos)
    assert proof.members(updates, VERSIONS) == {}
    advance(repos, "YOAO-Plugins", "a" * 40)
    repos.files["a" * 40]["README.md"] = "unrelated"
    result = proof.verify(updates, VERSIONS, repos.bases)
    assert result.keys() == {"YOAO-Plugins"}
    assert result["YOAO-Plugins"] == {
        "base_ref": "main",
        "base_sha": "a" * 40,
        "pr": None,
        "checkout_sha": "a" * 40,
        "head_sha": "a" * 40,
        "merge_sha": None,
    }
    repos.files["a" * 40][PLUGIN_LOCK] = "drift"
    with pytest.raises(ValueError, match="default branch"):
        proof.verify(updates, VERSIONS, repos.bases)
    assert repos.writes == []


@pytest.mark.parametrize(
    "change",
    [
        "missing",
        "partial",
        "empty",
        "docs",
        "version",
        "status",
        "url",
        "id",
        "base",
        "path",
        "hash",
        "extra",
    ],
)
def test_schema_cannot_hide_or_substitute_an_approved_member(repos, change):
    updates = proposals(repos, **{"YOAO-Plugins": {PLUGIN_LOCK: "new"}})
    proposed = updates["YOAO-Plugins"]
    if change == "missing":
        del updates["YOAO-Plugins"]
    elif change == "partial":
        updates = proposals(repos)
        del updates["YOAO-Plugins"]["files"][PLUGIN_LOCK]
    elif change == "empty":
        proposed["files"] = {}
    elif change == "docs":
        updates["YOAO-Docs"] = proposed
    elif change == "version":
        proposed["versions"]["@yoao/plugin-sdk"] = "2.0.0"
    elif change == "status":
        proposed["status"] = "already_current"
    elif change == "url":
        proposed["url"] = "https://github.com/YOAO-Labs/YOAO/pull/21"
    elif change == "id":
        proposed["pr"] = True
    elif change == "base":
        proposed["base_sha"] = "main"
    elif change == "path":
        proposed["files"]["../uv.lock"] = "a" * 64
    elif change == "hash":
        proposed["files"][PLUGIN_LOCK] = "a" * 40
    elif change == "extra":
        proposed["approved"] = True
    with pytest.raises(ValueError):
        proof.members(updates, VERSIONS)


def test_open_update_retains_exact_head_then_squash_uses_live_default(repos):
    updates = proposals(repos, **{"YOAO-Plugins": {PLUGIN_LOCK: "new"}})
    head = repos.branches["YOAO-Plugins"]
    assert proof.members(updates, VERSIONS) == {"YOAO-Plugins": 21}
    advance(repos, "YOAO-Plugins", "a" * 40)
    result = proof.verify(updates, VERSIONS, repos.bases, root=123)
    assert result["YOAO-Plugins"] == {
        "base_ref": "main",
        "base_sha": "a" * 40,
        "pr": 21,
        "checkout_sha": head,
        "head_sha": head,
        "merge_sha": None,
    }
    advance(repos, "YOAO-Plugins", "b" * 40, merge=True)
    repos.comparisons[f"compare/{BASES['YOAO-Plugins']}...{'b' * 40}?per_page=1"] = (
        BASES["YOAO-Plugins"]
    )
    advance(repos, "YOAO-Plugins", "c" * 40)
    merged = proof.verify(updates, VERSIONS, repos.bases, root=123)["YOAO-Plugins"]
    assert merged == {
        **result["YOAO-Plugins"],
        "merge_sha": "b" * 40,
        "base_sha": "c" * 40,
        "checkout_sha": "c" * 40,
    }
    assert repos.writes == []


@pytest.mark.parametrize(
    "change",
    [
        "closed",
        "branch",
        "parent",
        "fork",
        "target",
        "root",
        "head",
        "number",
        "diff",
        "omitted",
        "mode",
        "content",
    ],
)
def test_open_pr_identity_or_unapproved_diff_blocks_adoption(repos, change):
    repo = "YOAO-Plugins"
    path = PLUGIN_LOCK
    updates = proposals(repos, **{repo: {path: "updated"}})
    pull = repos.pulls[repo]
    head = repos.branches[repo]
    if change == "closed":
        pull["state"] = "closed"
    elif change == "branch":
        repos.branches[repo] = "f" * 40
    elif change == "parent":
        repos.commits[head]["parents"].append({"sha": "e" * 40})
    elif change == "fork":
        pull["head"]["repo"] = {"full_name": "elsewhere/YOAO-Plugins"}
    elif change == "target":
        pull["base"]["ref"] = "dev"
    elif change == "root":
        pull["body"] = ""
    elif change == "head":
        pull["head"]["sha"] = "e" * 40
    elif change == "number":
        pull["number"] = 20
    elif change == "diff":
        repos.files[head][".github/workflows/plugin-python.yml"] = "unapproved"
    elif change == "omitted":
        repos.files[head]["catalog-index.json"] = "not in receipt"
    elif change == "mode":
        repos.modes[repos.commits[head]["tree"]["sha"], path] = "120000"
    elif change == "content":
        repos.files[head][path] = "unexpected"
    with pytest.raises(ValueError):
        proof.verify(updates, VERSIONS, repos.bases, root=123)
    assert not repos.writes


@pytest.mark.parametrize("change", ["base", "merge", "later", "squash", "stale"])
def test_merged_history_must_include_approved_base_and_preserve_landed_files(
    repos, change
):
    repo = "YOAO-Plugins"
    updates = proposals(repos, **{repo: {PLUGIN_LOCK: "updated"}})
    advance(repos, repo, "a" * 40, merge=True)
    advance(repos, repo, "b" * 40)
    baselines = repos.bases.copy()
    if change == "base":
        repos.comparisons[f"compare/{BASES[repo]}...{'a' * 40}?per_page=1"] = "f" * 40
    elif change == "merge":
        repos.comparisons[f"compare/{'a' * 40}...{'b' * 40}?per_page=1"] = "f" * 40
    elif change == "later":
        repos.files["b" * 40][PLUGIN_LOCK] = "reverted"
    elif change == "squash":
        repos.files["a" * 40][PLUGIN_LOCK] = "conflict edit"
    elif change == "stale":
        repos.bases[repo] = "c" * 40
    with pytest.raises(ValueError):
        proof.verify(updates, VERSIONS, baselines)


def catalog(source, *, pin="a", gitlink="f"):
    snapshot = {
        "gitlinks": {"vendor/model": gitlink * 40},
        "base_sha256": digest(source),
        "source_tree_sha256": digest(source + "vendor"),
    }
    plugin = {"lockfile_sha256": pin * 64, "submodule_snapshot": snapshot}
    return json.dumps({"plugins": [plugin]}, indent=2) + "\n"


@pytest.mark.parametrize(
    "change",
    [
        "source",
        "open",
        "unregistered",
        "lock",
        "gitlink",
        "head",
        "merge",
        "later",
        "mode",
        "invalid",
    ],
)
def test_catalog_refresh_is_bound_to_the_merged_consumer_and_preserves_pins(
    repos, change
):
    repo = "YOAO-Plugins"
    path = "catalog-index.json"
    updates = proposals(repos, **{repo: {path: catalog("original")}})
    lock, head, merged, current = (c * 40 for c in "abcd")
    advance(repos, repo, lock, merge=True)
    repos.files[head] = {path: catalog("new")}
    advance(repos, repo, merged)
    repos.files[merged][path] = catalog("new")
    advance(repos, repo, current)
    repos.comparisons[f"compare/{lock}...{current}?per_page=1"] = lock
    consumer = {"pr": 42, "head_sha": head, "merge_sha": merged}
    if change == "open":
        consumer["merge_sha"] = None
    elif change == "unregistered":
        consumer = None
    elif change in {"lock", "gitlink", "invalid"}:
        modified = {
            "lock": catalog("new", pin="0"),
            "gitlink": catalog("new", gitlink="0"),
            "invalid": catalog("new").replace(digest("new"), "invalid"),
        }[change]
        for sha in (head, merged, current):
            repos.files[sha][path] = modified
    elif change in {"head", "merge", "later"}:
        sha = {"head": head, "merge": merged, "later": current}[change]
        repos.files[sha][path] = catalog("other")
    elif change == "mode":
        repos.modes[current, path] = "120000"

    def verify():
        return proof.verify(
            updates, VERSIONS, repos.bases, root=123, plugin_consumer=consumer
        )

    if change == "source":
        assert verify()[repo]["checkout_sha"] == current
        repos.files[lock][path] = catalog("unapproved lock merge")
    with pytest.raises(ValueError):
        verify()


def inference_files(version):
    root = "plugins/inference/example"
    identity = f'name = "example"\nversion = "{version}"\n'
    project = f'[project]\n{identity}dependencies = ["yoao-sdk==0.21.0"]\n'
    locked = (
        f'[[package]]\n{identity}source = {{ editable = "." }}\n\n'
        '[[package]]\nname = "yoao-sdk"\nversion = "0.21.0"\n'
        'source = { registry = "https://pypi.org/simple" }\n'
    )
    target = {"lockfile": "uv.lock", "lockfile_sha256": digest(locked)}
    plugin = {
        "repo_path": root,
        "extension_point": "inference",
        "version": version,
        **target,
        "target_artifacts": [{"device": "cuda"}, target],
    }
    return {
        f"{root}/pyproject.toml": project,
        f"{root}/uv.lock": locked,
        proof.CATALOG: json.dumps({"plugins": [plugin]}, indent=2) + "\n",
    }


@pytest.mark.parametrize("merged", [False, True])
@pytest.mark.parametrize(
    "change",
    [
        "bump",
        "dependency",
        "registry",
        "root",
        "project",
        "target",
        "downgrade",
        "prerelease",
        "mode",
        "extra",
    ],
)
def test_only_registered_self_version_and_derived_hashes_can_move(
    repos, merged, change
):
    repo = "YOAO-Plugins"
    project = "plugins/inference/example/pyproject.toml"
    lock = "plugins/inference/example/uv.lock"
    index = proof.CATALOG
    approved = inference_files("1.0.0")
    approved["scripts/plugin-sdk-requirements.lock"] = "approved"
    updates = proposals(repos, **{repo: approved})
    advance(repos, repo, "a" * 40, merge=True)
    head = "b" * 40
    source = repos.files[head] = repos.files["a" * 40].copy()
    version = {"downgrade": "0.9.0", "prerelease": "1.1.0rc1"}.get(change, "1.1.0")
    source.update(inference_files(version))
    if change in {"dependency", "registry", "root"}:
        old, new = {
            "dependency": ("0.21.0", "0.22.0"),
            "registry": ("pypi.org", "mirror.example"),
            "root": ("1.1.0", "1.2.0"),
        }[change]
        original = source[lock]
        source[lock] = original.replace(old, new)
        source[index] = source[index].replace(digest(original), digest(source[lock]))
    elif change == "project":
        source[project] += 'requires-python = ">=3.12"\n'
    elif change == "target":
        source[index] = source[index].replace(digest(source[lock]), "a" * 64, 1)
    elif change == "extra":
        source["scripts/plugin-sdk-requirements.lock"] = "not approved"
    consumer = {"pr": 42, "head_sha": head, "merge_sha": None}
    if merged:
        consumer["merge_sha"] = "c" * 40
        advance(repos, repo, consumer["merge_sha"])
        repos.files[consumer["merge_sha"]] = source.copy()
    if change == "mode":
        repos.modes[consumer["merge_sha"] or head, project] = "120000"

    def verify():
        return proof.verify(
            updates, VERSIONS, repos.bases, root=123, plugin_consumer=consumer
        )

    if change == "bump":
        assert verify()[repo]["checkout_sha"] == repos.bases[repo]
        if not merged:
            return
        source[lock] += "unreviewed"
    with pytest.raises(ValueError):
        verify()


def test_no_change_cannot_hide_missing_projects_or_stale_contents(repos):
    updates = proposals(repos)
    repo = "YOAO-Plugins"
    incomplete = deepcopy(updates)
    for name in ("uv.lock", "pyproject.toml"):
        path = f"plugins/inference/extra/{name}"
        repos.files[BASES[repo]][path] = name
        updates[repo]["files"][path] = digest(name)
    with pytest.raises(ValueError, match="incomplete"):
        proof.verify(incomplete, VERSIONS, repos.bases)
    repos.files[BASES[repo]]["catalog-index.json"] = "stale"
    with pytest.raises(ValueError, match="fingerprints"):
        proof.verify(updates, VERSIONS, repos.bases)


def test_approved_hash_alone_cannot_authorize_dockerfile_instructions(repos):
    repo = "YOAO-Plugins"
    updates = proposals(
        repos,
        **{
            repo: {MANIFEST: manifest("new"), LOCK: "new"},
        },
    )
    assert proof.members(updates, VERSIONS) == {"YOAO-Plugins": 21}
    proof.verify(updates, VERSIONS, repos.bases, root=123)
    head = repos.branches[repo]
    repos.files[head][DOCKERFILE] += "RUN unauthorised\n"
    updates[repo]["files"][DOCKERFILE] = digest(repos.files[head][DOCKERFILE])
    with pytest.raises(ValueError, match="Dockerfile"):
        proof.verify(updates, VERSIONS, repos.bases, root=123)
