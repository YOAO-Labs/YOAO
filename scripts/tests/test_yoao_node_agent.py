from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = ROOT / "scripts" / "ops"
TRAIN_DIR = ROOT / "apps" / "training-executor"
for candidate in (OPS_DIR, TRAIN_DIR):
    if str(candidate) not in sys.path:
        sys.path.insert(0, str(candidate))

from yoao_node_agent import (  # noqa: E402
    NODE_PREVIEW_RESOURCE_ID,
    LaunchRuntimeEvidence,
    NodeAgentError,
    PhysicalGpuDevice,
    build_node_agent_topology,
    build_slot_layouts,
    check_container_daemon_security,
    discover_host_gpus,
    migrate_legacy_training_state,
    persist_launch_evidence,
    verify_container_artifact_and_build_command,
    verify_local_trainer_artifact,
)


class YoaoNodeAgentTests(unittest.TestCase):
    def test_multi_gpu_slot_isolation_single_preview_and_real_nvidia_smi(self) -> None:
        import tempfile

        fake_smi = (
            "GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb, NVIDIA GeForce RTX 3090, 560.35.03\n"
            "GPU-ac5e7f45-7a36-c3f8-1f65-a54f28bfcd31, NVIDIA GeForce RTX 3090, 560.35.03\n"
        )
        gpus = discover_host_gpus(query_output=fake_smi)
        self.assertEqual(len(gpus), 2)

        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "agent-state"
            topo = build_node_agent_topology(
                node_id="gpu-host-1",
                state_dir=state,
                gpu_uuids=[gpus[0].uuid, gpus[1].uuid],
                cpu_slots=1,
                available_gpus=gpus,
            )
            self.assertEqual(topo["install_units_per_node"], 1)
            self.assertEqual(topo["bridge_containers"], 0)
            self.assertEqual(topo["injected_docker_sockets"], 0)
            self.assertEqual(len(topo["roles"]["training_slots"]), 3)
            self.assertEqual(
                topo["roles"]["augmentation_preview"]["resource_id"],
                NODE_PREVIEW_RESOURCE_ID,
            )
            self.assertEqual(
                topo["roles"]["augmentation_preview"]["cuda_visible_devices"], ""
            )
            for slot_info in topo["roles"]["training_slots"]:
                self.assertFalse(slot_info["embedded_preview_enabled"])

            with self.assertRaises(NodeAgentError):
                build_slot_layouts(
                    node_id="gpu-host-1",
                    state_dir=state,
                    gpu_uuids=[gpus[0].uuid, gpus[0].uuid],
                    cpu_slots=0,
                    available_gpus=gpus,
                )

        if shutil.which("nvidia-smi"):
            live_gpus = discover_host_gpus()
            self.assertGreaterEqual(len(live_gpus), 1)
            try:
                from training_executor.worker import _probe_nvidia_gpu

                name, driver = _probe_nvidia_gpu(live_gpus[0].uuid)
                self.assertEqual(name, live_gpus[0].name)
                self.assertEqual(driver, live_gpus[0].driver_version)
            except ModuleNotFoundError:
                pass

    def test_container_security_no_docker_local_mode_and_hardened_command(self) -> None:
        import tempfile

        no_docker = check_container_daemon_security(
            container_enabled=False, runtime_binary=""
        )
        self.assertTrue(no_docker["ok"])
        self.assertEqual(no_docker["bridge_containers"], 0)

        with self.assertRaisesRegex(NodeAgentError, "remote Docker daemon"):
            check_container_daemon_security(
                container_enabled=True, docker_host_env="tcp://10.0.0.5:2375"
            )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad_sock = root / "docker.sock"
            bad_sock.write_text("", encoding="utf-8")
            os.chmod(bad_sock, 0o666)
            with self.assertRaisesRegex(NodeAgentError, "666"):
                check_container_daemon_security(
                    container_enabled=True,
                    docker_socket_path=bad_sock,
                    runtime_binary="/usr/bin/docker",
                )

            slot = build_slot_layouts(
                node_id="node-a",
                state_dir=root / "state",
                gpu_uuids=["GPU-11111111-1111-1111-1111-111111111111"],
                cpu_slots=0,
                available_gpus=[
                    PhysicalGpuDevice(
                        uuid="GPU-11111111-1111-1111-1111-111111111111",
                        name="RTX 3090",
                        driver_version="560",
                    )
                ],
            )[0]
            digest = "ghcr.io/yoao/trainer-yolo@sha256:" + "a" * 64
            cmd = verify_container_artifact_and_build_command(
                image_ref=digest,
                inspected_repo_digests=[digest],
                inspected_image_id="sha256:" + "b" * 64,
                inspected_platform="linux/amd64",
                expected_platform="linux/amd64",
                input_dir=root / "in",
                models_dir=root / "models",
                output_dir=root / "out",
                slot=slot,
                attempt_id="att-1",
            )
            self.assertIn("--network=none", cmd)
            self.assertIn("--cap-drop=ALL", cmd)
            self.assertIn("--security-opt=no-new-privileges:true", cmd)
            self.assertIn("device=GPU-11111111-1111-1111-1111-111111111111", cmd)
            self.assertFalse(any("docker.sock" in arg for arg in cmd))

            with self.assertRaisesRegex(NodeAgentError, "immutable"):
                verify_container_artifact_and_build_command(
                    image_ref="ghcr.io/yoao/trainer-yolo:latest",
                    inspected_repo_digests=[digest],
                    inspected_image_id="sha256:" + "b" * 64,
                    inspected_platform="linux/amd64",
                    expected_platform="linux/amd64",
                    input_dir=root / "in",
                    models_dir=root / "models",
                    output_dir=root / "out",
                    slot=slot,
                    attempt_id="att-1",
                )

    def test_local_artifact_verification_evidence_preservation_and_legacy_migration(
        self,
    ) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            entry = root / "trainer.py"
            lock = root / "uv.lock"
            entry.write_text("print('ok')\n", encoding="utf-8")
            lock.write_text("version = 1\n", encoding="utf-8")
            entry_sha = hashlib.sha256(entry.read_bytes()).hexdigest()
            lock_sha = hashlib.sha256(lock.read_bytes()).hexdigest()

            slot = build_slot_layouts(
                node_id="node-b",
                state_dir=root / "state",
                gpu_uuids=[],
                cpu_slots=1,
            )[0]
            child_env = verify_local_trainer_artifact(
                entrypoint_path=entry,
                expected_entrypoint_sha256=entry_sha,
                lockfile_path=lock,
                expected_lockfile_sha256=lock_sha,
                allowed_entrypoints=frozenset({entry}),
                os_isolation_supported=True,
                slot=slot,
                base_env={"PATH": "/usr/bin", "YOAO_NODE_TRAINING_TOKEN": "topsecret"},
            )
            self.assertNotIn("YOAO_NODE_TRAINING_TOKEN", child_env)
            self.assertEqual(child_env["CUDA_VISIBLE_DEVICES"], "")

            with self.assertRaisesRegex(NodeAgentError, "OS isolation"):
                verify_local_trainer_artifact(
                    entrypoint_path=entry,
                    expected_entrypoint_sha256=entry_sha,
                    lockfile_path=lock,
                    expected_lockfile_sha256=lock_sha,
                    allowed_entrypoints=frozenset({entry}),
                    os_isolation_supported=False,
                    slot=slot,
                    base_env={},
                )

            orig = LaunchRuntimeEvidence(
                agent_version="1.0.0",
                execution_runtime="container:docker-27",
                recovery_runtime=None,
                slot_id=slot.slot_id,
                resource_id=slot.resource_id,
                artifact_digest="sha256:" + "c" * 64,
                physical_gpu_uuid=None,
                spawn_intent_id="intent-1",
            )
            recovered = orig.with_recovery_uploader("agent-recovery-1.0.1")
            self.assertEqual(recovered.execution_runtime, "container:docker-27")
            self.assertEqual(recovered.recovery_runtime, "agent-recovery-1.0.1")
            log_path = slot.slot_dir / "attempt-evidence.json"
            persist_launch_evidence(log_path, recovered)
            self.assertEqual(
                json.loads(log_path.read_text(encoding="utf-8"))["execution_runtime"],
                "container:docker-27",
            )

            legacy_dir = root / "legacy-volume"
            legacy_dir.mkdir()
            (legacy_dir / "executor.json").write_text(
                '{"id":"old"}\n', encoding="utf-8"
            )
            (legacy_dir / "assignment.json").write_text(
                '{"attempt":"a1"}\n', encoding="utf-8"
            )
            mig = migrate_legacy_training_state(legacy_state_dir=legacy_dir, slot=slot)
            self.assertEqual(
                mig["migrated_files"], ["executor.json", "assignment.json"]
            )
            self.assertTrue((legacy_dir / "executor.json").is_file())

            proc = subprocess.run(
                [
                    sys.executable,
                    str(OPS_DIR / "yoao-node-agent.py"),
                    "--node-id",
                    "cli-test",
                    "--state-dir",
                    str(root / "cli-state"),
                    "--cpu-slots",
                    "1",
                    "check",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertTrue(out["ok"])
            self.assertEqual(out["topology"]["bridge_containers"], 0)


if __name__ == "__main__":
    unittest.main()
