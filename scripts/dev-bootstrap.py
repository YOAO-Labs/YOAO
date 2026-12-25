#!/usr/bin/env python3
from __future__ import annotations

import argparse
import ctypes
import ctypes.util
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from typing import Mapping

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_INFRA_DIR = Path.home() / ".local" / "share" / "yoao-dev-infra"
DEFAULT_HOST_DATA_DIR = Path.home() / ".local" / "share" / "yoao-dev"
DEFAULT_SECRETS_DIR = Path.home() / ".local" / "state" / "yoao-dev-secrets"
DEFAULT_DB_NAME = "annotation"
DEFAULT_MIGRATION_USER = "user"
DEFAULT_MIGRATION_PASSWORD = "pass"
DEFAULT_S3_ACCESS_KEY = "minioadmin"
DEFAULT_S3_SECRET_KEY = "minioadmin"
DEFAULT_ADMIN_EMAIL = "admin"
DEFAULT_ADMIN_PASSWORD = "123456"
DEFAULT_ADMIN_NAME = "超级管理员"
PREFERRED_PYTHONS = ("3.12", "3.11")

RESTRICTED_ROLES: tuple[str, ...] = (
    "yoao_app",
    "yoao_asset_cleanup",
    "yoao_jobs_dispatch_relay_client",
    "yoao_jobs_publication_client",
    "yoao_asset_media_worker_client",
    "yoao_asset_image_worker_client",
)


def extra_infra_paths(
    infra_bin_dir: Path | None = None,
) -> tuple[list[Path], list[Path]]:
    bin_dirs: list[Path] = []
    lib_dirs: list[Path] = []
    candidates = [
        infra_bin_dir,
        DEFAULT_INFRA_DIR / "bin",
        DEFAULT_INFRA_DIR / ".pixi" / "envs" / "default" / "bin",
        Path.home() / ".local" / "bin",
    ]
    if sys.platform == "darwin":
        candidates.extend(
            [
                Path("/opt/homebrew/opt/postgresql@16/bin"),
                Path("/opt/homebrew/opt/valkey/bin"),
                Path("/opt/homebrew/bin"),
                Path("/usr/local/bin"),
            ]
        )
    for candidate in candidates:
        if candidate is None:
            continue
        resolved = candidate.expanduser()
        if resolved.is_dir() and resolved not in bin_dirs:
            bin_dirs.append(resolved)
            sibling_lib = resolved.parent / "lib"
            if sibling_lib.is_dir() and sibling_lib not in lib_dirs:
                lib_dirs.append(sibling_lib)
    if sys.platform == "darwin":
        for mac_lib in (Path("/opt/homebrew/lib"), Path("/usr/local/lib")):
            if mac_lib.is_dir() and mac_lib not in lib_dirs:
                lib_dirs.append(mac_lib)
    return bin_dirs, lib_dirs


def build_tool_env(
    base_env: Mapping[str, str] | None = None,
    *,
    infra_bin_dir: Path | None = None,
) -> dict[str, str]:
    env = dict(os.environ if base_env is None else base_env)
    bin_dirs, lib_dirs = extra_infra_paths(infra_bin_dir)
    path_parts = [str(p) for p in bin_dirs]
    for part in env.get("PATH", "").split(os.pathsep):
        if part and part not in path_parts:
            path_parts.append(part)
    env["PATH"] = os.pathsep.join(path_parts)
    if lib_dirs:
        ld_parts = [str(p) for p in lib_dirs]
        for part in env.get("LD_LIBRARY_PATH", "").split(os.pathsep):
            if part and part not in ld_parts:
                ld_parts.append(part)
        env["LD_LIBRARY_PATH"] = os.pathsep.join(ld_parts)
        if sys.platform == "darwin":
            dyld_parts = [str(p) for p in lib_dirs]
            for part in env.get("DYLD_FALLBACK_LIBRARY_PATH", "").split(os.pathsep):
                if part and part not in dyld_parts:
                    dyld_parts.append(part)
            env["DYLD_FALLBACK_LIBRARY_PATH"] = os.pathsep.join(dyld_parts)
    env.setdefault("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0")
    return env


def _which(name: str, env: Mapping[str, str]) -> str | None:
    return shutil.which(name, path=env.get("PATH"))


def detect_libvips(env: Mapping[str, str]) -> tuple[bool, str]:
    lib_search_dirs: list[str] = []
    for var_name in ("DYLD_FALLBACK_LIBRARY_PATH", "LD_LIBRARY_PATH"):
        for lib_dir in env.get(var_name, "").split(os.pathsep):
            if lib_dir and lib_dir not in lib_search_dirs:
                lib_search_dirs.append(lib_dir)
    for lib_dir in lib_search_dirs:
        for soname in ("libvips.so.42", "libvips.42.dylib"):
            candidate = Path(lib_dir) / soname
            if candidate.is_file():
                return True, str(candidate)
    found = ctypes.util.find_library("vips")
    if found:
        try:
            ctypes.CDLL(found)
            return True, found
        except OSError:
            pass
    for soname in ("libvips.so.42", "libvips.42.dylib"):
        try:
            ctypes.CDLL(soname)
            return True, soname
        except OSError:
            continue
    return (
        False,
        "missing libvips.so.42 (install libvips-tools / libvips via apt, brew, or pixi)",
    )


def detect_s3_binary(env: Mapping[str, str]) -> tuple[str | None, str | None]:
    for name in ("rustfs", "minio", "weed"):
        path = _which(name, env)
        if path:
            return name, path
    return None, None


def detect_preferred_python(
    requested: str | None,
    env: Mapping[str, str],
) -> tuple[str, str]:
    if requested:
        return requested, requested
    uv_bin = _which("uv", env)
    if uv_bin:
        proc = subprocess.run(
            [uv_bin, "python", "list", "--only-installed"],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0:
            for version in PREFERRED_PYTHONS:
                if (
                    f"cpython-{version}." in proc.stdout
                    or f"python{version}" in proc.stdout
                ):
                    return version, f"uv installed CPython {version}"
    for version in PREFERRED_PYTHONS:
        found = _which(f"python{version}", env)
        if found:
            return version, found
    return PREFERRED_PYTHONS[0], f"uv managed CPython {PREFERRED_PYTHONS[0]}"


def check_prerequisites(
    *,
    mode: str,
    env: Mapping[str, str],
    skip_js: bool = False,
    skip_python: bool = False,
    skip_infra: bool = False,
) -> dict[str, object]:
    checks: list[dict[str, object]] = []

    def add(name: str, ok: bool, detail: str, *, required: bool = True) -> None:
        checks.append({"name": name, "ok": ok, "required": required, "detail": detail})

    git_bin = _which("git", env)
    add("git", git_bin is not None, git_bin or "install git")

    if not skip_js:
        node_bin = _which("node", env)
        add("node", node_bin is not None, node_bin or "install Node.js >= 22")
        pnpm_bin = _which("pnpm", env)
        corepack_bin = _which("corepack", env)
        add(
            "pnpm",
            pnpm_bin is not None or corepack_bin is not None,
            pnpm_bin
            or (
                f"corepack available ({corepack_bin})"
                if corepack_bin
                else "install pnpm >= 10 or enable corepack"
            ),
        )

    if not skip_python:
        uv_bin = _which("uv", env)
        add(
            "uv",
            uv_bin is not None,
            uv_bin or "install uv (https://docs.astral.sh/uv/)",
        )

    ffmpeg_bin = _which("ffmpeg", env)
    add(
        "ffmpeg",
        ffmpeg_bin is not None,
        ffmpeg_bin or "install ffmpeg",
        required=mode == "host",
    )

    vips_ok, vips_detail = detect_libvips(env)
    add("libvips", vips_ok, vips_detail, required=False)

    if sys.platform == "linux":
        bwrap_bin = _which("bwrap", env)
        add(
            "bubblewrap",
            bwrap_bin is not None,
            bwrap_bin or "install bubblewrap (bwrap) for host worker isolation",
            required=mode == "host",
        )

    if not skip_infra:
        if mode == "host":
            for tool in ("initdb", "pg_ctl", "psql"):
                path = _which(tool, env)
                add(
                    tool,
                    path is not None,
                    path or "install PostgreSQL 16+ (apt/brew/pixi)",
                )
            redis_bin = _which("redis-server", env)
            add(
                "redis-server",
                redis_bin is not None,
                redis_bin or "install redis-server (apt/brew/pixi)",
            )
            s3_kind, s3_bin = detect_s3_binary(env)
            add(
                "s3-server",
                s3_bin is not None,
                f"{s3_kind}: {s3_bin}"
                if s3_bin
                else "install rustfs, minio, or seaweedfs (weed) in PATH or ~/.local/share/yoao-dev-infra/bin",
            )
        else:
            docker_bin = _which("docker", env)
            compose_ok = False
            compose_detail = "install Docker and Docker Compose v2"
            if docker_bin:
                proc = subprocess.run(
                    [docker_bin, "compose", "version"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                compose_ok = proc.returncode == 0
                compose_detail = (
                    proc.stdout.strip() or proc.stderr.strip() or docker_bin
                )
            add("docker-compose", compose_ok, compose_detail)

    ok = all(item["ok"] or not item["required"] for item in checks)
    return {"ok": ok, "mode": mode, "checks": checks}


def _tcp_listening(host: str, port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _wait_tcp(host: str, port: int, *, timeout: float = 20.0, label: str) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if _tcp_listening(host, port):
            return
        time.sleep(0.25)
    raise RuntimeError(f"Timed out waiting for {label} on {host}:{port}")


def _run(
    cmd: list[str],
    *,
    cwd: Path = REPO_ROOT,
    env: Mapping[str, str],
    input_text: str | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=cwd,
        env=env,
        input=input_text,
        text=True,
        check=True,
    )


def update_env_file(env_path: Path, updates: Mapping[str, str]) -> None:
    lines = (
        env_path.read_text(encoding="utf-8").splitlines() if env_path.is_file() else []
    )
    seen: set[str] = set()
    output: list[str] = []
    for line in lines:
        match = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=", line)
        if match and match.group(1) in updates:
            key = match.group(1)
            output.append(f"{key}={updates[key]}")
            seen.add(key)
        else:
            output.append(line)
    for key, value in updates.items():
        if key not in seen:
            output.append(f"{key}={value}")
    env_path.write_text("\n".join(output) + "\n", encoding="utf-8")
    os.chmod(env_path, 0o600)


def read_env_value(env_path: Path, key: str) -> str | None:
    if not env_path.is_file():
        return None
    prefix = f"{key}="
    value: str | None = None
    for line in env_path.read_text(encoding="utf-8").splitlines():
        if line.startswith(prefix):
            value = line[len(prefix) :].strip().strip("\"'")
    return value


def ensure_default_admin(
    *,
    api_python: Path,
    database_url: str,
    env: Mapping[str, str],
    email: str | None = None,
    password: str | None = None,
    name: str | None = None,
    environment: str | None = None,
) -> dict[str, str]:
    resolved_email = (
        (
            email
            if email is not None
            else (env.get("ADMIN_EMAIL") or DEFAULT_ADMIN_EMAIL)
        )
        .strip()
        .lower()
    )
    resolved_password = (
        password
        if password is not None
        else (env.get("ADMIN_PASSWORD") or DEFAULT_ADMIN_PASSWORD)
    )
    resolved_name = (
        name if name is not None else (env.get("ADMIN_NAME") or DEFAULT_ADMIN_NAME)
    ).strip()

    if not resolved_email or not resolved_password or not resolved_name:
        raise ValueError("Default admin email, password, and name must be non-empty.")

    effective_env = (environment or env.get("ENVIRONMENT") or "").strip().lower()
    if (
        effective_env == "production"
        and resolved_email == DEFAULT_ADMIN_EMAIL
        and resolved_password == DEFAULT_ADMIN_PASSWORD
    ):
        raise RuntimeError(
            "Refusing to inject weak default admin/123456 when ENVIRONMENT=production. "
            "Pass --skip-admin or set explicit ADMIN_EMAIL and ADMIN_PASSWORD."
        )

    proc_env = {
        **env,
        "DATABASE_URL": database_url,
        "ADMIN_EMAIL": resolved_email,
        "ADMIN_PASSWORD": resolved_password,
        "ADMIN_NAME": resolved_name,
    }
    proc = subprocess.run(
        [str(api_python), "-m", "scripts.bootstrap_admin"],
        cwd=REPO_ROOT / "apps" / "api",
        env=proc_env,
        capture_output=True,
        text=True,
        check=True,
    )
    stdout = proc.stdout.strip()
    if stdout:
        print(stdout, file=sys.stderr)
    if "already exists" in stdout:
        return {"status": "existing", "email": resolved_email}
    if "created super_admin" in stdout:
        return {"status": "created", "email": resolved_email}
    raise RuntimeError(f"Unexpected bootstrap_admin output: {stdout or proc.stderr}")


def write_secret_file(directory: Path, filename: str, value: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    target = directory / filename
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(value + "\n")
    os.chmod(target, 0o600)
    return target


def ensure_pnpm(env: dict[str, str]) -> str:
    pnpm_bin = _which("pnpm", env)
    if pnpm_bin:
        return pnpm_bin
    corepack_bin = _which("corepack", env)
    if not corepack_bin:
        raise RuntimeError("Neither pnpm nor corepack is available on PATH.")
    install_dir = Path.home() / ".local" / "bin"
    install_dir.mkdir(parents=True, exist_ok=True)
    _run([corepack_bin, "enable", "--install-directory", str(install_dir)], env=env)
    pnpm_bin = _which("pnpm", env)
    if not pnpm_bin:
        raise RuntimeError(f"corepack enable did not produce pnpm under {install_dir}")
    return pnpm_bin


def ensure_native_postgres(
    *,
    data_dir: Path,
    pg_port: int,
    env: Mapping[str, str],
) -> None:
    pg_root = data_dir / "infra" / "postgres"
    pg_data = pg_root / "pgdata"
    pg_sock = pg_root / "run"
    pg_log = pg_root / "postgres.log"
    pg_root.mkdir(parents=True, exist_ok=True)
    pg_sock.mkdir(parents=True, exist_ok=True)

    initdb_bin = _which("initdb", env)
    pg_ctl_bin = _which("pg_ctl", env)
    psql_bin = _which("psql", env)
    if not initdb_bin or not pg_ctl_bin or not psql_bin:
        raise RuntimeError("initdb, pg_ctl, and psql are required for host mode.")

    if not (pg_data / "PG_VERSION").is_file():
        with tempfile.NamedTemporaryFile("w", delete=False, encoding="utf-8") as pw:
            pw.write(DEFAULT_MIGRATION_PASSWORD + "\n")
            pw_path = Path(pw.name)
        try:
            os.chmod(pw_path, 0o600)
            _run(
                [
                    initdb_bin,
                    "-D",
                    str(pg_data),
                    "-U",
                    DEFAULT_MIGRATION_USER,
                    "--auth=scram-sha-256",
                    "--encoding=UTF8",
                    "--pwfile",
                    str(pw_path),
                ],
                env=env,
            )
        finally:
            pw_path.unlink(missing_ok=True)

    if not _tcp_listening("127.0.0.1", pg_port):
        _run(
            [
                pg_ctl_bin,
                "-D",
                str(pg_data),
                "-l",
                str(pg_log),
                "-o",
                f"-p {pg_port} -h 127.0.0.1 -k {pg_sock}",
                "-w",
                "start",
            ],
            env=env,
        )
        _wait_tcp("127.0.0.1", pg_port, label="PostgreSQL")

    pg_env = {**env, "PGPASSWORD": DEFAULT_MIGRATION_PASSWORD}
    exists_proc = subprocess.run(
        [
            psql_bin,
            "-X",
            "-h",
            "127.0.0.1",
            "-p",
            str(pg_port),
            "-U",
            DEFAULT_MIGRATION_USER,
            "-d",
            "postgres",
            "-tAc",
            f"SELECT 1 FROM pg_database WHERE datname = '{DEFAULT_DB_NAME}'",
        ],
        env=pg_env,
        capture_output=True,
        text=True,
        check=True,
    )
    if exists_proc.stdout.strip() != "1":
        _run(
            [
                psql_bin,
                "-X",
                "-h",
                "127.0.0.1",
                "-p",
                str(pg_port),
                "-U",
                DEFAULT_MIGRATION_USER,
                "-d",
                "postgres",
                "-c",
                f'CREATE DATABASE "{DEFAULT_DB_NAME}" OWNER "{DEFAULT_MIGRATION_USER}";',
            ],
            env=pg_env,
        )


def ensure_native_redis(
    *,
    data_dir: Path,
    redis_port: int,
    env: Mapping[str, str],
) -> None:
    if _tcp_listening("127.0.0.1", redis_port):
        return
    redis_bin = _which("redis-server", env)
    if not redis_bin:
        raise RuntimeError("redis-server is required for host mode.")
    redis_dir = data_dir / "infra" / "redis"
    redis_dir.mkdir(parents=True, exist_ok=True)
    _run(
        [
            redis_bin,
            "--bind",
            "127.0.0.1",
            "--port",
            str(redis_port),
            "--dir",
            str(redis_dir),
            "--pidfile",
            str(redis_dir / "redis.pid"),
            "--logfile",
            str(redis_dir / "redis.log"),
            "--daemonize",
            "yes",
        ],
        env=env,
    )
    _wait_tcp("127.0.0.1", redis_port, label="Redis")


def ensure_native_s3(
    *,
    data_dir: Path,
    s3_port: int,
    s3_console_port: int,
    env: Mapping[str, str],
) -> str:
    s3_kind, s3_bin = detect_s3_binary(env)
    if _tcp_listening("127.0.0.1", s3_port):
        return s3_kind or "running"
    if not s3_kind or not s3_bin:
        raise RuntimeError("No native S3 server binary (rustfs, minio, or weed) found.")
    s3_root = data_dir / "infra" / "s3"
    s3_data = s3_root / "data"
    s3_data.mkdir(parents=True, exist_ok=True)
    log_path = s3_root / f"{s3_kind}.log"
    pid_path = s3_root / f"{s3_kind}.pid"
    proc_env = dict(env)

    if s3_kind == "rustfs":
        proc_env["RUSTFS_ACCESS_KEY"] = DEFAULT_S3_ACCESS_KEY
        proc_env["RUSTFS_SECRET_KEY"] = DEFAULT_S3_SECRET_KEY
        cmd = [
            s3_bin,
            str(s3_data),
            "--address",
            f"127.0.0.1:{s3_port}",
            "--console-enable",
            "--console-address",
            f"127.0.0.1:{s3_console_port}",
        ]
    elif s3_kind == "minio":
        proc_env["MINIO_ROOT_USER"] = DEFAULT_S3_ACCESS_KEY
        proc_env["MINIO_ROOT_PASSWORD"] = DEFAULT_S3_SECRET_KEY
        cmd = [
            s3_bin,
            "server",
            str(s3_data),
            "--address",
            f"127.0.0.1:{s3_port}",
            "--console-address",
            f"127.0.0.1:{s3_console_port}",
        ]
    else:
        s3_cfg = s3_root / "s3.json"
        s3_cfg.write_text(
            json.dumps(
                {
                    "identities": [
                        {
                            "name": "dev",
                            "credentials": [
                                {
                                    "accessKey": DEFAULT_S3_ACCESS_KEY,
                                    "secretKey": DEFAULT_S3_SECRET_KEY,
                                }
                            ],
                            "actions": ["Admin", "Read", "List", "Tagging", "Write"],
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        cmd = [
            s3_bin,
            "mini",
            "-dir",
            str(s3_data),
            "-ip.bind",
            "127.0.0.1",
            "-s3.port",
            str(s3_port),
            "-s3.config",
            str(s3_cfg),
        ]

    with log_path.open("ab") as log_handle:
        proc = subprocess.Popen(
            cmd,
            env=proc_env,
            stdin=subprocess.DEVNULL,
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    pid_path.write_text(f"{proc.pid}\n", encoding="utf-8")
    _wait_tcp("127.0.0.1", s3_port, label=f"S3 ({s3_kind})")
    return s3_kind


def provision_postgres_roles(
    *,
    mode: str,
    pg_port: int,
    secret_dir: Path,
    env: Mapping[str, str],
) -> dict[str, str]:
    passwords = {role: secrets.token_hex(24) for role in RESTRICTED_ROLES}
    role_sql = ["\\set ON_ERROR_STOP on"]
    for role in RESTRICTED_ROLES:
        pw = passwords[role]
        role_sql.append(
            f"DO $$ BEGIN "
            f"IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{role}') THEN "
            f"CREATE ROLE {role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '{pw}'; "
            f"ELSE ALTER ROLE {role} WITH PASSWORD '{pw}'; END IF; "
            f"END $$;"
        )
    role_sql.append(f"REVOKE CREATE, TEMP ON DATABASE {DEFAULT_DB_NAME} FROM PUBLIC;")
    role_script = "\n".join(role_sql) + "\n"

    grant_invocations = [
        (
            "pg-lan-production-grants.sql",
            [
                "-v",
                f"expected_database={DEFAULT_DB_NAME}",
                "-v",
                f"migration_role={DEFAULT_MIGRATION_USER}",
                "-v",
                "application_role=yoao_app",
                "-v",
                "asset_cleanup_role=yoao_asset_cleanup",
            ],
        ),
        (
            "pg-jobs-grants.sql",
            [
                "-v",
                "grant_recovery=1",
                "-v",
                f"expected_database={DEFAULT_DB_NAME}",
                "-v",
                f"migration_role={DEFAULT_MIGRATION_USER}",
                "-v",
                "application_role=yoao_app",
                "-v",
                "dispatch_role=yoao_jobs_dispatch_relay_client",
                "-v",
                "publication_role=yoao_jobs_publication_client",
            ],
        ),
        (
            "pg-assets-grants.sql",
            [
                "-v",
                "grant_media=1",
                "-v",
                f"expected_database={DEFAULT_DB_NAME}",
                "-v",
                f"migration_role={DEFAULT_MIGRATION_USER}",
                "-v",
                f"assets_owner={DEFAULT_MIGRATION_USER}",
                "-v",
                "asset_media_worker_role=yoao_asset_media_worker_client",
            ],
        ),
        (
            "pg-assets-grants.sql",
            [
                "-v",
                "grant_image=1",
                "-v",
                f"expected_database={DEFAULT_DB_NAME}",
                "-v",
                f"migration_role={DEFAULT_MIGRATION_USER}",
                "-v",
                f"assets_owner={DEFAULT_MIGRATION_USER}",
                "-v",
                "asset_image_worker_role=yoao_asset_image_worker_client",
            ],
        ),
    ]

    if mode == "host":
        psql_bin = _which("psql", env)
        if not psql_bin:
            raise RuntimeError(
                "psql is required to apply PostgreSQL grants in host mode."
            )
        pg_env = {**env, "PGPASSWORD": DEFAULT_MIGRATION_PASSWORD}
        base_psql = [
            psql_bin,
            "-X",
            "-h",
            "127.0.0.1",
            "-p",
            str(pg_port),
            "-U",
            DEFAULT_MIGRATION_USER,
            "-d",
            DEFAULT_DB_NAME,
        ]
        _run(base_psql, env=pg_env, input_text=role_script)
        for sql_name, args in grant_invocations:
            _run(
                [
                    *base_psql,
                    *args,
                    "-f",
                    str(REPO_ROOT / "infra" / "docker" / sql_name),
                ],
                env=pg_env,
            )
    else:
        docker_bin = _which("docker", env)
        if not docker_bin:
            raise RuntimeError("docker is required in compose mode.")
        _run(
            [
                docker_bin,
                "compose",
                "exec",
                "-T",
                "postgres",
                "psql",
                "-X",
                "-U",
                DEFAULT_MIGRATION_USER,
                "-d",
                DEFAULT_DB_NAME,
            ],
            env=env,
            input_text=role_script,
        )
        cid = subprocess.run(
            [docker_bin, "compose", "ps", "-q", "postgres"],
            cwd=REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        _run(
            [
                docker_bin,
                "compose",
                "exec",
                "-T",
                "postgres",
                "sh",
                "-c",
                "rm -rf /tmp/yoao-grants && mkdir -p /tmp/yoao-grants",
            ],
            env=env,
        )
        try:
            for sql_file in sorted((REPO_ROOT / "infra" / "docker").glob("pg-*.sql")):
                _run(
                    [
                        docker_bin,
                        "cp",
                        str(sql_file),
                        f"{cid}:/tmp/yoao-grants/{sql_file.name}",
                    ],
                    env=env,
                )
            for sql_name, args in grant_invocations:
                _run(
                    [
                        docker_bin,
                        "compose",
                        "exec",
                        "-T",
                        "postgres",
                        "psql",
                        "-X",
                        "-U",
                        DEFAULT_MIGRATION_USER,
                        "-d",
                        DEFAULT_DB_NAME,
                        *args,
                        "-f",
                        f"/tmp/yoao-grants/{sql_name}",
                    ],
                    env=env,
                )
        finally:
            subprocess.run(
                [
                    docker_bin,
                    "compose",
                    "exec",
                    "-T",
                    "postgres",
                    "rm",
                    "-rf",
                    "/tmp/yoao-grants",
                ],
                cwd=REPO_ROOT,
                env=env,
                check=False,
            )

    host_addr = f"127.0.0.1:{pg_port}"
    worker_addr = host_addr if mode == "host" else "postgres:5432"

    dispatch_file = write_secret_file(
        secret_dir,
        "jobs_dispatch_database_url",
        f"postgresql://yoao_jobs_dispatch_relay_client:{passwords['yoao_jobs_dispatch_relay_client']}@{worker_addr}/{DEFAULT_DB_NAME}",
    )
    publication_file = write_secret_file(
        secret_dir,
        "jobs_publication_database_url",
        f"postgresql://yoao_jobs_publication_client:{passwords['yoao_jobs_publication_client']}@{worker_addr}/{DEFAULT_DB_NAME}",
    )
    video_file = write_secret_file(
        secret_dir,
        "assets_celery_video_database_url",
        f"postgresql://yoao_asset_media_worker_client:{passwords['yoao_asset_media_worker_client']}@{worker_addr}/{DEFAULT_DB_NAME}",
    )
    image_file = write_secret_file(
        secret_dir,
        "assets_celery_image_database_url",
        f"postgresql://yoao_asset_image_worker_client:{passwords['yoao_asset_image_worker_client']}@{worker_addr}/{DEFAULT_DB_NAME}",
    )
    host_pub_file = (
        publication_file
        if mode == "host"
        else write_secret_file(
            secret_dir,
            "jobs_publication_host_url",
            f"postgresql://yoao_jobs_publication_client:{passwords['yoao_jobs_publication_client']}@{host_addr}/{DEFAULT_DB_NAME}",
        )
    )

    updates = {
        "DATABASE_URL": f"postgresql+asyncpg://yoao_app:{passwords['yoao_app']}@{host_addr}/{DEFAULT_DB_NAME}",
        "MIGRATION_DATABASE_URL": f"postgresql+asyncpg://{DEFAULT_MIGRATION_USER}:{DEFAULT_MIGRATION_PASSWORD}@{host_addr}/{DEFAULT_DB_NAME}",
        "JOBS_DISPATCH_DATABASE_URL_FILE": str(dispatch_file),
        "JOBS_PUBLICATION_DATABASE_URL_FILE": str(publication_file),
        "ASSETS_CELERY_VIDEO_DATABASE_URL_FILE": str(video_file),
        "ASSETS_CELERY_IMAGE_DATABASE_URL_FILE": str(image_file),
    }
    if mode == "compose":
        updates["DATABASE_URL_DOCKER"] = (
            f"postgresql+asyncpg://yoao_app:{passwords['yoao_app']}@postgres:5432/{DEFAULT_DB_NAME}"
        )
        updates["MIGRATION_DATABASE_URL_DOCKER"] = (
            f"postgresql+asyncpg://{DEFAULT_MIGRATION_USER}:{DEFAULT_MIGRATION_PASSWORD}@postgres:5432/{DEFAULT_DB_NAME}"
        )
    return {**updates, "_host_publication_file": str(host_pub_file)}


def build_bootstrap_env_updates(
    *,
    mode: str,
    data_dir: Path,
    pg_port: int,
    redis_port: int,
    s3_port: int,
    api_port: int,
    env: Mapping[str, str],
    host_known_hosts: Path | None = None,
) -> dict[str, str]:
    updates = {
        "YOAO_DATA_DIR": str(data_dir),
        "REDIS_URL": f"redis://127.0.0.1:{redis_port}/0",
        "S3_ENDPOINT": f"127.0.0.1:{s3_port}",
        "PLUGIN_DEPLOYER_API_URL": f"http://127.0.0.1:{api_port}",
        "MIGRATION_DATABASE_URL": (
            f"postgresql+asyncpg://{DEFAULT_MIGRATION_USER}:{DEFAULT_MIGRATION_PASSWORD}"
            f"@127.0.0.1:{pg_port}/{DEFAULT_DB_NAME}"
        ),
    }
    known_hosts = (
        host_known_hosts
        if host_known_hosts is not None
        else Path.home() / ".ssh" / "known_hosts"
    )
    if mode == "compose" and known_hosts.is_file():
        updates["SSH_KNOWN_HOSTS_FILE"] = str(known_hosts)
    if mode == "host":
        updates["ML_BACKEND_STORAGE_HOST"] = f"127.0.0.1:{s3_port}"
        updates["S3_PROXY_TARGET"] = f"http://127.0.0.1:{s3_port}"
        if env.get("LD_LIBRARY_PATH"):
            updates["LD_LIBRARY_PATH"] = env["LD_LIBRARY_PATH"]
        if env.get("DYLD_FALLBACK_LIBRARY_PATH"):
            updates["DYLD_FALLBACK_LIBRARY_PATH"] = env["DYLD_FALLBACK_LIBRARY_PATH"]
    return updates


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="dev-bootstrap",
        description="Bootstrap a YOAO local development environment (Docker-free host mode by default).",
    )
    parser.add_argument(
        "--mode",
        choices=("host", "compose"),
        default="host",
        help="Runtime topology: 'host' (zero Docker, default) or 'compose' (Docker Compose infra/Celery).",
    )
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--python-version", default=None)
    parser.add_argument("--infra-bin-dir", type=Path, default=None)
    parser.add_argument("--data-dir", type=Path, default=None)
    parser.add_argument("--pg-port", type=int, default=5432)
    parser.add_argument("--redis-port", type=int, default=6379)
    parser.add_argument("--s3-port", type=int, default=9000)
    parser.add_argument("--s3-console-port", type=int, default=9001)
    parser.add_argument("--api-port", type=int, default=8000)
    parser.add_argument("--skip-infra-start", action="store_true")
    parser.add_argument("--skip-admin", action="store_true")
    parser.add_argument("--admin-email", default=None)
    parser.add_argument("--admin-password", default=None)
    parser.add_argument("--admin-name", default=None)
    parser.add_argument("--skip-js", action="store_true")
    parser.add_argument("--skip-python", action="store_true")
    parser.add_argument("--no-compact", action="store_true")
    parser.add_argument("--json", action="store_true", dest="as_json")
    return parser


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    if raw_argv and raw_argv[0] == "--":
        raw_argv = raw_argv[1:]
    args = build_parser().parse_args(raw_argv)
    env = build_tool_env(infra_bin_dir=args.infra_bin_dir)
    preflight = check_prerequisites(
        mode=args.mode,
        env=env,
        skip_js=args.skip_js,
        skip_python=args.skip_python,
        skip_infra=args.skip_infra_start,
    )
    if args.check_only or not preflight["ok"]:
        if args.as_json:
            print(json.dumps(preflight, ensure_ascii=False, indent=2))
        else:
            for item in preflight["checks"]:
                tag = "OK" if item["ok"] else ("MISS" if item["required"] else "WARN")
                print(f"[{tag}] {item['name']}: {item['detail']}")
        return 0 if preflight["ok"] else 1

    default_data_dir = (
        DEFAULT_HOST_DATA_DIR if args.mode == "host" else REPO_ROOT / "data"
    )
    data_dir = (args.data_dir or default_data_dir).expanduser().resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / "analytics").mkdir(parents=True, exist_ok=True)

    _run(["bash", str(REPO_ROOT / "scripts" / "ensure-api-vendor.sh")], env=env)

    python_ver, _ = detect_preferred_python(args.python_version, env)
    if not args.skip_python:
        uv_bin = _which("uv", env)
        assert uv_bin is not None
        _run(
            [
                uv_bin,
                "run",
                "--no-project",
                "--python",
                ">=3.11",
                "--",
                "python",
                str(REPO_ROOT / "scripts" / "ci" / "fetch-python-artifacts.py"),
            ],
            env=env,
        )
        api_venv = REPO_ROOT / "apps" / "api" / ".venv"
        sdk_venv = REPO_ROOT / "packages" / "python-sdk" / ".venv"
        _run(
            [
                uv_bin,
                "sync",
                "--project",
                str(REPO_ROOT / "apps" / "api"),
                "--python",
                python_ver,
                "--locked",
                "--extra",
                "test",
            ],
            env={**env, "UV_PROJECT_ENVIRONMENT": str(api_venv)},
        )
        _run(
            [
                uv_bin,
                "sync",
                "--project",
                str(REPO_ROOT / "packages" / "python-sdk"),
                "--python",
                python_ver,
                "--locked",
                "--extra",
                "test",
                "--extra",
                "plugins",
                "--extra",
                "protocol",
                "--group",
                "plugin-tests",
            ],
            env={**env, "UV_PROJECT_ENVIRONMENT": str(sdk_venv)},
        )

    if not args.skip_js:
        pnpm_bin = ensure_pnpm(env)
        _run([pnpm_bin, "install", "--frozen-lockfile"], env=env)
        _run([pnpm_bin, "codegen"], env=env)

    env_path = REPO_ROOT / ".env"
    if not env_path.is_file():
        shutil.copyfile(REPO_ROOT / ".env.example", env_path)
        os.chmod(env_path, 0o600)

    base_updates = build_bootstrap_env_updates(
        mode=args.mode,
        data_dir=data_dir,
        pg_port=args.pg_port,
        redis_port=args.redis_port,
        s3_port=args.s3_port,
        api_port=args.api_port,
        env=env,
    )
    update_env_file(env_path, base_updates)

    api_python = REPO_ROOT / "apps" / "api" / ".venv" / "bin" / "python"
    init_cmd = [
        str(api_python),
        str(REPO_ROOT / "scripts" / "ops" / "yoao-init.py"),
        "init",
        "--env-file",
        str(env_path),
        "--mode",
        "bare-metal" if args.mode == "host" else "compose",
        "--json",
    ]
    if args.mode == "host":
        init_cmd.append("--allow-no-docker")
    _run(init_cmd, env=env)

    s3_backend = "skipped"
    host_pub_file = ""
    default_admin: dict[str, str | None] = {"status": "skipped", "email": None}
    runtime_config_path = data_dir / "host" / "runtime.json"

    if not args.skip_infra_start:
        if args.mode == "host":
            ensure_native_postgres(data_dir=data_dir, pg_port=args.pg_port, env=env)
            ensure_native_redis(data_dir=data_dir, redis_port=args.redis_port, env=env)
            s3_backend = ensure_native_s3(
                data_dir=data_dir,
                s3_port=args.s3_port,
                s3_console_port=args.s3_console_port,
                env=env,
            )
            secret_dir = data_dir / "secrets"
        else:
            docker_bin = _which("docker", env)
            assert docker_bin is not None
            _run(
                [
                    docker_bin,
                    "compose",
                    "up",
                    "-d",
                    "--wait",
                    "postgres",
                    "redis",
                    "rustfs",
                    "mailpit",
                ],
                env=env,
            )
            s3_backend = "docker-rustfs"
            secret_dir = DEFAULT_SECRETS_DIR

        _run(
            [str(api_python), "-m", "alembic", "upgrade", "head"],
            cwd=REPO_ROOT / "apps" / "api",
            env=env,
        )
        role_updates = provision_postgres_roles(
            mode=args.mode,
            pg_port=args.pg_port,
            secret_dir=secret_dir,
            env=env,
        )
        host_pub_file = role_updates.pop("_host_publication_file")
        update_env_file(env_path, role_updates)

        if not args.skip_admin:
            effective_env = env.get("ENVIRONMENT") or read_env_value(
                env_path, "ENVIRONMENT"
            )
            default_admin = ensure_default_admin(
                api_python=api_python,
                database_url=role_updates["DATABASE_URL"],
                env=env,
                email=args.admin_email,
                password=args.admin_password,
                name=args.admin_name,
                environment=effective_env,
            )

        if args.mode == "host":
            cache_dir = Path(
                os.environ.get("YOAO_CACHE_DIR")
                or os.environ.get("XDG_CACHE_HOME", str(Path.home() / ".cache"))
            ).expanduser()
            if cache_dir.name != "yoao":
                cache_dir = cache_dir / "yoao"
            tmp_dir = Path(tempfile.gettempdir()) / f"yoao-dev-{os.getuid()}"
            cache_dir.mkdir(parents=True, exist_ok=True)
            tmp_dir.mkdir(parents=True, exist_ok=True)
            cfg_cmd = [
                str(api_python),
                str(REPO_ROOT / "scripts" / "ops" / "yoao-host.py"),
                "configure",
                "--config",
                str(runtime_config_path),
                "--program-dir",
                str(REPO_ROOT),
                "--data-dir",
                str(data_dir),
                "--cache-dir",
                str(cache_dir),
                "--tmp-dir",
                str(tmp_dir),
                "--env-file",
                str(env_path),
                "--python",
                str(api_python),
                "--bind-host",
                "127.0.0.1",
                "--port",
                f"api={args.api_port}",
                "--services",
                "",
                "--redis-url",
                f"redis://127.0.0.1:{args.redis_port}/0",
                "--s3-endpoint",
                f"127.0.0.1:{args.s3_port}",
            ]
            if not args.no_compact:
                cfg_cmd.append("--compact")
            _run(cfg_cmd, env=env)

    summary = {
        "ok": True,
        "mode": args.mode,
        "python": python_ver,
        "data_dir": str(data_dir),
        "env_file": str(env_path),
        "s3_backend": s3_backend,
        "runtime_config": str(runtime_config_path) if args.mode == "host" else None,
        "host_jobs_publication_file": host_pub_file or None,
        "default_admin": default_admin,
    }
    if args.as_json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
