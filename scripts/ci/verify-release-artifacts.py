#!/usr/bin/env python3
"""Modular release candidate artifact verification probes (SDK, web dist, backup/restore, permissions, HTTP smoke)."""

from __future__ import annotations

import argparse
import ast
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import termios
import threading
import time
import tomllib
from typing import Any
from urllib.error import HTTPError
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
ASSET_REF_RE = re.compile(r"""(?:src|href)=["'](/[^"']+)["']""")
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    tmp.replace(path)


def read_sdk_version_literals(version_file: Path | None = None) -> tuple[str, str]:
    target = version_file or (ROOT / "packages/python-sdk/src/yoao/_version.py")
    tree = ast.parse(target.read_text(encoding="utf-8"), filename=str(target))
    values: dict[str, str] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target_node = node.targets[0]
            if (
                isinstance(target_node, ast.Name)
                and isinstance(node.value, ast.Constant)
                and isinstance(node.value.value, str)
            ):
                values[target_node.id] = node.value.value
    return values["__version__"], values["__platform_target_version__"]


def read_app_and_web_versions() -> tuple[str, str]:
    web_pkg = json.loads((ROOT / "apps/web/package.json").read_text(encoding="utf-8"))
    api_toml = (ROOT / "apps/api/pyproject.toml").read_text(encoding="utf-8")
    match = re.search(r'^version\s*=\s*"([^"]+)"', api_toml, re.M)
    if not match:
        raise ValueError("Cannot locate [project].version in apps/api/pyproject.toml")
    return match.group(1), str(web_pkg["version"])


def verify_web_dist(dist_dir: Path, web_version: str) -> dict[str, Any]:
    problems: list[str] = []
    if not dist_dir.is_dir():
        return {
            "status": "failed",
            "details": {"problems": [f"dist directory not found: {dist_dir}"]},
        }
    index_path = dist_dir / "index.html"
    if not index_path.is_file():
        return {
            "status": "failed",
            "details": {"problems": ["dist/index.html is missing"]},
        }
    index_html = index_path.read_text(encoding="utf-8")
    refs = sorted(set(ASSET_REF_RE.findall(index_html)))
    missing_refs: list[str] = []
    for ref in refs:
        rel = ref.lstrip("/")
        if not rel or rel.startswith(("api/", "ws/", "minio/")):
            continue
        asset_file = (dist_dir / rel).resolve()
        if (
            not asset_file.is_relative_to(dist_dir.resolve())
            or not asset_file.is_file()
            or asset_file.stat().st_size == 0
        ):
            missing_refs.append(ref)
    if missing_refs:
        problems.append(f"index.html references missing/empty assets: {missing_refs}")

    files = sorted(p for p in dist_dir.rglob("*") if p.is_file() and not p.is_symlink())
    if not files:
        problems.append("dist directory contains zero files")
    manifest_hasher = hashlib.sha256()
    js_count = 0
    css_count = 0
    total_bytes = 0
    for item in files:
        rel_posix = item.relative_to(dist_dir).as_posix()
        digest = hashlib.sha256(item.read_bytes()).hexdigest()
        size = item.stat().st_size
        total_bytes += size
        if item.suffix == ".js":
            js_count += 1
        elif item.suffix == ".css":
            css_count += 1
        manifest_hasher.update(f"{digest}  {size}  {rel_posix}\n".encode("utf-8"))
    if js_count == 0:
        problems.append("dist contains zero JavaScript bundles")

    dist_manifest_sha256 = manifest_hasher.hexdigest()
    return {
        "status": "passed" if not problems else "failed",
        "details": {
            "web_version": web_version,
            "dist_manifest_sha256": f"sha256:{dist_manifest_sha256}",
            "asset_count": len(files),
            "js_bundles": js_count,
            "css_bundles": css_count,
            "total_bytes": total_bytes,
            "referenced_assets": refs,
            "problems": problems,
        },
    }


def verify_monorepo_plugin_sdk(repo_root: Path = ROOT) -> str:
    sdk_dir = repo_root / "packages/python-sdk"
    sdk_meta = tomllib.loads((sdk_dir / "pyproject.toml").read_text(encoding="utf-8"))
    if "plugin-tests" in sdk_meta.get("dependency-groups", {}):
        raise ValueError(
            "packages/python-sdk/pyproject.toml still declares legacy dependency-group plugin-tests"
        )
    sources = sdk_meta.get("tool", {}).get("uv", {}).get("sources", {})
    if "yoao-plugin-sdk" in sources:
        raise ValueError(
            "packages/python-sdk/pyproject.toml must not pin yoao-plugin-sdk in [tool.uv.sources]"
        )
    lock = tomllib.loads((sdk_dir / "uv.lock").read_text(encoding="utf-8"))
    if any(p.get("name") == "yoao-plugin-sdk" for p in lock.get("package", [])):
        raise ValueError(
            "packages/python-sdk/uv.lock must not retain a legacy yoao-plugin-sdk entry"
        )

    py_ver_path = (
        repo_root / "packages/plugin-sdk-python/src/yoao_plugin_sdk/_version.py"
    )
    py_tree = ast.parse(
        py_ver_path.read_text(encoding="utf-8"), filename=str(py_ver_path)
    )
    py_versions = [
        node.value.value
        for node in py_tree.body
        if isinstance(node, ast.Assign)
        and any(
            isinstance(target, ast.Name) and target.id == "__version__"
            for target in node.targets
        )
        and isinstance(node.value, ast.Constant)
        and isinstance(node.value.value, str)
    ]
    if len(py_versions) != 1:
        raise ValueError(f"Expected single literal __version__ in {py_ver_path}")
    py_version = py_versions[0]

    js_manifest = json.loads(
        (repo_root / "packages/plugin-sdk-js/package.json").read_text(encoding="utf-8")
    )
    js_version = js_manifest.get("version")
    if (
        js_manifest.get("name") != "@yoao/plugin-sdk"
        or not isinstance(js_version, str)
        or not re.fullmatch(r"\d+\.\d+\.\d+", py_version)
        or js_version != py_version
    ):
        raise ValueError(
            f"Expected matching stable monorepo plugin SDK versions, got python={py_version!r} js={js_version!r}"
        )

    return py_version


def parse_distribution_checksums(sums_path: Path) -> dict[str, dict[str, str]]:
    parsed: dict[str, dict[str, str]] = {}
    for line in sums_path.read_text(encoding="utf-8").splitlines():
        parts = line.strip().split()
        if len(parts) != 2:
            continue
        digest, filename = parts
        if filename.startswith("yoao_sdk-"):
            pkg = "yoao-sdk"
        elif filename.startswith("yoao_plugin_sdk-"):
            pkg = "yoao-plugin-sdk"
        elif filename.startswith("yoao-plugin-sdk-"):
            pkg = "@yoao/plugin-sdk"
        else:
            continue
        if filename.endswith(".whl"):
            kind = "wheel"
        elif filename.endswith(".tar.gz"):
            kind = "sdist"
        elif filename.endswith(".tgz"):
            kind = "tarball"
        else:
            continue
        entry = parsed.setdefault(pkg, {})
        if f"{kind}_name" in entry:
            raise ValueError(f"Duplicate {pkg} {kind} entry in {sums_path.name}")
        entry[f"{kind}_name"] = filename
        entry[f"{kind}_sha256"] = digest
    return parsed


def verify_sdk_distribution(reports_dir: Path) -> dict[str, Any]:
    plugin_sdk_version = verify_monorepo_plugin_sdk(ROOT)
    sdk_version, target_version = read_sdk_version_literals()
    proc = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts/ci/test-sdk-distributions.py"),
            str(reports_dir),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    problems: list[str] = []
    if proc.returncode != 0:
        problems.append(
            f"test-sdk-distributions.py exited with {proc.returncode}: {(proc.stderr or proc.stdout)[-800:]}"
        )
    sums_path = reports_dir / "distributions.sha256"
    wheel_name = ""
    wheel_sha = ""
    sdist_name = ""
    sdist_sha = ""
    plugin_wheel_name = ""
    plugin_wheel_sha = ""
    plugin_sdist_name = ""
    plugin_sdist_sha = ""
    if sums_path.is_file():
        try:
            checksums = parse_distribution_checksums(sums_path)
        except ValueError as exc:
            problems.append(str(exc))
            checksums = {}
        platform_entry = checksums.get("yoao-sdk", {})
        wheel_name = platform_entry.get("wheel_name", "")
        wheel_sha = platform_entry.get("wheel_sha256", "")
        sdist_name = platform_entry.get("sdist_name", "")
        sdist_sha = platform_entry.get("sdist_sha256", "")
        plugin_entry = checksums.get("yoao-plugin-sdk", {})
        plugin_wheel_name = plugin_entry.get("wheel_name", "")
        plugin_wheel_sha = plugin_entry.get("wheel_sha256", "")
        plugin_sdist_name = plugin_entry.get("sdist_name", "")
        plugin_sdist_sha = plugin_entry.get("sdist_sha256", "")
    else:
        problems.append("distributions.sha256 missing")

    suite_counts: dict[str, int] = {}
    for suite in ("sdk-repository", "sdk-installed"):
        xml_path = reports_dir / f"{suite}.xml"
        if not xml_path.is_file():
            problems.append(f"missing JUnit report: {suite}.xml")
            continue
        cases = list(ET.parse(xml_path).iter("testcase"))
        failed = sum(
            1
            for c in cases
            if c.find("failure") is not None
            or c.find("error") is not None
            or c.find("skipped") is not None
        )
        suite_counts[suite] = len(cases)
        if not cases or failed > 0:
            problems.append(
                f"{suite} invalid results: cases={len(cases)}, non_passing={failed}"
            )

    if not wheel_name or not wheel_sha:
        problems.append("wheel checksum missing")
    if not sdist_name or not sdist_sha:
        problems.append("sdist checksum missing")
    if not plugin_wheel_name or not plugin_wheel_sha:
        problems.append("plugin SDK wheel checksum missing")
    if not plugin_sdist_name or not plugin_sdist_sha:
        problems.append("plugin SDK sdist checksum missing")

    return {
        "status": "passed" if not problems else "failed",
        "details": {
            "sdk_version": sdk_version,
            "plugin_sdk_version": plugin_sdk_version,
            "platform_target_version": target_version,
            "wheel_name": wheel_name,
            "wheel_sha256": f"sha256:{wheel_sha}" if wheel_sha else "",
            "sdist_name": sdist_name,
            "sdist_sha256": f"sha256:{sdist_sha}" if sdist_sha else "",
            "plugin_wheel_name": plugin_wheel_name,
            "plugin_wheel_sha256": f"sha256:{plugin_wheel_sha}"
            if plugin_wheel_sha
            else "",
            "plugin_sdist_name": plugin_sdist_name,
            "plugin_sdist_sha256": f"sha256:{plugin_sdist_sha}"
            if plugin_sdist_sha
            else "",
            "suite_case_counts": suite_counts,
            "problems": problems,
        },
    }


def verify_backup_restore_bundle() -> dict[str, Any]:
    scripts_dir = str(ROOT / "scripts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import storage_backup_bundle as sbb
    from worktree_env import BUCKETS

    problems: list[str] = []

    class _MemoryS3:
        def __init__(self, initial: dict[tuple[str, str], dict[str, Any]]) -> None:
            self.objects = dict(initial)

        def get_bucket_versioning(self, *, Bucket: str) -> dict[str, Any]:
            return {}

        def list_object_versions(self, *, Bucket: str) -> dict[str, Any]:
            versions = [
                {"Key": key, "IsLatest": True}
                for (bucket, key) in sorted(self.objects)
                if bucket == Bucket
            ]
            return {"IsTruncated": False, "Versions": versions}

        def list_multipart_uploads(self, *, Bucket: str) -> dict[str, Any]:
            return {"IsTruncated": False, "Uploads": []}

        def list_objects_v2(self, *, Bucket: str) -> dict[str, Any]:
            contents = [
                {
                    "Key": key,
                    "Size": len(entry["body"]),
                    "ETag": entry["etag"],
                }
                for (bucket, key), entry in sorted(self.objects.items())
                if bucket == Bucket
            ]
            return {"IsTruncated": False, "Contents": contents}

        def head_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
            entry = self.objects[(Bucket, Key)]
            return {
                "ContentLength": len(entry["body"]),
                "ETag": entry["etag"],
                "ContentType": entry["content_type"],
                "Metadata": dict(entry["metadata"]),
            }

        def get_object(
            self, *, Bucket: str, Key: str, IfMatch: str | None = None
        ) -> dict[str, Any]:
            entry = self.objects[(Bucket, Key)]
            if IfMatch and IfMatch != entry["etag"]:
                raise RuntimeError("ETag mismatch")
            return {
                "Body": io.BytesIO(entry["body"]),
                "ContentLength": len(entry["body"]),
                "ETag": entry["etag"],
                "ContentType": entry["content_type"],
                "Metadata": dict(entry["metadata"]),
            }

        def put_object(
            self,
            *,
            Bucket: str,
            Key: str,
            ContentLength: int,
            IfNoneMatch: str | None = None,
            Body=None,
            ContentType: str = "application/octet-stream",
            Metadata: dict[str, str] | None = None,
            **kwargs,
        ) -> dict[str, Any]:
            if IfNoneMatch == "*" and (Bucket, Key) in self.objects:
                raise RuntimeError("Object already exists")
            data = Body.read() if Body is not None else b""
            assert len(data) == ContentLength
            self.objects[(Bucket, Key)] = {
                "body": data,
                "etag": f'"{hashlib.md5(data).hexdigest()}"',
                "content_type": ContentType,
                "metadata": dict(Metadata or {}),
            }
            return {}

    with tempfile.TemporaryDirectory(prefix="yoao-rc-restore-") as tmp:
        root = Path(tmp)
        bundle_dir = root / "bundle"
        dump_src = root / "source.dump"
        dump_payload = b"PGDMP-yoao-rc-restore-verification-payload\n"
        dump_src.write_bytes(dump_payload)

        source_roles = {role: f"yoao-rc-src-{slug}" for role, slug in BUCKETS.items()}
        target_roles = {role: f"yoao-rc-dst-{slug}" for role, slug in BUCKETS.items()}
        object_bytes = b"yoao-rc-managed-original-object-v1"
        source_bucket = source_roles["S3_DATASETS_BUCKET"]
        target_bucket = target_roles["S3_DATASETS_BUCKET"]
        source_s3 = _MemoryS3(
            {
                (source_bucket, "rc/sample-001.bin"): {
                    "body": object_bytes,
                    "etag": f'"{hashlib.md5(object_bytes).hexdigest()}"',
                    "content_type": "application/octet-stream",
                    "metadata": {"rc": "verified"},
                }
            }
        )
        target_s3 = _MemoryS3({})

        manifest = sbb.create_generation(
            bundle_dir,
            s3=source_s3,
            bucket_roles=source_roles,
            dump_path=dump_src,
            facts={"rc_verify": True},
        )
        verified = sbb.verify_generation(bundle_dir)
        if verified["totals"]["objects"] != 1:
            problems.append("verified generation object count mismatch")

        restore_summary = sbb.restore_objects(
            bundle_dir,
            s3=target_s3,
            bucket_roles=target_roles,
        )
        if restore_summary["objects"] != 1:
            problems.append("restored object count mismatch")
        restored_entry = target_s3.objects.get((target_bucket, "rc/sample-001.bin"))
        if not restored_entry or restored_entry["body"] != object_bytes:
            problems.append("restored object payload mismatch")

        tamper_rejected = False
        obj_file = bundle_dir / manifest["objects"][0]["file"]
        original_mode = obj_file.stat().st_mode
        os.chmod(obj_file, 0o600)
        obj_file.write_bytes(b"corrupted-payload")
        os.chmod(obj_file, original_mode)
        try:
            sbb.verify_generation(bundle_dir)
        except sbb.BackupError:
            tamper_rejected = True
        if not tamper_rejected:
            problems.append("tampered backup bundle was not rejected")

    return {
        "status": "passed" if not problems else "failed",
        "details": {
            "bucket_role_count": len(BUCKETS),
            "verified_objects": 1,
            "dump_sha256": hashlib.sha256(dump_payload).hexdigest(),
            "tamper_rejected": tamper_rejected,
            "problems": problems,
        },
    }


def verify_http_smoke(
    *, api_url: str, web_url: str, expected_version: str
) -> dict[str, Any]:
    problems: list[str] = []
    observed_version = ""
    index_status = 0
    protected_status = 0
    checked_assets: list[str] = []

    health_url = urljoin(api_url.rstrip("/") + "/", "health")
    health_status = 0
    health: Any = None
    try:
        with urlopen(Request(health_url, method="GET"), timeout=15) as resp:
            health_status = resp.status
            health = json.loads(resp.read().decode("utf-8"))
    except HTTPError as exc:
        health_status = exc.code
        if exc.code == 503:
            try:
                health = json.loads(exc.read().decode("utf-8"))
            except Exception as parse_exc:
                problems.append(
                    f"/health returned HTTP 503 with non-JSON body: {parse_exc}"
                )
        else:
            problems.append(f"/health returned HTTP {exc.code}")
    except Exception as exc:
        problems.append(f"/health check failed: {exc}")

    if isinstance(health, dict):
        observed_version = str(health.get("version", ""))
        if expected_version and observed_version != expected_version:
            problems.append(
                f"/health version={observed_version!r} != expected {expected_version!r}"
            )
        if health_status == 503:
            checks = health.get("checks")
            if not isinstance(checks, dict):
                problems.append("/health returned HTTP 503 without checks payload")
            else:
                unhealthy_core = [
                    name
                    for name in ("db", "redis", "minio")
                    if (checks.get(name) or {}).get("status") != "ok"
                ]
                if unhealthy_core:
                    problems.append(
                        f"/health returned HTTP 503 with unhealthy core checks: {unhealthy_core}"
                    )
        elif health_status != 200:
            problems.append(f"/health returned HTTP {health_status}")

    protected_url = urljoin(api_url.rstrip("/") + "/", "api/v1/projects")
    try:
        with urlopen(Request(protected_url, method="GET"), timeout=15) as resp:
            protected_status = resp.status
            problems.append(
                f"unauthenticated /api/v1/projects unexpectedly returned HTTP {resp.status}"
            )
    except HTTPError as exc:
        protected_status = exc.code
        if exc.code not in {401, 403}:
            problems.append(
                f"unauthenticated /api/v1/projects expected 401/403, got HTTP {exc.code}"
            )
    except Exception as exc:
        problems.append(f"unauthenticated /api/v1/projects failed: {exc}")

    root_web = web_url.rstrip("/") + "/"
    try:
        with urlopen(Request(root_web, method="GET"), timeout=15) as resp:
            index_status = resp.status
            html = resp.read().decode("utf-8", errors="replace")
            if resp.status != 200 or "<html" not in html.lower():
                problems.append(f"web root returned HTTP {resp.status} or invalid HTML")
            else:
                refs = [
                    r
                    for r in sorted(set(ASSET_REF_RE.findall(html)))
                    if r.startswith("/assets/")
                ]
                for ref in refs[:5]:
                    asset_url = urljoin(root_web, ref.lstrip("/"))
                    with urlopen(Request(asset_url, method="GET"), timeout=15) as aresp:
                        body = aresp.read()
                        if aresp.status != 200 or not body:
                            problems.append(
                                f"web asset {ref} returned HTTP {aresp.status}"
                            )
                        else:
                            checked_assets.append(ref)
    except Exception as exc:
        problems.append(f"web root check failed: {exc}")

    return {
        "status": "passed" if not problems else "failed",
        "details": {
            "api_health_version": observed_version,
            "expected_version": expected_version,
            "unauthenticated_projects_status": protected_status,
            "web_index_status": index_status,
            "checked_web_assets": checked_assets,
            "problems": problems,
        },
    }


def validate_disposable_pg_target(database_url: str) -> tuple[str, str]:
    cleaned = database_url.strip()
    match = re.match(
        r"^postgresql(?:\+[a-z0-9_]+)?://[^@]+@([^:/?]+)(?::\d+)?/([^?]+)$", cleaned
    )
    if not match:
        raise ValueError(
            "Database URL must be a plain local PostgreSQL URL without query params"
        )
    host, dbname = match.group(1), match.group(2)
    if host not in LOCAL_HOSTS:
        raise ValueError(f"Refusing non-local PostgreSQL host: {host!r}")
    if not (
        dbname.endswith("_test")
        or dbname.endswith("_rc")
        or dbname.endswith("_rc_verify")
    ):
        raise ValueError(
            f"Refusing non-disposable database {dbname!r}; must end with _test, _rc, or _rc_verify"
        )
    return host, dbname


def verify_permission_sql(
    *,
    database_url: str,
    runtime_role: str = "yoao_rc_app",
    runtime_password: str = "yoao_rc_app_pass",
) -> dict[str, Any]:
    host, dbname = validate_disposable_pg_target(database_url)
    psql_url = re.sub(r"^postgresql\+[a-z0-9_]+://", "postgresql://", database_url)
    migration_role = urlsplit(psql_url).username or "user"
    scripts_dir = str(ROOT / "scripts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    from grant_sql import read_psql_grant_script

    problems: list[str] = []

    def _psql(
        url: str, *args: str, stdin_sql: str | None = None
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["psql", url, "-v", "ON_ERROR_STOP=1", *args],
            input=stdin_sql,
            capture_output=True,
            text=True,
            check=False,
        )

    role_sql = (
        f"DO $$ BEGIN "
        f"IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{runtime_role}') THEN "
        f"CREATE ROLE {runtime_role} LOGIN PASSWORD '{runtime_password}' NOSUPERUSER NOCREATEDB NOCREATEROLE; "
        f"END IF; END $$;"
    )
    res_role = _psql(psql_url, "-c", role_sql)
    if res_role.returncode != 0:
        problems.append(f"failed creating restricted role: {res_role.stderr.strip()}")

    guc_preamble = (
        f"SET yoao.application_role = '{runtime_role}';\n"
        f"SET yoao.expected_database = '{dbname}';\n"
        f"SET yoao.migration_role = '{migration_role}';\n"
    )
    steps: list[tuple[str, list[str], str]] = [
        (
            "infra/docker/pg-ordinary-runtime-revoke.sql",
            [],
            guc_preamble
            + (ROOT / "infra/docker/pg-ordinary-runtime-revoke.sql").read_text(
                encoding="utf-8"
            ),
        ),
        (
            "infra/docker/pg-ordinary-runtime-grants.sql",
            [
                "-v",
                f"application_role={runtime_role}",
                "-v",
                f"platform_runtime={runtime_role}",
            ],
            read_psql_grant_script(
                ROOT / "infra/docker/pg-ordinary-runtime-grants.sql"
            ),
        ),
        (
            "infra/docker/pg-ordinary-runtime-verify.sql",
            [],
            guc_preamble
            + (ROOT / "infra/docker/pg-ordinary-runtime-verify.sql").read_text(
                encoding="utf-8"
            ),
        ),
    ]
    for label, extra_args, sql_text in steps:
        res = _psql(psql_url, *extra_args, stdin_sql=sql_text)
        if res.returncode != 0:
            problems.append(f"{label} failed: {res.stderr.strip()[-400:]}")

    restricted_url = re.sub(
        r"^(postgresql://)[^@]+@",
        rf"\1{runtime_role}:{runtime_password}@",
        psql_url,
    )
    probe_table = _psql(
        restricted_url, "-c", "SELECT version_num FROM public.alembic_version;"
    )
    probe_fn = _psql(
        restricted_url,
        "-c",
        "SELECT public.retire_fixture_native_export_output('00000000-0000-0000-0000-000000000000'::uuid);",
    )
    private_table_denied = probe_table.returncode != 0
    private_fn_denied = probe_fn.returncode != 0
    if not private_table_denied:
        problems.append(
            "restricted runtime role was unexpectedly allowed SELECT on public.alembic_version"
        )
    if not private_fn_denied:
        problems.append(
            "restricted runtime role was unexpectedly allowed EXECUTE on private function retire_fixture_native_export_output"
        )

    return {
        "status": "passed" if not problems else "failed",
        "details": {
            "host": host,
            "database": dbname,
            "runtime_role": runtime_role,
            "private_table_denied": private_table_denied,
            "private_function_denied": private_fn_denied,
            "problems": problems,
        },
    }


def _strip_ansi(text: str) -> str:
    return re.sub(
        r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-B0-2]", "", text
    )


def _run_tui_pty_smoke(
    binary: Path, timeout_seconds: float = 15.0
) -> tuple[bool, list[str]]:
    problems: list[str] = []
    project_name = "Smoke TUI Project"
    actor = {
        "id": "11111111-1111-4111-8111-111111111111",
        "email": "tui-smoke@example.com",
        "name": "TUI Smoke",
        "role": "super_admin",
        "edition": "team",
    }
    projects_payload = {
        "items": [
            {
                "id": "22222222-2222-4222-8222-222222222222",
                "display_id": "P-1",
                "name": project_name,
                "type_key": "image_detection",
                "type_label": "目标检测",
                "data_type": "image",
                "status": "in_progress",
                "total_tasks": 1,
                "completed_tasks": 0,
                "review_tasks": 0,
                "in_progress_tasks": 1,
                "ai_completed_tasks": 0,
                "created_at": "2026-12-30T00:00:00Z",
                "updated_at": "2026-12-30T00:00:00Z",
            }
        ],
        "total": 1,
        "has_more": False,
        "next_cursor": None,
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _reply(self, code: int, payload: Any) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            path = urlsplit(self.path).path
            if path == "/api/v1/auth/me":
                self._reply(200, actor)
                return
            if path == "/api/v1/projects/query":
                self._reply(200, projects_payload)
                return
            self._reply(404, {"detail": "not found"})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            if length > 0:
                self.rfile.read(length)
            path = urlsplit(self.path).path
            if path == "/api/v1/projects/query":
                self._reply(200, projects_payload)
                return
            self._reply(404, {"detail": "not found"})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_port}"
    try:
        env = {
            "PATH": "/usr/bin:/bin",
            "HOME": str(binary.parent),
            "TERM": "xterm-256color",
            "YOAO_BASE_URL": base_url,
            "YOAO_API_KEY": "ak_smoke_test_key",
        }
        pid, fd = pty.fork()
        if pid == 0:
            os.execve(str(binary), [str(binary)], env)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 120, 0, 0))
        buf = bytearray()
        sent_quit = False
        exit_code: int | None = None
        deadline = time.monotonic() + timeout_seconds
        try:
            while time.monotonic() < deadline:
                ready, _, _ = select.select([fd], [], [], 0.1)
                if ready:
                    try:
                        chunk = os.read(fd, 65536)
                        if not chunk:
                            break
                        buf.extend(chunk)
                    except OSError:
                        break
                if not sent_quit and project_name in _strip_ansi(
                    buf.decode("utf-8", "replace")
                ):
                    time.sleep(0.25)
                    os.write(fd, b"q")
                    sent_quit = True
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    exit_code = os.waitstatus_to_exitcode(status)
                    break
            if exit_code is None:
                try:
                    os.kill(pid, 9)
                except OSError:
                    pass
                _, status = os.waitpid(pid, 0)
                exit_code = os.waitstatus_to_exitcode(status)
        finally:
            os.close(fd)
        rendered = _strip_ansi(buf.decode("utf-8", "replace"))
        if project_name not in rendered:
            problems.append("TUI PTY smoke did not render loopback project list")
        if not sent_quit:
            problems.append("TUI PTY smoke timed out before clean quit")
        elif exit_code != 0:
            problems.append(f"TUI PTY smoke exited with code {exit_code}")
        return not problems, problems
    finally:
        server.shutdown()
        server.server_close()


def verify_tui_archive(
    archive_path: Path,
    *,
    version: str,
    platform: str = "linux-x86_64",
    signature_path: Path | None = None,
    public_key_path: Path | None = None,
    check_ldd: bool = True,
    check_pty: bool = True,
) -> dict[str, Any]:
    problems: list[str] = []
    archive_path = archive_path.resolve()
    archive_name = archive_path.name
    archive_sha256 = ""
    bundle_sha256 = ""
    ldd_libraries: list[str] = []
    pty_smoke_ok = False
    signature_verified = False

    if not archive_path.is_file():
        return {
            "status": "failed",
            "details": {
                "archive_name": archive_name,
                "version": version,
                "platform": platform,
                "problems": [f"TUI archive not found: {archive_path}"],
            },
        }

    archive_sha256 = hashlib.sha256(archive_path.read_bytes()).hexdigest()
    sha_file = archive_path.with_name(f"{archive_name}.sha256")
    if not sha_file.is_file():
        problems.append(f"missing checksum sidecar: {sha_file.name}")
    else:
        raw_sha = sha_file.read_text(encoding="utf-8").strip()
        expected_line = f"{archive_sha256}  {archive_name}"
        if raw_sha != expected_line:
            problems.append(
                f"checksum sidecar mismatch: expected '{expected_line}', got '{raw_sha}'"
            )

    if signature_path is not None:
        if not signature_path.is_file():
            problems.append(f"signature file not found: {signature_path}")
        elif public_key_path is None or not public_key_path.is_file():
            problems.append("public key file is required to verify GPG signature")
        else:
            gpg_home = Path(tempfile.mkdtemp(prefix="yoao-tui-gpg-verify-"))
            try:
                gpg_home.chmod(0o700)
                gpg_env = {**os.environ, "GNUPGHOME": str(gpg_home)}
                imp = subprocess.run(
                    ["gpg", "--batch", "--import", str(public_key_path)],
                    env=gpg_env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                if imp.returncode != 0:
                    problems.append(f"gpg import failed: {imp.stderr.strip()[-300:]}")
                else:
                    ver = subprocess.run(
                        [
                            "gpg",
                            "--batch",
                            "--verify",
                            str(signature_path),
                            str(archive_path),
                        ],
                        env=gpg_env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    if ver.returncode != 0:
                        problems.append(
                            f"gpg verify failed: {ver.stderr.strip()[-300:]}"
                        )
                    else:
                        signature_verified = True
            finally:
                shutil.rmtree(gpg_home, ignore_errors=True)

    with tempfile.TemporaryDirectory(prefix="yoao-tui-verify-") as tmp:
        root = Path(tmp)
        try:
            with tarfile.open(archive_path, "r:gz") as tf:
                names = {m.name.lstrip("./") for m in tf.getmembers()}
                required = (
                    "yoao-tui/yoao-tui",
                    "yoao-tui/nsh/bundle.nshc",
                    "yoao-tui/LICENSE",
                    "yoao-tui/LICENSE-NSH",
                )
                for req in required:
                    if req not in names:
                        problems.append(f"archive missing required entry: {req}")
                extract_kwargs: dict[str, Any] = {}
                if hasattr(tarfile, "data_filter"):
                    extract_kwargs["filter"] = "data"
                tf.extractall(root, **extract_kwargs)
        except (OSError, tarfile.TarError) as exc:
            problems.append(f"failed to extract TUI archive: {exc}")
            return {
                "status": "failed",
                "details": {
                    "archive_name": archive_name,
                    "archive_sha256": f"sha256:{archive_sha256}",
                    "bundle_sha256": "",
                    "version": version,
                    "platform": platform,
                    "ldd_libraries": [],
                    "pty_smoke_ok": False,
                    "signature_verified": signature_verified,
                    "problems": problems,
                },
            }

        binary = root / "yoao-tui/yoao-tui"
        bundle = root / "yoao-tui/nsh/bundle.nshc"
        if binary.is_file() and not os.access(binary, os.X_OK):
            problems.append("yoao-tui/yoao-tui is not executable")
        if bundle.is_file():
            bundle_sha256 = hashlib.sha256(bundle.read_bytes()).hexdigest()

        if check_ldd and binary.is_file():
            ldd_res = subprocess.run(
                ["ldd", str(binary)],
                capture_output=True,
                text=True,
                check=False,
            )
            combined = f"{ldd_res.stdout}\n{ldd_res.stderr}"
            if ldd_res.returncode != 0:
                problems.append(
                    f"ldd failed ({ldd_res.returncode}): {combined.strip()[-300:]}"
                )
            if "not found" in combined.lower():
                problems.append(
                    f"ldd reported missing shared libraries: {combined.strip()[-300:]}"
                )
            if (
                "weak version" in combined.lower()
                or "version `glibc_" in combined.lower()
            ):
                problems.append(
                    f"ldd reported glibc compatibility warning: {combined.strip()[-300:]}"
                )
            ldd_libraries = [
                line.strip().split()[0]
                for line in ldd_res.stdout.splitlines()
                if line.strip() and "=>" in line
            ]

        if check_pty and binary.is_file() and not problems:
            ok, pty_problems = _run_tui_pty_smoke(binary)
            pty_smoke_ok = ok
            problems.extend(pty_problems)

    return {
        "status": "passed" if not problems else "failed",
        "details": {
            "archive_name": archive_name,
            "archive_sha256": f"sha256:{archive_sha256}",
            "bundle_sha256": f"sha256:{bundle_sha256}" if bundle_sha256 else "",
            "version": version,
            "platform": platform,
            "ldd_libraries": ldd_libraries,
            "pty_smoke_ok": pty_smoke_ok,
            "signature_verified": signature_verified,
            "problems": problems,
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_sdk = sub.add_parser("sdk")
    p_sdk.add_argument("--reports-dir", required=True, type=Path)
    p_sdk.add_argument("--out", required=True, type=Path)

    p_web = sub.add_parser("web-dist")
    p_web.add_argument("--dist-dir", required=True, type=Path)
    p_web.add_argument("--out", required=True, type=Path)

    p_tui = sub.add_parser("tui")
    p_tui.add_argument("--archive", required=True, type=Path)
    p_tui.add_argument("--version", required=True)
    p_tui.add_argument("--platform", default="linux-x86_64")
    p_tui.add_argument("--signature", type=Path, default=None)
    p_tui.add_argument("--public-key", type=Path, default=None)
    p_tui.add_argument("--skip-ldd", action="store_true")
    p_tui.add_argument("--skip-pty", action="store_true")
    p_tui.add_argument("--out", required=True, type=Path)

    p_restore = sub.add_parser("backup-restore")
    p_restore.add_argument("--out", required=True, type=Path)

    p_perm = sub.add_parser("permission-sql")
    p_perm.add_argument("--database-url", required=True)
    p_perm.add_argument("--runtime-role", default="yoao_rc_app")
    p_perm.add_argument("--out", required=True, type=Path)

    p_smoke = sub.add_parser("http-smoke")
    p_smoke.add_argument("--api-url", required=True)
    p_smoke.add_argument("--web-url", required=True)
    p_smoke.add_argument("--expected-version", default="")
    p_smoke.add_argument("--out", required=True, type=Path)

    args = parser.parse_args(argv)
    if args.command == "sdk":
        result = verify_sdk_distribution(args.reports_dir)
    elif args.command == "web-dist":
        _, web_ver = read_app_and_web_versions()
        result = verify_web_dist(args.dist_dir, web_ver)
    elif args.command == "tui":
        result = verify_tui_archive(
            args.archive,
            version=args.version,
            platform=args.platform,
            signature_path=args.signature,
            public_key_path=args.public_key,
            check_ldd=not args.skip_ldd,
            check_pty=not args.skip_pty,
        )
    elif args.command == "backup-restore":
        result = verify_backup_restore_bundle()
    elif args.command == "permission-sql":
        result = verify_permission_sql(
            database_url=args.database_url, runtime_role=args.runtime_role
        )
    elif args.command == "http-smoke":
        expected = args.expected_version or read_app_and_web_versions()[0]
        result = verify_http_smoke(
            api_url=args.api_url, web_url=args.web_url, expected_version=expected
        )
    else:
        return 2

    _atomic_write_json(args.out, result)
    sys.stdout.write(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    return 0 if result["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
