"""Regression tests for ISM-10 Agent: acked_unsettled isolation, backoff, pairing unblock, and CLI."""

from __future__ import annotations

import json
import sqlite3
import time
import uuid

from storage_agent.__main__ import main as cli_main
from storage_agent.journal import Journal
from yoao_site_agent_contract import canonical_json, digest


def _sample_command(command_id: str | None = None) -> dict:
    cid = command_id or str(uuid.uuid4())
    return {
        "schema": 1,
        "command_id": cid,
        "agent_id": str(uuid.uuid4()),
        "credential_revision": 1,
        "operation": "probe",
        "root_handle": "images",
        "root_revision": 1,
        "relative_path": ".",
        "issued_at": 1700000000,
        "expires_at": 1700000600,
    }


def _unsettled_result(command: dict) -> dict:
    return {
        "protocol_version": 1,
        "command_id": command["command_id"],
        "command_digest": digest(command),
        "status": "failed",
        "result": {},
        "error_code": "source_close_failed",
        "closed": False,
    }


def _ack(result: dict, state: str = "received") -> dict:
    return {
        "protocol_version": 1,
        "command_id": result["command_id"],
        "command_digest": result["command_digest"],
        "result_digest": digest(result),
        "state": state,
        "code": "agent_rejected" if state == "rejected" else None,
    }


def test_v1_to_v2_journal_migration_moves_unsettled_to_acked_unsettled(tmp_path):
    state_dir = tmp_path / "state"
    state_dir.mkdir(mode=0o700)
    db_path = state_dir / "journal.sqlite3"
    cmd = _sample_command()
    res = _unsettled_result(cmd)
    ack = _ack(res, "received")

    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA user_version = 1")
    conn.execute(
        """CREATE TABLE commands(
            command_id TEXT PRIMARY KEY, command_digest TEXT NOT NULL, command TEXT,
            result TEXT, result_digest TEXT, stage TEXT, state TEXT NOT NULL,
            ack TEXT, updated REAL NOT NULL
        )"""
    )
    conn.execute(
        """CREATE TABLE poll_session(
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            agent_id TEXT NOT NULL, credential_revision INTEGER NOT NULL, session_id TEXT NOT NULL
        )"""
    )
    conn.execute(
        "INSERT INTO commands VALUES (?,?,?,?,?,?, 'unsettled', ?, ?)",
        (
            cmd["command_id"],
            digest(cmd),
            canonical_json(cmd).decode(),
            canonical_json(res).decode(),
            digest(res),
            None,
            canonical_json(ack).decode(),
            time.time(),
        ),
    )
    conn.commit()
    conn.close()
    db_path.chmod(0o600)

    with Journal(state_dir) as journal:
        row = journal.get(cmd["command_id"])
        assert row is not None
        assert row["state"] == "acked_unsettled"
        assert row not in journal.pending()
        assert row in journal.unsettled()
        version = journal.connection.execute("PRAGMA user_version").fetchone()[0]
        assert version == 2


def test_acked_unsettled_is_isolated_from_pending_and_pairing_and_has_backoff(tmp_path):
    state_dir = tmp_path / "state"
    state_dir.mkdir(mode=0o700)
    cmd1 = _sample_command()
    res1 = _unsettled_result(cmd1)

    with Journal(state_dir, max_pending=1) as journal:
        journal.accept(cmd1)
        journal.complete(res1)
        journal.acknowledge(_ack(res1, "received"))

        row = journal.get(cmd1["command_id"])
        assert row["state"] == "acked_unsettled"
        assert row["reconcile_attempts"] == 1
        assert row["next_reconcile_at"] is not None
        assert journal.pending() == []
        assert len(journal.unsettled()) == 1
        assert journal.due_unsettled(now=row["next_reconcile_at"] - 0.1) == []
        assert len(journal.due_unsettled(now=row["next_reconcile_at"] + 0.1)) == 1

        cmd2 = _sample_command()
        journal.accept(cmd2)
        assert [r["command_id"] for r in journal.pending()] == [cmd2["command_id"]]

        first_next = row["next_reconcile_at"]
        journal.acknowledge(_ack(res1, "received"))
        row2 = journal.get(cmd1["command_id"])
        assert row2["reconcile_attempts"] == 2
        assert row2["next_reconcile_at"] >= first_next

        removed = journal.clear_unsettled(cmd1["command_id"])
        assert removed == [cmd1["command_id"]]
        assert journal.unsettled() == []
        assert [r["command_id"] for r in journal.pending()] == [cmd2["command_id"]]


def test_cli_list_and_clear_unsettled(tmp_path, capsys, monkeypatch):
    import sys

    state_dir = tmp_path / "state"
    state_dir.mkdir(mode=0o700)
    cmd = _sample_command()
    res = _unsettled_result(cmd)
    with Journal(state_dir) as journal:
        journal.accept(cmd)
        journal.complete(res)
        journal.acknowledge(_ack(res, "received"))

    source_dir = tmp_path / "source"
    source_dir.mkdir()
    cfg = tmp_path / "agent.json"
    cfg.write_text(
        json.dumps(
            {
                "center_url": "https://127.0.0.1:8443",
                "credential_file": str(tmp_path / "creds.json"),
                "state_dir": str(state_dir),
                "roots": {"images": {"path": str(source_dir), "revision": 1}},
            }
        )
    )
    cfg.chmod(0o600)

    monkeypatch.setattr(
        sys, "argv", ["storage-agent", "--config", str(cfg), "--list-unsettled"]
    )
    rc = cli_main()
    assert rc == 0
    listed = json.loads(capsys.readouterr().out)["unsettled"]
    assert len(listed) == 1 and listed[0]["command_id"] == cmd["command_id"]

    monkeypatch.setattr(
        sys,
        "argv",
        ["storage-agent", "--config", str(cfg), "--clear-unsettled", cmd["command_id"]],
    )
    rc2 = cli_main()
    assert rc2 == 0
    cleared = json.loads(capsys.readouterr().out)
    assert cleared["cleared"] == [cmd["command_id"]]

    with Journal(state_dir) as journal:
        assert journal.unsettled() == []
