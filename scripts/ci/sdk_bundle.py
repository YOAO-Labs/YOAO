import argparse
from email.parser import BytesHeaderParser
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
from zipfile import ZipFile

from packaging.requirements import Requirement
from packaging.version import Version
import yaml

from sdk_integration import BRANCHES, SCHEMA_VERSION, digest, head, read_snapshot
from sdk_pins import PLUGIN_SDK, SDK, read_pins, sha256
from sdk_stage import build_candidates


JS = "@yoao/plugin-sdk"
MANIFEST = "sdk-manifest.json"
CODE = ["YOAO", "YOAO-Plugins"]


def plugin_python_versions(registry_path: Path) -> list[str]:
    registry = json.loads(registry_path.read_text(encoding="utf-8"))
    versions = registry.get("plugin_sdk_python_versions")
    if (
        not isinstance(versions, list)
        or not all(isinstance(v, str) and re.fullmatch(r"3\.\d+", v) for v in versions)
        or not {"3.10", "3.11", "3.12"}.issubset(versions)
        or len(set(versions)) != len(versions)
    ):
        raise ValueError("Incomplete Plugin-SDK Python matrix")
    return versions


def suites(workspace):
    def jobs(repo, workflow):
        path = workspace / repo / ".github/workflows" / workflow
        return yaml.load(path.read_text(), Loader=yaml.BaseLoader)["jobs"]

    entries = []

    def add(name, repo, python, *, node="", sources=None, submodules=False):
        if not re.fullmatch(r"[a-z0-9-]+", name) or not re.fullmatch(r"3\.\d+", python):
            raise ValueError(f"Unexpected suite {name} or Python {python}")
        entries.append(
            {
                "id": name,
                "repo": repo,
                "python": python,
                "node": node,
                "sources": sources or [repo],
                "submodules": submodules,
            }
        )

    add("distributions", "YOAO", "3.11")
    add("locks", "YOAO", "3.12", sources=CODE, submodules=True)
    versions = plugin_python_versions(workspace / "YOAO/scripts/ci/test-suites.json")
    for version in versions:
        add("protocol-" + version.replace(".", ""), "YOAO", version)
    add("javascript", "YOAO", "3.12", node="20")
    for workflow in ("plugin-python.yml", "plugin-trainer.yml"):
        for name, job in jobs("YOAO-Plugins", workflow).items():
            (python,) = [
                step["with"]["python-version"]
                for step in job["steps"]
                if step.get("uses", "").startswith("actions/setup-python@")
            ]
            add(
                name,
                "YOAO-Plugins",
                python,
                submodules=name in {"uv-source-contract", "grounded-sam2-python310"},
            )
    add("documentation", "YOAO-Docs", "3.11", node="22", sources=list(BRANCHES))
    ids = {entry["id"] for entry in entries}
    required = {
        "uv-source-contract",
        "libreyolo-python311",
        "ultralytics-yolo-python312",
        "rapidocr-python310",
        "onnxtools-python310",
        "grounded-sam2-python310",
        "sam3-python312",
        "trainer-libreyolo-python312",
        "trainer-ultralytics-yolo-python312",
    }
    if len(ids) != len(entries) or not required <= ids:
        raise ValueError(
            f"Duplicate or missing plugin suites: {sorted(required - ids)}"
        )
    return entries


def check_protocol(plugin, platform_version):
    with ZipFile(plugin.wheel) as archive:
        (path,) = [
            name for name in archive.namelist() if name.endswith(".dist-info/METADATA")
        ]
        metadata = BytesHeaderParser().parsebytes(archive.read(path))
    requirements = [Requirement(raw) for raw in metadata.get_all("Requires-Dist", [])]
    for extra in ("inference", "inference-runtime"):
        selected = [
            req
            for req in requirements
            if req.name == SDK
            and (not req.marker or req.marker.evaluate({"extra": extra}))
        ]
        if (
            len(selected) != 1
            or "protocol" not in selected[0].extras
            or selected[0].url
            or platform_version not in selected[0].specifier
        ):
            raise ValueError(
                f"{PLUGIN_SDK}[{extra}] does not accept {SDK}[protocol] {platform_version}"
            )


def archive_member(path, member):
    with tarfile.open(path, "r:gz") as archive:
        (item,) = [
            entry for entry in archive if entry.name == member and entry.isfile()
        ]
        return archive.extractfile(item).read()


def distributions(directory, versions):
    pins = read_pins(directory, preview=True)
    for name, pin in pins.items():
        if str(pin.version) != versions[name]:
            raise ValueError(f"{name} wheel differs from frozen version")
    check_protocol(pins[PLUGIN_SDK], pins[SDK].version)
    js_version = versions[JS]
    if (
        not re.fullmatch(r"\d+\.\d+\.\d+(?:-rc\.\d+)?", js_version)
        or Version(js_version) != pins[PLUGIN_SDK].version
    ):
        raise ValueError("Python and npm Plugin-SDK versions differ")
    stem = f"yoao_sdk-{versions[SDK]}"
    sdist = directory / f"{stem}.tar.gz"
    js = directory / f"yoao-plugin-sdk-{js_version}.tgz"
    for path in (sdist, js):
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Missing or invalid distribution: {path.name}")
    metadata = BytesHeaderParser().parsebytes(archive_member(sdist, f"{stem}/PKG-INFO"))
    if metadata.get_all("Name") != [SDK] or metadata.get_all("Version") != [
        versions[SDK]
    ]:
        raise ValueError("Invalid platform sdist metadata")
    package = json.loads(archive_member(js, "package/package.json"))
    if package["name"] != JS or package["version"] != js_version:
        raise ValueError("Unexpected npm tarball metadata")
    files = {
        pin.wheel.name: {
            "package": name,
            "version": versions[name],
            "sha256": pin.digest,
        }
        for name, pin in pins.items()
    }
    for name, path in [(SDK, sdist), (JS, js)]:
        files[path.name] = {
            "package": name,
            "version": versions[name],
            "sha256": sha256(path),
        }
    return files


def execution():
    if os.getenv("GITHUB_ACTIONS") == "true":
        return {
            "workflow": os.environ["GITHUB_WORKFLOW_REF"],
            "run_id": os.environ["GITHUB_RUN_ID"],
            "attempt": int(os.environ["GITHUB_RUN_ATTEMPT"]),
        }
    return {"workflow": "local", "run_id": os.environ["SDK_LOCAL_RUN"], "attempt": 1}


def binding(inputs, *, track="candidate"):
    return {
        "schema_version": SCHEMA_VERSION,
        "root": inputs["root"],
        "integration_digest": digest(inputs),
        "track": track,
        **execution(),
    }


def write_new(path, value):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, sort_keys=True, indent=2)
        stream.write("\n")


def seal(directory, inputs):
    files = distributions(directory, inputs["versions"])
    if {p.name for p in directory.iterdir()} != files.keys():
        raise ValueError("Unexpected file in SDK bundle")
    path = directory / MANIFEST
    write_new(path, {**binding(inputs), "files": files})
    return sha256(path)


def verify_bundle(directory, inputs, expected_digest):
    path = directory / MANIFEST
    if path.is_symlink() or sha256(path) != expected_digest:
        raise ValueError("SDK manifest digest mismatch")
    manifest = json.loads(path.read_bytes())
    files = manifest.pop("files")
    if manifest != binding(inputs):
        raise ValueError("SDK bundle belongs to another snapshot, run or attempt")
    if {p.name for p in directory.iterdir()} != {*files, MANIFEST}:
        raise ValueError("Unexpected SDK file set")
    for name, entry in files.items():
        artifact = directory / name
        if (
            artifact.is_symlink()
            or not artifact.is_file()
            or sha256(artifact) != entry["sha256"]
        ):
            raise ValueError(f"SDK artifact mismatch: {name}")
    return files


def checkout_shas(inputs, sources):
    return {repo: inputs["repositories"][repo]["checkout_sha"] for repo in sources}


def verify_sources(workspace, inputs, sources):
    expected = checkout_shas(inputs, sources)
    for repo, sha in expected.items():
        if head(workspace / repo) != sha:
            raise ValueError(f"{repo}: expected checkout {sha}")
    return expected


def receipt(inputs, suite, shas, manifest_digest, files, conclusion):
    return {
        **binding(inputs),
        "suite": suite["id"],
        "repository": suite["repo"],
        "python": suite["python"],
        "node": suite["node"],
        "checkouts": shas,
        "manifest_sha256": manifest_digest,
        "verified_files": {name: entry["sha256"] for name, entry in files.items()},
        "conclusion": conclusion,
    }


def collect(directory, inputs, matrix, manifest_digest, files):
    results = []
    expected = {f"{suite['id']}.json": suite for suite in matrix}
    if (
        not expected
        or len(expected) != len(matrix)
        or {p.name for p in directory.iterdir()} != expected.keys()
    ):
        raise ValueError("Missing, duplicate or unexpected SDK receipts")
    for name, suite in expected.items():
        result = json.loads((directory / name).read_bytes())
        shas = checkout_shas(inputs, suite["sources"])
        if result != receipt(inputs, suite, shas, manifest_digest, files, "success"):
            raise ValueError(f"Failed or mismatched receipt: {name}")
        results.append(result)
    return results


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("action", choices=("plan", "build", "test", "collect"))
    parser.add_argument("--workspace", type=Path, default=Path("frozen"))
    parser.add_argument("--snapshot", required=True, type=Path)
    parser.add_argument("--bundle", type=Path, default=Path("sdk-bundle"))
    parser.add_argument("--receipts", type=Path, default=Path("sdk-receipts"))
    args = parser.parse_args()
    inputs = read_snapshot(args.snapshot)
    workspace = args.workspace.resolve()
    bundle = args.bundle.resolve()
    if args.action == "plan":
        verify_sources(workspace, inputs, BRANCHES)
        print(json.dumps(suites(workspace), separators=(",", ":")))
        return
    if args.action == "build":
        verify_sources(workspace, inputs, ("YOAO",))
        build_candidates(workspace, bundle)
        print(seal(bundle, inputs))
        return
    manifest_digest = os.environ["SDK_MANIFEST_SHA256"]
    files = verify_bundle(bundle, inputs, manifest_digest)
    if args.action == "collect":
        matrix = json.loads(os.environ["SDK_MATRIX"])
        results = collect(args.receipts, inputs, matrix, manifest_digest, files)
        print(json.dumps(results, indent=2))
        return
    suite = json.loads(os.environ["SDK_SUITE"])
    shas = verify_sources(workspace, inputs, suite["sources"])
    runner = Path(__file__).with_name("run-sdk-suite.sh").resolve()
    env = {
        key: value
        for key, value in os.environ.items()
        if key
        not in {
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "GITHUB_ENV",
            "GITHUB_PATH",
            "GITHUB_OUTPUT",
            "GITHUB_STEP_SUMMARY",
            "PYTHONPATH",
        }
    }
    result = subprocess.run(
        ["bash", runner, suite["id"], bundle, suite["python"]], cwd=workspace, env=env
    )
    verify_bundle(bundle, inputs, manifest_digest)
    verify_sources(workspace, inputs, suite["sources"])
    outcome = "failure" if result.returncode else "success"
    args.receipts.mkdir(exist_ok=True)
    write_new(
        args.receipts / f"{suite['id']}.json",
        receipt(inputs, suite, shas, manifest_digest, files, outcome),
    )
    raise SystemExit(result.returncode)


if __name__ == "__main__":
    main()
