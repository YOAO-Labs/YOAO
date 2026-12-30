import base64
from hashlib import sha256
from io import BytesIO
import json
from types import SimpleNamespace
from zipfile import ZIP_DEFLATED, ZipFile

import pytest

import sdk_bundle as bundle
import sdk_evidence as evidence
from sdk_released import PHASES, PLATFORM, PLUGIN, PYPI


REPO = "YOAO-Labs/YOAO"
RUN = f"{REPO}/actions/runs/81"
WORKFLOW = ".github/workflows/sdk-integration.yml"
SHA = "1" * 40
PUBLIC = {PLATFORM: "1.2.3", PLUGIN: "2.3.4"}


def encoded(value):
    return value if isinstance(value, bytes) else json.dumps(value).encode()


def checksum(data):
    return sha256(data).hexdigest()


def committed(api, inputs, key, packages):
    repo, path = key.split("/", 1)
    sha = inputs["repositories"][repo]["checkout_sha"]
    lines = []
    for name, pin in packages.items():
        version = pin["version"]
        wheel = f"{name.replace('-', '_')}-{version}-py3-none-any.whl"
        if key.endswith("/uv.lock"):
            lines.append(
                f'[[package]]\nname="{name}"\nversion="{version}"\nsource={{registry="{PYPI}"}}\n'
                f'wheels=[{{url="https://files.pythonhosted.org/packages/{wheel}", hash="sha256:{pin["sha256"]}"}}]\n'
            )
        else:
            lines.append(f"{name}=={version} --hash=sha256:{pin['sha256']}\n")
    data = "".join(lines).encode()
    api[f"YOAO-Labs/{repo}/contents/{path}?ref={sha}"] = dict(
        path=path,
        type="file",
        encoding="base64",
        size=len(data),
        content=base64.b64encode(data).decode(),
    )
    return checksum(data)


@pytest.fixture
def hosted(monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("GITHUB_WORKFLOW_REF", f"{REPO}/{WORKFLOW}@refs/heads/dev")
    monkeypatch.setenv("GITHUB_RUN_ID", "81")
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "2")
    inputs = {
        "root": 42,
        "coordinator_sha": SHA,
        "schema_version": 1,
        "repositories": {
            repo: dict(checkout_sha=str(i) * 40, base_sha=SHA, base_ref=branch)
            for i, (repo, branch) in enumerate(bundle.BRANCHES.items(), 1)
        },
        "versions": {PLATFORM: "1.3.0", PLUGIN: "2.4.0rc1", bundle.JS: "2.4.0-rc.1"},
    }
    repo = dict(full_name=REPO, id=7)
    success = dict(
        status="completed", conclusion="success", head_branch="dev", head_sha=SHA
    )
    run = dict(
        **success,
        id=81,
        run_attempt=2,
        event="workflow_dispatch",
        path=WORKFLOW,
        display_title="generation-specific label",
        workflow_id=10,
        check_suite_id=11,
        repository=repo,
        head_repository=repo.copy(),
    )
    check = dict(
        **success, repository=repo, id=11, app=dict(id=15368, slug="github-actions")
    )
    steps = {
        "Verify SDK snapshot": [
            "Validate registration",
            "Check frozen heads and revalidate inputs",
        ],
        "Build SDK bundle": ["Build and seal distributions"],
        "Verify SDK receipts": [
            "Require all matching candidate receipts",
            "Reject stale results",
        ],
        "Compare SDK tracks": ["Require both tracks on the same attempt"],
        **{
            f"Candidate {s['id']}": ["Check installed candidates"]
            for s in evidence.CANDIDATE
        },
        **{
            f"Released {s['id']}": ["Test committed SDK dependencies"]
            for s in evidence.RELEASED
        },
    }
    jobs = [
        dict(
            **success,
            name=name,
            id=i,
            run_id=81,
            run_attempt=2,
            steps=[
                dict(name=step, status="completed", conclusion="success")
                for step in required
            ],
        )
        for i, (name, required) in enumerate(steps.items(), 1)
    ]
    ref = dict(type="commit", sha=SHA)
    api = {
        RUN: run,
        f"{REPO}/actions/workflows/sdk-integration.yml": dict(
            id=10, path=WORKFLOW, state="active"
        ),
        f"{REPO}/check-suites/11": check,
        f"{RUN}/attempts/2/jobs?per_page=100": dict(total_count=36, jobs=jobs),
        f"{REPO}/git/ref/heads/dev": dict(object=ref),
    }
    snapshot = dict(inputs=inputs.copy(), integration_digest=bundle.digest(inputs))
    files = {
        "yoao_sdk-1.3.0-py3-none-any.whl": PLATFORM,
        "yoao_sdk-1.3.0.tar.gz": PLATFORM,
        "yoao_plugin_sdk-2.4.0rc1-py3-none-any.whl": PLUGIN,
        "yoao-plugin-sdk-2.4.0-rc.1.tgz": bundle.JS,
    }
    packages = {name: name.encode() for name in files}
    manifest = dict(
        **bundle.binding(inputs),
        files={
            name: dict(
                version=inputs["versions"][pkg],
                package=pkg,
                sha256=checksum(packages[name]),
            )
            for name, pkg in files.items()
        },
    )
    candidates = [
        bundle.receipt(
            inputs,
            suite,
            bundle.checkout_shas(inputs, suite["sources"]),
            checksum(encoded(manifest)),
            manifest["files"],
            "success",
        )
        for suite in reversed(evidence.CANDIDATE)
    ]
    archives = {
        "sdk-integration-2": {"sdk-integration.json": snapshot},
        "sdk-bundle-2": {bundle.MANIFEST: manifest, **packages},
        "sdk-results-2": {"sdk-results.json": candidates},
    }
    released = {}
    for suite in evidence.RELEASED:
        name = suite["id"]
        shas = bundle.checkout_shas(inputs, suite["sources"])
        record = dict(
            **bundle.binding(inputs, track="released"),
            suite=name,
            repository=suite["repo"],
            python=suite["python"],
            node=suite["node"],
            checkouts=shas,
            conclusion="success",
            phases=dict.fromkeys(PHASES, "success"),
            locks={},
        )
        paths, deps = evidence._lock_paths(name)
        pins = {
            p: dict(version=PUBLIC[p], source=PYPI, sha256=checksum(p.encode()))
            for p in sorted(deps)
        }
        record["locks"] = {key: committed(api, inputs, key, pins) for key in paths}
        if name == "public-javascript":
            record["npm"] = dict(
                version="2.3.4",
                integrity="sha512-" + base64.b64encode(b"n" * 64).decode(),
                source="https://registry.npmjs.org/@yoao/plugin-sdk/-/plugin-sdk-2.3.4.tgz",
            )
        else:
            record["pins"] = pins
        if name == "distributions" or name.startswith("protocol-"):
            package = PLATFORM if name == "distributions" else PLUGIN
            record["provider"] = dict(
                package=package,
                version=inputs["versions"][package],
                source=shas[suite["repo"]],
                sha256={
                    path: "c" * 64 for path, pkg in files.items() if pkg == package
                },
            )
        released[name] = record
        archives[f"sdk-released-2-{name}"] = {
            f"YOAO/YOAO/sdk-released/{name}.json": record
        }
    archives["sdk-released-2-distributions"]["_temp/sdk-reports/sdk-installed.xml"] = (
        b"<report/>"
    )
    state = SimpleNamespace(
        run=run,
        api=api,
        ref=ref,
        jobs=jobs,
        check=check,
        archives=archives,
        snapshot=snapshot,
        manifest=manifest,
        candidates=candidates,
        released=released,
        latest=run,
    )

    def inspect(*, change=None):
        entries = []
        for i, (name, members) in enumerate(archives.items(), 1):
            out = BytesIO()
            with ZipFile(out, "w", ZIP_DEFLATED) as archive:
                for path, content in members.items():
                    archive.writestr(path, encoded(content))
            data = out.getvalue()
            api[f"{REPO}/actions/artifacts/{i}/zip"] = data
            entries.append(
                dict(
                    name=name,
                    id=i,
                    size_in_bytes=len(data),
                    digest="sha256:" + checksum(data),
                    expired=False,
                    workflow_run=dict(
                        id=81,
                        head_branch="dev",
                        head_sha=SHA,
                        repository_id=7,
                        head_repository_id=7,
                    ),
                )
            )
        if change:
            change(entries)
        endpoint = f"{RUN}/artifacts?per_page=100"
        older = [dict(id=100 + i, name=f"older-{i}") for i in range(100)]
        api[endpoint] = dict(total_count=100 + len(entries), artifacts=older)
        api[endpoint + "&page=2"] = dict(
            total_count=100 + len(entries), artifacts=entries
        )
        reads = iter((run, state.latest))

        def github(endpoint, *, accept=None):
            if endpoint == RUN:
                return next(reads)
            item = api[endpoint]
            if isinstance(item, Exception):
                raise item
            return item

        monkeypatch.setattr(evidence, "github", github)
        return evidence.inspect_run(inputs, 81, 2)

    state.inspect = inspect
    return state


def test_complete_attempt_exposes_only_committed_external_versions(hosted):
    versions = hosted.inspect()
    assert versions == {
        "distributions": {PLUGIN: "2.3.4"},
        **{f"protocol-{v}": {PLATFORM: "1.2.3"} for v in (310, 311, 312)},
        **{
            s: PUBLIC
            for s in (
                "uv-source-contract",
                "libreyolo-python311",
                "ultralytics-yolo-python312",
                "rapidocr-python310",
                "onnxtools-python310",
                "grounded-sam2-python310",
                "sam3-python312",
                "public-python",
                "attribute-qc",
            )
        },
        "trainer-libreyolo-python312": {PLUGIN: "2.3.4"},
        "trainer-ultralytics-yolo-python312": {PLUGIN: "2.3.4"},
        "public-javascript": {bundle.JS: "2.3.4"},
    }


@pytest.mark.parametrize(
    "tamper",
    [
        lambda h: h.run.update(head_branch="verify/292"),
        lambda h: h.run.update(event="pull_request"),
        lambda h: h.run.update(path=".github/workflows/ci.yml"),
        lambda h: h.run["head_repository"].update(full_name="fork/YOAO"),
        lambda h: h.run.update(id=82),
        lambda h: h.run.update(conclusion="failure"),
        lambda h: h.check["app"].update(id=1),
        lambda h: h.jobs[1].update(run_attempt=1),
        lambda h: h.jobs[5].update(conclusion="skipped"),
        lambda h: h.jobs[2]["steps"][1].update(conclusion="skipped"),
        lambda h: h.jobs.pop(),
        lambda h: h.ref.update(sha="b" * 40),
        lambda h: setattr(h, "latest", dict(h.run, run_attempt=3)),
        lambda h: h.snapshot["inputs"].update(root=69),
        lambda h: h.archives["sdk-bundle-2"].update(
            {"yoao_sdk-1.3.0.tar.gz": b"replacement"}
        ),
        lambda h: h.manifest.update(attempt=1),
        lambda h: h.candidates[0].update(manifest_sha256="a" * 64),
        lambda h: h.candidates[0]["verified_files"].popitem(),
        lambda h: h.candidates[0]["checkouts"].pop("YOAO-Docs"),
        lambda h: h.candidates.pop(),
        lambda h: h.candidates.__setitem__(0, h.candidates[1]),
        lambda h: h.released["protocol-310"].update(suite="protocol-311"),
        lambda h: h.released["public-python"].update(track="candidate"),
        lambda h: h.released["attribute-qc"]["checkouts"].clear(),
        lambda h: h.released["public-python"]["phases"].update(startup="not_run"),
        lambda h: h.released["public-python"]["pins"][PLUGIN].update(
            source="file:///tmp"
        ),
        lambda h: h.released["distributions"]["provider"].update(source="c" * 40),
        lambda h: h.released["protocol-312"]["pins"][PLATFORM].update(version="1.3.0"),
        lambda h: h.released["rapidocr-python310"]["locks"].popitem(),
        lambda h: h.released["public-javascript"]["npm"].update(
            integrity="sha512-invalid"
        ),
        lambda h: h.released["public-javascript"]["npm"].update(version="2.4.0"),
        lambda h: h.archives["sdk-results-2"].update({"../sdk-results.json": b"[]"}),
        lambda h: h.archives["sdk-results-2"].update(
            {"sdk-results.json": b" " * 70000 + b"[]"}
        ),
    ],
)
def test_green_uploads_alone_do_not_authorize_a_group(hosted, tamper):
    tamper(hosted)
    with pytest.raises(ValueError) as error:
        hosted.inspect()
    assert not isinstance(error.value, evidence.MissingEvidence)


@pytest.mark.parametrize(
    "change",
    [
        lambda entries: entries.pop(),
        lambda entries: entries[0].update(expired=True),
        lambda entries: entries[1].update(expired=True),
    ],
)
def test_lost_artifacts_require_fresh_evidence(hosted, change):
    with pytest.raises(evidence.MissingEvidence):
        hosted.inspect(change=change)


@pytest.mark.parametrize(
    "change",
    [
        lambda entries: entries.append(entries[0]),
        lambda entries: entries[1].update(digest="sha256:" + "a" * 64),
        lambda entries: entries[1]["workflow_run"].update(id=80),
        lambda entries: entries[2].update(size_in_bytes=10**9),
        lambda entries: entries[0].update(expired="false"),
    ],
)
def test_untrusted_artifact_listing_is_not_expiry(hosted, change):
    with pytest.raises(ValueError) as error:
        hosted.inspect(change=change)
    assert not isinstance(error.value, evidence.MissingEvidence)


def test_forged_pin_and_receipt_lock_hash_do_not_override_frozen_content(hosted):
    key = "Plugin-SDK/scripts/protocol-requirements.lock"
    for version in (310, 311, 312):
        row = hosted.released[f"protocol-{version}"]
        row["pins"][PLATFORM]["version"] = "8.0.0"
        row["locks"][key] = checksum(
            f"{PLATFORM}==8.0.0 --hash=sha256:{checksum(PLATFORM.encode())}\n".encode()
        )
    with pytest.raises(ValueError, match="Invalid Released"):
        hosted.inspect()


def test_expiry_between_listing_and_fetch_requires_a_new_run(hosted):
    def remove(entries):
        artifact = entries[0]
        hosted.api[f"{REPO}/actions/artifacts/{artifact['id']}/zip"] = evidence.Missing(
            "not found"
        )

    with pytest.raises(evidence.MissingEvidence):
        hosted.inspect(change=remove)


def test_invalid_zip_with_matching_server_digest_is_not_expiry(hosted):
    def corrupt(entries):
        data = b"not a ZIP"
        artifact = entries[0]
        hosted.api[f"{REPO}/actions/artifacts/{artifact['id']}/zip"] = data
        artifact.update(size_in_bytes=len(data), digest="sha256:" + checksum(data))

    with pytest.raises(ValueError, match="Malformed"):
        hosted.inspect(change=corrupt)


def test_permission_failure_is_not_expiry(hosted):
    hosted.api[f"{REPO}/check-suites/11"] = RuntimeError("permission denied")
    with pytest.raises(RuntimeError, match="permission denied"):
        hosted.inspect()
