"""Run SDK tests once, against installed distributions or their repository inputs."""

from __future__ import annotations

import argparse
import ast
from collections import Counter
import hashlib
import json
import os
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
PLUGIN_PY_SDK = ROOT / "packages/plugin-sdk-python"
PLUGIN_JS_SDK = ROOT / "packages/plugin-sdk-js"
REPOSITORY_ONLY = (
    "tests/test_openapi_contract.py",
    "tests/test_web_contract.py",
)


def _sha256(path: Path) -> str:
    with path.open("rb") as blob:
        return hashlib.file_digest(blob, "sha256").hexdigest()


def _read_python_version(path: Path) -> str:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "__version__"
            for target in node.targets
        ):
            if isinstance(node.value, ast.Constant) and isinstance(
                node.value.value, str
            ):
                return node.value.value
    raise ValueError(f"Expected literal __version__ in {path}")


def _read_js_version(path: Path) -> str:
    data = json.loads(path.read_text(encoding="utf-8"))
    version = data.get("version") if isinstance(data, dict) else None
    if not isinstance(version, str) or not version:
        raise ValueError(f"Expected string version in {path}")
    return version


def _parse_junit_counts(report: Path) -> dict[str, int]:
    cases = list(ElementTree.parse(report).iter("testcase"))
    failed = sum(1 for c in cases if c.find("failure") is not None)
    errors = sum(1 for c in cases if c.find("error") is not None)
    skipped = sum(1 for c in cases if c.find("skipped") is not None)
    passed = len(cases) - failed - errors - skipped
    return {
        "total": len(cases),
        "passed": passed,
        "failed": failed,
        "errors": errors,
        "skipped": skipped,
    }


def _find_esbuild_binary() -> tuple[str, bool]:
    explicit = os.environ.get("ESBUILD_BINARY_PATH")
    if explicit and Path(explicit).is_file() and os.access(explicit, os.X_OK):
        return explicit, True
    for candidate in (
        str(PLUGIN_JS_SDK / "node_modules/.bin/esbuild"),
        str(ROOT / "node_modules/.bin/esbuild"),
        shutil.which("esbuild"),
    ):
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return candidate, False
    raise RuntimeError(
        "Missing executable esbuild binary required for @yoao/plugin-sdk sandbox tests"
    )


def _extract_js_tarball(tarball: Path, destination: Path) -> Path:
    destination.mkdir(parents=True, exist_ok=True)
    with tarfile.open(tarball, "r:gz") as archive:
        archive.extractall(destination, filter="data")
    pkg_dir = destination / "package"
    if not (pkg_dir / "package.json").is_file():
        raise RuntimeError(f"Unexpected tarball layout in {tarball.name}")
    return pkg_dir


def _run_js_tarball_tests(
    *,
    tarball: Path,
    work: Path,
    reports: Path,
) -> dict[str, object]:
    for tool in ("node", "npm", "zip", "unzip"):
        if shutil.which(tool) is None:
            raise RuntimeError(
                f"Missing required tool {tool!r} for @yoao/plugin-sdk tarball verification"
            )
    esbuild_bin, explicit_esbuild = _find_esbuild_binary()
    js_work = work / "js-tarball-verify"
    js_work.mkdir(parents=True, exist_ok=False)
    (js_work / "package.json").write_text(
        json.dumps({"name": "yoao-plugin-sdk-tarball-verify", "private": True}) + "\n",
        encoding="utf-8",
    )
    npm_cache = work / "npm-cache"
    npm_cache.mkdir(parents=True, exist_ok=True)
    env = {
        **os.environ,
        "PATH": f"{Path(esbuild_bin).parent}{os.pathsep}{os.environ['PATH']}",
        "npm_config_cache": str(npm_cache),
    }
    if explicit_esbuild:
        env["ESBUILD_BINARY_PATH"] = esbuild_bin
    else:
        env.pop("ESBUILD_BINARY_PATH", None)
    subprocess.run(
        [
            "npm",
            "install",
            "--no-audit",
            "--no-fund",
            "--ignore-scripts",
            "--offline",
            str(tarball),
        ],
        cwd=js_work,
        env=env,
        check=True,
    )
    installed_pkg = (js_work / "node_modules/@yoao/plugin-sdk").resolve(strict=True)
    if installed_pkg.is_relative_to(ROOT):
        raise RuntimeError("Installed @yoao/plugin-sdk resolved inside checkout")

    resolve_check = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            (
                "import { fileURLToPath } from 'node:url';"
                "const mainPath = fileURLToPath(import.meta.resolve('@yoao/plugin-sdk'));"
                "const sandboxPath = fileURLToPath(import.meta.resolve('@yoao/plugin-sdk/sandbox'));"
                "console.log(JSON.stringify({ mainPath, sandboxPath }));"
            ),
        ],
        cwd=js_work,
        env=env,
        text=True,
        capture_output=True,
        check=True,
    )
    resolved = json.loads(resolve_check.stdout)
    for key in ("mainPath", "sandboxPath"):
        if not Path(resolved[key]).resolve().is_relative_to(installed_pkg):
            raise RuntimeError(
                f"{key} resolved outside installed tarball: {resolved[key]}"
            )

    test_dir = js_work / "test"
    test_dir.mkdir()
    for name in ("sdk.test.mjs", "sandbox-bridge.test.mjs", "image-analysis.worker.ts"):
        shutil.copy2(PLUGIN_JS_SDK / "test" / name, test_dir / name)
    os.symlink(installed_pkg / "examples", js_work / "examples")

    tap = subprocess.run(
        [
            "node",
            "--test",
            "--test-reporter=tap",
            "test/sdk.test.mjs",
            "test/sandbox-bridge.test.mjs",
        ],
        cwd=js_work,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    (reports / "plugin-sdk-js.tap").write_text(
        tap.stdout + tap.stderr, encoding="utf-8"
    )
    if tap.returncode != 0:
        sys.stderr.write(tap.stdout + tap.stderr)
        raise RuntimeError(f"JS tarball tests failed with exit code {tap.returncode}")

    def _tap_count(label: str) -> int:
        match = re.search(rf"^# {label} (\d+)$", tap.stdout, flags=re.MULTILINE)
        return int(match.group(1)) if match else 0

    passed = _tap_count("pass")
    failed = _tap_count("fail")
    skipped = _tap_count("skipped")
    sandbox_tested = "signed example ZIP runs as a classic worker" in tap.stdout
    sdk_tested = "validateManifest accepts theme and trainer manifests" in tap.stdout
    if (
        passed <= 0
        or failed != 0
        or skipped != 0
        or not (sandbox_tested and sdk_tested)
    ):
        raise RuntimeError(
            f"Incomplete JS tarball test execution: passed={passed}, failed={failed}, "
            f"skipped={skipped}, sandbox={sandbox_tested}, sdk={sdk_tested}"
        )

    valid_manifest = js_work / "valid-manifest.json"
    valid_manifest.write_text(
        json.dumps(
            {
                "manifest_schema": "yoao-extension-manifest/v1",
                "extension_point": "theme",
                "plugin_id": "yoao.theme.tarball-smoke",
                "version": "1.0.0",
                "display_name": "Tarball Smoke",
                "publisher": "YOAO",
                "license": "MIT",
                "protocol_version": "yoao-theme/v1",
                "capabilities": ["dark"],
                "extension": {
                    "theme_id": "tarball-smoke",
                    "tokens_file": "tokens.json",
                },
            }
        ),
        encoding="utf-8",
    )
    cli_bin = js_work / "node_modules/.bin/yoao-plugin-js"
    cli_result = subprocess.run(
        [str(cli_bin), "validate", str(valid_manifest)],
        cwd=js_work,
        env=env,
        text=True,
        capture_output=True,
        check=False,
    )
    if cli_result.returncode != 0:
        raise RuntimeError(
            f"yoao-plugin-js validate failed: {cli_result.stdout}{cli_result.stderr}"
        )

    return {
        "executed": True,
        "installed_package": str(installed_pkg),
        "passed": passed,
        "failed": failed,
        "skipped": skipped,
        "sandbox_bridge_tested": sandbox_tested,
        "cli_validate_tested": True,
    }


def _assert_inside_venv(
    python: Path, module_name: str, env: dict[str, str], cwd: Path
) -> None:
    venv_root = python.parent.parent.resolve()
    code = (
        f"import importlib, pathlib; mod = importlib.import_module({module_name!r}); "
        "path = pathlib.Path(mod.__file__).resolve(); "
        f"venv = pathlib.Path({str(venv_root)!r}).resolve(); "
        f"repo = pathlib.Path({str(ROOT)!r}).resolve(); "
        "assert path.is_relative_to(venv), f'{mod.__name__} loaded outside venv: {path}'; "
        "assert not path.is_relative_to(repo), f'{mod.__name__} leaked from checkout: {path}'"
    )
    subprocess.run([python, "-I", "-c", code], cwd=cwd, env=env, check=True)


def run_monorepo_plugin_sdk(
    reports: Path,
    *,
    target_python: str | None,
    run_js: bool,
) -> int:
    reports = reports.resolve()
    reports.mkdir(parents=True, exist_ok=False)

    sdk_version = _read_python_version(SDK / "src/yoao/_version.py")
    plugin_py_version = _read_python_version(
        PLUGIN_PY_SDK / "src/yoao_plugin_sdk/_version.py"
    )
    plugin_js_version = _read_js_version(PLUGIN_JS_SDK / "package.json")
    if plugin_py_version != plugin_js_version.replace("-rc.", "rc"):
        raise ValueError(
            f"Plugin-SDK version mismatch: python={plugin_py_version} vs js={plugin_js_version}"
        )

    target_spec = target_python or sys.executable
    with tempfile.TemporaryDirectory(prefix="yoao-monorepo-sdk-") as temporary:
        work = Path(temporary).resolve()
        if work.is_relative_to(ROOT):
            raise ValueError("TMPDIR must be outside the checkout for artifact tests")
        dist = work / "dist"
        dist.mkdir()
        uv_cache = work / "uv-cache"
        uv_cache.mkdir()
        base_env = {**os.environ}
        base_env.pop("PYTHONPATH", None)

        def run(*args: object, cwd: Path = work, env: dict[str, str] | None = None):
            subprocess.run(
                [str(a) for a in args], cwd=cwd, env=env or base_env, check=True
            )

        run(
            "uv",
            "build",
            "--no-sources",
            "--python",
            sys.executable,
            "--out-dir",
            dist,
            SDK,
        )
        run(
            "uv",
            "build",
            "--no-sources",
            "--python",
            sys.executable,
            "--out-dir",
            dist,
            PLUGIN_PY_SDK,
        )
        run(
            "npm",
            "pack",
            "--ignore-scripts",
            "--pack-destination",
            dist,
            cwd=PLUGIN_JS_SDK,
        )

        (sdk_wheel,) = dist.glob("yoao_sdk-*.whl")
        (sdk_sdist,) = dist.glob("yoao_sdk-*.tar.gz")
        (plugin_wheel,) = dist.glob("yoao_plugin_sdk-*.whl")
        (plugin_sdist,) = dist.glob("yoao_plugin_sdk-*.tar.gz")
        (js_tarball,) = dist.glob("yoao-plugin-sdk-*.tgz")

        package_artifacts = {
            "yoao-sdk": {
                "version": sdk_version,
                "wheel": {"name": sdk_wheel.name, "sha256": _sha256(sdk_wheel)},
                "sdist": {"name": sdk_sdist.name, "sha256": _sha256(sdk_sdist)},
            },
            "yoao-plugin-sdk": {
                "version": plugin_py_version,
                "wheel": {"name": plugin_wheel.name, "sha256": _sha256(plugin_wheel)},
                "sdist": {"name": plugin_sdist.name, "sha256": _sha256(plugin_sdist)},
            },
            "@yoao/plugin-sdk": {
                "version": plugin_js_version,
                "tarball": {"name": js_tarball.name, "sha256": _sha256(js_tarball)},
            },
        }
        with (reports / "monorepo-distributions.sha256").open(
            "w", encoding="utf-8"
        ) as sums:
            for artifact in (
                sdk_sdist,
                sdk_wheel,
                plugin_sdist,
                plugin_wheel,
                js_tarball,
            ):
                print(f"{_sha256(artifact)}  {artifact.name}", file=sums)

        prefetch_venv = work / "prefetch-venv"
        run("uv", "venv", "--python", target_spec, prefetch_venv)
        prefetch_py = prefetch_venv / "bin/python"
        target_major_minor = subprocess.check_output(
            [
                str(prefetch_py),
                "-c",
                "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')",
            ],
            text=True,
        ).strip()
        run(
            "uv",
            "pip",
            "install",
            "--python",
            prefetch_py,
            "--cache-dir",
            uv_cache,
            "--find-links",
            dist,
            "setuptools>=68",
            "wheel",
            f"{sdk_wheel}[test,plugins,protocol]",
            f"{plugin_wheel}[inference,inference-runtime,mask,qualification,dev]",
        )
        shutil.rmtree(prefetch_venv)

        offline_install_base = (
            "uv",
            "pip",
            "install",
            "--offline",
            "--cache-dir",
            uv_cache,
            "--find-links",
            dist,
        )

        sdist_venv = work / "venv-sdist"
        run("uv", "venv", "--python", target_spec, sdist_venv)
        sdist_py = sdist_venv / "bin/python"
        run(*offline_install_base, "--python", sdist_py, "setuptools>=68", "wheel")
        run(
            *offline_install_base,
            "--python",
            sdist_py,
            "--no-build-isolation",
            sdk_sdist,
            plugin_sdist,
        )
        _assert_inside_venv(sdist_py, "yoao", base_env, work)
        _assert_inside_venv(sdist_py, "yoao_plugin_sdk", base_env, work)
        shutil.rmtree(sdist_venv)

        if run_js:
            js_suite = _run_js_tarball_tests(
                tarball=js_tarball, work=work, reports=reports
            )
            installed_js_dir = Path(str(js_suite["installed_package"]))
        else:
            installed_js_dir = _extract_js_tarball(js_tarball, work / "js-unpacked")
            js_suite = {"executed": False}

        tests_copy = work / "plugin-sdk-tests"
        shutil.copytree(
            PLUGIN_PY_SDK / "tests",
            tests_copy,
            ignore=shutil.ignore_patterns("__pycache__"),
        )

        def _venv_env(py: Path) -> dict[str, str]:
            env = {
                **base_env,
                "PATH": f"{py.parent}{os.pathsep}{base_env['PATH']}",
                "YOAO_PLUGIN_SDK_JS_DIR": str(installed_js_dir),
            }
            env.pop("PYTHONPATH", None)
            return env

        suites_summary: dict[str, object] = {}

        core_venv = work / "venv-core"
        run("uv", "venv", "--python", target_spec, core_venv)
        core_py = core_venv / "bin/python"
        core_env = _venv_env(core_py)
        run(
            *offline_install_base,
            "--python",
            core_py,
            "setuptools>=68",
            "wheel",
            f"{plugin_wheel}[format,trainer,dev]",
        )
        _assert_inside_venv(core_py, "yoao_plugin_sdk", core_env, work)
        run(
            core_py,
            "-I",
            "-c",
            "import importlib.util; assert importlib.util.find_spec('yoao') is None",
            env=core_env,
        )
        cli = core_py.parent / "yoao-plugin"
        version_out = subprocess.check_output(
            [str(cli), "version"], cwd=work, env=core_env, text=True
        ).strip()
        if plugin_py_version not in version_out:
            raise RuntimeError(
                f"yoao-plugin version returned {version_out!r}, expected {plugin_py_version!r}"
            )
        scaffold_root = work / "scaffolds"
        scaffold_root.mkdir()
        fmt_dir = scaffold_root / "fmt-demo"
        run(cli, "init", "--type", "format_adapter", str(fmt_dir), env=core_env)
        run(cli, "validate", str(fmt_dir / "manifest.json"), env=core_env)
        run(cli, "format", "check", str(fmt_dir), env=core_env)
        trn_dir = scaffold_root / "trn-demo"
        run(cli, "init", "--type", "trainer", "--example", str(trn_dir), env=core_env)
        run(cli, "validate", str(trn_dir / "manifest.json"), env=core_env)
        run(
            *offline_install_base,
            "--python",
            core_py,
            "--no-build-isolation",
            "--no-deps",
            trn_dir,
        )
        run(
            cli,
            "trainer",
            "check",
            "--manifest",
            str(trn_dir / "manifest.json"),
            "--entrypoint",
            "trn-demo",
            "--preview",
            env=core_env,
        )
        core_xml = reports / "plugin-sdk-core.xml"
        run(
            core_py,
            "-I",
            "-m",
            "pytest",
            "-q",
            f"--junitxml={core_xml}",
            "test_sdk.py",
            "test_format_adapter_sdk.py",
            "trainer",
            cwd=tests_copy,
            env=core_env,
        )
        suites_summary["core"] = _parse_junit_counts(core_xml)
        shutil.rmtree(core_venv)

        mask_venv = work / "venv-mask"
        run("uv", "venv", "--python", target_spec, mask_venv)
        mask_py = mask_venv / "bin/python"
        mask_env = _venv_env(mask_py)
        run(*offline_install_base, "--python", mask_py, f"{plugin_wheel}[mask,dev]")
        _assert_inside_venv(mask_py, "yoao_plugin_sdk", mask_env, work)
        run(
            mask_py,
            "-I",
            "-c",
            "import importlib.util; assert importlib.util.find_spec('yoao') is None",
            env=mask_env,
        )
        mask_xml = reports / "plugin-sdk-mask.xml"
        run(
            mask_py,
            "-I",
            "-m",
            "pytest",
            "-q",
            "--import-mode=importlib",
            f"--junitxml={mask_xml}",
            "mask_utils",
            cwd=tests_copy,
            env=mask_env,
        )
        suites_summary["mask"] = _parse_junit_counts(mask_xml)
        shutil.rmtree(mask_venv)

        inf_venv = work / "venv-inference"
        run("uv", "venv", "--python", target_spec, inf_venv)
        inf_py = inf_venv / "bin/python"
        inf_env = _venv_env(inf_py)
        run(
            *offline_install_base,
            "--python",
            inf_py,
            f"{sdk_wheel}[test,plugins,protocol]",
            f"{plugin_wheel}[inference,inference-runtime,mask,qualification,dev]",
        )
        run("uv", "pip", "check", "--python", inf_py, env=inf_env)
        _assert_inside_venv(inf_py, "yoao", inf_env, work)
        _assert_inside_venv(inf_py, "yoao_plugin_sdk", inf_env, work)
        run(inf_py.parent / "yoao-plugin", "--help", env=inf_env)
        run(inf_py.parent / "yoao-plugin", "dev", "--help", env=inf_env)
        inf_xml = reports / "plugin-sdk-inference.xml"
        run(
            inf_py,
            "-I",
            "-m",
            "pytest",
            "-q",
            "--import-mode=importlib",
            f"--junitxml={inf_xml}",
            "inference_authoring",
            "inference_runtime",
            cwd=tests_copy,
            env=inf_env,
        )
        suites_summary["inference"] = _parse_junit_counts(inf_xml)
        suites_summary["javascript"] = js_suite
        shutil.rmtree(inf_venv)

        ok = True
        for name in ("core", "mask", "inference"):
            counts = suites_summary[name]
            assert isinstance(counts, dict)
            if (
                counts["passed"] <= 0
                or counts["failed"] != 0
                or counts["errors"] != 0
                or counts["skipped"] != 0
            ):
                ok = False
        receipt = {
            "schema_version": 1,
            "ok": ok,
            "python_version": target_major_minor,
            "packages": package_artifacts,
            "suites": suites_summary,
        }
        (reports / "plugin-sdk-receipt.json").write_text(
            json.dumps(receipt, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
        return 0 if ok else 1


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
    supplied.add_argument(
        "--monorepo-plugin-sdk",
        action="store_true",
        help="Build and offline-verify monorepo yoao-sdk, yoao-plugin-sdk, and @yoao/plugin-sdk artifacts",
    )
    parser.add_argument(
        "--target-python",
        default=None,
        help="Target Python version or executable for --monorepo-plugin-sdk verification",
    )
    parser.add_argument(
        "--run-js",
        action="store_true",
        help="Run @yoao/plugin-sdk outside-checkout tarball tests during --monorepo-plugin-sdk",
    )
    args = parser.parse_args()
    if args.monorepo_plugin_sdk:
        raise SystemExit(
            run_monorepo_plugin_sdk(
                args.reports,
                target_python=args.target_python,
                run_js=args.run_js,
            )
        )
    raise SystemExit(main(args.reports, args.candidates, args.official))
