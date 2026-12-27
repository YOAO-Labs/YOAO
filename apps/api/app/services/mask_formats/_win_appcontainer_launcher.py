"""Trusted Windows launcher that executes one stdio format adapter inside an ephemeral zero-capability AppContainer."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys


def main() -> int:
    if os.name != "nt":
        sys.stderr.write("windows AppContainer launcher is Windows-only\n")
        return 2
    if len(sys.argv) != 2:
        sys.stderr.write("usage: _win_appcontainer_launcher <spec.json>\n")
        return 2

    spec_path = Path(sys.argv[1])
    raw = json.loads(spec_path.read_text(encoding="utf-8"))
    import yoao_native

    exit_code, timed_out = yoao_native.run_windows_appcontainer(
        Path(raw["executable"]),
        str(raw["command_line"]),
        Path(raw["cwd"]),
        [Path(p) for p in raw["read_only_dirs"]],
        [Path(p) for p in raw["read_write_dirs"]],
        [Path(p) for p in raw["runtime_dirs"]],
        {str(k): str(v) for k, v in raw["env"].items()},
        int(raw.get("timeout_ms", 60_000)),
        int(raw.get("memory_limit_bytes", 1_073_741_824)),
    )
    if timed_out:
        return 124
    return int(exit_code)


if __name__ == "__main__":
    raise SystemExit(main())
