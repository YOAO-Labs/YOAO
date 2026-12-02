"""Standalone local checks, one-time pairing and authenticated outbound work."""

import argparse
import json
import os
import sqlite3
import sys

from yoao_filesystem_read import FilesystemStorageError
from yoao_site_agent_contract import ProtocolError

from .client import Client
from .config import AgentError, Config, Credentials
from .journal import Journal
from .pairing import pair
from .runner import Runner


def main():
    parser = argparse.ArgumentParser(description="Controlled outbound storage Agent")
    parser.add_argument("--config", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--check",
        action="store_true",
        help="Validate local config only; does not pair with the center",
    )
    mode.add_argument("--once", action="store_true")
    mode.add_argument(
        "--drain",
        action="store_true",
        help="Submit pending results without taking new commands",
    )
    mode.add_argument(
        "--pairing-file",
        help="Pair once using a private 0600 JSON file; never retries automatically",
    )
    mode.add_argument(
        "--list-unsettled",
        action="store_true",
        help="List locally isolated acked_unsettled commands awaiting operator recovery",
    )
    mode.add_argument(
        "--clear-unsettled",
        nargs="?",
        const="ALL",
        metavar="COMMAND_ID",
        help="Operator recovery: clear one acked_unsettled command ID (or all when omitted) and delete its local stage",
    )
    args = parser.parse_args()
    os.umask(0o077)
    try:
        config = Config.load(args.config)
        if args.check:
            print(
                json.dumps(
                    {
                        "protocol_version": 1,
                        "root_handles": sorted(config.roots),
                        "limits": config.public_limits(),
                    }
                )
            )
            return 0
        if args.list_unsettled:
            with Journal(config.state_dir, max_pending=config.max_pending) as journal:
                items = [
                    {
                        "command_id": row["command_id"],
                        "state": row["state"],
                        "reconcile_attempts": row["reconcile_attempts"],
                        "next_reconcile_at": row["next_reconcile_at"],
                        "updated": row["updated"],
                    }
                    for row in journal.unsettled()
                ]
            print(json.dumps({"unsettled": items}))
            return 0
        if args.clear_unsettled is not None:
            target = None if args.clear_unsettled == "ALL" else args.clear_unsettled
            with Journal(config.state_dir, max_pending=config.max_pending) as journal:
                cleared = journal.clear_unsettled(target)
            print(json.dumps({"cleared": cleared}))
            return 0
        if args.pairing_file:
            pair(config, args.pairing_file)
            print("agent_paired")
            return 0
        credentials = Credentials.load(config.credential_file)
        with Journal(config.state_dir, max_pending=config.max_pending) as journal:
            journal.remove_orphans()
            runner = Runner(config, credentials, journal)
            Client(config, credentials).run(runner, once=args.once, drain=args.drain)
        return 0
    except (AgentError, ProtocolError, FilesystemStorageError) as exc:
        print(getattr(exc, "code", "agent_failed"), file=sys.stderr)
        return 2
    except (OSError, ValueError, sqlite3.Error):
        print("agent_local_state_unavailable", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
