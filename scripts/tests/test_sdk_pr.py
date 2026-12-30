import hashlib
import json

import pytest

import sdk_pr
import sdk_registry


VERSIONS = {
    "yoao-sdk": "0.21.0",
    "yoao-plugin-sdk": "0.2.0",
    "@yoao/plugin-sdk": "0.2.0",
}
BRANCH = "automation/sdk-0.21.0-0.2.0"
BASES = {
    "YOAO": "1" * 40,
    "Plugin-SDK": "2" * 40,
    "YOAO-Plugins": "3" * 40,
    "YOAO-Docs": "4" * 40,
}
PROTOCOL = "scripts/protocol-requirements.lock"
TRAINER = "plugins/trainer/ultralytics-yolo"
LOCK = f"{TRAINER}/uv.lock"
MANIFEST = f"{TRAINER}/manifest.json"
DOCKERFILE = f"{TRAINER}/Dockerfile"


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def manifest(lock):
    return json.dumps(
        {"extension": {"lockfile_sha256": digest(lock)}}, separators=(",", ":")
    )


def baseline_files():
    return {
        "YOAO": {
            "packages/python-sdk/pyproject.toml": '[dependency-groups]\nplugin-tests = ["yoao-plugin-sdk[inference-runtime]==0.2.0"]',
            "packages/python-sdk/uv.lock": "platform锁\n",
            "apps/api/uv.lock": "api\n",
            "apps/inference/uv.lock": "inference\n",
            "apps/training-executor/uv.lock": "training\n",
        },
        "Plugin-SDK": {PROTOCOL: f"yoao-sdk==0.21.0 --hash=sha256:{'f' * 64}\n"},
        "YOAO-Plugins": {
            "plugins/inference/example/pyproject.toml": "inference",
            "plugins/inference/example/uv.lock": "inference lock",
            f"{TRAINER}/pyproject.toml": "trainer",
            LOCK: "old",
            MANIFEST: manifest("old"),
            DOCKERFILE: f"FROM trusted\nLABEL io.yoao.plugin.manifest='{manifest('old')}'\n",
            "catalog-index.json": "[]",
            "scripts/first-party-requirements.lock": f"yoao-plugin-sdk==0.2.0 --hash=sha256:{'e' * 64}\nyoao-sdk==0.21.0 --hash=sha256:{'f' * 64}\n",
            "scripts/plugin-sdk-requirements.lock": f"yoao-plugin-sdk==0.2.0 --hash=sha256:{'e' * 64}\n",
        },
    }


class Repositories:
    def __init__(self):
        self.bases = BASES.copy()
        self.files = {
            sha: files
            for repo, files in baseline_files().items()
            if (sha := BASES[repo])
        }
        self.branches = {}
        self.commits = {}
        self.pulls = {}
        self.writes = []
        self.comparisons = {}
        self.modes = {}

    def api(self, endpoint, *, payload=None, accept=None):
        owner, repo, path = endpoint.split("/", 2)
        assert owner == "YOAO-Labs" and repo in BASES
        if payload is not None:
            self.writes.append((repo, path))
        if path.startswith("git/ref/heads/"):
            branch = path.removeprefix("git/ref/heads/")
            if branch == BRANCH:
                if repo not in self.branches:
                    raise sdk_registry.Missing(endpoint)
                sha = self.branches[repo]
            else:
                assert branch == ("dev" if repo == "YOAO" else "main")
                sha = self.bases[repo]
            return {"object": {"type": "commit", "sha": sha}}
        if path.startswith("git/trees/"):
            sha = path.removeprefix("git/trees/").removesuffix("?recursive=1")
            return {
                "sha": sha,
                "truncated": False,
                "tree": [
                    {
                        "path": name,
                        "type": "blob",
                        "mode": self.modes.get((sha, name), "100644"),
                        "sha": digest(text)[:40],
                    }
                    for name, text in self.files[sha].items()
                ],
            }
        if path == "git/trees":
            base = payload["base_tree"]
            content = {
                **self.files[base],
                **{item["path"]: item["content"] for item in payload["tree"]},
            }
            if content == self.files[base]:
                return {"sha": base}
            tree = digest(json.dumps(content, sort_keys=True))[:40]
            self.files[tree] = content
            return {"sha": tree}
        if path == "git/commits":
            head = digest(payload["tree"])[:40]
            self.files[head] = self.files[payload["tree"]]
            self.commits[head] = {
                "sha": head,
                "tree": {"sha": payload["tree"]},
                "parents": [{"sha": s} for s in payload["parents"]],
            }
            return self.commits[head]
        if path.startswith("git/commits/"):
            return self.commits[path.split("/")[-1]]
        if path == "git/refs":
            assert (
                payload["ref"] == f"refs/heads/{BRANCH}" and repo not in self.branches
            )
            self.branches[repo] = payload["sha"]
            return {}
        if path.startswith("contents/"):
            assert accept == "application/vnd.github.raw+json"
            name, sha = path.removeprefix("contents/").split("?ref=")
            return self.files[sha][name].encode()
        if path == f"pulls?state=all&head=YOAO-Labs:{BRANCH}":
            return [self.pulls[repo]] if repo in self.pulls else []
        if path == "pulls":
            assert repo not in self.pulls
            full = {"full_name": f"YOAO-Labs/{repo}"}
            self.pulls[repo] = {
                "number": 21,
                "state": "open",
                "merged": False,
                "html_url": f"https://github.com/YOAO-Labs/{repo}/pull/21",
                "body": payload["body"],
                "base": {"ref": payload["base"], "sha": self.bases[repo], "repo": full},
                "head": {
                    "ref": payload["head"],
                    "sha": self.branches[repo],
                    "repo": full.copy(),
                },
            }
            return self.pulls[repo]
        if path == "pulls/21":
            return self.pulls[repo]
        if path.startswith("compare/"):
            return {"merge_base_commit": {"sha": self.comparisons[path]}}
        raise AssertionError(endpoint)


@pytest.fixture
def repos(monkeypatch):
    service = Repositories()
    monkeypatch.setattr(sdk_registry, "github", service.api)
    return service


def protocol(root=None):
    return sdk_pr.propose(
        "Plugin-SDK", BASES["Plugin-SDK"], {PROTOCOL: "updated"}, VERSIONS, root
    )


def test_replay_reuses_branch_after_interrupted_creation(repos, monkeypatch):
    def fail_after_branch(endpoint, **kwargs):
        if endpoint.endswith("/pulls"):
            raise RuntimeError("interrupted")
        return repos.api(endpoint, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(sdk_registry, "github", fail_after_branch)
        with pytest.raises(RuntimeError, match="interrupted"):
            protocol()
    result = protocol()
    assert protocol() == result
    assert result == {
        "base_sha": BASES["Plugin-SDK"],
        "versions": VERSIONS,
        "files": {PROTOCOL: digest("updated")},
        "status": "proposed",
        "pr": 21,
        "url": "https://github.com/YOAO-Labs/Plugin-SDK/pull/21",
        "head_sha": repos.branches["Plugin-SDK"],
    }
    assert "sdk-rollout-root:" not in repos.pulls["Plugin-SDK"]["body"]
    assert len(repos.commits) == len(repos.pulls) == len(repos.branches) == 1
    repos.commits[result["head_sha"]]["tree"]["sha"] = "maintainer-edit"
    with pytest.raises(ValueError, match="overwrite"):
        protocol()


@pytest.mark.parametrize(
    "change",
    ["marker", "root", "fork", "retarget", "head", "parent", "missing", "closed"],
)
def test_replay_cannot_adopt_another_update_or_recreate_a_closed_one(repos, change):
    result = protocol(root=123)
    pull = repos.pulls["Plugin-SDK"]
    lines = pull["body"].splitlines()
    assert "<!-- sdk-rollout-root:123 -->" in lines
    assert "https://github.com/YOAO-Labs/YOAO/issues/123" in pull["body"]
    assert "sdk-integration" not in pull["body"]
    assert protocol(root=123) == result
    if change == "marker":
        pull["body"] = "\n".join(lines[:-1])
    elif change == "root":
        pull["body"] = pull["body"].replace("123", "1234")
    elif change == "fork":
        pull["head"]["repo"]["full_name"] = "elsewhere/Plugin-SDK"
    elif change == "retarget":
        pull["base"]["ref"] = "dev"
    elif change == "head":
        pull["head"]["sha"] = "b" * 40
    elif change == "parent":
        repos.commits[result["head_sha"]]["parents"] = [{"sha": "b" * 40}]
    else:
        repos.branches.clear()
        if change == "closed":
            pull["state"] = "closed"
    repos.writes.clear()
    with pytest.raises(ValueError):
        protocol(root=123)
    assert (
        not repos.branches.get("Plugin-SDK")
        or repos.branches["Plugin-SDK"] == result["head_sha"]
    )
    assert all(path == "git/trees" for _, path in repos.writes)


def test_trainer_label_only_changes_lock_digests():
    lock = "new lock\n"
    old = "a" * 64
    updated_hash = digest(lock)
    data = {
        "extension": {
            "lockfile_sha256": old,
            "target_artifacts": [{"lockfile_sha256": old}],
        }
    }
    label = json.dumps(data, separators=(",", ":"))
    source = f"FROM base@sha256:{old}\nLABEL io.yoao.plugin.manifest='{label}'\n"
    updated = label.replace(old, updated_hash)
    assert sdk_pr.trainer_dockerfile(source, updated, lock) == source.replace(
        label, updated
    )
    with pytest.raises(ValueError):
        sdk_pr.trainer_dockerfile(source, updated, "other lock")
    with pytest.raises(ValueError):
        sdk_pr.trainer_dockerfile(source, updated.replace("extension", "other"), lock)


def test_rejects_generated_workflow_dockerfile_or_non_text_before_access(monkeypatch):
    def unexpected_request(*args, **kwargs):
        pytest.fail("Unnecessary network access")

    monkeypatch.setattr(sdk_registry, "github", unexpected_request)
    for repo, files in (
        ("YOAO-Plugins", {DOCKERFILE: "RUN unexpected"}),
        ("YOAO", {".github/workflows/ci.yml": "bad"}),
        ("Plugin-SDK", {PROTOCOL: None}),
    ):
        with pytest.raises(ValueError, match="Unexpected"):
            sdk_pr.propose(repo, BASES[repo], files, VERSIONS)


@pytest.fixture
def cli(tmp_path, monkeypatch):
    monkeypatch.setenv("SDK_VERSION", VERSIONS["yoao-sdk"])
    monkeypatch.setenv("PLUGIN_VERSION", VERSIONS["yoao-plugin-sdk"])
    for repo, variable in (
        ("YOAO", "SDK_SHA"),
        ("Plugin-SDK", "PLUGIN_SHA"),
        ("YOAO-Plugins", "PLUGINS_SHA"),
    ):
        monkeypatch.setenv(variable, BASES[repo])
    receipt = tmp_path / "receipt.json"

    def run(**updates):
        for repo in baseline_files():
            (tmp_path / f"{repo}.json").write_text(json.dumps(updates.get(repo, {})))
        sdk_pr.main(
            ["--updates", str(tmp_path), "--receipt", str(receipt), "--root", "123"]
        )
        return json.loads(receipt.read_text())

    return run


def test_empty_and_identical_inputs_fingerprint_live_full_lock_inventory(repos, cli):
    original = baseline_files()
    result = cli(**{"Plugin-SDK": original["Plugin-SDK"]})
    assert result == {
        repo: {
            "base_sha": BASES[repo],
            "versions": VERSIONS,
            "files": {path: digest(content) for path, content in files.items()},
            "status": "already_current",
            "pr": None,
            "url": None,
            "head_sha": None,
        }
        for repo, files in original.items()
    }
    assert not repos.pulls and not repos.branches
    with pytest.raises(FileExistsError):
        cli()


@pytest.mark.parametrize(
    "repo,path",
    [
        ("YOAO", "packages/python-sdk/pyproject.toml"),
        ("Plugin-SDK", PROTOCOL),
        ("YOAO-Plugins", "scripts/first-party-requirements.lock"),
    ],
)
def test_empty_upload_cannot_attest_stale_public_pins(repos, cli, repo, path):
    files = repos.files[BASES[repo]]
    files[path] = files[path].replace("==0.", "==1.")
    with pytest.raises(ValueError, match="target"):
        cli()
    assert not repos.pulls


def test_cli_receipt_covers_only_actual_changes_including_derived_label(repos, cli):
    updated = {LOCK: "new", MANIFEST: manifest("new"), "catalog-index.json": "[]"}
    result = cli(**{"YOAO-Plugins": updated, "YOAO": {"apps/api/uv.lock": "新锁\n"}})
    assert result["YOAO-Plugins"]["files"] == {
        LOCK: digest("new"),
        MANIFEST: digest(manifest("new")),
        DOCKERFILE: digest(
            f"FROM trusted\nLABEL io.yoao.plugin.manifest='{manifest('new')}'\n"
        ),
    }
    assert result["YOAO"]["files"] == {"apps/api/uv.lock": digest("新锁\n")}
    assert result["Plugin-SDK"]["status"] == "already_current"
    assert repos.pulls.keys() == {"YOAO", "YOAO-Plugins"}


@pytest.mark.parametrize("when", ["before", "writing", "after"])
def test_default_advance_blocks_receipt_and_partial_retry_can_reuse_pr(
    repos, cli, tmp_path, monkeypatch, when
):
    update = {"YOAO": {"apps/api/uv.lock": "new"}}
    if when == "before":
        repos.bases["YOAO-Plugins"] = "f" * 40

    def advance(endpoint, **kwargs):
        response = repos.api(endpoint, **kwargs)
        if (when == "writing" and endpoint.endswith("/git/commits")) or (
            when == "after" and endpoint.endswith("/pulls")
        ):
            repos.bases["YOAO"] = "e" * 40
        return response

    with monkeypatch.context() as patch:
        patch.setattr(sdk_registry, "github", advance)
        with pytest.raises(ValueError, match="advanced"):
            cli(**update)
    assert not (tmp_path / "receipt.json").exists()
    if when == "after":
        repos.bases = BASES.copy()
        assert cli(**update)["YOAO"]["pr"] == 21
    else:
        assert not repos.branches and not repos.pulls
