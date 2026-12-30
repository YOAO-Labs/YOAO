import hashlib
import json
from pathlib import Path
import sys

import pytest
import yaml

import sdk_integration as sdk


COORDINATOR = "f" * 40
BASES = {"YOAO": "1", "Plugin-SDK": "2", "YOAO-Plugins": "3", "YOAO-Docs": "4"}
HEADS = {"YOAO": "a", "Plugin-SDK": "b", "YOAO-Plugins": "c", "YOAO-Docs": "d"}
NUMBERS = {"YOAO": 10, "Plugin-SDK": 20, "YOAO-Plugins": 30, "YOAO-Docs": 40}


def block(name="feature", **repos):
    group = {"id": name}
    if repos:
        group["repositories"] = repos
    return "```yaml\n" + yaml.safe_dump({"sdk-integration": group}) + "```"


class Repositories:
    def __init__(self):
        self.root = {"pull_request": {}, "state": "open", "body": block()}
        self.bases = {repo: value * 40 for repo, value in BASES.items()}
        self.prs = {}
        self.listings = {}
        self.comparisons = {}
        self.files = {}
        for repo, number in NUMBERS.items():
            self.listings[repo] = [{"number": number, "body": block()}]
            self.prs[repo, number] = {
                "state": "open",
                "body": block(),
                "head": {
                    "sha": HEADS[repo] * 40,
                    "repo": {"full_name": f"YOAO-Labs/{repo}"},
                },
                "base": {
                    "ref": "dev" if repo == "YOAO" else "main",
                    "repo": {"full_name": f"YOAO-Labs/{repo}"},
                },
                "merged": False,
                "merge_commit_sha": "0" * 40,
            }
        for repo, path in [
            ("YOAO", "packages/python-sdk/src/yoao/_version.py"),
            ("Plugin-SDK", "packages/python/src/yoao_plugin_sdk/_version.py"),
        ]:
            for sha, version in [
                (self.bases[repo], "1.0.0"),
                (HEADS[repo] * 40, "1.1.0"),
            ]:
                self.files[repo, f"{path}?ref={sha}"] = (
                    f'__version__ = "{version}"'.encode()
                )
                if repo == "Plugin-SDK":
                    self.files[repo, f"packages/js/package.json?ref={sha}"] = (
                        json.dumps(
                            {"name": "@yoao/plugin-sdk", "version": version}
                        ).encode()
                    )

    def get(self, endpoint, *, accept=None):
        owner, repo, resource, query = endpoint.split("/", 3)
        assert owner == "YOAO-Labs"
        if resource == "issues" and repo == "YOAO" and query == "10":
            return self.root
        if resource == "pulls":
            return self.prs[repo, int(query)]
        if resource == "git":
            assert query == "ref/heads/" + ("dev" if repo == "YOAO" else "main")
            return {"object": {"type": "commit", "sha": self.bases[repo]}}
        if resource == "contents":
            assert accept == "application/vnd.github.raw+json"
            return self.files[repo, query]
        if resource == "compare":
            return {"merge_base_commit": {"sha": self.comparisons[repo, query]}}
        raise AssertionError(endpoint)

    def api(self, endpoint, **kwargs):
        if "?state=open" in endpoint:
            repo = endpoint.split("/")[1]
            page = int(endpoint.rsplit("=", 1)[1])
            return self.listings[repo][(page - 1) * 100 : page * 100]
        return self.get(endpoint, **kwargs)

    def merge(self, repo):
        self.listings[repo] = []
        self.prs[repo, NUMBERS[repo]].update(
            state="closed", merged=True, merge_commit_sha=self.bases[repo]
        )


@pytest.fixture
def data(monkeypatch):
    repos = Repositories()
    monkeypatch.setattr(sdk, "github", repos.api)
    return repos


def test_freezes_four_real_heads_not_synthetic_merges_and_reads_their_versions(data):
    snap = sdk.resolve(10, COORDINATOR)
    inputs = snap["inputs"]
    assert {r: rev["checkout_sha"] for r, rev in inputs["repositories"].items()} == {
        repo: sha * 40 for repo, sha in HEADS.items()
    }
    assert inputs["versions"] == {
        "yoao-sdk": "1.1.0",
        "yoao-plugin-sdk": "1.1.0",
        "@yoao/plugin-sdk": "1.1.0",
    }
    canonical = json.dumps(inputs, separators=(",", ":"), sort_keys=True).encode()
    assert snap["integration_digest"] == hashlib.sha256(canonical).hexdigest()
    data.listings["YOAO-Docs"].append({"number": 41, "body": block("different")})
    data.listings["YOAO-Docs"].reverse()
    assert sdk.resolve(10, COORDINATOR) == snap


def test_issue_and_omitted_repos_use_current_defaults_not_links_or_comments(data):
    data.root = {"state": "open", "body": block()}
    data.listings["Plugin-SDK"] = [{"number": 20, "body": "<!--\n" + block() + "\n-->"}]
    data.listings["YOAO-Docs"] = [{"number": 40, "body": "Related: YOAO#10"}]
    inputs = sdk.resolve(10, COORDINATOR)["inputs"]
    assert inputs["origin"] == "issue"
    for repo in ("YOAO", "Plugin-SDK", "YOAO-Docs"):
        assert inputs["repositories"][repo]["pr"] is None
        assert inputs["repositories"][repo]["checkout_sha"] == data.bases[repo]
    assert inputs["repositories"]["YOAO-Plugins"]["pr"] == 30
    assert set(inputs["versions"].values()) == {"1.0.0"}


def test_second_page_ambiguity_and_explicit_override(data):
    data.listings["Plugin-SDK"].extend(
        {"number": n, "body": None} for n in range(100, 199)
    )
    data.listings["Plugin-SDK"].append({"number": 21, "body": block()})
    with pytest.raises(ValueError, match="20, 21"):
        sdk.resolve(10, COORDINATOR)
    data.root["body"] = block(**{"Plugin-SDK": 20})
    assert (
        sdk.resolve(10, COORDINATOR)["inputs"]["repositories"]["Plugin-SDK"]["pr"] == 20
    )


@pytest.mark.parametrize("other", [block(), block("other", **{"YOAO-Docs": 40})])
def test_second_active_group_cannot_claim_members(data, other):
    data.listings["YOAO"].append({"number": 11, "body": other})
    with pytest.raises(ValueError, match="YOAO#11"):
        sdk.resolve(10, COORDINATOR)


@pytest.mark.parametrize(
    "bad",
    [
        block() + "\n" + block(),
        block(**{"Unknown": 3}),
        block(**{"Plugin-SDK": -1}),
        block(**{"YOAO-Docs": True}),
        block().replace("id: feature", "id: feature\n  id: other"),
        block().replace("id: feature", "id: feature\n  script: command"),
    ],
)
def test_invalid_root_does_not_resolve_as_an_unpaired_run(data, bad):
    data.root["body"] = bad
    with pytest.raises(ValueError):
        sdk.resolve(10, COORDINATOR)


def test_malformed_declaration_only_blocks_matching_discovery(data):
    data.listings["YOAO-Docs"].append({"number": 42, "body": block("other", bad=5)})
    assert (
        sdk.resolve(10, COORDINATOR)["inputs"]["repositories"]["YOAO-Docs"]["pr"] == 40
    )
    data.listings["YOAO-Docs"][-1]["body"] = block("feature", bad=5)
    with pytest.raises(ValueError, match="YOAO-Docs#42"):
        sdk.resolve(10, COORDINATOR)


def test_changed_explicit_registration_requires_deliberate_rebinding(data):
    previous = sdk.resolve(10, COORDINATOR)["inputs"]
    data.root["body"] = block(**{"Plugin-SDK": 21})
    with pytest.raises(ValueError, match="declaration differs"):
        sdk.resolve(10, COORDINATOR, previous=previous)


def test_partial_listing_failure_is_not_an_empty_repo(data, monkeypatch):
    def incomplete(endpoint, **kwargs):
        if "YOAO-Docs/pulls?" in endpoint:
            return {"incomplete_results": True}
        return data.api(endpoint, **kwargs)

    monkeypatch.setattr(sdk, "github", incomplete)
    with pytest.raises(ValueError, match="incomplete"):
        sdk.resolve(10, COORDINATOR)
    monkeypatch.setattr(sdk, "github", data.api)
    data.listings["YOAO-Docs"] *= 2
    with pytest.raises(ValueError, match="pagination"):
        sdk.resolve(10, COORDINATOR)


@pytest.mark.parametrize(
    "change", ["closed", "removed", "replaced", "retargeted", "fork", "invalid-sha"]
)
def test_bound_member_cannot_silently_disappear_or_move(data, change):
    previous = sdk.resolve(10, COORDINATOR)["inputs"]
    pr = data.prs["YOAO-Docs", 40]
    data.listings["YOAO-Docs"] = []
    if change == "closed":
        pr["state"] = "closed"
    elif change == "removed":
        pr["body"] = None
    elif change == "replaced":
        data.listings["YOAO-Docs"] = [{"number": 42, "body": block()}]
    elif change == "retargeted":
        pr["base"]["ref"] = "wrong"
    elif change == "fork":
        pr["head"]["repo"]["full_name"] = "other/YOAO-Docs"
    else:
        pr["head"]["sha"] = "main"
    with pytest.raises(ValueError):
        sdk.resolve(10, COORDINATOR, previous=previous)


def test_registered_discovery_survives_squash_and_proves_ancestry(data):
    previous = sdk.resolve(10, COORDINATOR)["inputs"]
    data.merge("Plugin-SDK")
    merge = "5" * 40
    data.prs["Plugin-SDK", 20]["merge_commit_sha"] = merge
    key = ("Plugin-SDK", f"{merge}...{'2' * 40}?per_page=1")
    data.comparisons[key] = "6" * 40
    with pytest.raises(ValueError, match="not included"):
        sdk.resolve(10, COORDINATOR, previous=previous)
    data.comparisons[key] = merge
    after = sdk.resolve(10, COORDINATOR, previous=previous)["inputs"]
    assert after["repositories"]["Plugin-SDK"] == {
        "pr": 20,
        "head_sha": "b" * 40,
        "merge_sha": merge,
        "base_ref": "main",
        "checkout_sha": "2" * 40,
        "base_sha": "2" * 40,
    }
    assert after["versions"]["yoao-plugin-sdk"] == "1.0.0"


def test_legacy_migration_never_overrides_active_declarations_or_open_prs(data):
    migration = "sdk-integration:\n  id: old\n  repositories:\n    Plugin-SDK: 20\n    YOAO-Plugins: 30\n    YOAO-Docs: 40"
    with pytest.raises(ValueError, match="without a declaration"):
        sdk.resolve(10, COORDINATOR, migration=migration)
    data.root.update(body="legacy links", state="closed")
    for repo in ["YOAO", "Plugin-SDK", "YOAO-Docs"]:
        data.merge(repo)
    with pytest.raises(ValueError, match="four merged"):
        sdk.resolve(10, COORDINATOR, migration=migration)
    data.merge("YOAO-Plugins")
    snap = sdk.resolve(10, COORDINATOR, migration=migration)["inputs"]
    assert snap["origin"] == "migration"
    assert {
        r: rev["checkout_sha"] for r, rev in snap["repositories"].items()
    } == data.bases


def test_version_is_read_without_importing_candidate(data):
    key = ("YOAO", f"packages/python-sdk/src/yoao/_version.py?ref={'a' * 40}")
    data.files[key] = b"__version__ = compute_version()"
    with pytest.raises(ValueError, match="literal"):
        sdk.resolve(10, COORDINATOR)


def test_policy_pairing_and_coordinator_are_part_of_identity(data, monkeypatch):
    original = sdk.resolve(10, COORDINATOR)["integration_digest"]
    assert sdk.resolve(10, "e" * 40)["integration_digest"] != original
    data.root["body"] = block(**{"YOAO-Docs": 40})
    assert sdk.resolve(10, COORDINATOR)["integration_digest"] != original
    data.root["body"] = block()
    monkeypatch.setattr(sdk, "POLICY_VERSION", 2)
    assert sdk.resolve(10, COORDINATOR)["integration_digest"] != original


@pytest.mark.parametrize("change", ["base", "head", "checkout", "digest"])
def test_cli_prevents_stale_or_tampered_evidence(
    data, tmp_path, monkeypatch, capsys, change
):
    frozen = {repo: sha * 40 for repo, sha in HEADS.items()}
    monkeypatch.setattr(
        sdk, "head", lambda path: frozen.get(Path(path).name, COORDINATOR)
    )
    snapshot = tmp_path / "snapshot.json"
    args = ["sdk_integration.py", "--root", "10"]
    monkeypatch.setattr(sys, "argv", [*args, "--output", str(snapshot)])
    sdk.main()
    monkeypatch.setattr(
        sys,
        "argv",
        [*args, "--previous", str(snapshot), "--verify-workspace", str(tmp_path)],
    )
    sdk.main()
    original = json.loads(capsys.readouterr().out)
    assert original == json.loads(snapshot.read_text())
    if change == "base":
        data.bases["YOAO"] = "9" * 40
    elif change == "head":
        data.prs["YOAO-Plugins", 30]["head"]["sha"] = "9" * 40
    elif change == "checkout":
        frozen["YOAO-Docs"] = "9" * 40
    else:
        original["inputs"]["root"] = 11
        snapshot.write_text(json.dumps(original))
    with pytest.raises(SystemExit) as exc:
        sdk.main()
    assert exc.value.code == 2
    error = capsys.readouterr().err
    assert {
        "base": "inputs changed",
        "head": "inputs changed",
        "checkout": "checkout does not match",
        "digest": "digest mismatch",
    }[change] in error
