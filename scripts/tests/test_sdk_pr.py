import hashlib
import json

import pytest

import sdk_pr


@pytest.mark.parametrize("existing", [False, True])
def test_replay_reuses_branch_after_interrupted_creation(monkeypatch, existing):
    branches = {}
    pulls = []
    commits = {}
    base = "a" * 40
    branch = "refs/heads/automation/sdk-0.21.0-0.2.0"
    files = {"scripts/protocol-requirements.lock": "yoao-sdk==0.21.0"}
    if existing:
        branches[branch] = "current"
        commits["current"] = {"tree": {"sha": "updated"}, "parents": [{"sha": base}]}

    def github(path, **data):
        suffix = path.removeprefix("repos/YOAO-Labs/Plugin-SDK/")
        if suffix == "commits/main":
            return {"sha": base, "commit": {"tree": {"sha": "before"}}}
        if suffix == "git/trees":
            assert {item["path"]: item["content"] for item in data["tree"]} == files
            return {"sha": "updated"}
        if suffix.startswith("git/matching-refs/"):
            return [
                {"ref": ref, "object": {"sha": sha}} for ref, sha in branches.items()
            ]
        if suffix == "git/commits":
            sha = str(len(commits))
            commits[sha] = {
                "tree": {"sha": data["tree"]},
                "parents": [{"sha": p} for p in data["parents"]],
            }
            return {"sha": sha}
        if suffix.startswith("git/commits/"):
            return commits[suffix.split("/")[-1]]
        if suffix == "git/refs":
            assert data["ref"] not in branches
            branches[data["ref"]] = data["sha"]
            return {}
        if suffix.startswith("pulls?"):
            return pulls
        if suffix == "pulls":
            pulls.append({"html_url": f"https://example.org/{len(pulls) + 1}", **data})
            return pulls[-1]
        raise AssertionError(path)

    monkeypatch.setattr(sdk_pr, "github", github)
    for _ in range(2):
        assert (
            sdk_pr.propose("Plugin-SDK", base, files, "0.21.0-0.2.0")
            == "https://example.org/1"
        )
    assert len(pulls) == len(commits) == len(branches) == 1
    assert pulls[0]["head"] == branch.removeprefix("refs/heads/")
    assert pulls[0]["base"] == "main"
    commits[branches[branch]]["tree"]["sha"] = "maintainer-edit"
    with pytest.raises(ValueError, match="overwrite"):
        sdk_pr.propose("Plugin-SDK", base, files, "0.21.0-0.2.0")
    with pytest.raises(ValueError, match="advanced"):
        sdk_pr.propose("Plugin-SDK", "b" * 40, files, "0.21.0-0.2.0")


def test_trainer_label_only_changes_lock_digests():
    lock = "new lock\n"
    old = "a" * 64
    digest = hashlib.sha256(lock.encode()).hexdigest()
    manifest = {
        "extension": {
            "lockfile_sha256": old,
            "target_artifacts": [{"lockfile_sha256": old}],
        }
    }
    label = json.dumps(manifest, separators=(",", ":"))
    source = f"FROM base@sha256:{old}\nLABEL io.yoao.plugin.manifest='{label}'\n"
    updated = label.replace(old, digest)
    assert sdk_pr.trainer_dockerfile(source, updated, lock) == source.replace(
        label, updated
    )
    with pytest.raises(ValueError):
        sdk_pr.trainer_dockerfile(source, updated, "other lock")
    with pytest.raises(ValueError):
        sdk_pr.trainer_dockerfile(source, updated.replace("extension", "other"), lock)


def test_rejects_generated_workflow_and_ignores_empty_update(monkeypatch):
    def unexpected_request(*args, **kwargs):
        pytest.fail("Unnecessary network access")

    monkeypatch.setattr(sdk_pr, "github", unexpected_request)
    assert sdk_pr.propose("YOAO", "a" * 40, {}, "0.21.0-0.2.0") is None
    with pytest.raises(ValueError, match="Unexpected"):
        sdk_pr.propose(
            "YOAO-Plugins",
            "a" * 40,
            {"plugins/trainer/ultralytics-yolo/Dockerfile": "RUN unexpected"},
            "0.21.0-0.2.0",
        )
    with pytest.raises(ValueError, match="Unexpected"):
        sdk_pr.propose(
            "YOAO", "a" * 40, {".github/workflows/ci.yml": "bad"}, "0.21.0-0.2.0"
        )
