"""Contract checks between Python SDK constants and the monorepo web frontend."""

from __future__ import annotations

from pathlib import Path
import re

from yoao.contracts.inference import WORKBENCH_TOOL_ICON_IDS

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = PACKAGE_ROOT.parents[1]
WORKBENCH_TOOL_ICON_TSX = (
    REPO_ROOT / "apps" / "web" / "src" / "components" / "ui" / "WorkbenchToolIcon.tsx"
)


def test_workbench_tool_icon_ids_match_web_component_tsx() -> None:
    source = WORKBENCH_TOOL_ICON_TSX.read_text(encoding="utf-8")
    match = re.search(
        r"export const WORKBENCH_TOOL_ICON_IDS = \[(.*?)\] as const;",
        source,
        flags=re.DOTALL,
    )
    assert match is not None
    ts_ids = tuple(re.findall(r'"([^"]+)"', match.group(1)))
    assert ts_ids == WORKBENCH_TOOL_ICON_IDS
    assert len(WORKBENCH_TOOL_ICON_IDS) == 20
