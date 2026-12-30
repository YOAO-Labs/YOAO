import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from packaging.utils import parse_wheel_filename


def run(*args, cwd=None):
    subprocess.run(args, cwd=cwd, check=True)


def wheel_versions(wheels: Path) -> tuple[str, str]:
    versions = {}
    for wheel in wheels.glob("*.whl"):
        name, version, _, _ = parse_wheel_filename(wheel.name)
        if name in versions or name not in {"yoao-sdk", "yoao-plugin-sdk"}:
            raise ValueError(f"Unexpected wheel: {wheel.name}")
        versions[name] = str(version)
    if len(versions) != 2:
        raise ValueError("Expected both SDK wheels")
    return versions["yoao-sdk"], versions["yoao-plugin-sdk"]


def smoke(wheels: Path, work: Path) -> Path:
    cache = work / "wheelhouse"
    run(
        sys.executable,
        "-m",
        "pip",
        "download",
        "--only-binary=:all:",
        "--dest",
        cache,
        *sorted(wheels.glob("*.whl")),
        "yoao-sdk[protocol]",
        "yoao-plugin-sdk[inference-runtime]",
        "PyYAML>=6,<7",
        "packaging",
    )
    env = work / "smoke"
    run("uv", "venv", "--no-cache", "--offline", "--python", sys.executable, env)
    python = env / "bin/python"
    run(
        "uv",
        "pip",
        "install",
        "--offline",
        "--no-cache",
        "--python",
        python,
        "--no-index",
        "--only-binary",
        ":all:",
        "--find-links",
        cache,
        *sorted(wheels.glob("*.whl")),
        "yoao-sdk[protocol]",
        "yoao-plugin-sdk[inference-runtime]",
        "PyYAML",
        "packaging",
    )
    run("uv", "pip", "check", "--python", python)
    run(
        python,
        "-I",
        "-c",
        "from yoao.contracts.inference.plugin import parse_inference_manifest; "
        "from yoao_plugin_sdk.inference.runtime.plugin_service import install_plugin_boundary",
        cwd=work,
    )
    return python


def build_candidates(workspace: Path, wheels: Path) -> None:
    wheels.mkdir(parents=True, exist_ok=False)
    build = (
        "uv",
        "build",
        "--no-sources",
        "--no-create-gitignore",
        "--out-dir",
        wheels,
    )
    run(*build, workspace / "YOAO/packages/python-sdk")
    run(*build, "--wheel", workspace / "Plugin-SDK/packages/python")
    run(
        "npm",
        "pack",
        "--ignore-scripts",
        "--pack-destination",
        wheels,
        cwd=workspace / "Plugin-SDK/packages/js",
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Stage SDK updates in three disposable Git checkouts."
    )
    parser.add_argument("--workspace", required=True, type=Path)
    parser.add_argument("--wheels", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--build", action="store_true", help="Only build the candidate distributions."
    )
    mode.add_argument(
        "--preview",
        action="store_true",
        help="Validate prebuilt candidates using disposable path pins.",
    )
    args = parser.parse_args()
    workspace = args.workspace.resolve()
    platform = workspace / "YOAO"
    sdk = workspace / "Plugin-SDK"
    plugins = workspace / "YOAO-Plugins"
    wheels = args.wheels.resolve()
    outputs = {}
    for key, root in [("sdk", platform), ("plugin", sdk), ("plugins", plugins)]:
        if subprocess.check_output(["git", "status", "--porcelain"], cwd=root):
            raise ValueError(f"Expected a clean disposable checkout: {root}")
        outputs[key + "_sha"] = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=root, text=True
        ).strip()
    if args.build:
        build_candidates(workspace, wheels)
        return
    sdk_version, plugin_version = wheel_versions(wheels)
    js = json.loads((sdk / "packages/js/package.json").read_text())
    if (
        js["name"] != "@yoao/plugin-sdk"
        or re.sub(r"-rc\.(\d+)$", r"rc\1", js["version"]) != plugin_version
    ):
        raise ValueError("Python and npm Plugin-SDK versions differ")
    outputs.update(sdk_version=sdk_version, plugin_version=plugin_version)
    with tempfile.TemporaryDirectory() as tmp:
        python = smoke(wheels, Path(tmp))
        run(
            python,
            Path(__file__).with_name("sdk_pins.py"),
            "--platform",
            platform,
            "--plugin-sdk",
            sdk,
            "--plugins",
            plugins,
            "--wheels",
            wheels,
            *(["--preview"] if args.preview else []),
        )
    for root in (platform, sdk, plugins):
        run("git", "diff", "--check", cwd=root)
        run("git", "diff", "--stat", cwd=root)
    for path in sorted(wheels.iterdir()):
        if path.suffix in {".whl", ".tgz"}:
            with path.open("rb") as stream:
                print(hashlib.file_digest(stream, "sha256").hexdigest(), path.name)
    print(json.dumps(outputs))
    if output_file := os.getenv("GITHUB_OUTPUT"):
        with open(output_file, "a") as stream:
            for key, value in outputs.items():
                print(f"{key}={value}", file=stream)


if __name__ == "__main__":
    main()
