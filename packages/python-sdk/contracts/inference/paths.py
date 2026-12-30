"""Canonical YOAO data and cache directory layout shared across host, container, and SSH nodes."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import os
from pathlib import Path

DATA_DIR_ENV_VAR = "YOAO_DATA_DIR"
CACHE_DIR_ENV_VAR = "YOAO_CACHE_DIR"
CONTAINER_DATA_DIR = Path("/var/lib/yoao")
REMOTE_DATA_REL = ".local/share/yoao"
DEFAULT_TRAINING_STATE_ROOT = (CONTAINER_DATA_DIR / "training" / "state").as_posix()
DEFAULT_TRAINING_SLOT_ENV_DIR = (CONTAINER_DATA_DIR / "training" / "slots").as_posix()


def default_data_dir(environ: Mapping[str, str] | None = None) -> Path:
    source = os.environ if environ is None else environ
    configured = (source.get(DATA_DIR_ENV_VAR) or "").strip()
    if configured:
        return Path(configured).expanduser()
    xdg_data = (source.get("XDG_DATA_HOME") or "").strip()
    base = Path(xdg_data).expanduser() if xdg_data else Path.home() / ".local" / "share"
    return base / "yoao"


def default_cache_dir(environ: Mapping[str, str] | None = None) -> Path:
    source = os.environ if environ is None else environ
    configured = (source.get(CACHE_DIR_ENV_VAR) or "").strip()
    if configured:
        return Path(configured).expanduser()
    xdg_cache = (source.get("XDG_CACHE_HOME") or "").strip()
    base = Path(xdg_cache).expanduser() if xdg_cache else Path.home() / ".cache"
    return base / "yoao"


@dataclass(frozen=True)
class YoaoPaths:
    """Fixed subdirectory layout beneath a single YOAO data root."""

    data_dir: Path

    @classmethod
    def from_root(cls, root: str | Path) -> YoaoPaths:
        return cls(Path(root))

    @classmethod
    def default(cls, environ: Mapping[str, str] | None = None) -> YoaoPaths:
        return cls(default_data_dir(environ))

    def is_empty_mount(self, path: Path) -> bool:
        if path.is_symlink() or not path.is_dir():
            return False
        if path in (self.analytics_dir, self.training_dir):
            return not any(path.iterdir())
        if path == self.control_dir:
            names = {"plugin-deployer", "backend-manager"}
        elif path == self.capabilities_dir:
            names = {"deployer", "schedule", "channel", "notification", "inference"}
        else:
            return False
        return all(
            child.name in names
            and not child.is_symlink()
            and child.is_dir()
            and not any(child.iterdir())
            for child in path.iterdir()
        )

    @property
    def keys_dir(self) -> Path:
        return self.data_dir / "keys"

    @property
    def master_key_file(self) -> Path:
        return self.keys_dir / "master.key"

    @property
    def master_key_fingerprint_file(self) -> Path:
        return self.keys_dir / "master.key.fingerprint"

    @property
    def capabilities_dir(self) -> Path:
        return self.data_dir / "capabilities"

    @property
    def deployer_cap_file(self) -> Path:
        return self.capabilities_dir / "deployer" / "deployer-runner.cap"

    @property
    def control_dir(self) -> Path:
        return self.data_dir / "control"

    @property
    def plugin_deployer_ops_dir(self) -> Path:
        return self.control_dir / "plugin-deployer"

    @property
    def backend_manager_ops_dir(self) -> Path:
        return self.control_dir / "backend-manager"

    @property
    def plugins_dir(self) -> Path:
        return self.data_dir / "plugins"

    @property
    def plugins_state_dir(self) -> Path:
        return self.plugins_dir / "state"

    @property
    def plugins_instances_dir(self) -> Path:
        return self.plugins_dir / "instances"

    @property
    def plugins_packages_dir(self) -> Path:
        return self.plugins_dir / "packages"

    @property
    def plugins_weights_dir(self) -> Path:
        return self.plugins_dir / "weights"

    @property
    def training_dir(self) -> Path:
        return self.data_dir / "training"

    @property
    def training_slots_dir(self) -> Path:
        return self.training_dir / "slots"

    @property
    def training_state_dir(self) -> Path:
        return self.training_dir / "state"

    @property
    def analytics_dir(self) -> Path:
        return self.data_dir / "analytics"

    @property
    def duckdb_file(self) -> Path:
        return self.analytics_dir / "analytics.duckdb"

    @property
    def host_dir(self) -> Path:
        return self.data_dir / "host"

    @property
    def host_logs_dir(self) -> Path:
        return self.host_dir / "logs"

    @property
    def host_tool_shim_dir(self) -> Path:
        return self.host_dir / "tool-bin"

    @property
    def secrets_dir(self) -> Path:
        return self.data_dir / "secrets"

    @property
    def host_beat_schedule(self) -> Path:
        return self.host_dir / "celery" / "beat-schedule"

    @property
    def infra_dir(self) -> Path:
        return self.data_dir / "infra"
