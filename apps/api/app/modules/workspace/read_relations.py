"""Column lists for Workspace read relations."""

from __future__ import annotations

from yoao_server_core.workspace.project_query_contract import PROJECT_ROW_COLUMNS

PROJECT_COUNTER_COLUMNS = (
    "total_tasks",
    "completed_tasks",
    "review_tasks",
    "in_progress_tasks",
    "batch_summary",
)
PROJECT_FACT_COLUMNS = tuple(
    name
    for name in PROJECT_ROW_COLUMNS
    if name not in PROJECT_COUNTER_COLUMNS and name != "guide_assets_revision"
) + ("guide_assets_revision",)
