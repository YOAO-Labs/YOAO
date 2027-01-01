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
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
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


def _find_tsc_binary() -> str:
    explicit = os.environ.get("TSC_BINARY_PATH")
    if explicit and Path(explicit).is_file() and os.access(explicit, os.X_OK):
        return explicit
    for candidate in (
        str(ROOT / "apps/web/node_modules/.bin/tsc"),
        str(ROOT / "node_modules/.bin/tsc"),
        shutil.which("tsc"),
    ):
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return candidate
    raise RuntimeError(
        "Missing executable tsc binary required for strict @yoao/plugin-sdk declaration verification"
    )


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
                "const contractsPath = fileURLToPath(import.meta.resolve('@yoao/plugin-sdk/contracts'));"
                "const sandboxPath = fileURLToPath(import.meta.resolve('@yoao/plugin-sdk/sandbox'));"
                "console.log(JSON.stringify({ mainPath, contractsPath, sandboxPath }));"
            ),
        ],
        cwd=js_work,
        env=env,
        text=True,
        capture_output=True,
        check=True,
    )
    resolved = json.loads(resolve_check.stdout)
    for key in ("mainPath", "contractsPath", "sandboxPath"):
        if not Path(resolved[key]).resolve().is_relative_to(installed_pkg):
            raise RuntimeError(
                f"{key} resolved outside installed tarball: {resolved[key]}"
            )

    for subpath in ("@yoao/plugin-sdk/contracts", "@yoao/plugin-sdk/sandbox"):
        meta_out = js_work / f"meta-{subpath.rsplit('/', 1)[-1]}.json"
        bundle_out = js_work / f"bundle-{subpath.rsplit('/', 1)[-1]}.js"
        entry = js_work / f"entry-{subpath.rsplit('/', 1)[-1]}.mjs"
        entry.write_text(f"export * from '{subpath}';\n", encoding="utf-8")
        subprocess.run(
            [
                esbuild_bin,
                str(entry),
                "--bundle",
                "--platform=browser",
                "--format=esm",
                f"--outfile={bundle_out}",
                f"--metafile={meta_out}",
            ],
            cwd=js_work,
            env=env,
            check=True,
        )
        meta = json.loads(meta_out.read_text(encoding="utf-8"))
        for inp in meta.get("inputs", {}):
            if "node:" in inp:
                raise RuntimeError(
                    f"Browser bundle for {subpath} unexpectedly pulled Node module {inp}"
                )

    contracts_iife = js_work / "bundle-contracts-iife.js"
    subprocess.run(
        [
            esbuild_bin,
            str(js_work / "entry-contracts.mjs"),
            "--bundle",
            "--platform=browser",
            "--format=iife",
            "--global-name=YoaoContracts",
            f"--outfile={contracts_iife}",
        ],
        cwd=js_work,
        env=env,
        check=True,
    )
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            """
import fs from "node:fs";
import vm from "node:vm";

const bundle = fs.readFileSync(process.argv[1], "utf8");
const browserCheck = `
;(() => {
  if (typeof Buffer !== "undefined") throw new Error("Buffer must be undefined");
  if (typeof process !== "undefined") throw new Error("process must be undefined");
  const c = globalThis.YoaoContracts;
  const enc = new TextEncoder();
  const assertEq = (a, b, msg) => {
    if (a !== b) throw new Error(msg + ": " + String(a) + " !== " + String(b));
  };
  const assertThrows = (fn, re) => {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    if (!err) throw new Error("Expected error matching " + re);
    if (!re.test(String(err.message || err))) {
      throw new Error("Unexpected error: " + String(err.message || err));
    }
  };

  const view = c.validateUiView(c.uiView([c.markdown("中文浏览器运行校验")], { title: "中文标题", summary: "多字节摘要" }));
  assertEq(view.protocol, "yoao-ui-view/v1", "uiView protocol");

  const makeProps = (count, chunk, tail) => {
    const props = {};
    for (let i = 0; i < count; i += 1) {
      props["p" + i] = { type: "string", description: chunk };
    }
    props.tail = { type: "string", description: tail };
    return { type: "object", additionalProperties: false, properties: props };
  };
  const baseSchema = c.validateBoundedInputSchema(makeProps(26, "汉".repeat(190), "a"));
  const remSchema = c.PLUGIN_UI_MAX_INPUT_SCHEMA_BYTES - enc.encode(JSON.stringify(baseSchema)).byteLength + 1;
  if (remSchema <= 1 || remSchema > 700) throw new Error("Unexpected schema budget remainder: " + remSchema);
  const schemaTail = "字".repeat(Math.floor(remSchema / 3)) + "a".repeat(remSchema % 3);
  const exactSchema = c.validateBoundedInputSchema(makeProps(26, "汉".repeat(190), schemaTail));
  assertEq(enc.encode(JSON.stringify(exactSchema)).byteLength, c.PLUGIN_UI_MAX_INPUT_SCHEMA_BYTES, "exact schema bytes");
  assertThrows(
    () => c.validateBoundedInputSchema(makeProps(26, "汉".repeat(190), schemaTail + "a")),
    /maximum serialized size/,
  );

  const makeFmt = (props) => ({
    manifest_schema: "yoao-extension-manifest/v1",
    extension_point: "format_adapter",
    plugin_id: "demo.format.browser",
    version: "0.1.0",
    publisher: "YOAO",
    license: "MIT",
    protocol_version: "yoao-format-adapter/stdio-v1",
    entrypoint: ["python", "-m", "demo.adapter"],
    capabilities: ["import"],
    extension: {
      format_id: "browser-demo",
      adapter_version: "0.1.0",
      media_types: ["image"],
      import: {
        accept: [".json"],
        options: {
          type: "object",
          additionalProperties: false,
          properties: props,
        },
      },
    },
  });
  const baseFmtProps = {};
  for (let i = 0; i < 7; i += 1) {
    baseFmtProps["k" + i] = {
      type: "string",
      enum: Array.from({ length: 16 }, (_, j) => "中文选项" + i + "_" + j + "_" + "字".repeat(16)),
    };
  }
  baseFmtProps.tail = { type: "string", enum: ["a"] };
  const baseFmt = makeFmt(baseFmtProps);
  const baseOptBytes = enc.encode(c.encodeCanonicalJson(baseFmt.extension.import.options)).byteLength;
  const remOpt = 8192 - baseOptBytes + 1;
  if (remOpt <= 1 || remOpt > 2500) throw new Error("Unexpected format option budget remainder: " + remOpt);
  const optTail = "中".repeat(Math.floor(remOpt / 3)) + "a".repeat(remOpt % 3);
  baseFmtProps.tail = { type: "string", enum: [optTail] };
  assertEq(enc.encode(c.encodeCanonicalJson(makeFmt(baseFmtProps).extension.import.options)).byteLength, 8192, "exact format option bytes");
  assertEq(c.validateManifest(makeFmt(baseFmtProps)).extension_point, "format_adapter", "exact format option accepted");
  baseFmtProps.tail = { type: "string", enum: [optTail + "a"] };
  assertThrows(() => c.validateManifest(makeFmt(baseFmtProps)), /exceeds 8 KiB/);
})();
`;
const sandbox = {
  TextEncoder,
  TextDecoder,
  URL,
  console,
  Buffer: undefined,
  process: undefined,
  require: undefined,
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.runInNewContext(bundle + browserCheck, sandbox);
""",
            str(contracts_iife),
        ],
        cwd=js_work,
        env=env,
        check=True,
    )

    tsc_bin = _find_tsc_binary()
    ts_dir = js_work / "ts-consumer"
    ts_dir.mkdir()
    (ts_dir / "package.json").write_text(
        json.dumps({"name": "ts-consumer", "private": True, "type": "module"}) + "\n",
        encoding="utf-8",
    )
    (ts_dir / "tsconfig.json").write_text(
        json.dumps(
            {
                "compilerOptions": {
                    "target": "ES2022",
                    "module": "NodeNext",
                    "moduleResolution": "NodeNext",
                    "strict": True,
                    "skipLibCheck": False,
                    "noEmit": True,
                },
                "include": ["consumer.ts"],
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    (ts_dir / "consumer.ts").write_text(
        """import {
  signPluginManifest,
  validateManifest as validateRootManifest,
  type ExtensionManifestV1,
} from "@yoao/plugin-sdk";
import {
  PLUGIN_UI_MAX_INPUT_SCHEMA_BYTES,
  PLUGIN_UI_MAX_PANELS,
  PLUGIN_UI_MAX_PANEL_TITLE_LEN,
  PLUGIN_UI_MAX_PAYLOAD_BYTES,
  PLUGIN_UI_MAX_RPC_METHODS,
  PLUGIN_UI_VIEW_MAX_DEPTH,
  PLUGIN_UI_VIEW_MAX_NODES,
  validateBoundedInputSchema,
  validateManifest,
  validateUiView,
  type InferenceTask,
  type PluginUiSandboxAllowedAction,
  type WorkbenchExtensionManifestV1,
} from "@yoao/plugin-sdk/contracts";
import { createSandboxPanel, type SandboxContextV1 } from "@yoao/plugin-sdk/sandbox";

const depthLimit: 4 = PLUGIN_UI_VIEW_MAX_DEPTH;
const nodeLimit: 200 = PLUGIN_UI_VIEW_MAX_NODES;
const payloadLimit: 262144 = PLUGIN_UI_MAX_PAYLOAD_BYTES;
const schemaLimit: 16384 = PLUGIN_UI_MAX_INPUT_SCHEMA_BYTES;
const panelLimit: 4 = PLUGIN_UI_MAX_PANELS;
const titleLimit: 32 = PLUGIN_UI_MAX_PANEL_TITLE_LEN;
const rpcLimit: 16 = PLUGIN_UI_MAX_RPC_METHODS;
const taskKind: InferenceTask = "detect";
const sandboxAction: PluginUiSandboxAllowedAction = "focus_annotation";

export function checkAll(raw: unknown, ctx: SandboxContextV1): [
  ExtensionManifestV1,
  WorkbenchExtensionManifestV1 | null,
  number,
  string,
  string,
] {
  const m1 = validateRootManifest(raw);
  const m2 = validateManifest(raw);
  validateBoundedInputSchema({ type: "object", additionalProperties: false, properties: {} });
  validateUiView({ protocol: "yoao-ui-view/v1", nodes: [{ type: "markdown", content: "ok" }] });
  void signPluginManifest;
  void createSandboxPanel;
  void ctx;
  return [
    m1,
    m2.extension_point === "workbench" ? m2 : null,
    depthLimit + nodeLimit + payloadLimit + schemaLimit + panelLimit + titleLimit + rpcLimit,
    taskKind,
    sandboxAction,
  ];
}
""",
        encoding="utf-8",
    )
    subprocess.run(
        [tsc_bin, "-p", str(ts_dir / "tsconfig.json")], cwd=js_work, env=env, check=True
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
        "browser_vm_tested": True,
        "strict_ts_tested": True,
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


def _pick_ephemeral_port() -> int:
    for _ in range(20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            port = int(probe.getsockname()[1])
            if port != 8000:
                return port
    raise RuntimeError("Could not allocate a non-default loopback port")


def _run_author_quickstart_checks(
    *,
    work: Path,
    target_spec: str,
    offline_install_base: tuple[object, ...],
    sdk_wheel: Path,
    plugin_wheel: Path,
    build_wheelhouse: Path,
    base_env: dict[str, str],
) -> dict[str, object]:
    def _run(*args: object, cwd: Path = work, env: dict[str, str] | None = None):
        subprocess.run([str(a) for a in args], cwd=cwd, env=env or base_env, check=True)

    def _clean_env(py: Path) -> dict[str, str]:
        env = {
            **base_env,
            "PATH": f"{py.parent}{os.pathsep}{base_env['PATH']}",
            "PIP_NO_INDEX": "1",
            "PIP_FIND_LINKS": str(build_wheelhouse),
            "PIP_DISABLE_PIP_VERSION_CHECK": "1",
        }
        env.pop("PYTHONPATH", None)
        return env

    author_root = work / "author-quickstart"
    author_root.mkdir()

    trn_venv = work / "venv-author-trainer"
    _run("uv", "venv", "--python", target_spec, trn_venv)
    trn_py = trn_venv / "bin/python"
    trn_env = _clean_env(trn_py)
    _run(*offline_install_base, "--python", trn_py, "pip", plugin_wheel)
    _run(
        trn_py,
        "-I",
        "-c",
        (
            "import importlib.util; "
            "assert importlib.util.find_spec('pytest') is None; "
            "assert importlib.util.find_spec('build') is None; "
            "assert importlib.util.find_spec('setuptools') is None"
        ),
        env=trn_env,
    )
    trn_cli = trn_py.parent / "yoao-plugin"
    trn_dir = author_root / "my-trainer-plugin"
    _run(trn_cli, "init", "--type", "trainer", "--example", trn_dir, env=trn_env)
    _run(trn_cli, "validate", trn_dir / "manifest.json", env=trn_env)
    _run(trn_py, "-m", "pip", "install", "--no-deps", trn_dir, env=trn_env)
    _run(
        trn_cli,
        "trainer",
        "check",
        "--manifest",
        trn_dir / "manifest.json",
        "--preview",
        env=trn_env,
    )
    shutil.rmtree(trn_venv)

    inf_venv = work / "venv-author-inference"
    _run("uv", "venv", "--python", target_spec, inf_venv)
    inf_py = inf_venv / "bin/python"
    inf_env = _clean_env(inf_py)
    _run(
        *offline_install_base,
        "--python",
        inf_py,
        "pip",
        f"{sdk_wheel}[protocol]",
        f"{plugin_wheel}[inference]",
    )
    _run(
        inf_py,
        "-I",
        "-c",
        (
            "import importlib.util; "
            "assert importlib.util.find_spec('pytest') is None; "
            "assert importlib.util.find_spec('setuptools') is None; "
            "assert importlib.util.find_spec('build') is not None"
        ),
        env=inf_env,
    )
    inf_cli = inf_py.parent / "yoao-plugin"
    inf_dir = author_root / "my-detector-plugin"
    _run(inf_cli, "init", "--type", "inference", "--example", inf_dir, env=inf_env)
    _run(inf_cli, "validate", inf_dir / "manifest.json", env=inf_env)
    _run(inf_cli, "build", inf_dir, env=inf_env)
    (built_wheel,) = (inf_dir / "dist").glob("my_color_region_plugin-*.whl")
    _run(inf_py, "-m", "pip", "install", "--no-deps", built_wheel, env=inf_env)

    port = _pick_ephemeral_port()
    dev_proc = subprocess.Popen(
        [
            str(inf_cli),
            "dev",
            "--entrypoint",
            "my-color-region-plugin",
            "--device",
            "cpu",
            "--port",
            str(port),
        ],
        cwd=inf_dir,
        env=inf_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    token_file: Path | None = None
    verify_cmd: str | None = None
    stdout_lines: list[str] = []
    try:
        assert dev_proc.stdout is not None
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            line = dev_proc.stdout.readline()
            if not line:
                if dev_proc.poll() is not None:
                    stderr_text = dev_proc.stderr.read() if dev_proc.stderr else ""
                    raise RuntimeError(
                        f"yoao-plugin dev exited prematurely ({dev_proc.returncode}): {stderr_text}"
                    )
                time.sleep(0.05)
                continue
            stdout_lines.append(line)
            stripped = line.strip()
            if stripped.startswith("Verify with: "):
                verify_cmd = stripped.removeprefix("Verify with: ").strip()
                break
        if not verify_cmd:
            raise RuntimeError(
                f"yoao-plugin dev did not print a 'Verify with:' command: {''.join(stdout_lines)}"
            )
        tokens = shlex.split(verify_cmd)
        if not tokens or not tokens[0].startswith("YOAO_PLUGIN_TOKEN_FILE="):
            raise RuntimeError(
                f"Expected YOAO_PLUGIN_TOKEN_FILE=... prefix in: {verify_cmd}"
            )
        token_file = Path(tokens[0].split("=", 1)[1])
        if not token_file.is_file():
            raise RuntimeError(f"Printed token file does not exist: {token_file}")
        if os.name == "posix" and stat.S_IMODE(token_file.stat().st_mode) != 0o600:
            raise RuntimeError(
                f"Expected 0600 permissions on {token_file}, got {oct(stat.S_IMODE(token_file.stat().st_mode))}"
            )
        secret_value = token_file.read_text(encoding="ascii").strip()
        if secret_value in "".join(stdout_lines):
            raise RuntimeError("yoao-plugin dev leaked token value to stdout")
        if f"http://127.0.0.1:{port}" not in verify_cmd:
            raise RuntimeError(
                f"Printed check command did not reference port {port}: {verify_cmd}"
            )

        check_env = {**inf_env, "YOAO_PLUGIN_TOKEN_FILE": str(token_file)}
        check_out = subprocess.check_output(
            [str(inf_cli), *tokens[2:]],
            cwd=work,
            env=check_env,
            text=True,
        )
        check_report = json.loads(check_out)
        if not (
            check_report.get("checks", {}).get("authentication") is True
            and check_report.get("checks", {}).get("multi_detection") is True
            and check_report.get("checks", {}).get("empty_detection") is True
        ):
            raise RuntimeError(f"Unexpected check report: {check_report}")

        auth_probe = (
            "import httpx, sys; "
            f"base = 'http://127.0.0.1:{port}'; "
            "c = httpx.Client(base_url=base, timeout=15, trust_env=False); "
            "payload = {'tasks': [], 'context': {'task': 'detect'}}; "
            "assert c.get('/setup').status_code in (401, 403); "
            "assert c.post('/predict', json=payload).status_code in (401, 403); "
            "bad = {'Authorization': 'Bearer wrong-token-value'}; "
            "assert c.get('/setup', headers=bad).status_code in (401, 403); "
            "assert c.post('/predict', json=payload, headers=bad).status_code in (401, 403)"
        )
        _run(inf_py, "-I", "-c", auth_probe, env=inf_env)
    finally:
        if dev_proc.poll() is None:
            dev_proc.send_signal(signal.SIGTERM)
            try:
                dev_proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                dev_proc.kill()
                dev_proc.wait(timeout=5)

    if token_file is None or token_file.exists():
        raise RuntimeError(
            f"Temporary dev token file was not cleaned up on exit: {token_file}"
        )
    shutil.rmtree(inf_venv)
    return {
        "ok": True,
        "trainer_isolated_install": True,
        "inference_isolated_build": True,
        "dev_check_auth": True,
        "token_cleaned": True,
    }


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

        prefetch_pip_venv = work / "prefetch-pip-venv"
        run("uv", "venv", "--seed", "--python", target_spec, prefetch_pip_venv)
        prefetch_pip_py = prefetch_pip_venv / "bin/python"
        target_major_minor = subprocess.check_output(
            [
                str(prefetch_pip_py),
                "-c",
                "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')",
            ],
            text=True,
        ).strip()
        build_wheelhouse = work / "build-wheelhouse"
        build_wheelhouse.mkdir()
        run(
            prefetch_pip_py,
            "-m",
            "pip",
            "download",
            "--quiet",
            "--only-binary=:all:",
            "--dest",
            build_wheelhouse,
            "pip>=24",
            "setuptools>=68",
            "wheel",
        )
        shutil.rmtree(prefetch_pip_venv)

        prefetch_venv = work / "prefetch-venv"
        run("uv", "venv", "--python", target_spec, prefetch_venv)
        prefetch_py = prefetch_venv / "bin/python"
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
            "--find-links",
            build_wheelhouse,
            "pip>=24",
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
            "--find-links",
            build_wheelhouse,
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
            "test_monorepo_contract_parity.py",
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

        suites_summary["quickstart"] = _run_author_quickstart_checks(
            work=work,
            target_spec=target_spec,
            offline_install_base=offline_install_base,
            sdk_wheel=sdk_wheel,
            plugin_wheel=plugin_wheel,
            build_wheelhouse=build_wheelhouse,
            base_env=base_env,
        )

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
        if suites_summary["quickstart"].get("ok") is not True:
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
