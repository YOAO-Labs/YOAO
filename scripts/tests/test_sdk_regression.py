import base64
from copy import deepcopy
from dataclasses import replace
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from types import SimpleNamespace
from zipfile import ZIP_DEFLATED, ZipFile

from packaging.version import Version
import pytest

import sdk_evidence as evidence
import sdk_integration
from sdk_pins import Pin
import sdk_registry
import sdk_regression as regression
from sdk_released import PLATFORM, PLUGIN, PYPI
from sdk_regression import JS, REPO, WORKFLOW


VERSIONS = {PLATFORM: "1.2.3", PLUGIN: "4.5.6", JS: "4.5.6"}
BASES = {name: str(i) * 40 for i, name in enumerate(sdk_integration.BRANCHES, 1)}
SHA = BASES["YOAO"]
PR = "e" * 40
RUN = f"{REPO}/actions/runs/18"
HASHES = {pkg: sha256(pkg.encode()).hexdigest() for pkg in VERSIONS}
INTEGRITY = "sha512-" + base64.b64encode(b"n" * 64).decode()


@pytest.fixture
def group():
    return dict(root=42, generation=3, versions=VERSIONS.copy(), checkouts=BASES.copy())


@pytest.fixture
def api(monkeypatch):
    repository = dict(full_name=REPO, id=11)
    data = {
        RUN: dict(
            id=18,
            run_attempt=2,
            path=WORKFLOW,
            event="workflow_dispatch",
            status="completed",
            conclusion="success",
            head_branch="dev",
            head_sha=SHA,
            repository=repository,
            head_repository=repository.copy(),
        ),
        f"{REPO}/commits/{PR}/pulls?per_page=100": [
            {
                "state": "open",
                "base": dict(ref="dev", sha=SHA, repo=repository),
                "head": dict(sha=PR, repo=repository.copy()),
            }
        ],
        **{
            f"YOAO-Labs/{repo}/git/ref/heads/{branch}": {
                "object": {"type": "commit", "sha": BASES[repo]}
            }
            for repo, branch in sdk_integration.BRANCHES.items()
        },
    }
    for commit in (SHA, PR):
        data[
            f"{REPO}/contents/packages/python-sdk/src/yoao/_version.py?ref={commit}"
        ] = b'__version__ = "1.2.3"'
        data[
            f"{REPO}/contents/packages/plugin-sdk-python/src/yoao_plugin_sdk/_version.py?ref={commit}"
        ] = b'__version__ = "4.5.6"'
        data[f"{REPO}/contents/packages/plugin-sdk-js/package.json?ref={commit}"] = (
            b'{"name":"@yoao/plugin-sdk","version":"4.5.6"}'
        )

    def read(path, *, accept=None):
        return data[path]

    for module in (sdk_registry, sdk_integration, evidence):
        monkeypatch.setattr(module, "github", read)
    monkeypatch.setenv("GITHUB_WORKFLOW_REF", f"{REPO}/{WORKFLOW}@refs/heads/dev")
    monkeypatch.setenv("GITHUB_SHA", SHA)
    monkeypatch.setenv("GITHUB_REF", "refs/heads/dev")
    monkeypatch.setenv("GITHUB_RUN_ID", "18")
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "2")

    def releases(versions, bases):
        return [(PLATFORM, bases["YOAO"]), (PLUGIN, bases["YOAO"])]

    def verified(release):
        pkg, sha = release
        proofs = {pkg: {"sha": sha, "sha256": HASHES[pkg]}}
        if pkg == PLUGIN:
            proofs[JS] = {"sha256": HASHES[JS], "integrity": INTEGRITY}
        return pkg.encode(), proofs

    monkeypatch.setattr(sdk_registry, "releases", releases, raising=False)
    monkeypatch.setattr(sdk_registry, "verified_release", verified, raising=False)
    return data


@pytest.mark.parametrize(
    "field,value",
    [
        ("root", True),
        ("generation", 0),
        ("generation", 2.0),
        ("ref", "main"),
        ("versions", {**VERSIONS, PLATFORM: "1.2.3?next=bad"}),
        ("versions", {**VERSIONS, PLUGIN: "4.5.7"}),
        ("versions", {**VERSIONS, JS: "4.5.6rc1", PLUGIN: "4.5.6rc1"}),
        ("versions", {**VERSIONS, "other": "1.2.3"}),
        ("checkouts", {**BASES, "YOAO": SHA + "\nREF=main"}),
        ("checkouts", {**BASES, "YOAO-Docs": "main"}),
        ("checkouts", {**BASES, "other": PR}),
        ("checkouts", {k: v for k, v in BASES.items() if k != "YOAO-Docs"}),
    ],
)
def test_invalid_inputs_never_reach_github(group, field, value, monkeypatch):
    monkeypatch.setattr(sdk_registry, "github", lambda *args: pytest.fail("unsafe ref"))
    group[field] = value
    with pytest.raises(ValueError):
        regression._freeze(group)


@pytest.mark.parametrize("change", ["fork", "base", "closed", "advanced", "version"])
def test_checkout_must_be_a_live_same_repo_consumer(group, api, change):
    group["checkouts"]["YOAO"] = PR
    pull = api[f"{REPO}/commits/{PR}/pulls?per_page=100"][0]
    if change == "fork":
        pull["head"]["repo"]["full_name"] = "someone/YOAO"
    elif change == "base":
        pull["base"]["ref"] = "other"
    elif change == "closed":
        pull["state"] = "closed"
    elif change == "advanced":
        pull["head"]["sha"] = "a" * 40
    else:
        group["versions"][PLATFORM] = "1.2.4"
    with pytest.raises(ValueError):
        regression._freeze(group)


@pytest.fixture
def hosted(group, api, monkeypatch):
    def publish(record):
        buf = BytesIO()
        with ZipFile(buf, "w", compression=ZIP_DEFLATED) as archive:
            archive.writestr(regression.SNAPSHOT, json.dumps(record))
        data = buf.getvalue()
        api[f"{REPO}/actions/artifacts/31/zip"] = data
        api["artifact"] = dict(
            id=31, size_in_bytes=len(data), digest="sha256:" + sha256(data).hexdigest()
        )

    def artifacts(run, attempt, *, wanted):
        if not api.get("artifact"):
            raise evidence.MissingEvidence("expired")
        return {"sdk-regression-2": api["artifact"]}

    def jobs(run, attempt, sha, *, workflow_path, required):
        if workflow_path != WORKFLOW or not required.keys() <= api["passed"]:
            raise ValueError("Some required jobs did not succeed")

    monkeypatch.setattr(evidence, "_artifacts", artifacts)
    monkeypatch.setattr(evidence, "_verify_actions", jobs)
    record = regression._freeze(group)
    api["passed"] = {
        "Freeze SDK regression",
        f"Revalidate {sdk_integration.digest(record)}",
        *(f"Official {s['id']}" for s in evidence.CANDIDATE),
        "Official attribute-qc",
    }
    publish(record)
    return SimpleNamespace(group=group, api=api, record=record, publish=publish)


def test_default_branch_proof_returns_only_published_hashes(hosted):
    proof = regression.inspect_regression(hosted.group, 18, 2)
    assert json.loads(json.dumps(proof))["hashes"] == HASHES
    assert proof["digest"] == sdk_integration.digest(hosted.record)


def test_consumer_head_does_not_replace_default_release_origin(group, api):
    group["checkouts"]["YOAO"] = PR
    record = regression._freeze(group)
    assert record["inputs"]["repositories"]["YOAO"] == {
        "checkout_sha": PR,
        "base_sha": SHA,
    }
    assert record["tags"][PLATFORM] == SHA
    api[f"{REPO}/git/ref/heads/dev"]["object"]["sha"] = "a" * 40
    api[f"{REPO}/commits/{PR}/pulls?per_page=100"][0]["base"]["sha"] = "a" * 40
    with pytest.raises(ValueError, match="stale"):
        regression._freeze(group)


@pytest.mark.parametrize(
    "change",
    [
        "workflow",
        "fork",
        "branch",
        "attempt",
        "run",
        "event",
        "generation",
        "root",
        "PR",
        "replaced",
        "invalid-hash",
        "tampered",
        "oversized",
        "docs",
        "failed",
    ],
)
def test_regression_proof_rejects_wrong_run_receipt_or_suite(hosted, change):
    api, group, record = hosted.api, hosted.group, deepcopy(hosted.record)
    run = api[RUN]
    if change == "workflow":
        run["path"] = ".github/workflows/sdk-rollout.yml"
    elif change == "fork":
        run["head_repository"]["id"] = 12
    elif change == "branch":
        run["head_branch"] = "preview"
    elif change == "attempt":
        run["run_attempt"] = 3
    elif change == "run":
        run["id"] = 19
    elif change == "event":
        run["event"] = "pull_request"
    elif change in {"generation", "root"}:
        group[change] += 1
    elif change == "PR":
        group["checkouts"]["YOAO"] = PR
    elif change in {"replaced", "invalid-hash", "oversized"}:
        record["hashes"][PLUGIN] = {
            "replaced": "f" * 64,
            "invalid-hash": "",
            "oversized": "f" * 70000,
        }[change]
        hosted.publish(record)
    elif change == "tampered":
        api["artifact"]["digest"] = "sha256:" + "f" * 64
    elif change == "docs":
        api["passed"].remove("Official documentation")
    else:
        run["conclusion"] = "failure"
    with pytest.raises(ValueError):
        regression.inspect_regression(group, 18, 2)


def test_expired_regression_is_replaceable_not_a_pass(hosted):
    del hosted.api["artifact"]
    with pytest.raises(evidence.MissingEvidence):
        regression.inspect_regression(hosted.group, 18, 2)


@pytest.fixture
def pins(tmp_path):
    return {
        pkg: Pin(
            pkg,
            Version(VERSIONS[pkg]),
            tmp_path / f"{pkg.replace('-', '_')}-{VERSIONS[pkg]}-py3-none-any.whl",
            HASHES[pkg],
            False,
        )
        for pkg in (PLATFORM, PLUGIN)
    }


def test_application_metadata_allows_only_clean_editable_platform_without_plugin_tests(
    pins, tmp_path
):
    path = "../../packages/python-sdk"
    (tmp_path / "pyproject.toml").write_text(
        f'[tool.uv.sources]\nyoao-sdk={{path="{path}",editable=true}}\n'
    )
    source = f'[[package]]\nname="yoao-sdk"\nsource={{editable="{path}"}}\n'
    lock = tmp_path / "uv.lock"
    lock.write_text(source)
    regression._project(tmp_path, pins, editable=path)
    legacy_group = (
        source
        + '[package.metadata.requires-dev]\nplugin-tests=[{name="yoao-plugin-sdk",extras=["inference-runtime"],specifier="==4.5.6"}]\n'
    )
    for bad in (
        legacy_group,
        source.replace(path, "../sdk"),
        source
        + '[[package]]\nname="yoao-plugin-sdk"\nversion="4.5.6"\nsource={registry="https://pypi.org/simple"}\n',
        source + source,
    ):
        lock.write_text(bad)
        with pytest.raises(ValueError):
            regression._project(tmp_path, pins, editable=path)


def test_plugin_locks_reject_alternate_sdk_sources_and_repacked_wheels(tmp_path, pins):
    project = tmp_path / "pyproject.toml"
    config = '[project]\nname="plugin"\ndependencies=["yoao-plugin-sdk==4.5.6", "yoao-sdk==1.2.3"]\n'
    project.write_text(config)
    lock = tmp_path / "uv.lock"
    original = "".join(
        f'[[package]]\nname="{pkg}"\nversion="{pin.version}"\nsource={{registry="{PYPI}"}}\nwheels=[{{url="https://files.pythonhosted.org/packages/ab/12/{pin.wheel.name}",hash="sha256:{pin.digest}"}}]\n'
        for pkg, pin in pins.items()
    )
    lock.write_text(original)
    regression._project(tmp_path, pins)
    for bad in (
        original.replace(HASHES[PLUGIN], "3" * 64),
        original.replace("registry=", "path="),
        original.replace(".whl", ".whl?mirror"),
        original.replace("1.2.3", "1.2.2"),
        original + original,
    ):
        lock.write_text(bad)
        with pytest.raises(ValueError):
            regression._project(tmp_path, pins)
    lock.write_text(original)
    project.write_text(
        config + '[tool.uv.sources]\nyoao-sdk = { git="https://example.invalid/sdk" }\n'
    )
    with pytest.raises(ValueError):
        regression._project(tmp_path, pins)


def test_trainer_requires_both_manifest_digests_and_the_actual_label(tmp_path):
    root = tmp_path / "ultralytics-yolo"
    root.mkdir()
    (root / "uv.lock").write_text("current")
    checksum = sha256(b"current").hexdigest()
    extension = {
        "lockfile": "uv.lock",
        "lockfile_sha256": checksum,
        "target_artifacts": [
            {"device": device, "lockfile_sha256": checksum}
            for device in ("cpu", "cuda")
        ],
    }
    manifest = json.dumps({"extension": extension}, separators=(",", ":"))
    (root / "manifest.json").write_text(manifest)
    dockerfile = root / "Dockerfile"
    label = f"LABEL io.yoao.plugin.manifest='{manifest}'\n"
    dockerfile.write_text(label)
    regression._trainer(root)
    dockerfile.write_text(label.replace(checksum, "a" * 64))
    with pytest.raises(ValueError, match="label"):
        regression._trainer(root)
    dockerfile.write_text(label)
    extension["target_artifacts"][0]["lockfile_sha256"] = "b" * 64
    (root / "manifest.json").write_text(json.dumps({"extension": extension}))
    with pytest.raises(ValueError, match="digest"):
        regression._trainer(root)


def test_installed_python_rejects_editable_sources_and_same_version_overlay(
    tmp_path, pins
):
    pin = pins[PLUGIN]
    site = tmp_path / "venv-libreyolo/lib/python3.12/site-packages"
    info = site / "yoao_plugin_sdk-4.5.6.dist-info"
    info.mkdir(parents=True)
    module = "yoao_plugin_sdk/__init__.py"
    with ZipFile(pin.wheel, "w") as archive:
        archive.writestr(module, "published")
    pins[PLUGIN] = replace(pin, digest=sha256(pin.wheel.read_bytes()).hexdigest())
    (site / module).parent.mkdir()
    (site / module).write_text("published")
    suite = "trainer-libreyolo-python312"
    regression._installed_python(tmp_path, suite, pins)
    (info / "direct_url.json").write_text(
        '{"url":"file:///candidate","dir_info":{"editable":true}}'
    )
    with pytest.raises(ValueError, match="source"):
        regression._installed_python(tmp_path, suite, pins)
    (info / "direct_url.json").unlink()
    (site / module).write_text("overlay")
    with pytest.raises(ValueError, match="differs"):
        regression._installed_python(tmp_path, suite, pins)
    with ZipFile(pin.wheel, "w") as archive:
        archive.writestr(module, "overlay")
    with pytest.raises(ValueError, match="wheel changed"):
        regression._installed_python(tmp_path, suite, pins)


@pytest.mark.parametrize("field", ["integrity", "resolved", "version"])
def test_javascript_requires_the_verified_npm_file(tmp_path, field):
    entry = dict(
        version="4.5.6",
        integrity=INTEGRITY,
        resolved="https://registry.npmjs.org/@yoao/plugin-sdk/-/plugin-sdk-4.5.6.tgz",
    )
    entry[field] = "other"
    (tmp_path / "package-lock.json").write_text(
        json.dumps({"packages": {f"node_modules/{JS}": entry}})
    )
    with pytest.raises(ValueError, match=field):
        regression._installed_npm(
            tmp_path, dict(inputs=dict(versions=VERSIONS), integrity=INTEGRITY)
        )


@pytest.mark.parametrize("repo", list(BASES))
def test_documentation_rejects_any_changed_source(hosted, tmp_path, repo, monkeypatch):
    heads = BASES.copy()
    monkeypatch.setattr(regression.sdk_bundle, "head", lambda path: heads[path.name])

    def change(*args, **kwargs):
        heads[repo] = PR

    monkeypatch.setattr(regression.subprocess, "run", change)
    with pytest.raises(ValueError, match=repo):
        regression._test(Path("frozen"), hosted.record, "documentation", tmp_path)
