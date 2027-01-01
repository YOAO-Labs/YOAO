"""Exercise a frozen consumer group with the public SDK pair, never the build track."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import tomllib
from zipfile import BadZipFile, ZipFile
import zlib

from packaging.utils import canonicalize_name

import sdk_bundle
import sdk_evidence as evidence
import sdk_integration
import sdk_pins
import sdk_registry
import sdk_released
from sdk_bundle import JS
from sdk_integration import BRANCHES, commit_sha, digest
from sdk_pr import trainer_dockerfile
from sdk_released import PLATFORM, PLUGIN, PLUGINS

REPO = evidence.REPO
WORKFLOW = ".github/workflows/sdk-regression.yml"
SNAPSHOT = "sdk-integration.json"
MATRIX = {
    suite["id"]: {
        **suite,
        "submodules": suite["id"]
        in {"locks", "uv-source-contract", "grounded-sam2-python310"},
    }
    for suite in [
        *evidence.CANDIDATE,
        next(item for item in evidence.RELEASED if item["id"] == "attribute-qc"),
    ]
}


def _validate(request):
    if not isinstance(request, dict) or request.keys() != {
        "root",
        "generation",
        "versions",
        "checkouts",
    }:
        raise ValueError("Invalid SDK regression request")
    evidence._id(request["root"])
    evidence._id(request["generation"])
    versions, checkouts = request["versions"], request["checkouts"]
    if (
        not isinstance(versions, dict)
        or versions.keys() != {PLATFORM, PLUGIN, JS}
        or versions[JS] != versions[PLUGIN]
        or not all(
            isinstance(v, str)
            and re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", v)
            for v in versions.values()
        )
    ):
        raise ValueError("Expected the three stable SDK versions")
    if not isinstance(checkouts, dict) or checkouts.keys() != BRANCHES.keys():
        raise ValueError("Expected three frozen SDK checkouts")
    for sha in checkouts.values():
        commit_sha(sha)


def _revisions(request):
    revisions = {}
    for repo, branch in BRANCHES.items():
        full = f"YOAO-Labs/{repo}"
        ref = sdk_registry.github(f"{full}/git/ref/heads/{branch}")["object"]
        evidence._require(ref, type="commit")
        base, sha = commit_sha(ref["sha"]), request["checkouts"][repo]
        if base != sha:
            pulls = sdk_registry.github(f"{full}/commits/{sha}/pulls?per_page=100")
            if not any(
                pr["state"] == "open"
                and pr["head"]["sha"] == sha
                and (pr["head"]["repo"] or {}).get("full_name") == full
                and pr["base"]["repo"]["full_name"] == full
                and pr["base"]["ref"] == branch
                and pr["base"]["sha"] == base
                for pr in pulls
            ):
                raise ValueError(
                    f"{repo}: expected the current {branch} or an open consumer head"
                )
        revisions[repo] = {"base_sha": base, "checkout_sha": sha}
    if sdk_integration.versions(revisions) != request["versions"]:
        raise ValueError("Frozen SDK sources disagree with the requested releases")
    return revisions


def _baselines(revisions):
    return {name: row["base_sha"] for name, row in revisions.items()}


def _binding(request, run_id, attempt, sha):
    revisions = _revisions(request)
    if revisions["YOAO"]["base_sha"] != sha:
        raise ValueError("SDK regression coordinator is stale")
    return {
        "workflow": f"{REPO}/{WORKFLOW}@refs/heads/dev",
        "coordinator_sha": commit_sha(sha),
        "run_id": evidence._id(run_id),
        "attempt": evidence._id(attempt),
        "inputs": {
            "root": request["root"],
            "generation": request["generation"],
            "repositories": revisions,
            "versions": request["versions"],
        },
    }


def _freeze(request):
    _validate(request)
    record = _binding(
        request,
        int(os.environ["GITHUB_RUN_ID"]),
        int(os.environ["GITHUB_RUN_ATTEMPT"]),
        os.environ["GITHUB_SHA"],
    )
    if (
        os.environ["GITHUB_REF"] != "refs/heads/dev"
        or os.environ["GITHUB_WORKFLOW_REF"] != record["workflow"]
    ):
        raise ValueError("Unexpected SDK regression workflow")
    proofs = {}
    baselines = _baselines(record["inputs"]["repositories"])
    for release in sdk_registry.releases(request["versions"], baselines):
        _, verified = sdk_registry.verified_release(release)
        proofs.update(verified)
    record["hashes"] = {name: proof["sha256"] for name, proof in proofs.items()}
    record["integrity"] = proofs[JS]["integrity"]
    record["tags"] = {
        name: commit_sha(proofs[name]["sha"]) for name in (PLATFORM, PLUGIN)
    }
    return record


def inspect_regression(request, run_id, attempt):
    _validate(request)
    url = f"{REPO}/actions/runs/{evidence._id(run_id)}"
    name = f"sdk-regression-{evidence._id(attempt)}"
    try:
        run = sdk_registry.github(url)
        sha = commit_sha(run["head_sha"])
        expected = dict(
            id=run_id,
            run_attempt=attempt,
            path=WORKFLOW,
            event="workflow_dispatch",
            head_branch="dev",
            head_sha=sha,
            status="completed",
            conclusion="success",
        )
        evidence._require(run, **expected)
        for key in ("repository", "head_repository"):
            evidence._require(
                run[key], full_name=REPO, id=evidence._id(run["repository"]["id"])
            )
        artifact = evidence._artifacts(run, attempt, wanted={name})[name]
        record = evidence._read(artifact, SNAPSHOT)
        hashes = record["hashes"]
        if (
            hashes.keys() != request["versions"].keys()
            or not all(re.fullmatch("[a-f0-9]{64}", value) for value in hashes.values())
            or not re.fullmatch(
                r"sha512-[A-Za-z0-9+/]{85}[AQgw]==", record["integrity"]
            )
        ):
            raise ValueError("Invalid official SDK hashes")
        checksum = digest(record)
        required = {
            "Freeze SDK regression": {
                "Verify checkouts and official releases",
                "Preserve verified release identities",
            },
            **{f"Official {key}": {"Test only published SDKs"} for key in MATRIX},
            f"Revalidate {checksum}": {"Reject changed heads or releases"},
        }
        evidence._verify_actions(
            run, attempt, sha, workflow_path=WORKFLOW, required=required
        )
        binding = _binding(request, run_id, attempt, sha)
        if record != {
            **binding,
            "hashes": hashes,
            "integrity": record["integrity"],
            "tags": {
                key: commit_sha(record["tags"][key]) for key in (PLATFORM, PLUGIN)
            },
        }:
            raise ValueError(
                "Regression belongs to another request, revision or attempt"
            )
        evidence._require(sdk_registry.github(url), **expected)
        return {
            "run_id": run_id,
            "attempt": attempt,
            "digest": checksum,
            "hashes": hashes,
        }
    except (
        KeyError,
        TypeError,
        AttributeError,
        IndexError,
        BadZipFile,
        EOFError,
        zlib.error,
        RecursionError,
    ) as exc:
        raise ValueError("Malformed SDK regression evidence") from exc


def _check_metadata(value, editable):
    if isinstance(value, list):
        for item in value:
            _check_metadata(item, editable)
    elif isinstance(value, dict):
        name = canonicalize_name(value["name"]) if "name" in value else None
        if name in {PLATFORM, PLUGIN}:
            if value.keys() & {"url", "path", "git", "directory", "index"}:
                raise ValueError(f"Unexpected direct SDK dependency: {name}")
            if "editable" in value and (
                name != PLATFORM or not editable or value["editable"] != editable
            ):
                raise ValueError(f"Unexpected editable SDK dependency: {name}")
            if "source" in value:
                allowed = (
                    {"editable": editable}
                    if editable and name == PLATFORM
                    else {"registry": sdk_released.PYPI}
                )
                if value["source"] != allowed:
                    raise ValueError(f"Unexpected SDK source: {name}")
        for item in value.values():
            _check_metadata(item, editable)


def _project(root, pins, *, editable=None):
    project = root / "pyproject.toml"
    lock = root / "uv.lock"
    if project.is_symlink() or lock.is_symlink():
        raise ValueError(f"Non-regular SDK project: {root}")
    app = editable and editable != "."
    expected = dict(pins)
    if editable:
        del expected[PLATFORM]
        del expected[PLUGIN]
        config = tomllib.loads(project.read_text())
        if "plugin-tests" in config.get("dependency-groups", {}):
            raise ValueError(f"Legacy plugin-tests group remains in {project}")
        raw_sources = config.get("tool", {}).get("uv", {}).get("sources", {})
        sources = {
            canonicalize_name(k): v
            for k, v in raw_sources.items()
            if canonicalize_name(k) in pins
        }
        if app:
            if sources != {PLATFORM: {"path": editable, "editable": True}}:
                raise ValueError(f"Unexpected application SDK source: {root}")
        elif sources:
            raise ValueError(f"Unexpected SDK source override: {root}")
    else:
        if root.parent.name == "trainer":
            del expected[PLATFORM]
        if sdk_pins.pyproject(project, tuple(expected.values())) != project.read_text():
            raise ValueError(f"Stale public SDK pins: {project}")
    local = editable
    for package in sdk_pins.packages(lock):
        name = canonicalize_name(package["name"])
        if name in pins:
            if name == PLATFORM and local:
                if package["source"] != {
                    "editable": local
                } or "plugin-tests" in package.get("metadata", {}).get(
                    "requires-dev", {}
                ):
                    raise ValueError(f"Unexpected platform SDK lock in {root}")
                local = None
            elif name in expected:
                pin = expected.pop(name)
                sdk_pins.verify_wheel(lock, package, pin)
                files = [(package["wheels"][0], pin.wheel.name)]
                if "sdist" in package:
                    files.append(
                        (
                            package["sdist"],
                            f"{name.replace('-', '_')}-{pin.version}.tar.gz",
                        )
                    )
                for entry, filename in files:
                    if not re.fullmatch(
                        rf"https://files\.pythonhosted\.org/packages/(?:[a-f0-9]+/)+{re.escape(filename)}",
                        entry["url"],
                    ):
                        raise ValueError(f"Unexpected SDK distribution URL in {lock}")
            else:
                raise ValueError(f"Unexpected or repeated {name} in {lock}")
        _check_metadata(package, editable)
    if expected or local:
        raise ValueError(f"Incomplete SDK lock: {lock}")


def _trainer(root):
    manifest = (root / "manifest.json").read_text()
    extension = json.loads(manifest)["extension"]
    lock = extension["lockfile"]
    if lock not in {"uv.lock", "requirements.lock"}:
        raise ValueError(f"Unexpected trainer lock: {root}")
    targets = extension.get("target_artifacts", [])
    if root.name == "ultralytics-yolo" and (
        lock != "uv.lock" or sorted(t["device"] for t in targets) != ["cpu", "cuda"]
    ):
        raise ValueError("Missing CPU/CUDA trainer targets")
    checksum = sdk_pins.sha256(root / lock)
    if any(
        t.get("lockfile", lock) != lock or t["lockfile_sha256"] != checksum
        for t in [extension, *targets]
    ):
        raise ValueError(f"Stale trainer lock digest: {root}")
    source = (root / "Dockerfile").read_text()
    if trainer_dockerfile(source, manifest, (root / lock).read_text()) != source:
        raise ValueError(f"Stale trainer image label: {root}")


def _locks(workspace, pins):
    suites = sdk_bundle.suites(workspace)
    expected = {s["id"]: MATRIX[s["id"]] for s in evidence.CANDIDATE}
    if {s["id"]: s for s in suites} != expected:
        raise ValueError("Frozen plugin matrices differ from the official suites")
    yoao = workspace / "YOAO"
    _project(yoao / "packages/python-sdk", pins, editable=".")
    for app in ("api", "inference", "training-executor"):
        _project(yoao / "apps" / app, pins, editable="../../packages/python-sdk")
    for group in ("inference", "trainer"):
        for project in (workspace / PLUGINS / "plugins" / group).glob(
            "*/pyproject.toml"
        ):
            _project(project.parent, pins)
            for pattern in ("requirements*.txt", "*requirements.lock"):
                for lock in project.parent.glob(pattern):
                    for line in lock.read_text().splitlines():
                        if re.search(
                            r"yoao[-_.]+(?:plugin[-_.]+)?sdk",
                            line.partition("#")[0],
                            re.I,
                        ):
                            raise ValueError(
                                f"SDK override in third-party requirements: {lock}"
                            )
            if group == "trainer":
                _trainer(project.parent)


def _wheels(work, record):
    directory = work / "public"
    directory.mkdir()
    inputs = record["inputs"]
    for release in sdk_registry.releases(
        inputs["versions"], _baselines(inputs["repositories"])
    ):
        wheel = sdk_registry.pinned_wheel(release, record["hashes"][release.package])
        (directory / release.wheel).write_bytes(wheel)
    pins = sdk_pins.read_pins(directory, preview=False)
    sdk_bundle.check_protocol(pins[PLUGIN], pins[PLATFORM].version)
    return pins


def _installed_python(work, name, pins):
    env = "env"
    if name.startswith("trainer-"):
        env = "venv-" + name.removeprefix("trainer-").rsplit("-python", 1)[0]
        pins = {PLUGIN: pins[PLUGIN]}
    elif name.startswith(("ultralytics-yolo-", "sam3-", "grounded-sam2-")):
        env = "plugin-venv"
    for environment in (
        [env, "rapidocr-venv"] if name == "uv-source-contract" else [env]
    ):
        (site,) = (work / environment / "lib").glob("python*/site-packages")
        for package, pin in pins.items():
            stem = package.replace("-", "_")
            (info,) = site.glob(f"{stem}-*.dist-info")
            if info.name != f"{stem}-{pin.version}.dist-info":
                raise ValueError(f"Unexpected installed SDK version: {info}")
            direct = info / "direct_url.json"
            if direct.exists():
                metadata = json.loads(direct.read_bytes())
                locations = {
                    (work / root / pin.wheel.name).as_uri()
                    for root in ("public", "catalog-sdk")
                }
                if (
                    metadata["url"] not in locations
                    or metadata["archive_info"]["hashes"]["sha256"] != pin.digest
                ):
                    raise ValueError(f"Unexpected SDK installation source: {package}")
            if sdk_pins.sha256(pin.wheel) != pin.digest:
                raise ValueError(f"Public wheel changed during regression: {package}")
            with ZipFile(pin.wheel) as archive:
                for member in archive.namelist():
                    if member.endswith((".py", ".json", "/METADATA")) and (
                        site / member
                    ).read_bytes() != archive.read(member):
                        raise ValueError(
                            f"Installed {package} differs from PyPI: {member}"
                        )


def _installed_npm(work, record):
    version = record["inputs"]["versions"][JS]
    package = json.loads((work / "package-lock.json").read_bytes())["packages"][
        f"node_modules/{JS}"
    ]
    evidence._require(
        package,
        version=version,
        integrity=record["integrity"],
        resolved=f"https://registry.npmjs.org/{JS}/-/plugin-sdk-{version}.tgz",
    )


def _test(workspace, record, name, work):
    suite = MATRIX[name]
    inputs = record["inputs"]
    sdk_bundle.verify_sources(workspace, inputs, suite["sources"])
    versions = inputs["versions"]
    has_consumer_locks = name not in {
        "documentation",
        "javascript",
        "locks",
        "distributions",
    } and not name.startswith("protocol-")
    if name not in {"documentation", "javascript"}:
        wheels = _wheels(work, record)
    if name == "locks":
        _locks(workspace, wheels)
    elif has_consumer_locks:
        locks, pins = sdk_released.locked_inputs(workspace, name)
        for package, pin in pins.items():
            evidence._require(
                pin,
                version=versions[package],
                sha256=record["hashes"][package],
                source=sdk_released.PYPI,
            )
    log = work / "phases"
    log.touch()
    script = Path(__file__).with_name("run-sdk-regression.sh").resolve()
    subprocess.run(
        ["bash", script, name, suite["python"], versions[JS]],
        cwd=workspace,
        env=sdk_released.isolated_env(work),
        check=True,
    )
    sdk_bundle.verify_sources(workspace, inputs, suite["sources"])
    if name not in {"documentation", "javascript", "distributions"}:
        _installed_python(work, name, wheels)
    if name not in {"documentation", "locks"}:
        sdk_released.phase_results(log, 0)
        if name == "javascript":
            _installed_npm(work, record)
        elif has_consumer_locks and (locks, pins) != sdk_released.locked_inputs(
            workspace, name
        ):
            raise ValueError("SDK locks changed during regression")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("freeze", "test", "revalidate"))
    action = parser.parse_args().action
    temp = Path(os.environ["RUNNER_TEMP"])
    if action == "test":
        record = json.loads(
            (temp / "snapshot" / SNAPSHOT).read_bytes(),
            object_pairs_hook=evidence._object,
        )
        evidence._require(
            record,
            workflow=os.environ["GITHUB_WORKFLOW_REF"],
            coordinator_sha=os.environ["GITHUB_SHA"],
            run_id=int(os.environ["GITHUB_RUN_ID"]),
            attempt=int(os.environ["GITHUB_RUN_ATTEMPT"]),
        )
    else:
        record = _freeze(
            json.loads(os.environ["SDK_REQUEST"], object_pairs_hook=evidence._object)
        )
    checksum = digest(record)
    if action == "freeze":
        sdk_bundle.write_new(temp / SNAPSHOT, record)
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print(f"digest={checksum}", file=output)
            print(
                "matrix=" + json.dumps(list(MATRIX.values()), separators=(",", ":")),
                file=output,
            )
    elif checksum != os.environ["SDK_DIGEST"]:
        raise ValueError("Frozen SDK regression inputs or releases changed")
    elif action == "test":
        with TemporaryDirectory(dir=temp) as tmp:
            _test(Path("frozen").resolve(), record, os.environ["SDK_SUITE"], Path(tmp))


if __name__ == "__main__":
    main()
