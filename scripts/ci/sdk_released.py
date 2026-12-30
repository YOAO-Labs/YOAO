"""Verify and run one inference suite against the committed public SDK pins."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

PHASES = ("install", "dependencies", "startup", "contract")
PLUGINS = "YOAO-Plugins"
PLATFORM = "yoao-sdk"
PLUGIN = "yoao-plugin-sdk"
PUBLIC = "scripts/first-party-requirements.lock"
PYPI = "https://pypi.org/simple"


SUITES = {
    "uv-source-contract": "3.12",
    "libreyolo-python311": "3.11",
    "grounded-sam2-python310": "3.10",
    "ultralytics-yolo-python312": "3.12",
    "sam3-python312": "3.12",
    "rapidocr-python310": "3.10",
    "onnxtools-python310": "3.10",
}


def requirements(text, expected):
    pins = {}
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = re.fullmatch(
            r"(yoao(?:-plugin)?-sdk)==(\d+\.\d+\.\d+) --hash=sha256:([0-9a-f]{64})",
            line,
        )
        if not match or match[1] in pins:
            raise ValueError(f"Expected one immutable public pin per SDK: {line}")
        pins[match[1]] = {"version": match[2], "sha256": match[3], "source": PYPI}
    if pins.keys() != expected:
        raise ValueError(f"Expected SDK pins for {sorted(expected)}")
    return pins


def uv_pins(path, expected):
    from packaging.version import Version
    from sdk_pins import Pin, packages, verify_wheel

    pins = {}
    for package in packages(path):
        name = package["name"]
        if name not in expected:
            continue
        if name in pins:
            raise ValueError(f"Duplicate SDK in {path}: {name}")
        version = package["version"]
        (wheel,) = package["wheels"]
        spec = f"{name}=={version} --hash={wheel['hash']}"
        pins.update(requirements(spec, {name}))
        filename = f"{name.replace('-', '_')}-{version}-py3-none-any.whl"
        verify_wheel(
            path,
            package,
            Pin(name, Version(version), Path(filename), pins[name]["sha256"], False),
        )
    if pins.keys() != expected:
        raise ValueError(f"Missing SDK dependency in {path}")
    return pins


def locked_inputs(workspace, name):
    locks = {}

    def committed(path, repo=PLUGINS):
        root = workspace / repo
        lock = root / path
        content = subprocess.check_output(["git", "show", f"HEAD:{path}"], cwd=root)
        if lock.is_symlink() or lock.read_bytes() != content:
            raise ValueError(f"Modified SDK lock: {repo}/{path}")
        locks[f"{repo}/{path}"] = hashlib.sha256(content).hexdigest()
        return content

    if name == "distributions":
        path = "packages/python-sdk/uv.lock"
        committed(path, "YOAO")
        return locks, uv_pins(workspace / "YOAO" / path, {PLUGIN})
    if name.startswith("protocol-"):
        protocol = committed("scripts/protocol-requirements.lock", "Plugin-SDK")
        return locks, requirements(protocol.decode(), {PLATFORM})

    trainer = name.startswith("trainer-")
    expected = {PLUGIN} if trainer else {PLATFORM, PLUGIN}
    filename = "scripts/plugin-sdk-requirements.lock" if trainer else PUBLIC
    pins = requirements(committed(filename).decode(), expected)
    if name.startswith("public-") or name == "attribute-qc":
        return locks, pins
    slug = (
        "rapidocr"
        if name == "uv-source-contract"
        else name.removeprefix("trainer-").rsplit("-python", 1)[0]
    )
    project = f"plugins/{'trainer' if trainer else 'inference'}/{slug}"
    lockfile = f"{project}/uv.lock"
    committed(lockfile)
    if uv_pins(workspace / PLUGINS / lockfile, expected) != pins:
        raise ValueError(f"Committed SDK hashes disagree for {project}")
    for filename in {
        "libreyolo-python311": ("third-party-requirements.lock",),
        "rapidocr-python310": ("requirements-cpu.txt",),
        "onnxtools-python310": (
            "requirements-build.txt",
            "requirements-runtime.txt",
            "requirements-supervision.txt",
            "requirements-vcs.txt",
        ),
    }.get(name, ()):
        committed(f"{project}/{filename}")
    return locks, pins


def phase_results(log, exit_code):
    entered = ["install", *log.read_text().splitlines()]
    if entered != list(PHASES[: len(entered)]) or (
        not exit_code and len(entered) != len(PHASES)
    ):
        raise ValueError(f"Invalid or incomplete SDK verification stages: {entered}")
    result = dict.fromkeys(PHASES, "not_run")
    result.update(dict.fromkeys(entered, "success"))
    if exit_code:
        result[entered[-1]] = "failure"
    return result


def isolated_env(work):
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(
            ("SDK_", "PIP_", "UV_", "GITHUB_", "NPM_CONFIG_", "npm_config_")
        )
        and key
        not in {"GH_TOKEN", "PYTHONPATH", "NODE_PATH", "VIRTUAL_ENV", "PYTHONHOME"}
    }
    env.update(
        PIP_CONFIG_FILE=os.devnull,
        PIP_INDEX_URL=PYPI,
        PIP_DISABLE_PIP_VERSION_CHECK="1",
        PIP_CACHE_DIR=str(work / "pip"),
        UV_CACHE_DIR=str(work / "uv"),
        RUNNER_TEMP=str(work),
        XDG_CONFIG_HOME=str(work / "config"),
        npm_config_cache=str(work / "npm"),
        npm_config_registry="https://registry.npmjs.org",
        PYTHONNOUSERSITE="1",
        SDK_PHASE_LOG=str(work / "phases"),
    )
    return env


def run(workspace, name, *, check_locks=False):
    repo = workspace / PLUGINS
    locks, pins = locked_inputs(workspace, name)
    print(json.dumps({"suite": name, "locks": locks, "pins": pins}), flush=True)
    if check_locks:
        return 0
    with tempfile.TemporaryDirectory(prefix="yoao-released-") as tmp:
        work = Path(tmp)
        env = isolated_env(work)
        log = work / "phases"
        log.touch()
        subprocess.run(
            ["uv", "venv", "--seed", "--python", SUITES[name], work / "env"],
            cwd=repo,
            env=env,
            check=True,
        )
        env["PATH"] = str(work / "env/bin") + os.pathsep + env["PATH"]
        result = subprocess.run(
            ["bash", "scripts/test-sdk-candidates.sh", name, "--released"],
            cwd=repo,
            env=env,
        )
        if (locks, pins) != locked_inputs(workspace, name):
            raise ValueError("SDK dependencies changed during validation")
        phases = phase_results(log, result.returncode)
        print(json.dumps({"suite": name, "phases": phases}))
        return result.returncode


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", required=True, choices=SUITES)
    parser.add_argument(
        "--workspace",
        type=Path,
        default=Path("third-party"),
        help="Directory containing the YOAO-Plugins checkout",
    )
    parser.add_argument(
        "--check-locks",
        action="store_true",
        help="Check the committed inputs without installing packages",
    )
    args = parser.parse_args()
    raise SystemExit(
        run(args.workspace.resolve(), args.suite, check_locks=args.check_locks)
    )
