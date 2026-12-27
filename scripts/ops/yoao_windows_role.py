"""Launch one managed, installed Windows desktop service, not third-party code."""

from __future__ import annotations

import hashlib
import importlib
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile

yoao_native = importlib.import_module("yoao_native")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from yoao_credentials import CREDENTIAL_SPECS  # noqa: E402
from yoao_runtime_config import (  # noqa: E402
    RuntimeConfig,
    load_runtime_config,
    load_runtime_manifest,
)


def _project_inputs(
    cfg: RuntimeConfig, service: str, directory: Path
) -> list[tuple[Path, Path]]:
    manifest = load_runtime_manifest(cfg)
    allowed = manifest.service_privileged_env_keys(service)
    inputs = {
        key: cfg.derived_capabilities_dir / relative
        for key, (relative, _) in manifest.ROLE_CREDENTIALS.items()
        if key in allowed
    }
    for spec in CREDENTIAL_SPECS:
        for key in (spec.file_var, *spec.paired_file_vars):
            if key and key in allowed and os.environ.get(key):
                inputs[key] = cfg.secrets_dir / spec.filename
    if service == "plugin-deployer":
        key = "GPU_LIFECYCLE_VERIFY_PUBLIC_KEYS_FILE"
        if os.environ.get(key):
            inputs[key] = cfg.secrets_dir / "gpu_lifecycle_verify_public_keys.json"
    leases = []
    for key, source in inputs.items():
        if Path(os.environ[key]) != source or source.resolve(strict=True) != source:
            raise PermissionError(f"Unexpected service credential path for {key}")
        projected = directory / key
        leases.append((source, projected))
        os.environ[key] = str(projected)
    return leases


def main() -> int:
    config_path, service, *args = sys.argv[1:]
    cfg = load_runtime_config(Path(config_path))
    if (
        service != os.environ["YOAO_SUPERVISOR_SERVICE"]
        or service in {"", ".", ".."}
        or not service.replace("-", "").isalnum()
        or cfg.python != Path(sys.executable)
        or not cfg.python.is_relative_to(cfg.program_dir)
        or any((cfg.program_dir / name).exists() for name in (".env", ".env.local"))
    ):
        raise PermissionError("Windows services require a separate installed runtime")
    for path in (cfg.data_dir, cfg.state_dir, cfg.cache_dir, cfg.tmp_dir):
        if path.resolve(strict=True) != path:
            raise PermissionError(f"Unexpected service root: {path}")
        yoao_native.check_private_path(str(path), True)
    identity = os.path.normcase(str(cfg.data_dir)) + "\0" + service
    role = struct.unpack("<4I", hashlib.sha256(identity.encode()).digest()[:16])

    def writable(root: Path) -> Path:
        path = root / service
        yoao_native.create_windows_role_dir(path, role)
        return path

    cache = writable(cfg.cache_dir)
    scratch = writable(cfg.tmp_dir)
    cwd = scratch
    if service == "migrate":
        cwd = cfg.resolve_alembic_ini().parent
    elif service == "celery-beat":
        yoao_native.check_private_path(str(cfg.beat_schedule.parent), True)
        schedule = writable(cfg.beat_schedule.parent) / cfg.beat_schedule.name
        args[args.index("--schedule") + 1] = str(schedule)
    elif service == "plugin-deployer":
        yoao_native.check_private_path(str(cfg.runner_state_root), True)
        os.environ["PLUGIN_DEPLOYER_STATE_ROOT"] = str(writable(cfg.runner_state_root))
        os.environ["PLUGIN_DEPLOYER_ALLOW_NO_DOCKER"] = "true"
        os.environ.pop("PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS", None)
        args.append("--allowed-build-roots=")
        os.environ.pop("PLUGIN_DEPLOY_OPERATIONS_DIR", None)
    for key in tuple(os.environ):
        if key in (
            "YOAO_RUNTIME_CONFIG",
            "PYTHONHOME",
            "PYTHONPATH",
            "PYTHONPYCACHEPREFIX",
        ) or key.startswith(("SSH_", "DOCKER_")):
            del os.environ[key]
    tools = [cfg.python.parent, Path(os.environ["SYSTEMROOT"]) / "System32"]
    if cfg.uv and cfg.uv.is_relative_to(cfg.program_dir):
        tools.insert(0, cfg.uv.parent)
    os.environ.update(
        PATH=os.pathsep.join(map(str, tools)),
        HOME=str(scratch),
        USERPROFILE=str(scratch),
        APPDATA=str(scratch),
        LOCALAPPDATA=str(cache),
        TEMP=str(scratch),
        TMP=str(scratch),
        TMPDIR=str(scratch),
        YOAO_CACHE_DIR=str(cache),
        XDG_CACHE_HOME=str(cache),
        UV_CACHE_DIR=str(cache / "uv"),
        PLUGIN_CATALOG_CACHE_DIR=str(cache / "plugin-catalog"),
    )
    command = subprocess.list2cmdline([str(cfg.python), "-IB", "-X", "utf8", *args])
    with tempfile.TemporaryDirectory(dir=cfg.state_dir, prefix=f"{service}-") as tmp:
        inputs = _project_inputs(cfg, service, Path(tmp))
        return yoao_native.run_windows_role(cfg.python, command, cwd, role, inputs)


if __name__ == "__main__":
    sys.exit(main())
