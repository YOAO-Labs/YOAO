"""Run SDK tests once, against installed distributions or their repository inputs."""

import argparse
import hashlib
import os
from collections import Counter
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib
from urllib.parse import urlsplit
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[2]
SDK = ROOT / "packages/python-sdk"
REPOSITORY_ONLY = (
    "tests/test_openapi_contract.py",
    "tests/test_web_contract.py",
)


def unpack_tests(dist: Path, name: str, into: Path) -> Path:
    (archive,) = dist.glob(f"{name}-*.tar.gz")
    root = archive.name.removesuffix(".tar.gz")
    with tarfile.open(archive) as package:
        tests = (m for m in package if m.name.startswith(f"{root}/tests/"))
        package.extractall(into, members=tests, filter="data")
    return into / root


def test_files(root: Path) -> set[str]:
    return {
        p.relative_to(root).as_posix()
        for p in (root / "tests").rglob("*")
        if p.suffix in {".py", ".json"} and p.is_file()
    }


def junit_key(nodeid: str) -> tuple[str, str]:
    address, bracket, parameters = nodeid.partition("[")
    module, *classes, function = address.split("::")
    return (
        ".".join((module.removesuffix(".py").replace("/", "."), *classes)),
        function + bracket + parameters,
    )


def matches_sdk_collection(collection: Path, observed: Counter) -> bool:
    selected = Counter(
        junit_key(line)
        for line in collection.read_text().splitlines()
        if line.startswith("tests/") and "::" in line
    )
    if selected and selected == observed and all(n == 1 for n in selected.values()):
        return True
    print(
        f"SDK case mismatch: missing={selected - observed}, extra={observed - selected}",
        file=sys.stderr,
    )
    return False


def released_plugin_requirement() -> str:
    with (SDK / "uv.lock").open("rb") as stream:
        packages = tomllib.load(stream)["package"]
    (plugin,) = [item for item in packages if item["name"] == "yoao-plugin-sdk"]
    (wheel,) = plugin["wheels"]
    url = urlsplit(wheel["url"])
    expected = f"yoao_plugin_sdk-{plugin['version']}-py3-none-any.whl"
    if (
        plugin["source"] != {"registry": "https://pypi.org/simple"}
        or url.scheme != "https"
        or url.netloc != "files.pythonhosted.org"
        or not url.path.endswith("/" + expected)
        or url.fragment
        or not re.fullmatch(r"sha256:[a-f0-9]{64}", wheel["hash"])
    ):
        raise ValueError("Expected a hash-locked Plugin-SDK wheel from PyPI")
    return f"yoao-plugin-sdk[inference-runtime] @ {wheel['url']}#{wheel['hash'].replace(':', '=')}"


def phase(name: str) -> None:
    if path := os.getenv("SDK_PHASE_LOG"):
        with open(path, "a") as log:
            print(name, file=log)


def main(reports: Path, candidates: Path | None, official=None) -> int:
    reports = reports.resolve()
    reports.mkdir(parents=True, exist_ok=False)
    source = (
        official[1].resolve(strict=True) / "packages/python-sdk" if official else SDK
    )
    supplied = official[0] if official else candidates
    omitted = ()
    if supplied is None:
        plugin_requirement = released_plugin_requirement()
    else:
        supplied = supplied.resolve(strict=True)
        (plugin_sdk_wheel,) = supplied.glob("yoao_plugin_sdk-*.whl")
        plugin_requirement = f"{plugin_sdk_wheel}[inference-runtime]"
        omitted = ("--no-emit-package", "yoao-plugin-sdk")
        with plugin_sdk_wheel.open("rb") as blob:
            digest = hashlib.file_digest(blob, "sha256").hexdigest()
        (reports / "plugin-sdk.sha256").write_text(
            f"{digest}  {plugin_sdk_wheel.name}\n", encoding="utf-8"
        )
    with tempfile.TemporaryDirectory(prefix="yoao-sdk-tests-") as temporary:
        work = Path(temporary).resolve()
        if work.is_relative_to(source.parents[1]):
            raise ValueError("TMPDIR must be outside the checkout for artifact tests")
        dist = supplied or work / "dist"
        python = work / "venv/bin/python"
        env = {**os.environ, "PATH": f"{python.parent}{os.pathsep}{os.environ['PATH']}"}
        env.pop("PYTHONPATH", None)

        def run(*args, cwd=work):
            subprocess.run(args, cwd=cwd, env=env, check=True)

        if supplied is None:
            run(
                "uv",
                "build",
                "--no-sources",
                "--python",
                sys.executable,
                "--out-dir",
                dist,
                source,
            )
        (sdk_wheel,) = dist.glob("yoao_sdk-*.whl")
        artifacts = [sdk_wheel]
        if not official:
            (sdk_sdist,) = dist.glob("yoao_sdk-*.tar.gz")
            artifacts.insert(0, sdk_sdist)
        with (reports / "distributions.sha256").open("w") as sums:
            for artifact in artifacts:
                with artifact.open("rb") as blob:
                    digest = hashlib.file_digest(blob, "sha256").hexdigest()
                print(f"{digest}  {artifact.name}", file=sums)
        run("uv", "venv", "--python", sys.executable, python.parent.parent)
        constraints = work / "constraints.txt"
        run(
            "uv",
            "export",
            "--quiet",
            "--project",
            source,
            "--locked",
            "--all-extras",
            "--group",
            "plugin-tests",
            *omitted,
            "--no-emit-local",
            "--no-hashes",
            "--output-file",
            constraints,
        )
        install = (
            "uv",
            "pip",
            "install",
            "--python",
            python,
            "--constraints",
            constraints,
        )
        run(*install, artifacts[0])
        run(
            python,
            "-I",
            "-c",
            """
import json, subprocess, sys
from importlib.resources import files
from pathlib import Path
from yoao import describe_operation
import yoao.contracts.task, yoao.contracts.lifecycle, yoao.contracts.plugin, yoao.contracts.training, yoao.contracts.training.assets, yoao.contracts.inference
assert files('yoao.contracts').joinpath('protocol_v2', '__init__.py').is_file()
assert yoao.contracts.plugin.PluginUiViewV1 is not None
assert describe_operation('training_runs.create')['name'] == 'POST /api/v1/projects/{project_id}/training-runs'
assert files('yoao').joinpath('AGENT_GUIDE.md').is_file()
cli = Path(sys.executable).with_name('yoao')
result = subprocess.run([cli, '--error-format', 'json', '--version'], capture_output=True, text=True)
assert result.returncode == 1 and json.loads(result.stderr)['kind'] == 'dependency_error', result
""",
        )
        if official:
            run(
                "uv",
                "venv",
                "--clear",
                "--python",
                sys.executable,
                python.parent.parent,
            )
        run(
            *install,
            *(() if official else ("--reinstall-package", "yoao-sdk")),
            f"{sdk_wheel}[test,plugins,protocol]",
            plugin_requirement,
        )
        phase("dependencies")
        run("uv", "pip", "check", "--python", python)
        phase("startup")
        run(
            python,
            "-I",
            "-c",
            "import yoao.contracts.protocol_v2; "
            "from yoao_plugin_sdk.inference.runtime.plugin_service import install_plugin_boundary; "
            "from yoao.contracts.inference.plugin import parse_inference_manifest",
        )
        run(python.parent / "yoao", "--version")
        phase("contract")

        if official:
            sdk = work / "installed"
            shutil.copytree(
                source / "tests",
                sdk / "tests",
                ignore=shutil.ignore_patterns("__pycache__"),
            )
            for path in REPOSITORY_ONLY:
                (sdk / path).unlink()
        else:
            sdk = unpack_tests(dist, "yoao_sdk", work)
        expected = test_files(source) - set(REPOSITORY_ONLY)
        if difference := expected ^ test_files(sdk):
            raise ValueError(
                f"SDK source and archive test inventory differ: {sorted(difference)}"
            )
        suites = [
            ("sdk-repository", source, REPOSITORY_ONLY),
            ("sdk-installed", sdk, ("tests",)),
        ]

        collection = reports / "sdk-collection.txt"
        with collection.open("w") as output:
            collected = subprocess.run(
                [python, "-I", "-m", "pytest", "--collect-only", "-q", "tests"],
                cwd=source,
                env=env,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        observed = Counter()
        failed = collected.returncode != 0
        for name, cwd, nodes in suites:
            report = reports / f"{name}.xml"
            result = subprocess.run(
                [python, "-I", "-m", "pytest", "-q", f"--junitxml={report}", *nodes],
                cwd=cwd,
                env=env,
            )
            if result.returncode:
                failed = True
            if not report.is_file():
                print(f"{name}: missing JUnit", file=sys.stderr)
                failed = True
                continue
            cases = list(ElementTree.parse(report).iter("testcase"))
            if name in ("sdk-repository", "sdk-installed"):
                observed.update(
                    (c.attrib["classname"], c.attrib["name"]) for c in cases
                )
            if not cases or any(c.find("skipped") is not None for c in cases):
                print(f"{name}: empty or skipped artifact cases", file=sys.stderr)
                failed = True
        if not matches_sdk_collection(collection, observed):
            failed = True
        return int(failed)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "reports", type=Path, help="new directory for per-suite JUnit reports"
    )
    supplied = parser.add_mutually_exclusive_group()
    supplied.add_argument(
        "--candidates",
        type=Path,
        help="Preverified platform sdist, wheel and Plugin-SDK wheel directory",
    )
    supplied.add_argument(
        "--official",
        type=Path,
        nargs=2,
        metavar=("WHEELS", "CHECKOUT"),
        help="Test verified PyPI wheels against a frozen YOAO checkout without building",
    )
    args = parser.parse_args()
    raise SystemExit(main(args.reports, args.candidates, args.official))
