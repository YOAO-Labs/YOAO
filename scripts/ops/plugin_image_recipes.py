"""Controlled OCI image build context recipes for YOAO managed plugins."""

from __future__ import annotations

from collections.abc import Callable
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any

LogFn = Callable[[str, str], None]

RAPIDOCR_PREPARE_ASSETS_PY = """#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import shutil
import tempfile
import time
import urllib.request

from download_models import MANIFEST
from plugin_assets import verify_assets_inventory

CANONICAL_ASSETS_JSON = Path("/app/assets.json")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _download_one(url: str, dest: Path, expected_sha: str) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file() and _sha256(dest) == expected_sha:
        print(f"[prepare_assets] cached OK: {dest.name}", flush=True)
        return
    last_err: Exception | None = None
    for attempt in range(1, 4):
        tmp_fd, tmp_name = tempfile.mkstemp(
            prefix=".dl-", suffix=".part", dir=dest.parent
        )
        os.close(tmp_fd)
        tmp_path = Path(tmp_name)
        try:
            print(f"[prepare_assets] downloading ({attempt}/3): {dest.name}", flush=True)
            req = urllib.request.Request(
                url, headers={"User-Agent": "yoao-rapidocr-plugin/0.1.0"}
            )
            with urllib.request.urlopen(req, timeout=120) as resp, tmp_path.open("wb") as out:
                digest = hashlib.sha256()
                while True:
                    chunk = resp.read(512 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    digest.update(chunk)
            got = digest.hexdigest()
            if got != expected_sha:
                raise RuntimeError(
                    f"SHA256 mismatch for {dest.name}: got {got}, expected {expected_sha}"
                )
            os.chmod(tmp_path, 0o644)
            os.replace(tmp_path, dest)
            print(f"[prepare_assets] verified OK: {dest.name}", flush=True)
            return
        except Exception as exc:
            last_err = exc
            tmp_path.unlink(missing_ok=True)
            if attempt < 3:
                time.sleep(2 * attempt)
    raise RuntimeError(f"Failed downloading {url}: {last_err}")


def _link_or_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def main() -> int:
    data_dir_raw = os.environ.get("YOAO_PLUGIN_DATA_DIR") or "/var/lib/yoao-plugin"
    data_dir = Path(data_dir_raw)
    data_dir.mkdir(parents=True, exist_ok=True)
    models_dir = data_dir / "models"
    models_dir.mkdir(parents=True, exist_ok=True)

    for version, component, url, digest in MANIFEST:
        filename = url.rsplit("/", 1)[-1]
        dest = models_dir / version / component / filename
        _download_one(url, dest, digest)

    assets_bytes = CANONICAL_ASSETS_JSON.read_bytes()
    expected_sha = hashlib.sha256(assets_bytes).hexdigest()
    env_sha = os.environ.get("YOAO_PLUGIN_ASSET_MANIFEST_SHA256")
    if env_sha and env_sha != expected_sha:
        raise RuntimeError(
            f"Asset manifest SHA256 mismatch: env={env_sha} image={expected_sha}"
        )

    (data_dir / "assets.json").write_bytes(assets_bytes)
    qual_assets_dir = data_dir / "assets"
    qual_assets_dir.mkdir(parents=True, exist_ok=True)
    _link_or_copy(data_dir / "assets.json", qual_assets_dir / "assets.json")
    for version, component, url, _ in MANIFEST:
        filename = url.rsplit("/", 1)[-1]
        rel = Path("models") / version / component / filename
        _link_or_copy(data_dir / rel, qual_assets_dir / rel)

    verify_assets_inventory(data_dir, expected_sha)
    verify_assets_inventory(qual_assets_dir, expected_sha)
    print(
        f"[prepare_assets] all {len(MANIFEST)} RapidOCR models verified (sha256={expected_sha[:12]}...)",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
"""

RAPIDOCR_QUALIFY_TEMPLATE = """#!/usr/bin/env python3
from __future__ import annotations

import asyncio
from contextlib import redirect_stdout
import gc
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any
import uuid

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from PIL import Image, ImageDraw
from yoao.contracts.lifecycle import (
    REQUIRED_CONTRACT_CHECKS,
    memory_cycle_evidence,
    validate_managed_lifecycle_evidence,
)
from yoao_plugin_sdk.inference.runtime import (
    artifact_evidence,
    build_managed_lifecycle_evidence,
    exercise_lifecycle_fault_matrix,
)
from yoao_plugin_sdk.inference.runtime.qualification_http import (
    bind_operator_routes,
    http_client,
)
from yoao.contracts.protocol_v2.lifecycle import (
    AdmissionScope,
    AdmissionTokenClaims,
    GPU_ADMISSION_TOKEN_HEADER,
    GPU_GENERATION_HEADER,
    encode_ed25519_public_key,
    sign_admission_token,
)

SOURCE_GIT_COMMIT = "__SOURCE_GIT_COMMIT__"
CONTROL_SCOPES = {
    AdmissionScope.DRAIN,
    AdmissionScope.UNLOAD,
    AdmissionScope.RESUME,
    AdmissionScope.MODE,
    AdmissionScope.RESET,
}
POOL_TARGETS = (
    ("ocr-det", {"version": "v5", "size": "mobile", "lang": "universal"}),
    ("ocr-rec", {"version": "v5", "size": "server", "lang": "universal"}),
    ("ocr-e2e", {"version": "v6", "size": "medium", "lang": "universal"}),
)


def _gpu_query(fields: str) -> list[list[str]]:
    output = subprocess.check_output(
        ["nvidia-smi", f"--query-gpu={fields}", "--format=csv,noheader,nounits"],
        text=True,
        timeout=10,
    )
    return [
        [part.strip() for part in line.split(",")]
        for line in output.splitlines()
        if line.strip()
    ]


def _gpu_metadata(target_uuid: str) -> dict[str, Any]:
    rows = _gpu_query("uuid,memory.used,memory.total,driver_version")
    matching = [row for row in rows if row[0] == target_uuid]
    if len(matching) != 1:
        raise RuntimeError(f"GPU UUID {target_uuid!r} is not visible")
    row = matching[0]
    return {
        "uuid": row[0],
        "total_memory_mb": int(row[2]),
        "driver_version": row[3],
        "runtime_version": "",
        "visible_device_count": len(rows),
    }


def _gpu_memory_mb(target_uuid: str) -> int:
    for row in _gpu_query("uuid,memory.used"):
        if row[0] == target_uuid:
            return int(row[1])
    raise RuntimeError(f"GPU UUID {target_uuid!r} is not visible")


def _samples(target_uuid: str, count: int = 5) -> list[int]:
    values: list[int] = []
    for idx in range(count):
        if idx:
            time.sleep(0.35)
        values.append(_gpu_memory_mb(target_uuid))
    return values


def _make_fixture(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    image_path = root / "fixture.png"
    image = Image.new("RGB", (960, 320), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((30, 30, 930, 290), outline="black", width=8)
    draw.text((90, 110), "YOAO RAPIDOCR CUDA QUALIFICATION", fill="black")
    image.save(image_path)
    return image_path


def _assert_unloaded(residency: dict[str, Any], snapshot: dict[str, Any]) -> None:
    assert residency["state"] == "unloaded"
    assert residency["gpu_loaded"] is False
    assert residency["evictable"] is False
    assert residency["active_requests"] == 0
    assert snapshot["current_size"] == 0
    assert snapshot["session_count"] == 0
    assert snapshot["engines"] == {}


def _assert_full_gpu_pool(snapshot: dict[str, Any]) -> None:
    if snapshot["cap"] != 3 or snapshot["current_size"] != 3:
        raise AssertionError("RapidOCR qualification requires 3 resident engines")
    if snapshot["session_count"] != 9 or len(snapshot["engines"]) != 3:
        raise AssertionError("RapidOCR qualification requires 9 owned ORT sessions")
    if (
        snapshot["gpu_resident"] is not True
        or snapshot["provider"] != "CUDAExecutionProvider"
    ):
        raise AssertionError(f"RapidOCR pool not CUDA resident: {snapshot}")
    for key, engine in snapshot["engines"].items():
        if engine["provider"] != "CUDAExecutionProvider":
            raise AssertionError(f"Engine {key!r} not CUDA resident")
        for comp, providers in engine["sessions"].items():
            if not providers or providers[0] != "CUDAExecutionProvider":
                raise AssertionError(
                    f"Provider fallback on {key!r}/{comp!r}: {providers!r}"
                )


async def _run(ctx: dict[str, Any]) -> dict[str, Any]:
    assets_root = Path(ctx["data_dir"]) / "assets"
    private_root = tempfile.TemporaryDirectory(prefix="rapidocr-qualify-auth-")
    private_path = Path(private_root.name)
    validation_root = Path(tempfile.mkdtemp(prefix="rapidocr_qualify_work_"))
    try:
        private_key = Ed25519PrivateKey.generate()
        keyring_file = private_path / "gpu-keyring.json"
        keyring_file.write_text(
            json.dumps(
                {"validation": encode_ed25519_public_key(private_key.public_key())}
            )
        )
        keyring_file.chmod(0o600)
        route_secret = secrets.token_urlsafe(48)
        route_file = private_path / "route-token"
        route_file.write_text(route_secret)
        route_file.chmod(0o600)
        plugin_token_file = private_path / "plugin-token"
        plugin_token_file.write_text(secrets.token_urlsafe(48))
        plugin_token_file.chmod(0o600)

        for retired in (
            "YOAO_PLUGIN_QUALIFICATION_FILE",
            "YOAO_PLUGIN_QUALIFICATION_SHA256",
            "AAP_PLUGIN_QUALIFICATION_FILE",
            "AAP_PLUGIN_QUALIFICATION_SHA256",
            "AAP_PLUGIN_ID",
            "AAP_PLUGIN_VERSION",
            "AAP_PLUGIN_REGISTRY_ID",
            "AAP_ROUTE_REGISTRY_ID",
            "AAP_PLUGIN_GPU_RESOURCE_ID",
            "AAP_PLUGIN_GPU_UUID",
            "AAP_PLUGIN_DEVICE",
            "AAP_PLUGIN_DATA_DIR",
            "AAP_PLUGIN_ASSET_MANIFEST_SHA256",
            "AAP_PLUGIN_TOKEN_FILE",
            "AAP_PLUGIN_GPU_KEYRING_FILE",
            "ROUTE_CONTROL_TOKEN",
        ):
            os.environ.pop(retired, None)

        os.environ.update(
            {
                "YOAO_PLUGIN_ID": ctx["plugin_id"],
                "YOAO_PLUGIN_VERSION": ctx["plugin_version"],
                "YOAO_PLUGIN_OCI_ARTIFACT": ctx["artifact"],
                "YOAO_PLUGIN_IMAGE_ID": ctx["image_id"],
                "YOAO_PLUGIN_REGISTRY_ID": ctx["registry_id"],
                "ROUTE_REGISTRY_ID": ctx["registry_id"],
                "YOAO_PLUGIN_GPU_RESOURCE_ID": ctx["gpu_resource_id"],
                "YOAO_PLUGIN_GPU_UUID": ctx["physical_gpu_uuid"],
                "YOAO_PLUGIN_DEVICE": "cuda:0",
                "YOAO_PLUGIN_DATA_DIR": str(assets_root),
                "YOAO_PLUGIN_ASSET_MANIFEST_SHA256": ctx["asset_manifest_sha256"],
                "YOAO_PLUGIN_TOKEN_FILE": str(plugin_token_file),
                "YOAO_PLUGIN_GPU_KEYRING_FILE": str(keyring_file),
                "RAPIDOCR_BUILD_TIMEOUT": "300",
                "RAPIDOCR_IDLE_UNLOAD_SECONDS": "0",
                "RAPIDOCR_DEVICE": "gpu",
            }
        )

        import main

        target_uuid = ctx["physical_gpu_uuid"]
        gpu = _gpu_metadata(target_uuid)
        image_path = _make_fixture(validation_root)
        fixture_approval = (
            ctx.get("fixture_approval_ref") or "operator-ephemeral-fixture"
        )
        model_approval = (
            ctx.get("model_approval_ref")
            or f"asset-manifest:{ctx['asset_manifest_sha256']}"
        )
        fixture_record = artifact_evidence(
            image_path, kind="fixture", approval_ref=fixture_approval
        )
        model_dir = assets_root / "models"
        assets_manifest = json.loads(
            (assets_root / "assets.json").read_text(encoding="utf-8")
        )
        relative_paths = sorted(entry["path"] for entry in assets_manifest["files"])
        artifacts = [
            artifact_evidence(
                model_dir / rel, kind="weight", approval_ref=model_approval
            )
            for rel in relative_paths
        ]
        artifacts.append(fixture_record)

        contract_checks = {name: False for name in REQUIRED_CONTRACT_CHECKS}
        registry_id = ctx["registry_id"]
        resource_id = ctx["gpu_resource_id"]

        def make_token(
            scope: AdmissionScope,
            *,
            generation: str | None = None,
            control_epoch: str = "5",
            owner: str = "validation",
            operation: str = "validation",
            jti: str | None = None,
        ) -> str:
            control = scope in CONTROL_SCOPES
            claims = AdmissionTokenClaims(
                backend_registry_id=registry_id,
                gpu_resource_id=resource_id,
                boot_id=main.app.state.runtime.gpu_lifecycle.boot_id,
                generation=generation,
                control_epoch=control_epoch,
                scope=scope,
                jti=jti or f"validation-{scope.value}-{uuid.uuid4().hex}",
                exp=int(time.time()) + 1800,
                owner=owner if control else None,
                operation=operation if control else None,
            )
            return sign_admission_token(
                claims, private_key=private_key, kid="validation"
            )

        def workload_headers(
            scope: AdmissionScope, generation: str, *, control_epoch: str = "5"
        ) -> dict[str, str]:
            return {
                GPU_GENERATION_HEADER: generation,
                GPU_ADMISSION_TOKEN_HEADER: make_token(
                    scope, generation=generation, control_epoch=control_epoch
                ),
            }

        async def checked_post(
            client: Any, path: str, body: dict[str, Any], hdrs: dict[str, str]
        ) -> dict[str, Any]:
            resp = await client.post(path, json=body, headers=hdrs)
            if resp.status_code >= 400:
                raise RuntimeError(
                    f"{path} returned {resp.status_code}: {resp.text[:1000]}"
                )
            return resp.json()

        async with main.lifespan(main.app):
            runtime = main.app.state.runtime
            assert runtime.gpu_lifecycle is not None
            assert runtime.engine_pool is not None
            runtime.gpu_lifecycle = main.ManagedGpuLifecycle(
                runtime.engine_pool,
                verify_keyring=main.load_verify_keyring(keyring_file.read_text()),
                evictable_verified=True,
                pool_id="engines",
                **main.plugin_lifecycle_options(),
            )
            runtime.lifecycle_verified = True

            async with http_client(main.app) as client:
                await bind_operator_routes(
                    client, registry_id=registry_id, route_secret=route_secret
                )
                await checked_post(
                    client,
                    "/lifecycle/reset",
                    {"control_epoch": "1"},
                    {
                        GPU_ADMISSION_TOKEN_HEADER: make_token(
                            AdmissionScope.RESET,
                            control_epoch="1",
                            operation="reset-1",
                        )
                    },
                )
                await checked_post(
                    client,
                    "/lifecycle/mode",
                    {"gate": "enforce", "control_epoch": "2"},
                    {
                        GPU_ADMISSION_TOKEN_HEADER: make_token(
                            AdmissionScope.MODE,
                            control_epoch="2",
                            operation="prime-mode",
                        )
                    },
                )
                for model_id, variants in POOL_TARGETS:
                    await checked_post(
                        client,
                        "/predict",
                        {
                            "tasks": [{"id": model_id, "file_path": str(image_path)}],
                            "context": {
                                "model_id": model_id,
                                "model_variants": variants,
                            },
                        },
                        workload_headers(
                            AdmissionScope.PREDICT, "1", control_epoch="2"
                        ),
                    )
                await runtime.engine_pool.unload_all(
                    reason="manual", force_cleanup=True
                )
                gc.collect()
                context_baseline = _samples(target_uuid, count=5)

                await checked_post(
                    client,
                    "/lifecycle/mode",
                    {"gate": "legacy", "control_epoch": "3"},
                    {
                        GPU_ADMISSION_TOKEN_HEADER: make_token(
                            AdmissionScope.MODE,
                            control_epoch="3",
                            operation="prime-reset-mode",
                        )
                    },
                )
                await checked_post(
                    client,
                    "/lifecycle/reset",
                    {"control_epoch": "4"},
                    {
                        GPU_ADMISSION_TOKEN_HEADER: make_token(
                            AdmissionScope.RESET,
                            control_epoch="4",
                            operation="reset-4",
                        )
                    },
                )
                await checked_post(
                    client,
                    "/lifecycle/mode",
                    {"gate": "enforce", "control_epoch": "5"},
                    {
                        GPU_ADMISSION_TOKEN_HEADER: make_token(
                            AdmissionScope.MODE,
                            control_epoch="5",
                            operation="mode-5",
                        )
                    },
                )

                setup_payload = (await client.get("/setup")).json()
                if "managed_lifecycle" not in setup_payload:
                    raise AssertionError(
                        "managed_lifecycle capability missing from /setup"
                    )
                contract_checks["managed_lifecycle_advertised"] = True

                for model_id, variants in POOL_TARGETS:
                    await checked_post(
                        client,
                        "/predict",
                        {
                            "tasks": [{"id": model_id, "file_path": str(image_path)}],
                            "context": {
                                "model_id": model_id,
                                "model_variants": variants,
                            },
                        },
                        workload_headers(AdmissionScope.PREDICT, "1"),
                    )
                contract_checks["real_inference"] = True
                first_snapshot = await runtime.engine_pool.snapshot()
                _assert_full_gpu_pool(first_snapshot)

                health = (await client.get("/health")).json()
                if health["compute"]["effective_provider"] != "CUDAExecutionProvider":
                    raise AssertionError(
                        f"RapidOCR fell back off CUDA: {health['compute']}"
                    )
                contract_checks["provider_or_device_gpu"] = True
                cycle_1_loaded = _samples(target_uuid, count=3)

                await checked_post(
                    client,
                    "/drain",
                    {"generation": "2"},
                    {
                        GPU_GENERATION_HEADER: "2",
                        GPU_ADMISSION_TOKEN_HEADER: make_token(
                            AdmissionScope.DRAIN,
                            generation="2",
                            operation="cycle-1",
                        ),
                    },
                )
                first_unload = await checked_post(
                    client,
                    "/unload",
                    {"generation": "2"},
                    {
                        GPU_GENERATION_HEADER: "2",
                        GPU_ADMISSION_TOKEN_HEADER: make_token(
                            AdmissionScope.UNLOAD,
                            generation="2",
                            operation="cycle-1",
                        ),
                    },
                )
                gc.collect()
                cycle_1_unloaded = _samples(target_uuid, count=5)
                _assert_unloaded(
                    first_unload["residency"], await runtime.engine_pool.snapshot()
                )

                for model_id, variants in POOL_TARGETS:
                    await checked_post(
                        client,
                        "/warmup",
                        {
                            "context": {
                                "model_id": model_id,
                                "model_variants": variants,
                            }
                        },
                        workload_headers(AdmissionScope.WARMUP, "3"),
                    )
                second_snapshot = await runtime.engine_pool.snapshot()
                _assert_full_gpu_pool(second_snapshot)
                cycle_2_loaded = _samples(target_uuid, count=3)

                contract_checks.update(
                    await exercise_lifecycle_fault_matrix(
                        client=client,
                        lifecycle=runtime.gpu_lifecycle,
                        token=make_token,
                        workload_scope=AdmissionScope.WARMUP,
                        drain_scope=AdmissionScope.DRAIN,
                        unload_scope=AdmissionScope.UNLOAD,
                        workload_path="/warmup",
                        workload_body={
                            "context": {
                                "model_id": POOL_TARGETS[0][0],
                                "model_variants": POOL_TARGETS[0][1],
                            }
                        },
                        current_generation="3",
                        stale_generation="1",
                        next_generation="4",
                        drain_owner="cycle-2",
                    )
                )

                second_unload = await checked_post(
                    client,
                    "/unload",
                    {"generation": "4"},
                    {
                        GPU_GENERATION_HEADER: "4",
                        GPU_ADMISSION_TOKEN_HEADER: make_token(
                            AdmissionScope.UNLOAD,
                            generation="4",
                            operation="cycle-2",
                        ),
                    },
                )
                final_health = (await client.get("/health")).json()
                gc.collect()
                cycle_2_unloaded = _samples(target_uuid, count=5)
                final_snapshot = await runtime.engine_pool.snapshot()
                _assert_unloaded(final_health["residency"], final_snapshot)
                if second_unload["residency"]["gpu_loaded"] is not False:
                    raise AssertionError("managed unload did not clear GPU residency")
                contract_checks["full_cleanup"] = True

                gpu["runtime_version"] = runtime.cuda_runtime or ""
                live_rt_versions = main._plugin_runtime_versions(runtime.cuda_runtime)
                gpu_info = final_health.get("gpu_info") or {}
                if gpu_info.get("driver_version"):
                    gpu["driver_version"] = str(gpu_info["driver_version"])
                if isinstance(gpu_info.get("total_memory_mb"), int):
                    gpu["total_memory_mb"] = gpu_info["total_memory_mb"]

                cycles = [
                    memory_cycle_evidence(
                        cycle=1,
                        generation="2",
                        context_samples_mb=context_baseline,
                        loaded_samples_mb=cycle_1_loaded,
                        unloaded_samples_mb=cycle_1_unloaded,
                    ),
                    memory_cycle_evidence(
                        cycle=2,
                        generation="4",
                        context_samples_mb=context_baseline,
                        loaded_samples_mb=cycle_2_loaded,
                        unloaded_samples_mb=cycle_2_unloaded,
                    ),
                ]
                for cycle, snap in zip(cycles, (first_snapshot, second_snapshot)):
                    cycle["session_observations"] = {
                        "engines": [
                            engine["sessions"][comp]
                            for _, engine in sorted(snap["engines"].items())
                            for comp in ("det", "cls", "rec")
                        ]
                    }

                evidence = build_managed_lifecycle_evidence(
                    backend_name=ctx["plugin_id"],
                    deployment={
                        "git_commit": SOURCE_GIT_COMMIT,
                        "image_id": ctx["image_id"],
                        "runtime_versions": {
                            **live_rt_versions,
                            "plugin_id": ctx["plugin_id"],
                            "plugin_version": ctx["plugin_version"],
                            "artifact": ctx["artifact"],
                            "asset_manifest_sha256": ctx["asset_manifest_sha256"],
                            "registry_id": registry_id,
                            "gpu_resource_id": resource_id,
                            "driver_version": gpu["driver_version"],
                        },
                        "pool_topology": {
                            "registry_id": registry_id,
                            "gpu_resource_id": resource_id,
                            "pools": {"engines": {"cap": int(final_snapshot["cap"])}},
                            "session_counts": {"engines": 9},
                        },
                    },
                    artifacts=artifacts,
                    gpu=gpu,
                    cycles=cycles,
                    contract_checks=contract_checks,
                    final_residency=final_health["residency"],
                    runtime_ephemera_clean=True,
                )
                validate_managed_lifecycle_evidence(evidence)
                return evidence
    finally:
        shutil.rmtree(validation_root, ignore_errors=True)
        private_root.cleanup()


def main() -> int:
    ctx_path = Path(
        os.environ.get(
            "YOAO_QUALIFICATION_CONTEXT_FILE",
            "/var/lib/yoao-qualification/context.json",
        )
    )
    ctx = json.loads(ctx_path.read_text(encoding="utf-8"))
    out_path = Path(
        ctx.get("output_file")
        or os.environ.get(
            "YOAO_QUALIFICATION_OUTPUT_FILE",
            "/var/lib/yoao-qualification/output/report.json",
        )
    )
    with redirect_stdout(sys.stderr):
        evidence = asyncio.run(_run(ctx))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        json.dumps(
            evidence,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=True,
            allow_nan=False,
        ),
        encoding="utf-8",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
"""


def _git_short_rev(path: Path) -> str:
    try:
        proc = subprocess.run(
            ["git", "-C", str(path), "rev-parse", "--short", "HEAD"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip()
    except OSError:
        pass
    return "unknown"


_TUNA = "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple"
_PYPI = "https://pypi.org/simple"


def _package_indexes(cmd: list[str], *, uv: bool) -> tuple[str | None, ...]:
    """None leaves the installer's own configuration untouched."""
    if uv and (os.getenv("UV_DEFAULT_INDEX") or os.getenv("UV_INDEX_URL")):
        return (None,)
    explicit = os.getenv("YOAO_PIP_INDEX_URL") or os.getenv("PIP_INDEX_URL")
    if explicit:
        return (explicit,)
    if os.getenv("YOAO_AUTO_PIP_MIRROR", "1").strip().lower() in {
        "0",
        "false",
        "no",
        "off",
    }:
        return (None,)
    overrides = (
        "PIP_NO_INDEX",
        "PIP_EXTRA_INDEX_URL",
        "PIP_CONFIG_FILE",
        "UV_NO_INDEX",
        "UV_OFFLINE",
        "UV_INDEX",
        "UV_EXTRA_INDEX_URL",
        "UV_CONFIG_FILE",
    )
    if any(os.getenv(k) for k in overrides):
        return (None,)
    config = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config")
    if uv:
        project = Path(cmd[-1]) if cmd[1] == "build" else Path.cwd()
        files = [
            config / "uv/uv.toml",
            Path("/etc/uv/uv.toml"),
            project / "uv.toml",
            project / "pyproject.toml",
        ]
    else:
        files = [
            config / "pip/pip.conf",
            Path.home() / ".pip/pip.conf",
            Path("/etc/pip.conf"),
            Path(sys.prefix) / "pip.conf",
        ]
    index_setting = rb"(?im)^\s*(?:\[\[(?:tool\.uv\.)?index\]\]|[\w-]*index[\w-]*\s*=)"
    if any(
        path.is_file() and re.search(index_setting, path.read_bytes()) for path in files
    ):
        return (None,)
    if "-r" in cmd:
        requirements = Path(cmd[cmd.index("-r") + 1]).read_bytes()
        if re.search(
            rb"(?m)^\s*(?:-i|--(?:extra-)?index-url|--no-index)", requirements
        ):
            return (None,)
    return (_TUNA, _PYPI)


def _mirror_failure(output: str, *, wheel: bool) -> bool:
    text = output.lower()
    if wheel and not (
        "requirements from `build-system.requires`" in text
        or "pip subprocess to install build dependencies" in text
    ):
        return False
    fatal = (
        "hash mismatch",
        "do not match the hashes",
        "build backend returned an error",
        "failed building wheel",
        "metadata-generation-failed",
        "resolutionimpossible",
    )
    if any(marker in text for marker in fatal):
        return False
    missing = (
        "no matching distribution found",
        "could not find a version that satisfies",
        "was not found in the package registry",
        "there is no version of",
        "there are no versions of",
        "only the following versions of",
    )
    if any(marker in text for marker in missing) or re.search(
        r"only \S+ is available", text
    ):
        return True
    network = (
        "failed to fetch",
        "failed to download",
        "could not fetch",
        "connection error",
        "http error",
        "http status",
        "timed out",
        "max retries exceeded",
    )
    return any(m in text for m in network) and any(
        "mirrors.tuna.tsinghua.edu.cn" in line and "looking in indexes:" not in line
        for line in text.splitlines()
    )


def _run_package_command(
    cmd: list[str], *, uv: bool, wheel: bool = False, on_log: LogFn | None = None
) -> tuple[int, str]:
    env = os.environ.copy()
    if uv and env.get("PIP_NO_INDEX"):
        env.setdefault("UV_NO_INDEX", env["PIP_NO_INDEX"])
    indexes = _package_indexes(cmd, uv=uv)
    for attempt, index in enumerate(indexes, start=1):
        if index:
            env["UV_DEFAULT_INDEX" if uv else "PIP_INDEX_URL"] = index
        proc = subprocess.run(
            cmd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=300 if wheel else None,
            check=False,
        )
        if (
            proc.returncode == 0
            or attempt == len(indexes)
            or not _mirror_failure(proc.stdout, wheel=wheel)
        ):
            break
        message = "PyPI 镜像获取依赖失败，改用官方源。"
        if on_log:
            on_log("system", message)
        else:
            print(message, file=sys.stderr)
    output = re.sub(r"(?i)https?://\S+", "[index URL]", proc.stdout)
    return proc.returncode, output


def _build_wheel(source_dir: Path, out_dir: Path, on_log: LogFn | None) -> None:
    uv_bin = shutil.which("uv")
    if uv_bin:
        cmd = [uv_bin, "build", "--wheel", "--out-dir", str(out_dir), str(source_dir)]
    else:
        cmd = [
            sys.executable,
            "-m",
            "pip",
            "wheel",
            "--no-deps",
            "-w",
            str(out_dir),
            str(source_dir),
        ]
    if on_log is not None:
        on_log("system", f"$ {' '.join(cmd)}")
    status, output = _run_package_command(
        cmd, uv=bool(uv_bin), wheel=True, on_log=on_log
    )
    for line in output.splitlines():
        if line.strip() and on_log is not None:
            on_log("stdout" if status == 0 else "stderr", line.strip())
    if status != 0:
        raise RuntimeError(
            f"构建 Python wheel 失败 ({source_dir.name}): {output[-300:]}"
        )


def _extract_rapidocr_metadata(source_dir: Path, device: str) -> dict[str, Any]:
    helper = "\n".join(
        [
            "import hashlib, json, sys",
            f"sys.path.insert(0, {json.dumps(str(source_dir))})",
            "import catalog",
            "import pretrained_manifest",
            "entries = []",
            "asset_paths = []",
            "default_src = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/tree/v3.9.0'",
            "if callable(getattr(pretrained_manifest, 'descriptor', None)):",
            "    for asset in pretrained_manifest.descriptor()['assets']:",
            "        rel = asset['path']",
            "        asset_paths.append(rel)",
            "        lic_meta = asset.get('license') or {}",
            "        lic = lic_meta.get('identifier') or 'RapidOCR-ModelScope-Pinned'",
            "        src = lic_meta.get('evidence') or default_src",
            "        entries.append({'path': rel, 'sha256': asset['sha256'], 'license': lic, 'license_source': src})",
            "else:",
            "    from download_models import MANIFEST",
            "    covered = getattr(pretrained_manifest, '_COVERED', ())",
            "    notice = getattr(pretrained_manifest, '_NOTICE', '')",
            "    for version, component, url, digest in MANIFEST:",
            "        rel = f'{version}/{component}/{url.rsplit(\"/\", 1)[-1]}'",
            "        asset_paths.append(rel)",
            "        lic = 'Apache-2.0' if digest in covered else 'RapidOCR-ModelScope-Pinned'",
            "        src = notice if digest in covered else default_src",
            "        entries.append({'path': rel, 'sha256': digest, 'license': lic, 'license_source': src})",
            "entries.sort(key=lambda x: x['path'])",
            "assets_bytes = (json.dumps({'files': entries}, sort_keys=True, separators=(',', ':')) + '\\n').encode('utf-8')",
            "asset_sha = hashlib.sha256(assets_bytes).hexdigest()",
            "keys = ('id', 'task', 'is_interactive', 'supported_prompts', 'supported_inputs', 'supported_geometric_outputs')",
            f"models = [{{k: m[k] for k in keys}} for m in catalog.model_entries(device={json.dumps(device)}, installed_assets=frozenset(asset_paths))]",
            "print(json.dumps({'assets_json': assets_bytes.decode('utf-8'), 'asset_manifest_sha256': asset_sha, 'models': models}))",
        ]
    )
    proc = subprocess.run(
        [sys.executable, "-c", helper],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"读取 RapidOCR 资产清单失败：{proc.stderr[-300:]}")
    return dict(json.loads(proc.stdout))


def _docker_image_exists(image: str) -> bool:
    proc = subprocess.run(
        ["docker", "--context", "default", "image", "inspect", image],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    return proc.returncode == 0


def is_rapidocr_plugin_source(source_dir: Path) -> bool:
    return (
        (source_dir / "download_models.py").is_file()
        and (source_dir / "catalog.py").is_file()
        and (source_dir / "pretrained_manifest.py").is_file()
    )


def stage_rapidocr_managed_context(
    source_dir: Path,
    staging_dir: Path,
    *,
    device: str,
    base_image: str | None = None,
    sdk_source_dir: Path | None = None,
    plugin_sdk_source_dir: Path | None = None,
    sdk_wheels_dir: Path | None = None,
    on_log: LogFn | None = None,
) -> tuple[Path, Path, dict[str, str], dict[str, Any]]:
    """Build a complete YOAO-managed OCI build context for RapidOCR (CUDA or CPU)."""
    wheels_dir = staging_dir / "wheels"
    wheels_dir.mkdir(parents=True, exist_ok=True)

    if sdk_wheels_dir and sdk_wheels_dir.is_dir():
        for wheel in sdk_wheels_dir.glob("*.whl"):
            shutil.copy2(wheel, wheels_dir / wheel.name)

    if sdk_source_dir and sdk_source_dir.is_dir():
        _build_wheel(sdk_source_dir, wheels_dir, on_log)
    if plugin_sdk_source_dir and plugin_sdk_source_dir.is_dir():
        _build_wheel(plugin_sdk_source_dir, wheels_dir, on_log)
    _build_wheel(source_dir, wheels_dir, on_log)

    injected_wheels = [w.name.lower() for w in wheels_dir.glob("*.whl")]
    pypi_first_party: list[str] = []
    if not any(name.startswith("yoao_sdk-") for name in injected_wheels):
        pypi_first_party.append("yoao-sdk[protocol]>=0.22.0,<0.25")
    if not any(name.startswith("yoao_plugin_sdk-") for name in injected_wheels):
        pypi_first_party.append("yoao-plugin-sdk[inference-runtime]>=0.4.0,<0.6")
    shutil.copyfile(__file__, staging_dir / "plugin_image_recipes.py")
    pip_args = "ARG PIP_INDEX_URL\nARG UV_DEFAULT_INDEX\n"
    pip_install = (
        "RUN --mount=type=bind,source=plugin_image_recipes.py,target=/tmp/yoao-install.py "
        "python3 -I /tmp/yoao-install.py pip install --no-cache-dir "
    )
    pypi_install_line = (
        pip_install + " ".join(f"'{spec}'" for spec in pypi_first_party) + "\n"
        if pypi_first_party
        else ""
    )

    meta = _extract_rapidocr_metadata(source_dir, device)
    (staging_dir / "assets.json").write_text(meta["assets_json"], encoding="utf-8")
    (staging_dir / "prepare_assets.py").write_text(
        RAPIDOCR_PREPARE_ASSETS_PY, encoding="utf-8"
    )
    source_rev = _git_short_rev(source_dir)
    sdk_rev = (
        _git_short_rev(plugin_sdk_source_dir) if plugin_sdk_source_dir else "unknown"
    )

    compute_spec: dict[str, Any] = {"device": device}
    if device == "cuda":
        compute_spec["gpu_memory_mb"] = 3072
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "rapidocr",
        "version": "0.1.0",
        "display_name": "RapidOCR",
        "description": (
            "基于 RapidOCR (ONNX Runtime CUDA) 的轻量 OCR 检测、识别与端到端推理插件。"
            if device == "cuda"
            else "基于 RapidOCR (ONNX Runtime CPU) 的轻量 OCR 检测、识别与端到端推理插件。"
        ),
        "homepage": "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/inference/rapidocr",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-inference/v2",
        "entrypoint": [
            "python3",
            "-m",
            "uvicorn",
            "main:app",
            "--host",
            "0.0.0.0",
            "--port",
            "8005",
            "--workers",
            "1",
        ],
        "capabilities": ["inference", "detection"],
        "resource": {"memory_mb": 4096},
        "extension": {
            "execution_mode": "container",
            "compute": compute_spec,
            "models": meta["models"],
            "pools": {"engines": {"cap": 3}},
            "asset_manifest_sha256": meta["asset_manifest_sha256"],
            "managed_model_compatibility": [],
            "allowed_asset_sources": ["https://www.modelscope.cn"],
        },
    }
    manifest_json = json.dumps(manifest, ensure_ascii=True, separators=(",", ":"))

    use_layered_cuda = False
    chosen_base = (base_image or "").strip()
    if not chosen_base:
        if device == "cuda":
            env_cuda_base = os.environ.get("YOAO_RAPIDOCR_CUDA_BASE_IMAGE", "").strip()
            if env_cuda_base:
                chosen_base = env_cuda_base
                if "stage-d" in chosen_base or "rapidocr" in chosen_base:
                    use_layered_cuda = True
            else:
                chosen_base = "python:3.11-slim"
        else:
            chosen_base = "python:3.11-slim"
    elif "stage-d" in chosen_base or "rapidocr" in chosen_base:
        use_layered_cuda = True

    if on_log is not None:
        on_log(
            "system",
            f"RapidOCR 受管镜像构建配方就绪：device={device} base={chosen_base} "
            f"asset_sha={meta['asset_manifest_sha256'][:12]}...",
        )

    qualify_copy = ""
    qualify_chmod = ""
    qualify_label = ""
    if device == "cuda":
        (staging_dir / "qualify_plugin.py").write_text(
            RAPIDOCR_QUALIFY_TEMPLATE.replace("__SOURCE_GIT_COMMIT__", source_rev),
            encoding="utf-8",
        )
        qualify_copy = "COPY qualify_plugin.py /app/qualify_plugin.py\n"
        qualify_chmod = " /app/qualify_plugin.py"
        qualify_label = '      io.yoao.plugin.qualification-command=\'["python3","/app/qualify_plugin.py"]\' \\\n'

    if use_layered_cuda:
        dockerfile_text = (
            f"FROM {chosen_base}\n\n"
            "WORKDIR /app\n"
            "RUN python3 -m pip uninstall -y \\\n"
            "        aap-backend-runtime aap-lifecycle-contract aap-protocol-v2 aap-task-contract rapidocr-backend || true \\\n"
            "    && rm -rf /app/scripts\n\n"
            "COPY wheels/ /tmp/wheels/\n"
            f"{pip_args}{pypi_install_line}"
            "RUN python3 -m pip install --no-index --no-deps --no-cache-dir /tmp/wheels/*.whl \\\n"
            "    && rm -rf /tmp/wheels\n\n"
            "COPY assets.json /app/assets.json\n"
            "COPY prepare_assets.py /app/prepare_assets.py\n"
            f"{qualify_copy}"
            f"RUN chmod 0644 /app/assets.json && chmod 0755 /app/prepare_assets.py{qualify_chmod}\n\n"
            "ARG PLUGIN_MANIFEST_JSON\n"
            'LABEL io.yoao.plugin.manifest="${PLUGIN_MANIFEST_JSON}" \\\n'
            '      io.yoao.plugin.prepare-assets-command=\'["python3","/app/prepare_assets.py"]\' \\\n'
            f"{qualify_label}"
            f'      dev.yoao.plugin-sdk.revision="{sdk_rev}" \\\n'
            f'      org.opencontainers.image.revision="{source_rev}"\n\n'
            f"ENV RAPIDOCR_DEVICE={'gpu' if device == 'cuda' else 'cpu'}\n"
            "EXPOSE 8005\n"
            'ENTRYPOINT ["python3", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8005", "--workers", "1"]\n'
        )
    else:
        req_file = "requirements-cpu.txt" if device == "cpu" else "requirements-gpu.txt"
        req_src = source_dir / req_file
        if not req_src.is_file():
            raise RuntimeError(
                f"源码目录缺少 {req_file}，无法从基础镜像 {chosen_base} 构建"
            )
        shutil.copy2(req_src, staging_dir / req_file)
        dockerfile_text = (
            f"FROM {chosen_base}\n\n"
            "WORKDIR /app\n"
            "RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 \\\n"
            "    && rm -rf /var/lib/apt/lists/*\n"
            f"COPY {req_file} /tmp/{req_file}\n"
            f"{pip_args}{pip_install}-r /tmp/{req_file} && rm -f /tmp/{req_file}\n"
            "COPY wheels/ /tmp/wheels/\n"
            f"{pypi_install_line}"
            "RUN python3 -m pip install --no-index --no-deps --no-cache-dir /tmp/wheels/*.whl && rm -rf /tmp/wheels\n"
            "COPY assets.json /app/assets.json\n"
            "COPY prepare_assets.py /app/prepare_assets.py\n"
            f"{qualify_copy}"
            f"RUN chmod 0644 /app/assets.json && chmod 0755 /app/prepare_assets.py{qualify_chmod}\n\n"
            "ARG PLUGIN_MANIFEST_JSON\n"
            'LABEL io.yoao.plugin.manifest="${PLUGIN_MANIFEST_JSON}" \\\n'
            '      io.yoao.plugin.prepare-assets-command=\'["python3","/app/prepare_assets.py"]\' \\\n'
            f"{qualify_label}"
            f'      dev.yoao.plugin-sdk.revision="{sdk_rev}" \\\n'
            f'      org.opencontainers.image.revision="{source_rev}"\n\n'
            f"ENV RAPIDOCR_DEVICE={'gpu' if device == 'cuda' else 'cpu'}\n"
            "EXPOSE 8005\n"
            'ENTRYPOINT ["python3", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8005", "--workers", "1"]\n'
        )

    dockerfile_path = staging_dir / "Dockerfile"
    dockerfile_path.write_text(dockerfile_text, encoding="utf-8")
    return (
        staging_dir,
        dockerfile_path,
        {"PLUGIN_MANIFEST_JSON": manifest_json},
        manifest,
    )


if __name__ == "__main__":
    use_uv = sys.argv[1] != "pip"
    command = sys.argv[1:] if use_uv else [sys.executable, "-m", *sys.argv[1:]]
    status, output = _run_package_command(command, uv=use_uv)
    print(output, file=sys.stderr if status else sys.stdout, end="")
    raise SystemExit(status)
