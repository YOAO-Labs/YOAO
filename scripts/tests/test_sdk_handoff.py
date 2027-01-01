from copy import deepcopy
import hashlib
import json

import pytest

import sdk_gate as gate
import sdk_gate_state as store
import sdk_handoff as handoff
import sdk_integration as integration
import sdk_registry as registry
from test_sdk_integration import NUMBERS, Repositories, block


class Group:
    def __init__(self):
        self.repos = Repositories()
        self.repos.root["body"] = block(**{"Plugin-SDK": 20})
        self.repos.merge("YOAO")
        self.repos.merge("Plugin-SDK")
        self.history = {"YOAO-Plugins": ["event-1"], "YOAO-Docs": []}
        self.latest = {"run_attempt": 2, "status": "completed", "conclusion": "success"}
        self.native = {repo: [] for repo in integration.BRANCHES}
        self.bundle = {
            "name": "sdk-bundle-2",
            "id": 91,
            "digest": "sha256:" + "b" * 64,
            "expired": False,
            "workflow_run": {"id": 111, "head_sha": self.repos.bases["YOAO"]},
        }
        self.defaults = integration.BRANCHES.copy()
        self.trees = {
            "YOAO": {"python-sdk": "a" * 40},
            "Plugin-SDK": {"js": "b" * 40, "python": "c" * 40},
        }
        self.records = []

    def register(self, **fields):
        inputs, history = gate.live(10)
        state = {
            "inputs": inputs,
            "history": history,
            "invalid": False,
            "generation": 3,
            "run": 111,
            "attempt": 2,
            **fields,
        }
        self.records = [
            {
                "performed_via_github_app": {"id": 22},
                "user": {"type": "Bot"},
                "issue_url": f"https://api.github.com/repos/{store.ROOT}/issues/10",
                "id": 33,
                "updated_at": "2026-12-01T12:00:00Z",
                "body": store.encode(state),
            }
        ]

    def api(self, endpoint, **kwargs):
        if endpoint == f"{store.ROOT}/actions/runs/111/artifacts?name=sdk-bundle-2":
            return {"total_count": 1, "artifacts": [self.bundle]}
        for repo, branch in self.defaults.items():
            if endpoint == f"YOAO-Labs/{repo}":
                return {"full_name": endpoint, "default_branch": branch}
            if (
                endpoint
                == f"YOAO-Labs/{repo}/contents/packages?ref={self.repos.bases[repo]}"
            ):
                return [
                    {"name": name, "type": "dir", "sha": sha}
                    for name, sha in self.trees[repo].items()
                ]
        return self.repos.api(endpoint, **kwargs)

    def evidence(self, inputs, run, attempt):
        if (inputs["root"], run, attempt) != (10, 111, 2):
            raise ValueError("Wrong registered attempt")
        return {
            "public-python": {"yoao-sdk": "0.9.0", "yoao-plugin-sdk": "0.9.0"},
            "public-javascript": {"@yoao/plugin-sdk": "0.9.0"},
            "distributions": {"yoao-plugin-sdk": "0.9.0"},
            "protocol-310": {"yoao-sdk": "0.9.0"},
        }


@pytest.fixture
def group(monkeypatch):
    group = Group()
    for key, value in {
        "SDK_GATE_APP_ID": "22",
        "SDK_GATE_STATE_KEY": "test-only",
        "MODE": "publish",
        "GH_TOKEN": "reader",
        "GITHUB_REPOSITORY": store.ROOT,
        "GITHUB_REF": "refs/heads/dev",
        "GITHUB_REF_PROTECTED": "true",
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_SHA": group.repos.bases["YOAO"],
        "PLUGIN_SHA": group.repos.bases["Plugin-SDK"],
        "PLUGINS_SHA": group.repos.bases["YOAO-Plugins"],
        "SDK_VERSION": "1.0.0",
        "PLUGIN_VERSION": "1.0.0",
    }.items():
        monkeypatch.setenv(key, value)
    for module in (gate, handoff, integration, registry):
        monkeypatch.setattr(module, "github", group.api)
    monkeypatch.setattr(store, "pages", lambda endpoint: deepcopy(group.records))
    monkeypatch.setattr(store, "history", lambda inputs: deepcopy(group.history))
    monkeypatch.setattr(store, "run_info", lambda run: group.latest)
    monkeypatch.setattr(gate, "inspect_run", group.evidence)
    monkeypatch.setattr(gate, "assess", lambda inputs: group.native)
    monkeypatch.setattr(handoff, "verify_merged_reviews", lambda revisions: None)
    group.register()
    return group


def test_freeze_binds_approved_defaults_separately_from_open_consumers(
    group, monkeypatch, tmp_path
):
    output = tmp_path / "handoff.json"
    handoff.main(["freeze", "--root", "10", "--output", str(output)])
    frozen = json.loads(output.read_text())
    assert [frozen[key] for key in ("root", "generation", "run", "attempt")] == [
        10,
        3,
        111,
        2,
    ]
    assert frozen["baselines"] == group.repos.bases
    assert frozen["package_trees"] == {
        "yoao-sdk": {
            "repo": "YOAO-Labs/YOAO",
            "path": "packages/python-sdk",
            "sha": "a" * 40,
        },
        "yoao-plugin-sdk": {
            "repo": "YOAO-Labs/Plugin-SDK",
            "path": "packages/python",
            "sha": "c" * 40,
        },
        "@yoao/plugin-sdk": {
            "repo": "YOAO-Labs/Plugin-SDK",
            "path": "packages/js",
            "sha": "b" * 40,
        },
    }
    assert frozen["versions"] == frozen["inputs"]["versions"]
    assert frozen["integration_digest"] == integration.digest(frozen["inputs"])
    assert frozen["open_consumers"] == {
        "YOAO-Plugins": {"pr": 30, "head_sha": "c" * 40},
        "YOAO-Docs": {"pr": 40, "head_sha": "d" * 40},
    }
    assert frozen["inputs"]["repositories"]["YOAO-Plugins"]["checkout_sha"] == "c" * 40
    assert frozen["baselines"]["YOAO-Plugins"] == "3" * 40
    assert frozen["record"]["id"] == 33
    assert (
        frozen["record"]["body_sha256"]
        == hashlib.sha256(group.records[0]["body"].encode()).hexdigest()
    )
    assert frozen["candidate"] == {"id": 91, "digest": group.bundle["digest"]}
    monkeypatch.delenv("SDK_GATE_STATE_KEY")
    monkeypatch.delenv("SDK_GATE_APP_ID")
    handoff.main(["verify", "--input", str(output)])


def test_shared_pr_issue_selects_original_root_and_rejects_relocation(
    group, monkeypatch
):
    group.register(index_issue=41)
    url = f"https://api.github.com/repos/{store.ROOT}/issues/41"
    group.records[0]["issue_url"] = url
    other = deepcopy(store.records()[10][1])
    other["inputs"]["root"] = 12
    group.records.insert(0, {**group.records[0], "id": 34, "body": store.encode(other)})
    frozen = handoff.freeze(10)
    assert frozen["root"] == 10
    assert frozen["record"]["id"] == 33
    monkeypatch.delenv("SDK_GATE_STATE_KEY")
    handoff.verify(frozen)
    group.records[1]["issue_url"] = url + "9"
    with pytest.raises(ValueError, match="misplaced"):
        handoff.verify(frozen)


def test_issue_root_and_unchanged_providers_use_only_default_sources(group):
    group.repos.root = {"state": "open", "body": block()}
    group.register()
    frozen = handoff.freeze(10)
    for repo in ("YOAO", "Plugin-SDK"):
        assert frozen["inputs"]["repositories"][repo]["pr"] is None
        assert frozen["baselines"][repo] == group.repos.bases[repo]


@pytest.mark.parametrize("repo", ["YOAO", "Plugin-SDK"])
def test_provider_must_land_even_if_its_head_matches_the_baseline(group, repo):
    pr = group.repos.prs[repo, NUMBERS[repo]]
    pr.update(state="open", merged=False)
    pr["head"]["sha"] = group.repos.bases[repo]
    group.register()
    with pytest.raises(ValueError, match="merge the provider"):
        handoff.freeze(10)


@pytest.mark.parametrize(
    "fields",
    [
        {"invalid": True},
        {"completed": {"run": 900}},
        {"delivery": {"run": 900, "attempt": 1, "updates": {}}},
        {"attempt": None},
        {"run": None},
        {"generation": 0},
    ],
)
def test_refuses_inactive_unregistered_or_already_delivered_publish(group, fields):
    group.register(**fields)
    with pytest.raises(ValueError):
        handoff.freeze(10)


def test_refresh_can_recover_delivered_but_incomplete_group(group, monkeypatch):
    versions = gate.live(10)[0]["versions"]
    group.register(
        delivery={"run": 900, "attempt": 1, "updates": {}, "versions": versions}
    )
    monkeypatch.setenv("MODE", "refresh")
    frozen = handoff.freeze(10)
    assert frozen["mode"] == "refresh"
    monkeypatch.delenv("SDK_GATE_STATE_KEY")
    monkeypatch.setenv("MODE", "publish")
    with pytest.raises(ValueError, match="eligible"):
        handoff.verify(frozen)


def test_forged_signature_cannot_produce_handoff(group, monkeypatch, tmp_path):
    monkeypatch.setenv("SDK_GATE_STATE_KEY", "wrong-key")
    output = tmp_path / "handoff.json"
    with pytest.raises(SystemExit):
        handoff.main(["freeze", "--root", "10", "--output", str(output)])
    assert not output.exists()


@pytest.mark.parametrize(
    "key,value",
    [
        ("GITHUB_SHA", "f" * 40),
        ("PLUGIN_SHA", "b" * 40),
        ("PLUGINS_SHA", "c" * 40),
        ("SDK_VERSION", "1.0.1"),
        ("PLUGIN_VERSION", "1.0.1"),
        ("MODE", "preview"),
        ("GITHUB_REF", "refs/heads/source"),
        ("GITHUB_REF_PROTECTED", "false"),
        ("GITHUB_EVENT_NAME", "pull_request"),
        ("GITHUB_REPOSITORY", "other/YOAO"),
    ],
)
def test_approval_cannot_change_sources_versions_or_context(
    group, monkeypatch, key, value
):
    frozen = handoff.freeze(10)
    monkeypatch.delenv("SDK_GATE_STATE_KEY")
    monkeypatch.setenv(key, value)
    with pytest.raises(ValueError):
        handoff.verify(frozen)


@pytest.mark.parametrize(
    "change",
    [
        "record",
        "edit",
        "duplicate",
        "app",
        "generation",
        "attempt",
        "review",
        "ci",
        "gate",
        "unrelated-wait",
        "history",
        "consumer",
        "baseline",
        "branch",
        "versions",
        "package",
        "bundle",
        "expired",
        "run",
    ],
)
def test_rechecks_all_live_facts_after_waiting(group, monkeypatch, change):
    frozen = handoff.freeze(10)
    if change == "record":
        group.records[0]["id"] += 1
    elif change == "edit":
        group.records[0]["body"] = "changed\n" + group.records[0]["body"]
    elif change == "duplicate":
        group.records.append(deepcopy(group.records[0]))
    elif change == "app":
        group.records[0]["performed_via_github_app"]["id"] += 1
    elif change == "generation":
        group.register(generation=4)
    elif change == "attempt":
        group.latest["run_attempt"] += 1
    elif change == "review":
        group.native["YOAO-Docs"].append("Dismissed approval")
    elif change == "ci":
        group.native["YOAO"].append("Failed push")
    elif change in ("gate", "unrelated-wait"):
        verdict = (
            store.Verdict(("CI failed",), ("Waiting for public locks: yoao-sdk",))
            if change == "gate"
            else store.Verdict((), ("Waiting for public locks: unknown",))
        )
        monkeypatch.setattr(
            gate,
            "verdicts",
            lambda *a: {"YOAO-Docs": store.Verdict(()), "YOAO-Plugins": verdict},
        )
    elif change == "history":
        group.history["YOAO-Docs"].append("force-pushed-back")
    elif change == "consumer":
        group.repos.prs["YOAO-Plugins", 30]["head"]["sha"] = "e" * 40
    elif change == "baseline":
        group.repos.bases["YOAO-Docs"] = "e" * 40
    elif change == "branch":
        group.defaults["YOAO-Docs"] = "other"
    elif change == "versions":
        group.repos.files[
            "YOAO", "packages/python-sdk/src/yoao/_version.py?ref=" + "1" * 40
        ] = b'__version__ = "1.1.0"'
    elif change == "package":
        group.trees["Plugin-SDK"]["python"] = "d" * 40
    elif change == "bundle":
        group.bundle["digest"] = "sha256:" + "e" * 64
    elif change == "expired":
        group.bundle["expired"] = True
    else:
        frozen["run"] = 222
    monkeypatch.delenv("SDK_GATE_STATE_KEY")
    with pytest.raises(ValueError):
        handoff.verify(frozen)


def test_superseded_during_evaluation_cannot_freeze(group, monkeypatch):
    def supersede(inputs):
        group.register(generation=4)
        return group.native

    monkeypatch.setattr(gate, "assess", supersede)
    with pytest.raises(ValueError, match="changed during"):
        handoff.freeze(10)


@pytest.mark.parametrize(
    "changed_dir",
    ["python-sdk", "plugin-sdk-python", "plugin-sdk-js"],
)
def test_two_releases_in_yoao_preserve_all_three_trees_and_invalidate_on_any_change(
    group, monkeypatch, changed_dir
):
    group.trees["YOAO"] = {
        "python-sdk": "a" * 40,
        "plugin-sdk-python": "c" * 40,
        "plugin-sdk-js": "b" * 40,
    }
    monkeypatch.setattr(
        handoff,
        "releases",
        lambda versions, baselines: registry.releases(
            versions, baselines, monorepo=True
        ),
    )
    frozen = handoff.freeze(10)
    assert frozen["package_trees"] == {
        "yoao-sdk": {
            "repo": "YOAO-Labs/YOAO",
            "path": "packages/python-sdk",
            "sha": "a" * 40,
        },
        "yoao-plugin-sdk": {
            "repo": "YOAO-Labs/YOAO",
            "path": "packages/plugin-sdk-python",
            "sha": "c" * 40,
        },
        "@yoao/plugin-sdk": {
            "repo": "YOAO-Labs/YOAO",
            "path": "packages/plugin-sdk-js",
            "sha": "b" * 40,
        },
    }
    monkeypatch.delenv("SDK_GATE_STATE_KEY")
    handoff.verify(frozen)
    group.trees["YOAO"][changed_dir] = "e" * 40
    with pytest.raises(ValueError, match="Approved SDK handoff changed"):
        handoff.verify(frozen)


def test_duplicate_artifact_binding_cannot_silently_overwrite(group):
    dup = registry.Release(
        repo="YOAO-Labs/YOAO",
        package="yoao-sdk",
        version="1.0.0",
        sha=group.repos.bases["YOAO"],
        tag="sdk-v1.0.0",
        artifacts=(("yoao-sdk", "packages/python-sdk"),),
        target="pypi",
        release_input="create_github_release",
    )
    with pytest.raises(ValueError, match="Duplicate SDK artifact tree binding"):
        handoff.artifact_trees((dup, dup))
