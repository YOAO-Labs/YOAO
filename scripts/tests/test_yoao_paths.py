from __future__ import annotations

from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
SDK_SRC = ROOT / "packages" / "python-sdk" / "src"
if str(SDK_SRC) not in sys.path:
    sys.path.insert(0, str(SDK_SRC))

from yoao.contracts.inference.paths import (  # noqa: E402
    CACHE_DIR_ENV_VAR,
    CONTAINER_DATA_DIR,
    DATA_DIR_ENV_VAR,
    DEFAULT_TRAINING_STATE_ROOT,
    REMOTE_DATA_REL,
    YoaoPaths,
    default_cache_dir,
    default_data_dir,
)


class YoaoPathsTests(unittest.TestCase):
    def test_default_data_dir_precedence(self) -> None:
        self.assertEqual(
            default_data_dir(
                {
                    DATA_DIR_ENV_VAR: "/srv/yoao-data",
                    "XDG_DATA_HOME": "/srv/xdg-data",
                }
            ),
            Path("/srv/yoao-data"),
        )
        self.assertEqual(
            default_data_dir({"XDG_DATA_HOME": "/srv/xdg-data"}),
            Path("/srv/xdg-data/yoao"),
        )
        self.assertEqual(
            default_data_dir({}),
            Path.home() / ".local" / "share" / "yoao",
        )

    def test_default_cache_dir_precedence(self) -> None:
        self.assertEqual(
            default_cache_dir(
                {
                    CACHE_DIR_ENV_VAR: "/srv/yoao-cache",
                    "XDG_CACHE_HOME": "/srv/xdg-cache",
                }
            ),
            Path("/srv/yoao-cache"),
        )
        self.assertEqual(
            default_cache_dir({"XDG_CACHE_HOME": "/srv/xdg-cache"}),
            Path("/srv/xdg-cache/yoao"),
        )
        self.assertEqual(
            default_cache_dir({}),
            Path.home() / ".cache" / "yoao",
        )

    def test_unified_subdirectory_contract(self) -> None:
        root = Path("/var/lib/yoao")
        paths = YoaoPaths.from_root(root)
        self.assertEqual(CONTAINER_DATA_DIR, root)
        self.assertEqual(REMOTE_DATA_REL, ".local/share/yoao")
        self.assertEqual(DEFAULT_TRAINING_STATE_ROOT, "/var/lib/yoao/training/state")
        self.assertEqual(paths.keys_dir, root / "keys")
        self.assertEqual(paths.master_key_file, root / "keys" / "master.key")
        self.assertEqual(
            paths.master_key_fingerprint_file,
            root / "keys" / "master.key.fingerprint",
        )
        self.assertEqual(paths.capabilities_dir, root / "capabilities")
        self.assertEqual(
            paths.deployer_cap_file,
            root / "capabilities" / "deployer" / "deployer-runner.cap",
        )
        self.assertEqual(paths.control_dir, root / "control")
        self.assertEqual(
            paths.plugin_deployer_ops_dir, root / "control" / "plugin-deployer"
        )
        self.assertEqual(
            paths.backend_manager_ops_dir, root / "control" / "backend-manager"
        )
        self.assertEqual(paths.plugins_dir, root / "plugins")
        self.assertEqual(paths.plugins_state_dir, root / "plugins" / "state")
        self.assertEqual(paths.plugins_instances_dir, root / "plugins" / "instances")
        self.assertEqual(paths.plugins_packages_dir, root / "plugins" / "packages")
        self.assertEqual(paths.plugins_weights_dir, root / "plugins" / "weights")
        self.assertEqual(paths.training_dir, root / "training")
        self.assertEqual(paths.training_slots_dir, root / "training" / "slots")
        self.assertEqual(paths.training_state_dir, root / "training" / "state")
        self.assertEqual(paths.analytics_dir, root / "analytics")
        self.assertEqual(paths.duckdb_file, root / "analytics" / "analytics.duckdb")
        self.assertEqual(paths.host_dir, root / "host")
        self.assertEqual(paths.host_logs_dir, root / "host" / "logs")
        self.assertEqual(paths.host_tool_shim_dir, root / "host" / "tool-bin")
        self.assertEqual(
            paths.host_beat_schedule, root / "host" / "celery" / "beat-schedule"
        )
        self.assertEqual(paths.secrets_dir, root / "secrets")
        self.assertEqual(paths.infra_dir, root / "infra")


if __name__ == "__main__":
    unittest.main()
