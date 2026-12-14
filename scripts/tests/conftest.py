"""Ensure repository script directories are importable from scripts/tests."""

from __future__ import annotations

import sys
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[1]
for candidate in (
    SCRIPTS_DIR,
    SCRIPTS_DIR / "checks",
    SCRIPTS_DIR / "ci",
    SCRIPTS_DIR / "ops",
    SCRIPTS_DIR / "tests",
):
    path_str = str(candidate)
    if path_str not in sys.path:
        sys.path.insert(0, path_str)
