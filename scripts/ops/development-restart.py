#!/usr/bin/env python3
"""Restart and guard primary-checkout development apps, excluding shared infrastructure."""

from __future__ import annotations

import argparse
import fcntl
from functools import partial
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from typing import Any
import urllib.error
import urllib.request


def _load_sibling_guard():
    module_name = "primary_dev_storage_guard"
    existing = sys.modules.get(module_name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(
        module_name, Path(__file__).resolve().parent / f"{module_name}.py"
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("Unable to load primary_dev_storage_guard")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


guard = _load_sibling_guard()

GUARD_VERSION = guard.GUARD_VERSION
RECOVERY_WORKER = "celery-worker-jobs-recovery"
RECOVERY_COMMAND = [
    "/bin/sh",
    "-ec",
    "python -m app.workers.jobs_dispatch; "
    "exec celery -A app.workers.celery_app worker -l info -Q jobs.recovery "
    "--concurrency=1 --prefetch-multiplier=1",
]

WORKERS = (
    "celery-worker",
    "celery-worker-maintenance",
    "celery-worker-gpu",
    "celery-worker-cpu",
    "celery-worker-export",
    "celery-worker-image-pyramid",
    "celery-worker-gpu-control",
    RECOVERY_WORKER,
    "celery-beat",
)


def command(*args, timeout=30, env=None):
    kwargs = {"text": True, "timeout": timeout, "stderr": subprocess.PIPE}
    if env is not None:
        kwargs["env"] = env
    return subprocess.check_output(args, **kwargs)


def docker(*args, timeout=30, env=None):
    if env is None:
        return command("docker", "--context", "default", *args, timeout=timeout)
    return command("docker", "--context", "default", *args, timeout=timeout, env=env)


def validate(
    containers,
    project_dir,
    *,
    allowed_config_files=None,
    compose_project="ai-annotation-platform",
):
    allowed = {
        str(project_dir / "docker-compose.yml"),
        str(
            project_dir
            / "infra/compose/docker-compose.inference-workers-development.yml"
        ),
    }
    if allowed_config_files:
        allowed |= {str(p) for p in allowed_config_files}
    found = {}
    for container in containers:
        labels = container["Config"].get("Labels") or {}
        service = labels.get("com.docker.compose.service")
        if service not in WORKERS:
            continue
        files = [
            f
            for f in labels.get("com.docker.compose.project.config_files", "").split(
                ","
            )
            if f
        ]
        if (
            labels.get("com.docker.compose.project") != compose_project
            or labels.get("com.docker.compose.project.working_dir") != str(project_dir)
            or labels.get("com.docker.compose.oneoff", "").lower() != "false"
            or str(project_dir / "docker-compose.yml") not in files
            or not set(files) <= allowed
            or service in found
        ):
            raise RuntimeError("Development worker identity mismatch; restart refused")
        environment = dict(
            item.split("=", 1)
            for item in container["Config"].get("Env", [])
            if "=" in item
        )
        if environment.get("ALEMBIC_AUTO_UPGRADE") != "false":
            raise RuntimeError(
                "Automatic migration enabled or unspecified; recreate development workers before scheduled restart"
            )
        dispatch = "JOBS_DISPATCH_DATABASE_URL"
        publication = "JOBS_PUBLICATION_DATABASE_URL"
        if service == RECOVERY_WORKER:
            if (
                container["Config"].get("Cmd") != RECOVERY_COMMAND
                or any(
                    bool(environment.get(key)) == bool(environment.get(f"{key}_FILE"))
                    for key in (dispatch, publication)
                )
                or environment.get("DATABASE_URL")
                or environment.get("MIGRATION_DATABASE_URL")
            ):
                raise RuntimeError("Development Jobs recovery configuration mismatch")
        elif environment.get(dispatch) or environment.get(f"{dispatch}_FILE"):
            raise RuntimeError(
                "Jobs claim credential belongs only to the recovery worker"
            )
        if service == "celery-beat" and (
            environment.get(publication) or environment.get(f"{publication}_FILE")
        ):
            raise RuntimeError("Beat must not hold Jobs publication credentials")
        found[service] = container["Id"]
    if set(found) != set(WORKERS):
        missing = ", ".join(s for s in WORKERS if s not in found)
        raise RuntimeError(f"Missing development workers; restart refused: {missing}")
    return [found[s] for s in WORKERS]


def http_ok(url):
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(url, timeout=5) as response:
            return response.status == 200
    except (OSError, urllib.error.URLError):
        return False


def _resolve_manifest_path(args) -> Path | None:
    explicit = getattr(args, "manifest", None)
    if explicit is not None:
        return Path(explicit).expanduser()
    state_dir = Path(args.state_dir)
    sibling_runtime = (
        state_dir.parent / "development-runtime" / "deployment-manifest.json"
    )
    if sibling_runtime.is_file():
        return sibling_runtime
    return None


def _inspect_all_project_containers(compose_project: str) -> list[dict[str, Any]]:
    ids = docker(
        "ps",
        "-aq",
        "--filter",
        f"label=com.docker.compose.project={compose_project}",
    ).split()
    if not ids:
        return []
    return json.loads(docker("inspect", *ids))


def _check_installed_guard_version(project_dir: Path) -> guard.DiagnosticFinding | None:
    """When running from ~/.local/lib/ai-annotation-platform, detect stale install vs checkout."""
    installed_lib = Path.home() / ".local" / "lib" / "ai-annotation-platform"
    here = Path(__file__).resolve()
    try:
        is_installed_copy = here.parent == installed_lib.resolve()
    except OSError:
        is_installed_copy = False
    if not is_installed_copy:
        return None
    repo_guard = project_dir / "scripts" / "ops" / "primary_dev_storage_guard.py"
    if not repo_guard.is_file():
        return None
    for line in repo_guard.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("GUARD_VERSION = "):
            repo_ver = line.split("=", 1)[1].strip().strip("'\"")
            if repo_ver != GUARD_VERSION:
                return guard.DiagnosticFinding(
                    category="dependency_unavailable",
                    service="host-wrapper",
                    field="guard_version",
                    expected=repo_ver,
                    running=GUARD_VERSION,
                    source_file=str(here),
                    message="Installed ~/.local/lib/ai-annotation-platform guard script lags behind checkout version",
                    next_step="Run scripts/ops/development-restart.py --install-host-guard to upgrade installed wrapper",
                )
            break
    return None


def _run_storage_diagnostic(
    args,
    manifest: guard.DeploymentManifest,
    containers: list[dict[str, Any]],
) -> guard.DiagnosticReport:
    db_snapshot = guard.run_db_probe(
        args.project_dir.resolve(),
        env_files=[
            args.project_dir.resolve() / ".env",
            args.project_dir.resolve() / ".env.local",
        ],
    )
    report = guard.run_full_diagnostic(
        manifest,
        requested_project_dir=args.project_dir.resolve(),
        db_snapshot=db_snapshot,
        containers=containers,
    )
    stale_finding = _check_installed_guard_version(args.project_dir.resolve())
    if stale_finding is not None:
        report = guard.DiagnosticReport(
            ok=False,
            guard_version=report.guard_version,
            database_snapshot=report.database_snapshot,
            expected=report.expected,
            findings=(*report.findings, stale_finding),
            consumers=report.consumers,
            channels=report.channels,
            generation=report.generation,
        )
    return report


def _wait_for_host_service_health(url: str, *, deadline: float) -> bool:
    while time.monotonic() < deadline:
        if http_ok(url):
            return True
        time.sleep(2)
    return False


def _restart_host_services_in_order(
    manifest: guard.DeploymentManifest, *, deadline: float
) -> None:
    """Restart systemd host services in strict dependency order: assets-source -> api -> web."""
    order = [
        (
            "yoao-development-assets-source.service",
            f"{manifest.assets_source_base_url}/health",
        ),
        ("yoao-development-api.service", f"{manifest.api_base_url}/health/db"),
        ("yoao-development-web.service", f"{manifest.web_base_url}/"),
    ]
    for unit, health_url in order:
        if unit not in manifest.managed_units:
            continue
        print(f"Restarting {unit}...", flush=True)
        command("systemctl", "--user", "restart", unit, timeout=100)
        if not _wait_for_host_service_health(health_url, deadline=deadline):
            raise RuntimeError(
                f"{unit} did not become healthy at {health_url}; inspect journalctl --user -u {unit}"
            )


def _recreate_worker_groups(manifest: guard.DeploymentManifest) -> None:
    """Recreate ONLY registered worker compose groups (never rustfs/minio/postgres/redis/plugins)."""
    forbidden = set(guard.ALL_BASE_INFRA_SERVICES) | set(guard.OPTIONAL_INFRA_SERVICES)
    for group in manifest.compose_groups:
        if not group.recreate_on_storage_repair:
            continue
        if any(s in forbidden for s in group.services):
            raise RuntimeError(
                f"Refusing to recreate shared infrastructure inside group {group.name}"
            )
        for var_name, var_val in group.required_env_vars.items():
            if not var_val or not Path(var_val).exists():
                raise RuntimeError(
                    f"Missing required Compose interpolation path {var_name}={var_val}; recreate refused"
                )
        cmd = [
            "compose",
            "--project-directory",
            str(manifest.project_dir.resolve()),
            "--project-name",
            manifest.compose_project,
        ]
        for env_file in group.env_files:
            if env_file.is_file():
                cmd.extend(["--env-file", str(env_file)])
        for compose_file in group.compose_files:
            if compose_file.is_file():
                cmd.extend(["-f", str(compose_file)])
        cmd.extend(["up", "-d", "--no-deps", "--force-recreate", *group.services])
        env = dict(os.environ)
        env.update(group.required_env_vars)
        print(
            f"Recreating worker group '{group.name}' ({', '.join(group.services)})...",
            flush=True,
        )
        docker(*cmd, timeout=300, env=env)


def _wait_for_workers_healthy(
    manifest: guard.DeploymentManifest,
    expected_workers: list[str] | None,
    *,
    deadline: float,
) -> list[dict[str, Any]]:
    while time.monotonic() < deadline:
        containers = _inspect_all_project_containers(manifest.compose_project)
        worker_ids = validate(
            containers,
            manifest.project_dir.resolve(),
            allowed_config_files=manifest.all_registered_compose_files,
            compose_project=manifest.compose_project,
        )
        id_set = set(worker_ids)
        worker_objs = [c for c in containers if c["Id"] in id_set]
        ready = len(worker_objs) == len(WORKERS) and all(
            c["State"]["Status"] == "running"
            and c["State"].get("Health", {}).get("Status", "healthy") == "healthy"
            for c in worker_objs
        )
        if ready:
            return worker_objs
        time.sleep(3)
    raise RuntimeError(
        "Development worker readiness timed out; inspect worker health and logs"
    )


def _ensure_base_infra_restart_policy(manifest: guard.DeploymentManifest) -> list[str]:
    """Update RestartPolicy=unless-stopped in-place on running base infra containers without recreating them."""
    updated: list[str] = []
    containers = _inspect_all_project_containers(manifest.compose_project)
    targets = set(guard.ALL_BASE_INFRA_SERVICES) | set(guard.OPTIONAL_INFRA_SERVICES)
    for c in containers:
        labels = c.get("Config", {}).get("Labels") or {}
        svc = labels.get("com.docker.compose.service")
        if svc not in targets:
            continue
        policy = (c.get("HostConfig", {}).get("RestartPolicy") or {}).get("Name", "")
        if policy not in {"unless-stopped", "always"}:
            docker("update", "--restart", "unless-stopped", c["Id"], timeout=30)
            updated.append(svc)
    return updated


def _ensure_channels_and_cold_boot(
    manifest: guard.DeploymentManifest,
    *,
    wait_timeout: int = 60,
) -> tuple[dict[str, Any], list[guard.DiagnosticFinding]]:
    """Wait for and verify cold-boot dependencies (Linger, FreeBind sockets, two-step readiness)."""
    deadline = time.monotonic() + max(1, wait_timeout)
    last_channels: dict[str, Any] = {}
    last_findings: list[guard.DiagnosticFinding] = []
    infra_updated = _ensure_base_infra_restart_policy(manifest)

    while True:
        channels, findings = guard.evaluate_channels_and_cold_boot(manifest)
        if infra_updated:
            channels["infra_restart_policy_updated"] = infra_updated
        last_channels, last_findings = channels, findings

        started_any = False
        for sock in manifest.bridge_sockets:
            if not sock.enabled:
                continue
            info = channels.get("sockets", {}).get(sock.name, {})
            if (
                info.get("unit_file_exists")
                and info.get("free_bind")
                and info.get("unit_file_state") not in {"disabled", "masked"}
                and info.get("active_state") in {"inactive", "failed"}
                and not (
                    info.get("listener_owners")
                    and not any(
                        o.startswith("systemd") for o in info.get("listener_owners", [])
                    )
                )
            ):
                try:
                    command("systemctl", "--user", "start", sock.name, timeout=15)
                    started_any = True
                except subprocess.SubprocessError:
                    pass

        if started_any:
            time.sleep(1)
            channels, findings = guard.evaluate_channels_and_cold_boot(manifest)
            if infra_updated:
                channels["infra_restart_policy_updated"] = infra_updated
            last_channels, last_findings = channels, findings

        required_blockers = [
            f
            for f in findings
            if f.category
            in {"identity_drift", "scope_mismatch", "dependency_unavailable"}
        ]
        hard_stop = any(
            f.field in {"port_conflict", "UnitFileState", "ListenStream", "Linger"}
            for f in required_blockers
        )
        if not required_blockers or hard_stop or time.monotonic() >= deadline:
            return last_channels, last_findings
        time.sleep(2 if started_any else 3)


def _install_host_guard(args) -> int:
    project_dir = args.project_dir.resolve()
    state_dir = args.state_dir.resolve()
    runtime_dir = getattr(args, "runtime_dir", None) or (
        state_dir.parent / "development-runtime"
    )
    systemd_user_dir = getattr(args, "systemd_user_dir", None) or (
        Path.home() / ".config" / "systemd" / "user"
    )
    install_lib_dir = getattr(args, "install_lib_dir", None) or (
        Path.home() / ".local" / "lib" / "ai-annotation-platform"
    )
    install_bin_dir = getattr(args, "install_bin_dir", None) or (
        Path.home() / ".local" / "bin"
    )

    install_lib_dir.mkdir(parents=True, exist_ok=True, mode=0o755)
    install_bin_dir.mkdir(parents=True, exist_ok=True, mode=0o755)

    ops_dir = project_dir / "scripts" / "ops"
    for name in (
        "development-restart.py",
        "primary_dev_storage_guard.py",
        "primary_dev_db_probe.py",
    ):
        src = ops_dir / name
        if not src.is_file():
            raise RuntimeError(f"Missing ops script in checkout: {src}")
        dst = install_lib_dir / name
        shutil.copy2(src, dst)
        os.chmod(dst, 0o755 if name == "development-restart.py" else 0o644)

    guard._atomic_write_text(
        install_lib_dir / "guard-version.json",
        json.dumps(
            {
                "guard_version": GUARD_VERSION,
                "installed_from": str(project_dir),
                "installed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            },
            indent=2,
        )
        + "\n",
        mode=0o644,
    )

    wrapper_path = install_bin_dir / "ai-annotation-platform-dev-restart"
    wrapper_content = (
        "#!/bin/sh\n"
        "export PATH=/usr/local/bin:/usr/bin:/bin\n"
        f"exec /usr/bin/python3 '{install_lib_dir / 'development-restart.py'}' "
        f"--project-dir '{project_dir}' "
        f"--state-dir '{state_dir}' "
        '"$@"\n'
    )
    guard._atomic_write_text(wrapper_path, wrapper_content, mode=0o755)

    manifest_path = getattr(args, "manifest", None) or (
        runtime_dir / "deployment-manifest.json"
    )
    manifest_path = Path(manifest_path).expanduser()
    if manifest_path.is_file() and not getattr(args, "force_manifest", False):
        manifest = guard.load_deployment_manifest(manifest_path)
    else:
        manifest = guard.default_deployment_manifest(
            project_dir=project_dir,
            runtime_dir=runtime_dir,
            systemd_user_dir=systemd_user_dir,
        )
        guard._atomic_write_text(
            manifest_path,
            json.dumps(manifest.to_dict(), indent=2, ensure_ascii=False) + "\n",
            mode=0o600,
        )

    updated_sockets = guard.install_bridge_socket_units(manifest)
    restart_unit_src = (
        project_dir / "infra" / "systemd" / "yoao-development-restart.service"
    )
    if restart_unit_src.is_file():
        restart_unit_dst = systemd_user_dir / "yoao-development-restart.service"
        new_restart_unit = restart_unit_src.read_text(encoding="utf-8")
        if (
            not restart_unit_dst.is_file()
            or restart_unit_dst.read_text(encoding="utf-8") != new_restart_unit
        ):
            guard._atomic_write_text(restart_unit_dst, new_restart_unit, mode=0o644)
    infra_changed = guard.ensure_infra_restart_policy_override(
        runtime_dir / "infra.yml"
    )
    workers_override = manifest.storage_guard_dir / "workers-restart.override.yml"
    guard._atomic_write_text(
        workers_override,
        guard.render_workers_restart_override_yml(
            shared_network=manifest.shared_network
        ),
        mode=0o644,
    )

    if not getattr(args, "no_systemd_reload", False):
        command("systemctl", "--user", "daemon-reload", timeout=30)

    print(
        json.dumps(
            {
                "ok": True,
                "guard_version": GUARD_VERSION,
                "wrapper": str(wrapper_path),
                "manifest": str(manifest_path),
                "updated_sockets": updated_sockets,
                "infra_restart_policy_updated": infra_changed,
                "workers_restart_override": str(workers_override),
            },
            indent=2,
            ensure_ascii=False,
        ),
        flush=True,
    )
    return 0


def _recheck_stability(
    manifest: guard.DeploymentManifest,
    before_expected: guard.ExpectedStorageConfig,
    before_gen_id: str | None,
) -> list[guard.DiagnosticFinding]:
    """Ensure DB storage identity and active config generation did not drift concurrently."""
    findings: list[guard.DiagnosticFinding] = []
    after_db = guard.run_db_probe(
        manifest.project_dir.resolve(),
        env_files=[
            manifest.project_dir.resolve() / ".env",
            manifest.project_dir.resolve() / ".env.local",
        ],
    )
    after_expected, err_findings = guard.derive_expected_storage_config(
        manifest, after_db, requested_project_dir=manifest.project_dir.resolve()
    )
    findings.extend(err_findings)
    if (
        after_expected is not None
        and after_expected.fingerprint() != before_expected.fingerprint()
    ):
        findings.append(
            guard.DiagnosticFinding(
                category="identity_drift",
                service="database",
                field="concurrent_storage_change",
                expected=before_expected.fingerprint()[:12],
                running=after_expected.fingerprint()[:12],
                message="Database storage location or purpose bindings changed concurrently during maintenance",
                next_step="Re-run --check before trusting this maintenance run",
            )
        )
    after_gen = guard.read_active_generation(manifest)
    after_gen_id = (
        after_gen.get("generation_id") if isinstance(after_gen, dict) else None
    )
    if before_gen_id is not None and after_gen_id != before_gen_id:
        findings.append(
            guard.DiagnosticFinding(
                category="identity_drift",
                service="storage-guard",
                field="concurrent_generation_change",
                expected=before_gen_id,
                running=str(after_gen_id),
                message="Active storage config generation changed concurrently during maintenance",
                next_step="Re-run --check to verify converged state",
            )
        )
    return findings


def run(args):
    if getattr(args, "install_host_guard", False):
        _install_host_guard(args)
        return

    json_output = bool(getattr(args, "json", False))
    repair_mode = bool(getattr(args, "repair_storage_config", False))
    rollback_gen = getattr(args, "rollback_storage_config", None)
    ensure_channels_mode = bool(getattr(args, "ensure_channels", False))
    verify_stock_mode = bool(getattr(args, "verify_stock_data", False))
    skip_storage_guard = bool(getattr(args, "skip_storage_guard", False))
    trigger = getattr(args, "trigger", "manual")
    wait_timeout = int(getattr(args, "wait_timeout", 60))

    manifest_path = None if skip_storage_guard else _resolve_manifest_path(args)
    manifest: guard.DeploymentManifest | None = (
        guard.load_deployment_manifest(manifest_path)
        if manifest_path is not None and manifest_path.is_file()
        else None
    )

    if (
        repair_mode or rollback_gen or ensure_channels_mode or verify_stock_mode
    ) and manifest is None:
        raise RuntimeError(
            "Deployment manifest required for storage guard operations; run --install-host-guard first"
        )

    args.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (args.state_dir / "restart.lock").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Development restart already running; skipped.", flush=True)
            return
        if (args.state_dir / "maintenance").exists():
            print("Development maintenance enabled; skipped.", flush=True)
            return

        if ensure_channels_mode and manifest is not None:
            channels, findings = _ensure_channels_and_cold_boot(
                manifest, wait_timeout=wait_timeout
            )
            if json_output:
                print(
                    json.dumps(
                        {
                            "ok": not findings,
                            "channels": channels,
                            "findings": [f.to_dict() for f in findings],
                        },
                        indent=2,
                        ensure_ascii=False,
                    ),
                    flush=True,
                )
            else:
                print(
                    f"Channel check: {'OK' if not findings else 'BLOCKED'} (Linger={channels.get('linger')})",
                    flush=True,
                )
                for f in findings:
                    print(
                        f"  - [{f.category}] {f.service} :: {f.field}: {f.message}",
                        flush=True,
                    )
            if findings:
                raise RuntimeError(
                    f"Channel readiness blocked ({', '.join(sorted({f.category for f in findings}))})"
                )
            return

        compose_project = (
            manifest.compose_project if manifest else "ai-annotation-platform"
        )
        ids = docker(
            "ps",
            "-aq",
            "--filter",
            f"label=com.docker.compose.project={compose_project}",
        ).split()
        if not ids:
            raise RuntimeError("Development containers missing")
        all_containers = json.loads(docker("inspect", *ids))
        allowed_compose_files = (
            manifest.all_registered_compose_files if manifest is not None else None
        )
        workers = validate(
            all_containers,
            args.project_dir.resolve(),
            allowed_config_files=allowed_compose_files,
            compose_project=compose_project,
        )
        print(
            f"Validated {len(workers)} development worker/beat containers; shared services excluded.",
            flush=True,
        )

        if manifest is not None:
            report = _run_storage_diagnostic(args, manifest, all_containers)
        else:
            report = None

        if args.check:
            if report is not None:
                if json_output:
                    print(
                        json.dumps(report.to_dict(), indent=2, ensure_ascii=False),
                        flush=True,
                    )
                else:
                    print(guard.format_diagnostic_summary(report), flush=True)
                if not report.ok:
                    cats = ", ".join(sorted(report.blocking_categories))
                    raise RuntimeError(f"Storage guard check failed: {cats}")
            return

        if verify_stock_mode and manifest is not None and report is not None:
            if report.expected is None or report.has_scope_or_identity_block():
                if json_output:
                    print(
                        json.dumps(report.to_dict(), indent=2, ensure_ascii=False),
                        flush=True,
                    )
                else:
                    print(guard.format_diagnostic_summary(report), flush=True)
                guard.write_maintenance_receipt(
                    args.state_dir,
                    trigger=trigger,
                    mode="verify-stock-data",
                    outcome="blocked",
                    report=report,
                )
                raise RuntimeError(
                    "Stock verification blocked by storage identity or scope error"
                )
            worker_probe = partial(
                guard.run_worker_container_readonly_probe,
                expected_endpoint_url=report.expected.minio_endpoint_url,
            )
            verification, v_findings = guard.verify_stock_data_readback(
                manifest,
                report.expected,
                worker_probe_runner=worker_probe,
                worker_containers=all_containers,
                active_generation=report.generation,
            )
            stability_findings = _recheck_stability(
                manifest,
                report.expected,
                report.generation.get("generation_id") if report.generation else None,
            )
            all_v_findings = [*v_findings, *stability_findings]
            receipt_path = guard.write_maintenance_receipt(
                args.state_dir,
                trigger=trigger,
                mode="verify-stock-data",
                outcome="ok" if not all_v_findings else "failed",
                report=report,
                verification=verification,
                extra_findings=all_v_findings,
            )
            if json_output:
                print(
                    json.dumps(
                        {
                            "ok": not all_v_findings,
                            "receipt": str(receipt_path),
                            "verification": verification,
                            "findings": [f.to_dict() for f in all_v_findings],
                        },
                        indent=2,
                        ensure_ascii=False,
                    ),
                    flush=True,
                )
            else:
                print(
                    f"Stock verification: {'OK' if not all_v_findings else 'FAILED'} (receipt={receipt_path})",
                    flush=True,
                )
                for f in all_v_findings:
                    print(
                        f"  - [{f.category}] {f.service} :: {f.field}: {f.message}",
                        flush=True,
                    )
            if all_v_findings:
                cats = ", ".join(sorted({f.category for f in all_v_findings}))
                raise RuntimeError(f"Stock verification failed: {cats}")
            return

        if rollback_gen and manifest is not None and report is not None:
            if (
                report.expected is None
                or "scope_mismatch" in report.blocking_categories
            ):
                raise RuntimeError(
                    "Rollback refused: deployment scope or DB identity invalid"
                )
            gen_meta = guard.rollback_storage_config_generation(
                manifest, report.expected, rollback_gen
            )
            command("systemctl", "--user", "daemon-reload", timeout=30)
            deadline = time.monotonic() + 240
            _restart_host_services_in_order(manifest, deadline=deadline)
            _recreate_worker_groups(manifest)
            worker_objs = _wait_for_workers_healthy(manifest, None, deadline=deadline)
            worker_probe = partial(
                guard.run_worker_container_readonly_probe,
                expected_endpoint_url=report.expected.minio_endpoint_url,
            )
            verification, v_findings = guard.verify_stock_data_readback(
                manifest,
                report.expected,
                worker_probe_runner=worker_probe,
                worker_containers=worker_objs,
                active_generation=gen_meta,
            )
            receipt_path = guard.write_maintenance_receipt(
                args.state_dir,
                trigger=trigger,
                mode="rollback-storage-config",
                outcome="ok" if not v_findings else "unverified",
                report=report,
                verification=verification,
                extra_findings=v_findings,
                generation=gen_meta,
            )
            print(
                f"Rolled back storage config generation to {rollback_gen} (receipt={receipt_path}).",
                flush=True,
            )
            if v_findings:
                raise RuntimeError(
                    "Rollback applied but post-rollback verification failed"
                )
            return

        if repair_mode and manifest is not None and report is not None:
            print(guard.format_diagnostic_summary(report), flush=True)
            if (
                report.expected is None
                or "scope_mismatch" in report.blocking_categories
            ):
                guard.write_maintenance_receipt(
                    args.state_dir,
                    trigger=trigger,
                    mode="repair-storage-config",
                    outcome="refused",
                    report=report,
                )
                raise RuntimeError(
                    "Storage config repair refused: scope_mismatch or database storage identity unavailable"
                )
            gen_meta = guard.publish_storage_config_generation(
                manifest, report.expected
            )
            print(
                f"Published storage config generation {gen_meta['generation_id']} "
                f"(cleaned {len(gen_meta.get('cleaned_duplicate_sources', []))} duplicate sources).",
                flush=True,
            )
            command("systemctl", "--user", "daemon-reload", timeout=30)
            deadline = time.monotonic() + 240
            _restart_host_services_in_order(manifest, deadline=deadline)
            _recreate_worker_groups(manifest)
            worker_objs = _wait_for_workers_healthy(manifest, None, deadline=deadline)
            post_containers = _inspect_all_project_containers(manifest.compose_project)
            post_report = _run_storage_diagnostic(args, manifest, post_containers)
            worker_probe = partial(
                guard.run_worker_container_readonly_probe,
                expected_endpoint_url=report.expected.minio_endpoint_url,
            )
            verification, v_findings = guard.verify_stock_data_readback(
                manifest,
                report.expected,
                worker_probe_runner=worker_probe,
                worker_containers=worker_objs,
                active_generation=gen_meta,
            )
            stability_findings = _recheck_stability(
                manifest, report.expected, gen_meta["generation_id"]
            )
            all_extra = [*v_findings, *stability_findings]
            receipt_path = guard.write_maintenance_receipt(
                args.state_dir,
                trigger=trigger,
                mode="repair-storage-config",
                outcome="ok" if (post_report.ok and not all_extra) else "incomplete",
                report=post_report,
                verification=verification,
                extra_findings=all_extra,
                generation=gen_meta,
            )
            print(guard.format_diagnostic_summary(post_report), flush=True)
            print(f"Repair receipt written to {receipt_path}", flush=True)
            if not post_report.ok or all_extra:
                cats = ", ".join(
                    sorted(
                        post_report.blocking_categories
                        | {f.category for f in all_extra}
                    )
                )
                raise RuntimeError(
                    f"Storage config repair finished with unresolved issues: {cats}"
                )
            return

        if report is not None and report.blocks_normal_update():
            print(guard.format_diagnostic_summary(report), flush=True)
            receipt_path = guard.write_maintenance_receipt(
                args.state_dir,
                trigger=trigger,
                mode="normal-restart",
                outcome="blocked",
                report=report,
            )
            cats = ", ".join(sorted(report.blocking_categories))
            raise RuntimeError(
                f"Normal restart refused due to storage guard findings ({cats}); "
                f"healthy services kept untouched (receipt={receipt_path}). "
                "Use --repair-storage-config for explicit storage config repair."
            )

        validate(
            json.loads(docker("inspect", *workers)),
            args.project_dir.resolve(),
            allowed_config_files=allowed_compose_files,
        )
        if (args.state_dir / "maintenance").exists():
            print("Development maintenance enabled; skipped.", flush=True)
            return
        print(
            "Restarting development workers (120-second graceful stop timeout).",
            flush=True,
        )
        docker("restart", "--time", "120", *workers, timeout=120 * len(workers) + 30)
        if (args.state_dir / "maintenance").exists():
            print(
                "Development maintenance enabled during worker restart; host restart skipped.",
                flush=True,
            )
            return

        deadline = time.monotonic() + 180
        if manifest is not None:
            _restart_host_services_in_order(manifest, deadline=deadline)
        else:
            print("Restarting systemd-owned development API/Web.", flush=True)
            command(
                "systemctl",
                "--user",
                "restart",
                "yoao-development-api.service",
                "yoao-development-web.service",
                timeout=100,
            )

        while time.monotonic() < deadline:
            containers = json.loads(docker("inspect", *workers))
            ready = all(
                c["State"]["Status"] == "running"
                and c["State"].get("Health", {}).get("Status", "healthy") == "healthy"
                for c in containers
            )
            if (
                ready
                and http_ok("http://127.0.0.1:8000/health/db")
                and http_ok("http://127.0.0.1:3000/")
            ):
                if (
                    manifest is not None
                    and report is not None
                    and report.expected is not None
                ):
                    worker_probe = partial(
                        guard.run_worker_container_readonly_probe,
                        expected_endpoint_url=report.expected.minio_endpoint_url,
                    )
                    verification, v_findings = guard.verify_stock_data_readback(
                        manifest,
                        report.expected,
                        worker_probe_runner=worker_probe,
                        worker_containers=containers,
                        active_generation=report.generation,
                    )
                    stability_findings = _recheck_stability(
                        manifest,
                        report.expected,
                        report.generation.get("generation_id")
                        if report.generation
                        else None,
                    )
                    all_v = [*v_findings, *stability_findings]
                    receipt_path = guard.write_maintenance_receipt(
                        args.state_dir,
                        trigger=trigger,
                        mode="normal-restart",
                        outcome="ok" if not all_v else "unverified",
                        report=report,
                        verification=verification,
                        extra_findings=all_v,
                    )
                    if all_v:
                        cats = ", ".join(sorted({f.category for f in all_v}))
                        raise RuntimeError(
                            f"Services restarted but stock data verification did not pass ({cats}); "
                            f"receipt={receipt_path}"
                        )
                print(
                    f"Development API/Web and all {len(workers)} worker/beat containers ready.",
                    flush=True,
                )
                return
            time.sleep(3)
        raise RuntimeError(
            "Development readiness timed out; inspect service journal and worker health"
        )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-dir", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, default=None)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--repair-storage-config", action="store_true")
    parser.add_argument("--rollback-storage-config", type=str, default=None)
    parser.add_argument("--ensure-channels", action="store_true")
    parser.add_argument("--verify-stock-data", action="store_true")
    parser.add_argument("--install-host-guard", action="store_true")
    parser.add_argument("--force-manifest", action="store_true")
    parser.add_argument("--no-systemd-reload", action="store_true")
    parser.add_argument("--skip-storage-guard", action="store_true")
    parser.add_argument("--trigger", type=str, default="manual")
    parser.add_argument("--wait-timeout", type=int, default=60)
    return parser


def main(argv=None):
    parser = build_parser()
    try:
        run(parser.parse_args(argv))
        return 0
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(
            str(error) if isinstance(error, RuntimeError) else type(error).__name__,
            flush=True,
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
