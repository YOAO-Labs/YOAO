from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = REPO_ROOT / "scripts/ops"
SDK_SRC_DIR = REPO_ROOT / "packages/python-sdk/src"


def _load_runner_module():
    spec = importlib.util.spec_from_file_location(
        "plugin_deployer_runner_test_mod",
        OPS_DIR / "plugin-deployer-runner.py",
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_poll_once_skips_bundle_export_when_app_package_absent(tmp_path: Path) -> None:
    install_dir = tmp_path / "standalone"
    install_dir.mkdir()
    for name in (
        "plugin-deployer-runner.py",
        "yoao_runtime_config.py",
        "yoao_credentials.py",
        "yoao_host.py",
        "plugin_image_recipes.py",
        "plugin_ssh_deployer.py",
        "plugin_data_channel.py",
        "training_data_channel.py",
        "plugin_bundle_exporter.py",
    ):
        shutil.copy2(OPS_DIR / name, install_dir / name)

    probe = f"""
import importlib.abc, importlib.util, json, pathlib, sys

class _HideApp(importlib.abc.MetaPathFinder):
    def __init__(self, orig):
        self._orig = orig
    def find_spec(self, fullname, path, target=None):
        if fullname == "app" or fullname.startswith("app."):
            return None
        for finder in self._orig:
            if hasattr(finder, "find_spec"):
                spec = finder.find_spec(fullname, path, target)
                if spec is not None:
                    return spec
        return None

sys.meta_path[:] = [_HideApp(list(sys.meta_path))]
sys.path = [str(pathlib.Path({str(install_dir)!r})), str(pathlib.Path({str(SDK_SRC_DIR)!r}))] + [
    p for p in sys.path if p != str(pathlib.Path({str(REPO_ROOT / "apps/api")!r})) and p != str(pathlib.Path({str(OPS_DIR)!r}))
]
spec = importlib.util.spec_from_file_location(
    "standalone_runner", pathlib.Path({str(install_dir / "plugin-deployer-runner.py")!r})
)
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)

class FakeHttpTransport:
    transport_kind = "http"
    def report_heartbeat(self, payload, *, recover=False, acknowledge_jobs=()):
        return {{"ok": True}}
    def claim_next_job(self, *, deployment, runner_id):
        return None
    def list_pending_inspection_jobs(self, *, deployment):
        return []

runner = mod.PluginDeployerRunner(
    deployment="remote-node",
    api_url="http://127.0.0.1:8000",
    state_root=pathlib.Path({str(tmp_path / "state")!r}),
    allowed_image_hosts=["127.0.0.1:5050"],
    docker_network="yoao-plugins",
    allowed_ports=[18100],
    transport=FakeHttpTransport(),
)
first = runner.poll_once()
second = runner.poll_once()
print(json.dumps({{"first": first, "second": second}}))
"""
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    proc = subprocess.run(
        [sys.executable, "-c", probe],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "No module named 'app'" not in proc.stderr
    assert proc.stdout.strip().endswith('{"first": null, "second": null}')


def test_poll_once_propagates_unrelated_module_not_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod = _load_runner_module()

    class FakeHttpTransport:
        transport_kind = "http"

        def report_heartbeat(self, payload, *, recover=False, acknowledge_jobs=()):
            return {"ok": True}

        def claim_next_job(self, *, deployment, runner_id):
            return None

        def list_pending_inspection_jobs(self, *, deployment):
            return []

    runner = mod.PluginDeployerRunner(
        deployment="remote-node",
        api_url="http://127.0.0.1:8000",
        state_root=tmp_path / "state",
        allowed_image_hosts=["127.0.0.1:5050"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        transport=FakeHttpTransport(),
    )

    real_import = __import__

    def fake_import(name, globals=None, locals=None, fromlist=(), level=0):
        if name == "plugin_bundle_exporter":
            raise ModuleNotFoundError(
                "No module named 'missing_dep'", name="missing_dep"
            )
        return real_import(name, globals, locals, fromlist, level)

    monkeypatch.setattr("builtins.__import__", fake_import)
    with pytest.raises(ModuleNotFoundError, match="missing_dep"):
        runner.poll_once()


def test_bootstrap_remote_deployer_installs_all_required_helpers(
    tmp_path: Path,
) -> None:
    script_text = (OPS_DIR / "bootstrap-remote-deployer.sh").read_text(encoding="utf-8")
    match = re.search(r"for helper in ([^;]+); do", script_text)
    assert match is not None, (
        "helper copy loop not found in bootstrap-remote-deployer.sh"
    )
    helpers = match.group(1).split()

    for required in (
        "yoao_runtime_config.py",
        "yoao_credentials.py",
        "yoao_host.py",
        "plugin_image_recipes.py",
        "plugin_ssh_deployer.py",
        "plugin_data_channel.py",
        "training_data_channel.py",
        "plugin_bundle_exporter.py",
    ):
        assert required in helpers, (
            f"{required} missing from bootstrap-remote-deployer.sh"
        )

    install_dir = tmp_path / "install"
    install_dir.mkdir()
    shutil.copy2(
        OPS_DIR / "plugin-deployer-runner.py",
        install_dir / "plugin-deployer-runner.py",
    )
    for helper in helpers:
        shutil.copy2(OPS_DIR / helper, install_dir / helper)

    probe = f"""
import importlib.abc, pathlib, sys

class _HideApp(importlib.abc.MetaPathFinder):
    def __init__(self, orig):
        self._orig = orig
    def find_spec(self, fullname, path, target=None):
        if fullname == "app" or fullname.startswith("app."):
            return None
        for finder in self._orig:
            if hasattr(finder, "find_spec"):
                spec = finder.find_spec(fullname, path, target)
                if spec is not None:
                    return spec
        return None

sys.meta_path[:] = [_HideApp(list(sys.meta_path))]
sys.path = [{str(install_dir)!r}, {str(SDK_SRC_DIR)!r}] + [
    p for p in sys.path if p != str(pathlib.Path({str(REPO_ROOT / "apps/api")!r})) and p != str(pathlib.Path({str(OPS_DIR)!r}))
]
from yoao_host import verify_plugin_deployer_preflight
import plugin_image_recipes
assert callable(verify_plugin_deployer_preflight)
assert callable(plugin_image_recipes.is_rapidocr_plugin_source)
print("ok")
"""
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    proc = subprocess.run(
        [sys.executable, "-c", probe],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "ok"
