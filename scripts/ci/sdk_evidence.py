"""Read one registered SDK integration attempt without executing its contents."""

import base64
from hashlib import file_digest, sha256
from io import BytesIO
import json
from pathlib import Path
import re
import stat
from tempfile import TemporaryDirectory
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile
import zlib

from packaging.version import Version

from sdk_bundle import CODE, JS, MANIFEST, checkout_shas
from sdk_integration import BRANCHES, commit_sha, digest
from sdk_registry import Missing, github
from sdk_released import (
    PHASES,
    PLATFORM,
    PLUGIN,
    PLUGINS,
    PUBLIC,
    SUITES,
    requirements,
    uv_pins,
)
from sdk_tracks import matrix

REPO = "YOAO-Labs/YOAO"
WORKFLOW = ".github/workflows/sdk-integration.yml"


class MissingEvidence(ValueError):
    """The attempt's retained artifacts are no longer available."""


def _suite(name, repo, python, node="", sources=None):
    return dict(id=name, repo=repo, python=python, node=node, sources=sources or [repo])


CANDIDATE = [
    _suite("distributions", "YOAO", "3.11"),
    _suite("locks", "YOAO", "3.12", sources=CODE),
    *[_suite(f"protocol-31{n}", "Plugin-SDK", f"3.1{n}") for n in range(3)],
    _suite("javascript", "Plugin-SDK", "3.12", "20"),
    *[_suite(name, PLUGINS, version) for name, version in SUITES.items()],
    _suite("trainer-libreyolo-python312", PLUGINS, "3.12"),
    _suite("trainer-ultralytics-yolo-python312", PLUGINS, "3.12"),
    _suite("documentation", "YOAO-Docs", "3.11", "22", list(BRANCHES)),
]
RELEASED = matrix(CANDIDATE)


def _id(value):
    if type(value) is not int or value < 1:
        raise ValueError("Expected a positive GitHub ID or attempt")
    return value


def _require(record, **expected):
    for key, value in expected.items():
        if type(record[key]) is not type(value) or record[key] != value:
            raise ValueError(f"Unexpected SDK evidence {key}")


def _verify_actions(run, attempt, sha, *, workflow_path=WORKFLOW, required=None):
    workflow = github(f"{REPO}/actions/workflows/{Path(workflow_path).name}")
    _require(workflow, id=_id(run["workflow_id"]), path=workflow_path, state="active")
    suite_id = _id(run["check_suite_id"])
    suite = github(f"{REPO}/check-suites/{suite_id}")
    _require(suite["app"], id=15368, slug="github-actions")
    _require(suite["repository"], full_name=REPO, id=run["repository"]["id"])
    success = dict(
        head_branch="dev", head_sha=sha, status="completed", conclusion="success"
    )
    _require(suite, id=suite_id, **success)

    required = (
        {name: set(steps) for name, steps in required.items()}
        if required is not None
        else {
            "Verify SDK snapshot": {
                "Validate registration",
                "Check frozen heads and revalidate inputs",
            },
            "Build SDK bundle": {"Build and seal distributions"},
            "Verify SDK receipts": {
                "Require all matching candidate receipts",
                "Reject stale results",
            },
            "Compare SDK tracks": {"Require both tracks on the same attempt"},
            **{
                f"Candidate {s['id']}": {"Check installed candidates"}
                for s in CANDIDATE
            },
            **{
                f"Released {s['id']}": {"Test committed SDK dependencies"}
                for s in RELEASED
            },
        }
    )
    jobs = github(
        f"{REPO}/actions/runs/{run['id']}/attempts/{attempt}/jobs?per_page=100"
    )
    _require(jobs, total_count=len(required))
    seen = set()
    for job in jobs["jobs"]:
        _require(job, run_id=run["id"], run_attempt=attempt, **success)
        name = job["name"]
        if name not in required or _id(job["id"]) in seen:
            raise ValueError("Unexpected or duplicate SDK job")
        seen.add(job["id"])
        steps = required.pop(name)
        for step in job["steps"]:
            if step["name"] in steps:
                _require(step, status="completed", conclusion="success")
                steps.remove(step["name"])
        if steps:
            raise ValueError(f"Missing required SDK steps: {name}")
    if required:
        raise ValueError("Incomplete SDK jobs")


def _artifacts(run, attempt, *, wanted=None):
    integration = wanted is None
    if integration:
        wanted = {
            f"sdk-integration-{attempt}",
            f"sdk-bundle-{attempt}",
            f"sdk-results-{attempt}",
            *(f"sdk-released-{attempt}-{s['id']}" for s in RELEASED),
        }
    found = {}
    ids = set()
    url = f"{REPO}/actions/runs/{run['id']}/artifacts?per_page=100"
    page = github(url)
    total = page["total_count"]
    if type(total) is not int or not 0 <= total <= 10_000:
        raise ValueError("Invalid SDK artifact count")
    for start in range(0, max(total, 1), 100):
        if start:
            page = github(f"{url}&page={start // 100 + 1}")
        _require(page, total_count=total)
        if not isinstance(page["artifacts"], list) or len(page["artifacts"]) != min(
            total - start, 100
        ):
            raise ValueError("Incomplete SDK artifact listing")
        for artifact in page["artifacts"]:
            name = artifact["name"]
            if _id(artifact["id"]) in ids or name in found:
                raise ValueError("Duplicate SDK artifact")
            ids.add(artifact["id"])
            if name not in wanted:
                if integration and name.startswith(f"sdk-released-{attempt}-"):
                    raise ValueError("Unexpected Released SDK suite")
                continue
            _require(
                artifact["workflow_run"],
                id=run["id"],
                head_branch="dev",
                head_sha=run["head_sha"],
                repository_id=run["repository"]["id"],
                head_repository_id=run["repository"]["id"],
            )
            if type(artifact["expired"]) is not bool:
                raise ValueError("Invalid SDK artifact expiry")
            found[name] = artifact
    if found.keys() != wanted or any(a["expired"] for a in found.values()):
        raise MissingEvidence("Missing or expired SDK evidence")
    return found


def _object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs) or any(type(v) in (bool, float) for v in obj.values()):
        raise ValueError("Invalid SDK evidence JSON")
    return obj


def _read(artifact, path, packages=None):
    limit = 8 * 1024 * 1024 if packages else 256 * 1024
    size = _id(artifact["size_in_bytes"])
    if size > limit:
        raise ValueError("Oversized SDK artifact")
    try:
        data = github(
            f"{REPO}/actions/artifacts/{artifact['id']}/zip",
            accept="application/vnd.github+json",
        )
    except Missing as exc:
        raise MissingEvidence("SDK artifact no longer available") from exc
    if len(data) != size or artifact["digest"] != "sha256:" + sha256(data).hexdigest():
        raise ValueError("SDK archive digest or size mismatch")
    with ZipFile(BytesIO(data)) as archive:
        items = archive.infolist()
        names = set(archive.namelist())
        if len(items) > 64 or len(items) != len(names) or path not in names:
            raise ValueError("Unexpected SDK archive members")
        for item in items:
            if (
                item.orig_filename != item.filename
                or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG)
                or item.compress_type not in (ZIP_STORED, ZIP_DEFLATED)
                or item.flag_bits & 1
                or not re.fullmatch(r"[\w./-]+", item.filename)
                or {".", "..", ""}.intersection(item.filename.split("/"))
            ):
                raise ValueError("Invalid SDK archive entry")
        if archive.getinfo(path).file_size > 64 * 1024:
            raise ValueError("Oversized SDK JSON")
        raw = archive.read(path)
        value = json.loads(raw, object_pairs_hook=_object)
        if packages is None:
            for name in names - {path}:
                if not (
                    path.startswith("YOAO/YOAO/sdk-released/")
                    and name.startswith("_temp/sdk-reports/")
                ):
                    raise ValueError("Unexpected SDK report")
            return value
        if names != {*packages, path} or sum(i.file_size for i in items) > 2 * limit:
            raise ValueError("Invalid SDK package set or size")
        hashes = {}
        for name in packages:
            if not archive.getinfo(name).file_size:
                raise ValueError("Empty SDK package")
            with archive.open(name) as stream:
                hashes[name] = file_digest(stream, "sha256").hexdigest()
        return value, sha256(raw).hexdigest(), hashes


def _identity(inputs, binding, suite):
    return {
        **binding,
        "suite": suite["id"],
        "repository": suite["repo"],
        "python": suite["python"],
        "node": suite["node"],
        "checkouts": checkout_shas(inputs, suite["sources"]),
        "conclusion": "success",
    }


def _candidates(inputs, binding, artifacts):
    attempt = binding["attempt"]
    versions = inputs["versions"]
    for package in (PLATFORM, PLUGIN):
        if str(Version(versions[package])) != versions[package]:
            raise ValueError("Noncanonical SDK package version")
    if not re.fullmatch(
        r"[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[0-9]+)?", versions[JS]
    ) or Version(versions[JS]) != Version(versions[PLUGIN]):
        raise ValueError("Mismatched Plugin-SDK versions")
    packages = {
        f"yoao_sdk-{versions[PLATFORM]}-py3-none-any.whl": PLATFORM,
        f"yoao_sdk-{versions[PLATFORM]}.tar.gz": PLATFORM,
        f"yoao_plugin_sdk-{versions[PLUGIN]}-py3-none-any.whl": PLUGIN,
        f"yoao-plugin-sdk-{versions[JS]}.tgz": JS,
    }
    manifest, checksum, hashes = _read(
        artifacts[f"sdk-bundle-{attempt}"], MANIFEST, packages
    )
    files = {
        name: {"package": pkg, "version": versions[pkg], "sha256": hashes[name]}
        for name, pkg in packages.items()
    }
    if manifest != {**binding, "files": files}:
        raise ValueError("Invalid SDK bundle manifest")
    results = _read(artifacts[f"sdk-results-{attempt}"], "sdk-results.json")
    expected = {s["id"]: s for s in CANDIDATE}
    for row in results:
        suite = expected.pop(row["suite"], None)
        if not suite or row != {
            **_identity(inputs, binding, suite),
            "manifest_sha256": checksum,
            "verified_files": hashes,
        }:
            raise ValueError("Mismatched or duplicate candidate receipt")
    if expected:
        raise ValueError("Incomplete candidate receipts")
    return packages


def _lock_paths(name):
    if name == "distributions":
        return {"YOAO/packages/python-sdk/uv.lock"}, {PLUGIN}
    if name.startswith("protocol-"):
        return {"Plugin-SDK/scripts/protocol-requirements.lock"}, {PLATFORM}
    trainer = name.startswith("trainer-")
    expected = {PLUGIN} if trainer else {PLATFORM, PLUGIN}
    filename = "scripts/plugin-sdk-requirements.lock" if trainer else PUBLIC
    paths = {f"{PLUGINS}/{filename}"}
    if name in SUITES or trainer:
        slug = (
            "rapidocr"
            if name == "uv-source-contract"
            else name.removeprefix("trainer-").rsplit("-python", 1)[0]
        )
        root = f"{PLUGINS}/plugins/{'trainer' if trainer else 'inference'}/{slug}"
        paths.add(f"{root}/uv.lock")
        extras = {
            "libreyolo-python311": ("third-party-requirements.lock",),
            "rapidocr-python310": ("requirements-cpu.txt",),
            "onnxtools-python310": tuple(
                f"requirements-{s}.txt"
                for s in ("build", "runtime", "supervision", "vcs")
            ),
        }
        paths.update(f"{root}/{f}" for f in extras.get(name, ()))
    return paths, expected


def _committed(inputs, key, expected):
    repo, path = key.split("/", 1)
    sha = commit_sha(inputs["repositories"][repo]["checkout_sha"])
    blob = github(f"YOAO-Labs/{repo}/contents/{path}?ref={sha}")
    _require(blob, path=path, type="file", encoding="base64")
    if _id(blob["size"]) > 1024 * 1024:
        raise ValueError("Oversized SDK dependency lock")
    content = base64.b64decode(blob["content"].replace("\n", ""), validate=True)
    _require(blob, size=len(content))
    pins = None
    if path.endswith("/uv.lock"):
        with TemporaryDirectory() as directory:
            lock = Path(directory) / "uv.lock"
            lock.write_bytes(content)
            pins = uv_pins(lock, expected)
    elif path.startswith("scripts/"):
        pins = requirements(content.decode(), expected)
    return sha256(content).hexdigest(), pins


def _released(inputs, binding, artifacts, packages):
    cache = {}
    versions = {}
    for suite in RELEASED:
        name = suite["id"]
        row = _read(
            artifacts[f"sdk-released-{binding['attempt']}-{name}"],
            f"YOAO/YOAO/sdk-released/{name}.json",
        )
        identity = _identity(inputs, binding, suite)
        expected = {**identity, "phases": dict.fromkeys(PHASES, "success"), "locks": {}}
        paths, dependencies = _lock_paths(name)
        pins = None
        for key in sorted(paths):
            if key not in cache:
                cache[key] = _committed(inputs, key, dependencies)
            checksum, locked = cache[key]
            expected["locks"][key] = checksum
            if locked:
                if pins and pins != locked:
                    raise ValueError(f"Conflicting committed pins for {name}")
                pins = locked
        if name == "public-javascript":
            version = pins[PLUGIN]["version"]
            integrity = row["npm"]["integrity"]
            if not re.fullmatch(r"sha512-[A-Za-z0-9+/]{85}[AQgw]==", integrity):
                raise ValueError("Invalid npm integrity")
            expected["npm"] = {
                "version": version,
                "integrity": integrity,
                "source": f"https://registry.npmjs.org/{JS}/-/plugin-sdk-{version}.tgz",
            }
            versions[name] = {JS: version}
        else:
            expected["pins"] = pins
            versions[name] = {pkg: pin["version"] for pkg, pin in pins.items()}
        if name == "distributions" or name.startswith("protocol-"):
            package = PLATFORM if name == "distributions" else PLUGIN
            sums = row["provider"]["sha256"]
            if sums.keys() != {
                file for file, pkg in packages.items() if pkg == package
            } or not all(
                re.fullmatch("[0-9a-f]{64}", value) for value in sums.values()
            ):
                raise ValueError("Invalid Released provider hashes")
            expected["provider"] = {
                "package": package,
                "version": inputs["versions"][package],
                "source": identity["checkouts"][suite["repo"]],
                "sha256": sums,
            }
        if row != expected:
            raise ValueError(f"Invalid Released SDK receipt: {name}")
    return versions


def inspect_run(inputs, run_id, attempt) -> dict[str, dict[str, str]]:
    """Return public package versions only for the caller's current registered run."""
    try:
        url = f"{REPO}/actions/runs/{_id(run_id)}"
        sha = commit_sha(inputs["coordinator_sha"])
        _require(inputs["repositories"]["YOAO"], base_ref="dev", base_sha=sha)
        expected = dict(
            id=run_id,
            run_attempt=_id(attempt),
            path=WORKFLOW,
            event="workflow_dispatch",
            head_branch="dev",
            head_sha=sha,
            status="completed",
            conclusion="success",
        )
        run = github(url)
        _require(run, **expected)
        for key in ("repository", "head_repository"):
            _require(run[key], full_name=REPO, id=_id(run["repository"]["id"]))
        _verify_actions(run, attempt, sha)
        artifacts = _artifacts(run, attempt)
        snapshot = _read(
            artifacts[f"sdk-integration-{attempt}"], "sdk-integration.json"
        )
        checksum = digest(inputs)
        if snapshot != {"inputs": inputs, "integration_digest": checksum}:
            raise ValueError("SDK snapshot mismatch")
        binding = {
            "root": inputs["root"],
            "schema_version": 1,
            "integration_digest": checksum,
            "run_id": str(run_id),
            "attempt": attempt,
            "workflow": f"{REPO}/{WORKFLOW}@refs/heads/dev",
        }
        packages = _candidates(inputs, {**binding, "track": "candidate"}, artifacts)
        versions = _released(
            inputs, {**binding, "track": "released"}, artifacts, packages
        )
        _require(github(url), **expected)
        _require(github(f"{REPO}/git/ref/heads/dev")["object"], type="commit", sha=sha)
        return versions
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
        raise ValueError("Malformed SDK integration evidence") from exc
