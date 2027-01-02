"""Tests for release candidate artifact verification, receipt schema, and gate isolation."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]


def _load_module(name: str, rel_path: str):
    path = ROOT / rel_path
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


gate = _load_module("release_gate", "scripts/ci/release-gate.py")
verify = _load_module(
    "verify_release_artifacts", "scripts/ci/verify-release-artifacts.py"
)


@pytest.mark.parametrize(
    ("py_version", "js_version", "extra_pyproject", "extra_lock", "valid"),
    [
        ("0.5.0", "0.5.0", "", "", True),
        ("0.5.0rc1", "0.5.0-rc.1", "", "", False),
        ("0.5.0", "0.5.1", "", "", False),
        (
            "0.5.0",
            "0.5.0",
            '[dependency-groups]\nplugin-tests = ["yoao-plugin-sdk[inference-runtime]==0.4.0"]\n',
            "",
            False,
        ),
        (
            "0.5.0",
            "0.5.0",
            '[tool.uv.sources]\nyoao-plugin-sdk = { path = "../plugin-sdk-python" }\n',
            "",
            False,
        ),
        (
            "0.5.0",
            "0.5.0",
            "",
            '[[package]]\nname = "yoao-plugin-sdk"\nversion = "0.4.0"\n',
            False,
        ),
    ],
)
def test_release_requires_clean_monorepo_plugin_sdk(
    tmp_path, py_version, js_version, extra_pyproject, extra_lock, valid
):
    sdk_dir = tmp_path / "packages/python-sdk"
    py_dir = tmp_path / "packages/plugin-sdk-python/src/yoao_plugin_sdk"
    js_dir = tmp_path / "packages/plugin-sdk-js"
    for directory in (sdk_dir, py_dir, js_dir):
        directory.mkdir(parents=True)
    (sdk_dir / "pyproject.toml").write_text(
        f'[project]\nname = "yoao-sdk"\n{extra_pyproject}', encoding="utf-8"
    )
    (sdk_dir / "uv.lock").write_text(
        f'[[package]]\nname = "yoao-sdk"\nversion = "0.24.0"\n{extra_lock}',
        encoding="utf-8",
    )
    (py_dir / "_version.py").write_text(
        f'__version__ = "{py_version}"\n', encoding="utf-8"
    )
    (js_dir / "package.json").write_text(
        json.dumps({"name": "@yoao/plugin-sdk", "version": js_version}),
        encoding="utf-8",
    )
    if valid:
        assert verify.verify_monorepo_plugin_sdk(tmp_path) == py_version
    else:
        with pytest.raises(ValueError):
            verify.verify_monorepo_plugin_sdk(tmp_path)


def test_distribution_checksums_are_keyed_by_package_name(tmp_path):
    sums = tmp_path / "distributions.sha256"
    sdk_sdist = "1" * 64
    sdk_whl = "2" * 64
    plugin_sdist = "3" * 64
    plugin_whl = "4" * 64
    sums.write_text(
        "\n".join(
            [
                f"{sdk_sdist}  yoao_sdk-0.24.0.tar.gz",
                f"{sdk_whl}  yoao_sdk-0.24.0-py3-none-any.whl",
                f"{plugin_sdist}  yoao_plugin_sdk-0.5.0.tar.gz",
                f"{plugin_whl}  yoao_plugin_sdk-0.5.0-py3-none-any.whl",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    parsed = verify.parse_distribution_checksums(sums)
    assert parsed["yoao-sdk"] == {
        "sdist_name": "yoao_sdk-0.24.0.tar.gz",
        "sdist_sha256": sdk_sdist,
        "wheel_name": "yoao_sdk-0.24.0-py3-none-any.whl",
        "wheel_sha256": sdk_whl,
    }
    assert parsed["yoao-plugin-sdk"] == {
        "sdist_name": "yoao_plugin_sdk-0.5.0.tar.gz",
        "sdist_sha256": plugin_sdist,
        "wheel_name": "yoao_plugin_sdk-0.5.0-py3-none-any.whl",
        "wheel_sha256": plugin_whl,
    }


def _valid_artifacts() -> dict:
    return {
        "api_image": {
            "ref": "ghcr.io/yoao-labs/yoao-api:0.26.2-rc.1",
            "digest_sha256": "sha256:" + "1" * 64,
            "app_version": "0.26.2",
        },
        "web_artifact": {
            "image_ref": "ghcr.io/yoao-labs/yoao-web:0.26.2-rc.1",
            "image_digest_sha256": "sha256:" + "2" * 64,
            "dist_manifest_sha256": "sha256:" + "3" * 64,
            "asset_count": 12,
            "web_version": "0.26.2",
        },
        "python_sdk": {
            "wheel_name": "yoao_sdk-0.20.0-py3-none-any.whl",
            "wheel_sha256": "sha256:" + "4" * 64,
            "sdist_name": "yoao_sdk-0.20.0.tar.gz",
            "sdist_sha256": "sha256:" + "5" * 64,
            "sdk_version": "0.20.0",
            "platform_target_version": "0.26.1",
        },
        "tui_artifact": {
            "archive_name": "yoao-tui-0.26.2-rc.1-linux-x86_64.tar.gz",
            "archive_sha256": "sha256:" + "6" * 64,
            "bundle_sha256": "sha256:" + "7" * 64,
            "platform": "linux-x86_64",
            "version": "0.26.2-rc.1",
        },
    }


def _all_checks_passed() -> dict:
    return {
        name: {"status": "passed", "details": {"ok": True}}
        for name in gate.REQUIRED_CHECKS
    }


def test_rc_verdict_approves_complete_verified_candidate_and_validates_receipt(
    tmp_path: Path,
):
    weekly = gate.evaluate_weekly_gate(
        [],
        [
            {
                "id": 10,
                "status": "completed",
                "conclusion": "success",
                "head_sha": "a" * 40,
            }
        ],
    )
    assert weekly["status"] == "passed"

    receipt = gate.evaluate_rc_verdict(
        rc_version="0.26.2-rc.1",
        git_sha="a" * 40,
        run_id="5001",
        run_attempt="1",
        artifacts=_valid_artifacts(),
        weekly_gate=weekly,
        checks=_all_checks_passed(),
    )
    assert receipt["conclusion"] == "approved"
    assert receipt["problems"] == []
    assert receipt["gate_isolation"] == {
        "blocks_release": True,
        "blocks_pr_or_dev_merge": False,
    }
    assert gate.validate_receipt(receipt) == []

    receipt_file = tmp_path / "rc-verification-receipt.json"
    receipt_file.write_text(json.dumps(receipt), encoding="utf-8")
    assert gate.main(["validate-receipt", str(receipt_file)]) == 0


@pytest.mark.parametrize(
    ("artifacts", "accepted"),
    [
        ({"1": {"run_attempt": "1", "conclusion": "blocked"}, "0.26.2-rc.1": {}}, True),
        ({"1": {"run_attempt": "1"}, "2": {}}, True),
        ({"1": {"run_attempt": "1"}, "2": {"conclusion": "blocked"}}, False),
        ({"2": {"run_id": "5000"}}, False),
        ({"1": {"run_attempt": "1"}}, False),
        ({"0.26.2-rc.1": {}, "2": {}}, False),
    ],
    ids=["tag-rerun", "rerun", "blocked", "wrong-run", "stale", "ambiguous"],
)
def test_publish_selects_verified_attempt(tmp_path: Path, artifacts, accepted):
    workflow = yaml.safe_load(
        (ROOT / ".github/workflows/release-publish.yml").read_text(encoding="utf-8")
    )
    steps = workflow["jobs"]["verify"]["steps"]
    validate = next(step["run"] for step in steps if step.get("id") == "receipt")
    receipt = gate.evaluate_rc_verdict(
        rc_version="0.26.2-rc.1",
        git_sha="a" * 40,
        run_id="5001",
        run_attempt="2",
        artifacts=_valid_artifacts(),
        weekly_gate=gate.evaluate_weekly_gate([], []),
        checks=_all_checks_passed(),
    )
    filename = "rc-verification-receipt.json"
    output = tmp_path / filename

    for suffix, changes in artifacts.items():
        directory = tmp_path / "rc-receipt" / f"rc-verification-receipt-{suffix}"
        directory.mkdir(parents=True)
        (directory / filename).write_text(json.dumps(receipt | changes))

    result = subprocess.run(
        ["bash", "-e", "-c", validate],
        cwd=ROOT,
        env={
            **os.environ,
            "RUNNER_TEMP": str(tmp_path),
            "RUN_ID": "5001",
            "RUN_ATTEMPT": "2",
            "TAG_SHA": "a" * 40,
            "RELEASE_VERSION": "0.26.2",
        },
        capture_output=True,
        text=True,
    )
    assert result.returncode == (0 if accepted else 1), result.stdout + result.stderr
    if accepted:
        assert json.loads(output.read_text()) == receipt
    else:
        assert not output.exists()


def test_open_weekly_nightly_issue_blocks_release_only():
    weekly = gate.evaluate_weekly_gate(
        [
            {
                "number": 412,
                "title": "[CI] Weekly full regression on dev",
                "state": "open",
                "html_url": "https://github.com/YOAO-Labs/YOAO/issues/412",
            }
        ],
        [
            {
                "id": 11,
                "status": "completed",
                "conclusion": "failure",
                "head_sha": "b" * 40,
            }
        ],
    )
    assert weekly["status"] == "blocked"
    assert weekly["gate_isolation"]["blocks_release"] is True
    assert weekly["gate_isolation"]["blocks_pr_or_dev_merge"] is False

    receipt = gate.evaluate_rc_verdict(
        rc_version="0.26.2-rc.1",
        git_sha="a" * 40,
        run_id="5002",
        run_attempt="1",
        artifacts=_valid_artifacts(),
        weekly_gate=weekly,
        checks=_all_checks_passed(),
    )
    assert receipt["conclusion"] == "blocked"
    assert any("#412" in p for p in receipt["problems"])
    assert gate.validate_receipt(receipt)


def test_newer_successful_manual_full_run_supersedes_older_failed_schedule():
    weekly = gate.evaluate_weekly_gate(
        [],
        [
            {
                "id": 100,
                "event": "schedule",
                "status": "completed",
                "conclusion": "failure",
                "head_sha": "b" * 40,
                "created_at": "2026-12-20T23:37:36Z",
            },
            {
                "id": 105,
                "event": "workflow_dispatch",
                "status": "completed",
                "conclusion": "success",
                "head_sha": "c" * 40,
                "created_at": "2026-12-23T10:00:00Z",
            },
        ],
    )
    assert weekly["status"] == "passed"
    assert weekly["latest_scheduled_run"]["id"] == 105
    assert weekly["latest_scheduled_run"]["event"] == "workflow_dispatch"


def test_any_failed_check_or_missing_digest_blocks_rc_candidate():
    weekly = gate.evaluate_weekly_gate([], [])
    for check_name in gate.REQUIRED_CHECKS:
        checks = _all_checks_passed()
        checks[check_name] = {"status": "failed", "details": {"reason": "injected"}}
        receipt = gate.evaluate_rc_verdict(
            rc_version="0.26.2-rc.1",
            git_sha="a" * 40,
            run_id="5003",
            run_attempt="1",
            artifacts=_valid_artifacts(),
            weekly_gate=weekly,
            checks=checks,
        )
        assert receipt["conclusion"] == "blocked", check_name
        assert any(check_name in p for p in receipt["problems"])

    bad_artifacts = _valid_artifacts()
    bad_artifacts["api_image"]["digest_sha256"] = "not-a-sha"
    bad_artifacts["python_sdk"]["wheel_sha256"] = ""
    receipt = gate.evaluate_rc_verdict(
        rc_version="0.26.2-rc.1",
        git_sha="short-sha",
        run_id="5004",
        run_attempt="1",
        artifacts=bad_artifacts,
        weekly_gate=weekly,
        checks=_all_checks_passed(),
    )
    assert receipt["conclusion"] == "blocked"
    joined = "\n".join(receipt["problems"])
    assert "git_sha must be a 40-char hex SHA" in joined
    assert "api_image.digest_sha256" in joined
    assert "python_sdk.wheel_sha256" in joined


def test_workflow_gate_isolation_blocks_release_never_pr_or_dev_push():
    rc_wf = yaml.safe_load(
        (ROOT / ".github/workflows/release-verify.yml").read_text(encoding="utf-8")
    )
    ci_wf = yaml.safe_load(
        (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    )

    rc_on = rc_wf[True]
    assert "pull_request" not in rc_on
    assert "branches" not in (rc_on.get("push") or {})
    assert rc_on["push"]["tags"] == ["v*-rc.*"]
    assert "workflow_dispatch" in rc_on

    ci_text = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    assert "release-gate.py" not in ci_text
    assert "release-verify.yml" not in ci_text
    assert "report" in ci_wf["jobs"]
    assert "report" not in ci_wf["jobs"]["verdict"]["needs"]


def test_web_dist_verifier_computes_digest_and_rejects_missing_assets(tmp_path: Path):
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "assets/index-abc123.js").write_text(
        "console.log('yoao');\n", encoding="utf-8"
    )
    (dist / "assets/style-def456.css").write_text("body{}\n", encoding="utf-8")
    (dist / "index.html").write_text(
        '<!doctype html><html><head><link rel="stylesheet" href="/assets/style-def456.css"></head>'
        '<body><script type="module" src="/assets/index-abc123.js"></script></body></html>',
        encoding="utf-8",
    )
    passed = verify.verify_web_dist(dist, "0.26.2")
    assert passed["status"] == "passed"
    assert passed["details"]["asset_count"] == 3
    assert passed["details"]["dist_manifest_sha256"].startswith("sha256:")

    (dist / "assets/index-abc123.js").unlink()
    failed = verify.verify_web_dist(dist, "0.26.2")
    assert failed["status"] == "failed"
    assert any("missing/empty assets" in p for p in failed["details"]["problems"])


def test_real_backup_restore_bundle_verification_passes():
    result = verify.verify_backup_restore_bundle()
    assert result["status"] == "passed", result
    assert result["details"]["tamper_rejected"] is True
    assert result["details"]["verified_objects"] == 1


def test_permission_sql_refuses_non_disposable_or_remote_database():
    with pytest.raises(ValueError, match="non-local"):
        verify.validate_disposable_pg_target(
            "postgresql://u:p@db.prod.internal:5432/yoao_test"
        )
    with pytest.raises(ValueError, match="non-disposable"):
        verify.validate_disposable_pg_target(
            "postgresql://u:p@127.0.0.1:5432/yoao_prod"
        )
    assert verify.validate_disposable_pg_target(
        "postgresql+asyncpg://u:p@127.0.0.1:5432/yoao_rc_verify"
    ) == (
        "127.0.0.1",
        "yoao_rc_verify",
    )


def test_http_smoke_against_live_mock_api_and_web():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            if self.path == "/health":
                body = json.dumps({"status": "ok", "version": "0.26.2"}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/api/v1/projects":
                self.send_response(401)
                self.end_headers()
                return
            if self.path == "/":
                body = (
                    b'<html><body><script src="/assets/app.js"></script></body></html>'
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/assets/app.js":
                body = b"export const ok = true;\n"
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_port}"
    try:
        ok = verify.verify_http_smoke(
            api_url=base, web_url=base, expected_version="0.26.2"
        )
        assert ok["status"] == "passed", ok
        assert ok["details"]["checked_web_assets"] == ["/assets/app.js"]

        bad = verify.verify_http_smoke(
            api_url=base, web_url=base, expected_version="9.9.9"
        )
        assert bad["status"] == "failed"
    finally:
        server.shutdown()
        server.server_close()


def test_http_smoke_accepts_degraded_celery_503_but_rejects_unhealthy_core():
    health_payload = {
        "status": "degraded",
        "version": "0.26.2",
        "checks": {
            "db": {"status": "ok"},
            "redis": {"status": "ok"},
            "minio": {"status": "ok"},
            "celery": {"status": "error"},
        },
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            if self.path == "/health":
                body = json.dumps(health_payload).encode("utf-8")
                self.send_response(503)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/api/v1/projects":
                self.send_response(401)
                self.end_headers()
                return
            if self.path == "/":
                body = b"<html><body>ok</body></html>"
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_port}"
    try:
        ok = verify.verify_http_smoke(
            api_url=base, web_url=base, expected_version="0.26.2"
        )
        assert ok["status"] == "passed", ok

        health_payload["checks"]["db"] = {"status": "error"}
        bad = verify.verify_http_smoke(
            api_url=base, web_url=base, expected_version="0.26.2"
        )
        assert bad["status"] == "failed"
        assert any("unhealthy core checks" in p for p in bad["details"]["problems"])
    finally:
        server.shutdown()
        server.server_close()


def test_tui_archive_verifier_checks_checksum_layout_and_rejects_tamper(tmp_path: Path):
    import hashlib
    import tarfile

    stage = tmp_path / "stage/yoao-tui"
    (stage / "nsh").mkdir(parents=True)
    binary = stage / "yoao-tui"
    binary.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    binary.chmod(0o755)
    (stage / "nsh/bundle.nshc").write_bytes(b"nsh-bundle-bytes")
    (stage / "LICENSE").write_text("MIT\n", encoding="utf-8")
    (stage / "LICENSE-NSH").write_text("Apache-2.0\n", encoding="utf-8")

    archive = tmp_path / "yoao-tui-0.26.2-linux-x86_64.tar.gz"
    with tarfile.open(archive, "w:gz") as tf:
        tf.add(stage, arcname="yoao-tui")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    sha_file = archive.with_name(f"{archive.name}.sha256")
    sha_file.write_text(f"{digest}  {archive.name}\n", encoding="utf-8")

    passed = verify.verify_tui_archive(
        archive,
        version="0.26.2",
        check_ldd=False,
        check_pty=False,
    )
    assert passed["status"] == "passed", passed
    assert passed["details"]["archive_sha256"] == f"sha256:{digest}"
    assert passed["details"]["bundle_sha256"].startswith("sha256:")

    sha_file.write_text(f"{'0' * 64}  {archive.name}\n", encoding="utf-8")
    tampered = verify.verify_tui_archive(
        archive,
        version="0.26.2",
        check_ldd=False,
        check_pty=False,
    )
    assert tampered["status"] == "failed"
    assert any(
        "checksum sidecar mismatch" in p for p in tampered["details"]["problems"]
    )

    (stage / "LICENSE-NSH").unlink()
    missing_archive = tmp_path / "yoao-tui-0.26.2-missing.tar.gz"
    with tarfile.open(missing_archive, "w:gz") as tf:
        tf.add(stage, arcname="yoao-tui")
    missing_digest = hashlib.sha256(missing_archive.read_bytes()).hexdigest()
    missing_archive.with_name(f"{missing_archive.name}.sha256").write_text(
        f"{missing_digest}  {missing_archive.name}\n", encoding="utf-8"
    )
    incomplete = verify.verify_tui_archive(
        missing_archive,
        version="0.26.2",
        check_ldd=False,
        check_pty=False,
    )
    assert incomplete["status"] == "failed"
    assert any("LICENSE-NSH" in p for p in incomplete["details"]["problems"])
