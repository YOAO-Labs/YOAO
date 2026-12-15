"""Unit and live HTTP mock drill tests for weekly nocturnal CI Issue automation."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import sys
import threading
from urllib.parse import urlparse

MODULE_PATH = Path(__file__).resolve().parents[1] / "ci" / "nightly-report.py"
SPEC = importlib.util.spec_from_file_location("nightly_report", MODULE_PATH)
assert SPEC and SPEC.loader
nightly = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = nightly
SPEC.loader.exec_module(nightly)


class _MockGitHubStore:
    def __init__(self, last_green_sha: str) -> None:
        self.labels: dict[str, dict] = {}
        self.issues: dict[int, dict] = {}
        self.comments: dict[int, list[dict]] = {}
        self.next_number = 100
        self.last_green_sha = last_green_sha
        self.run_jobs: dict[str, list[dict]] = {}


def _start_mock_github_server(store: _MockGitHubStore):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send(self, code: int, payload: object) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length else "{}"
            return json.loads(raw)

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path
            if path.endswith(f"/labels/{nightly.NIGHTLY_LABEL}"):
                if nightly.NIGHTLY_LABEL in store.labels:
                    self._send(200, store.labels[nightly.NIGHTLY_LABEL])
                else:
                    self._send(404, {"message": "Not Found"})
                return
            if path.endswith("/issues"):
                open_items = [
                    issue
                    for issue in store.issues.values()
                    if issue["state"] == "open"
                    and nightly.NIGHTLY_LABEL in issue["labels"]
                ]
                self._send(200, open_items)
                return
            if "/actions/workflows/" in path and path.endswith("/runs"):
                self._send(
                    200,
                    {
                        "workflow_runs": [
                            {
                                "id": 500,
                                "conclusion": "success",
                                "head_sha": store.last_green_sha,
                            }
                        ]
                    },
                )
                return
            if "/actions/runs/" in path and path.endswith("/jobs"):
                parts = path.split("/")
                run_id = parts[parts.index("runs") + 1]
                self._send(200, {"jobs": store.run_jobs.get(run_id, [])})
                return
            self._send(404, {"message": f"Unhandled GET {path}"})

        def do_POST(self):
            parsed = urlparse(self.path)
            path = parsed.path
            body = self._read_json()
            if path.endswith("/labels"):
                store.labels[body["name"]] = body
                self._send(201, body)
                return
            if path.endswith("/issues"):
                store.next_number += 1
                num = store.next_number
                issue = {
                    "number": num,
                    "title": body["title"],
                    "body": body["body"],
                    "labels": body.get("labels", []),
                    "state": "open",
                    "html_url": f"https://github.com/YOAO-Labs/YOAO/issues/{num}",
                }
                store.issues[num] = issue
                store.comments[num] = []
                self._send(201, issue)
                return
            if path.endswith("/comments"):
                num = int(path.split("/")[-2])
                comment = {"id": len(store.comments[num]) + 1, "body": body["body"]}
                store.comments[num].append(comment)
                self._send(201, comment)
                return
            self._send(404, {"message": f"Unhandled POST {path}"})

        def do_PATCH(self):
            parsed = urlparse(self.path)
            num = int(parsed.path.split("/")[-1])
            body = self._read_json()
            issue = store.issues[num]
            issue.update(body)
            self._send(200, issue)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def test_state_machine_ignores_pull_requests_and_is_idempotent():
    ctx_fail = nightly.RunContext(
        repo="YOAO-Labs/YOAO",
        branch="dev",
        head_sha="a" * 40,
        run_id="1001",
        run_attempt="1",
        run_url="https://github.com/YOAO-Labs/YOAO/actions/runs/1001",
        verdict_result="failure",
        failed_jobs=({"name": "Pytest 4", "result": "failure"},),
        last_green_sha="0" * 40,
        timestamp="2026-12-15T00:00:00Z",
    )
    pr_item = {"number": 55, "pull_request": {"url": "..."}, "body": ""}
    create_plan = nightly.plan_issue_action(ctx_fail, [pr_item])
    assert create_plan["action"] == "create"
    assert create_plan["labels"] == ["ci-nightly"]
    assert "Pytest 4" in create_plan["body"]
    assert "Does not block daily PR" in create_plan["body"]

    open_issue = {"number": 101, "body": create_plan["body"]}
    replay_plan = nightly.plan_issue_action(ctx_fail, [open_issue])
    assert replay_plan["action"] == "noop"

    ctx_fail_2 = nightly.RunContext(
        repo="YOAO-Labs/YOAO",
        branch="dev",
        head_sha="b" * 40,
        run_id="1002",
        run_attempt="1",
        run_url="https://github.com/YOAO-Labs/YOAO/actions/runs/1002",
        verdict_result="failure",
        failed_jobs=({"name": "E2E layout-stress", "result": "failure"},),
        last_green_sha="0" * 40,
        timestamp="2026-12-22T00:00:00Z",
    )
    update_plan = nightly.plan_issue_action(ctx_fail_2, [open_issue])
    assert update_plan["action"] == "update"
    assert update_plan["issue_number"] == 101
    assert update_plan["state"]["first_failed_sha"] == "a" * 40
    assert update_plan["state"]["latest_failed_sha"] == "b" * 40
    assert update_plan["state"]["recorded_runs"] == ["1001/1", "1002/1"]

    ctx_green = nightly.RunContext(
        repo="YOAO-Labs/YOAO",
        branch="dev",
        head_sha="c" * 40,
        run_id="1003",
        run_attempt="1",
        run_url="https://github.com/YOAO-Labs/YOAO/actions/runs/1003",
        verdict_result="success",
        failed_jobs=(),
        timestamp="2026-12-29T00:00:00Z",
    )
    close_plan = nightly.plan_issue_action(ctx_green, [open_issue])
    assert close_plan["action"] == "close"
    assert close_plan["issue_numbers"] == [101]
    assert nightly.plan_issue_action(ctx_green, [])["action"] == "noop"


def test_live_http_failure_update_and_recovery_drill(tmp_path: Path):
    store = _MockGitHubStore(last_green_sha="1" * 40)
    store.run_jobs["2001"] = [
        {
            "name": "Pytest 4",
            "conclusion": "failure",
            "html_url": "https://example.invalid/j1",
        },
        {
            "name": "Verdict",
            "conclusion": "failure",
            "html_url": "https://example.invalid/j2",
        },
        {
            "name": "Report",
            "conclusion": "failure",
            "html_url": "https://example.invalid/r",
        },
    ]
    store.run_jobs["2002"] = [
        {
            "name": "E2E default-15",
            "conclusion": "failure",
            "html_url": "https://example.invalid/j3",
        },
    ]
    server = _start_mock_github_server(store)
    api_base = f"http://127.0.0.1:{server.server_port}"
    try:
        out1 = tmp_path / "out1.json"
        rc1 = nightly.main(
            [
                "--repo",
                "YOAO-Labs/YOAO",
                "--branch",
                "dev",
                "--head-sha",
                "2" * 40,
                "--run-id",
                "2001",
                "--run-attempt",
                "1",
                "--run-url",
                "https://github.com/YOAO-Labs/YOAO/actions/runs/2001",
                "--verdict-result",
                "failure",
                "--api-base",
                api_base,
                "--json-out",
                str(out1),
            ]
        )
        assert rc1 == 0
        res1 = json.loads(out1.read_text(encoding="utf-8"))
        assert res1["action"] == "create"
        issue_num = res1["issue_number"]
        assert nightly.NIGHTLY_LABEL in store.labels
        assert store.issues[issue_num]["state"] == "open"
        assert "Pytest 4" in store.issues[issue_num]["body"]
        assert "111111111111..222222222222" in store.issues[issue_num]["body"]

        out_replay = tmp_path / "out_replay.json"
        rc_replay = nightly.main(
            [
                "--repo",
                "YOAO-Labs/YOAO",
                "--branch",
                "dev",
                "--head-sha",
                "2" * 40,
                "--run-id",
                "2001",
                "--run-attempt",
                "1",
                "--run-url",
                "https://github.com/YOAO-Labs/YOAO/actions/runs/2001",
                "--verdict-result",
                "failure",
                "--api-base",
                api_base,
                "--json-out",
                str(out_replay),
            ]
        )
        assert rc_replay == 0
        assert json.loads(out_replay.read_text(encoding="utf-8"))["action"] == "noop"
        assert len(store.issues) == 1
        assert len(store.comments[issue_num]) == 0

        out2 = tmp_path / "out2.json"
        rc2 = nightly.main(
            [
                "--repo",
                "YOAO-Labs/YOAO",
                "--branch",
                "dev",
                "--head-sha",
                "3" * 40,
                "--run-id",
                "2002",
                "--run-attempt",
                "1",
                "--run-url",
                "https://github.com/YOAO-Labs/YOAO/actions/runs/2002",
                "--verdict-result",
                "failure",
                "--api-base",
                api_base,
                "--json-out",
                str(out2),
            ]
        )
        assert rc2 == 0
        assert json.loads(out2.read_text(encoding="utf-8"))["action"] == "update"
        assert len(store.issues) == 1
        assert len(store.comments[issue_num]) == 1
        assert "E2E default-15" in store.comments[issue_num][0]["body"]
        marker = nightly.parse_state_marker(store.issues[issue_num]["body"])
        assert marker["first_failed_sha"] == "2" * 40
        assert marker["latest_failed_sha"] == "3" * 40

        out3 = tmp_path / "out3.json"
        rc3 = nightly.main(
            [
                "--repo",
                "YOAO-Labs/YOAO",
                "--branch",
                "dev",
                "--head-sha",
                "4" * 40,
                "--run-id",
                "2003",
                "--run-attempt",
                "1",
                "--run-url",
                "https://github.com/YOAO-Labs/YOAO/actions/runs/2003",
                "--verdict-result",
                "success",
                "--api-base",
                api_base,
                "--json-out",
                str(out3),
            ]
        )
        assert rc3 == 0
        assert json.loads(out3.read_text(encoding="utf-8"))["action"] == "close"
        assert store.issues[issue_num]["state"] == "closed"
        assert store.issues[issue_num]["state_reason"] == "completed"
        assert len(store.comments[issue_num]) == 2
        assert "recovered" in store.comments[issue_num][1]["body"].lower()

        out4 = tmp_path / "out4.json"
        rc4 = nightly.main(
            [
                "--repo",
                "YOAO-Labs/YOAO",
                "--branch",
                "dev",
                "--head-sha",
                "5" * 40,
                "--run-id",
                "2004",
                "--run-attempt",
                "1",
                "--run-url",
                "https://github.com/YOAO-Labs/YOAO/actions/runs/2004",
                "--verdict-result",
                "success",
                "--api-base",
                api_base,
                "--json-out",
                str(out4),
            ]
        )
        assert rc4 == 0
        assert json.loads(out4.read_text(encoding="utf-8"))["action"] == "noop"

        rc_blocked_drill = nightly.main(
            [
                "--repo",
                "YOAO-Labs/YOAO",
                "--branch",
                "dev",
                "--head-sha",
                "5" * 40,
                "--run-id",
                "2005",
                "--run-url",
                "https://github.com/YOAO-Labs/YOAO/actions/runs/2005",
                "--verdict-result",
                "success",
                "--simulate",
                "failure",
                "--api-base",
                api_base,
            ]
        )
        assert rc_blocked_drill == 2
    finally:
        server.shutdown()
        server.server_close()
