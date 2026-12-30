from copy import deepcopy

import pytest

import sdk_lock_proof as proof
import sdk_pr
import sdk_registry
from test_sdk_pr import (
    BASES,
    DOCKERFILE,
    LOCK,
    MANIFEST,
    PROTOCOL,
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
        repo: sdk_pr.propose(
            repo, BASES[repo], changes.get(repo, {}), VERSIONS.copy(), root=123
        )
        for repo in ("YOAO", "Plugin-SDK", "YOAO-Plugins")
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
    advance(repos, "YOAO", "a" * 40)
    repos.files["a" * 40]["README.md"] = "unrelated"
    result = proof.verify(updates, VERSIONS, repos.bases)
    assert result.keys() == {"YOAO", "Plugin-SDK", "YOAO-Plugins"}
    assert result["YOAO"] == {
        "base_ref": "dev",
        "base_sha": "a" * 40,
        "pr": None,
        "checkout_sha": "a" * 40,
        "head_sha": "a" * 40,
        "merge_sha": None,
    }
    repos.files["a" * 40]["apps/training-executor/uv.lock"] = "drift"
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
    updates = proposals(repos, **{"Plugin-SDK": {PROTOCOL: "new"}})
    proposed = updates["Plugin-SDK"]
    if change == "missing":
        del updates["YOAO"]
    elif change == "partial":
        del updates["YOAO"]["files"]["packages/python-sdk/pyproject.toml"]
    elif change == "empty":
        proposed["files"] = {}
    elif change == "docs":
        updates["YOAO-Docs"] = updates["YOAO"]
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
        proposed["files"][PROTOCOL] = "a" * 40
    elif change == "extra":
        proposed["approved"] = True
    with pytest.raises(ValueError):
        proof.members(updates, VERSIONS)


def test_open_update_retains_exact_head_then_squash_uses_live_default(repos):
    updates = proposals(repos, **{"Plugin-SDK": {PROTOCOL: "new"}})
    head = repos.branches["Plugin-SDK"]
    assert proof.members(updates, VERSIONS) == {"Plugin-SDK": 21}
    advance(repos, "Plugin-SDK", "a" * 40)
    result = proof.verify(updates, VERSIONS, repos.bases, root=123)
    assert result["Plugin-SDK"] == {
        "base_ref": "main",
        "base_sha": "a" * 40,
        "pr": 21,
        "checkout_sha": head,
        "head_sha": head,
        "merge_sha": None,
    }
    advance(repos, "Plugin-SDK", "b" * 40, merge=True)
    repos.comparisons[f"compare/{BASES['Plugin-SDK']}...{'b' * 40}?per_page=1"] = BASES[
        "Plugin-SDK"
    ]
    advance(repos, "Plugin-SDK", "c" * 40)
    merged = proof.verify(updates, VERSIONS, repos.bases, root=123)["Plugin-SDK"]
    assert merged == {
        **result["Plugin-SDK"],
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
    repo = "YOAO"
    path = "apps/api/uv.lock"
    updates = proposals(repos, YOAO={path: "updated"})
    pull = repos.pulls[repo]
    head = repos.branches[repo]
    if change == "closed":
        pull["state"] = "closed"
    elif change == "branch":
        repos.branches[repo] = "f" * 40
    elif change == "parent":
        repos.commits[head]["parents"].append({"sha": "e" * 40})
    elif change == "fork":
        pull["head"]["repo"] = {"full_name": "elsewhere/YOAO"}
    elif change == "target":
        pull["base"]["ref"] = "main"
    elif change == "root":
        pull["body"] = ""
    elif change == "head":
        pull["head"]["sha"] = "e" * 40
    elif change == "number":
        pull["number"] = 20
    elif change == "diff":
        repos.files[head][".github/workflows/ci.yml"] = "unapproved"
    elif change == "omitted":
        repos.files[head]["apps/inference/uv.lock"] = "not in receipt"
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
    repo = "Plugin-SDK"
    updates = proposals(repos, **{repo: {PROTOCOL: "updated"}})
    advance(repos, repo, "a" * 40, merge=True)
    advance(repos, repo, "b" * 40)
    baselines = repos.bases.copy()
    if change == "base":
        repos.comparisons[f"compare/{BASES[repo]}...{'a' * 40}?per_page=1"] = "f" * 40
    elif change == "merge":
        repos.comparisons[f"compare/{'a' * 40}...{'b' * 40}?per_page=1"] = "f" * 40
    elif change == "later":
        repos.files["b" * 40][PROTOCOL] = "reverted"
    elif change == "squash":
        repos.files["a" * 40][PROTOCOL] = "conflict edit"
    elif change == "stale":
        repos.bases[repo] = "c" * 40
    with pytest.raises(ValueError):
        proof.verify(updates, VERSIONS, baselines)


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
            "Plugin-SDK": {PROTOCOL: "new"},
        },
    )
    assert proof.members(updates, VERSIONS) == {"Plugin-SDK": 21, "YOAO-Plugins": 21}
    proof.verify(updates, VERSIONS, repos.bases, root=123)
    head = repos.branches[repo]
    repos.files[head][DOCKERFILE] += "RUN unauthorised\n"
    updates[repo]["files"][DOCKERFILE] = digest(repos.files[head][DOCKERFILE])
    with pytest.raises(ValueError, match="Dockerfile"):
        proof.verify(updates, VERSIONS, repos.bases, root=123)
