"""Architecture guard enforcing DB state-domain and cross-column shape CHECK contracts.

Scans every SQLAlchemy table registered on ``Base.metadata`` that defines any
lifecycle column (``status``, ``state``, ``lease_token``, or ``completed_at``)
and verifies that its ``__table_args__`` or Alembic SQL migrations declare:

1. A value-domain ``CHECK`` constraint (or SQLAlchemy ``Enum``) for every
   ``status`` / ``state`` column.
2. At least one cross-column shape ``CHECK`` constraint linking a lifecycle
   column to another column on the same table.

Unmigrated legacy tables are tracked in strictly monotonic ("shrink-only")
baseline allowlists with fixed ceilings. Adding a new unconstrained lifecycle
table or growing either allowlist fails CI immediately.
"""

from __future__ import annotations

import importlib
import pkgutil
import re
from pathlib import Path

from sqlalchemy import CheckConstraint, Enum as SAEnum, Table

import app.db.models as _models_pkg
from app.db.base import Base

_ALEMBIC_DIR = Path(__file__).resolve().parent.parent / "alembic"

LIFECYCLE_COLUMNS: frozenset[str] = frozenset(
    {"status", "state", "lease_token", "completed_at"}
)
STATUS_DOMAIN_COLUMNS: frozenset[str] = frozenset({"status", "state"})

MAX_LEGACY_DOMAIN_TABLES = 8
LEGACY_DOMAIN_ALLOWLIST: frozenset[str] = frozenset(
    {
        "dataset_quality_results",
        "dataset_quality_review_batches",
        "dataset_quality_review_members",
        "dataset_quality_runs",
        "dataset_scan_entries",
        "projects",
        "video_chunks",
        "video_frame_cache",
    }
)

MAX_LEGACY_SHAPE_TABLES = 30
LEGACY_SHAPE_ALLOWLIST: frozenset[str] = frozenset(
    {
        "active_learning_attempts",
        "active_learning_rounds",
        "annotation_feedbacks",
        "annotation_operations",
        "asset_media_timetable_staging",
        "asset_storage_deletions",
        "dataset_quality_results",
        "dataset_quality_review_batches",
        "dataset_quality_review_members",
        "dataset_quality_runs",
        "dataset_scan_entries",
        "dataset_source_previews",
        "dataset_upload_intents",
        "mask_qc_issues",
        "mask_qc_runs",
        "point_cloud_quality_issues",
        "point_cloud_quality_runs",
        "projects",
        "sample_evaluation_attempts",
        "sample_evaluation_samples",
        "scene_track_operations",
        "storage_maintenance_gates",
        "storage_migration_windows",
        "task_batches",
        "task_creation_operations",
        "video_chunks",
        "video_frame_cache",
        "video_track_quality_runs",
        "yoao_fixture_v1.fixture_presentation_jobs",
        "yoao_fixture_v1.fixture_run_resources",
    }
)

_CREATE_CHECK_RE = re.compile(
    r"create_check_constraint\s*\(\s*"
    r"[\"']([^\"']+)[\"']\s*,\s*"
    r"[\"']([^\"']+)[\"']\s*,\s*"
    r"(?:sa\.text\()?\s*"
    r"(?:\"\"\"([\s\S]*?)\"\"\"|'''([\s\S]*?)'''|\"([^\"]*)\"|'([^']*)')"
)
_ALTER_TABLE_RE = re.compile(
    r"ALTER\s+TABLE\s+(?:ONLY\s+)?(?:([a-zA-Z0-9_]+)\.)?([a-zA-Z0-9_]+)([^;]+);",
    re.IGNORECASE,
)
_ADD_CHECK_RE = re.compile(
    r"ADD\s+CONSTRAINT\s+([a-zA-Z0-9_]+)\s+CHECK\s*\(([\s\S]*?)"
    r"(?=\)\s*(?:,|\s*$|\s*ADD\b|\s*DROP\b))",
    re.IGNORECASE,
)


def _import_all_models() -> None:
    for _, module_name, _ in pkgutil.iter_modules(_models_pkg.__path__):
        importlib.import_module(f"app.db.models.{module_name}")


def _load_alembic_sql_checks() -> dict[str, dict[str, str]]:
    checks: dict[str, dict[str, str]] = {}
    sources = sorted((_ALEMBIC_DIR / "versions").glob("*.py")) + sorted(
        (_ALEMBIC_DIR / "sql").glob("*.sql")
    )
    for path in sources:
        if path.name.endswith(".previous.sql"):
            continue
        content = path.read_text(encoding="utf-8", errors="ignore")
        for match in _CREATE_CHECK_RE.finditer(content):
            constraint_name, table_name = match.group(1), match.group(2)
            expr = next(group for group in match.groups()[2:] if group is not None)
            checks.setdefault(table_name, {})[constraint_name] = expr
        for block in _ALTER_TABLE_RE.finditer(content):
            schema, table_name, body = block.group(1), block.group(2), block.group(3)
            full_name = (
                f"{schema}.{table_name}"
                if schema and schema != "public"
                else table_name
            )
            for check_match in _ADD_CHECK_RE.finditer(body):
                checks.setdefault(full_name, {})[check_match.group(1)] = (
                    check_match.group(2)
                )
    return checks


def _lifecycle_tables() -> dict[str, Table]:
    _import_all_models()
    return {
        name: table
        for name, table in sorted(Base.metadata.tables.items())
        if set(table.columns.keys()) & LIFECYCLE_COLUMNS
    }


def _table_check_expressions(
    table: Table, alembic_checks: dict[str, dict[str, str]]
) -> dict[str, str]:
    exprs: dict[str, str] = {}
    for constraint in table.constraints:
        if isinstance(constraint, CheckConstraint):
            key = constraint.name or str(constraint.sqltext)
            exprs[key] = str(constraint.sqltext)
    for name, expr in alembic_checks.get(table.fullname, {}).items():
        exprs.setdefault(name, expr)
    return exprs


def _refs_column(expr: str, column_name: str) -> bool:
    return bool(
        re.search(rf"(?<![a-zA-Z0-9_]){re.escape(column_name)}(?![a-zA-Z0-9_])", expr)
    )


def _has_domain_check(exprs: dict[str, str], column_name: str) -> bool:
    pattern = re.compile(
        rf"\b{re.escape(column_name)}\s+(?:IN\s*\(|=\s*ANY\s*\(|=\s*')",
        re.IGNORECASE,
    )
    return any(pattern.search(expr) for expr in exprs.values())


def _has_cross_column_shape_check(
    exprs: dict[str, str], table_columns: set[str]
) -> bool:
    for expr in exprs.values():
        referenced = {col for col in table_columns if _refs_column(expr, col)}
        if (referenced & LIFECYCLE_COLUMNS) and len(referenced) >= 2:
            return True
    return False


def test_allowlists_are_monotonic_and_reference_existing_lifecycle_tables() -> None:
    tables = _lifecycle_tables()
    assert len(LEGACY_DOMAIN_ALLOWLIST) <= MAX_LEGACY_DOMAIN_TABLES, (
        "LEGACY_DOMAIN_ALLOWLIST exceeded its shrink-only ceiling "
        f"({len(LEGACY_DOMAIN_ALLOWLIST)} > {MAX_LEGACY_DOMAIN_TABLES}). "
        "Add explicit CHECK constraints instead of growing the allowlist."
    )
    assert len(LEGACY_SHAPE_ALLOWLIST) <= MAX_LEGACY_SHAPE_TABLES, (
        "LEGACY_SHAPE_ALLOWLIST exceeded its shrink-only ceiling "
        f"({len(LEGACY_SHAPE_ALLOWLIST)} > {MAX_LEGACY_SHAPE_TABLES}). "
        "Add cross-column shape CHECK constraints instead of growing the allowlist."
    )
    unknown_domain = sorted(LEGACY_DOMAIN_ALLOWLIST - set(tables))
    unknown_shape = sorted(LEGACY_SHAPE_ALLOWLIST - set(tables))
    assert not unknown_domain, (
        f"Unknown tables in LEGACY_DOMAIN_ALLOWLIST: {unknown_domain}"
    )
    assert not unknown_shape, (
        f"Unknown tables in LEGACY_SHAPE_ALLOWLIST: {unknown_shape}"
    )


def test_lifecycle_tables_enforce_status_domain_checks() -> None:
    tables = _lifecycle_tables()
    alembic_checks = _load_alembic_sql_checks()
    missing: set[str] = set()
    for name, table in tables.items():
        exprs = _table_check_expressions(table, alembic_checks)
        for col_name in sorted(set(table.columns.keys()) & STATUS_DOMAIN_COLUMNS):
            if isinstance(table.columns[col_name].type, SAEnum):
                continue
            if not _has_domain_check(exprs, col_name):
                missing.add(name)
                break

    unexpected = sorted(missing - LEGACY_DOMAIN_ALLOWLIST)
    stale = sorted(LEGACY_DOMAIN_ALLOWLIST - missing)
    assert not unexpected, (
        "Lifecycle tables missing a status/state value-domain CHECK constraint:\n"
        + "\n".join(f"  - {t}" for t in unexpected)
        + "\nFix: declare a CheckConstraint on status/state in the SQLAlchemy model "
        "__table_args__ and matching Alembic migration (do NOT add new tables to "
        "LEGACY_DOMAIN_ALLOWLIST)."
    )
    assert not stale, (
        "Tables in LEGACY_DOMAIN_ALLOWLIST now have domain CHECK constraints; "
        "remove them from LEGACY_DOMAIN_ALLOWLIST and lower MAX_LEGACY_DOMAIN_TABLES:\n"
        + "\n".join(f"  - {t}" for t in stale)
    )


def test_lifecycle_tables_enforce_cross_column_shape_checks() -> None:
    tables = _lifecycle_tables()
    alembic_checks = _load_alembic_sql_checks()
    missing: set[str] = set()
    for name, table in tables.items():
        exprs = _table_check_expressions(table, alembic_checks)
        if not _has_cross_column_shape_check(exprs, set(table.columns.keys())):
            missing.add(name)

    unexpected = sorted(missing - LEGACY_SHAPE_ALLOWLIST)
    stale = sorted(LEGACY_SHAPE_ALLOWLIST - missing)
    assert not unexpected, (
        "Lifecycle tables missing a cross-column state-shape CHECK constraint:\n"
        + "\n".join(f"  - {t}" for t in unexpected)
        + "\nFix: declare a cross-column CheckConstraint linking status/state/"
        "lease_token/completed_at to its companion columns in __table_args__ "
        "and Alembic migration (do NOT add new tables to LEGACY_SHAPE_ALLOWLIST)."
    )
    assert not stale, (
        "Tables in LEGACY_SHAPE_ALLOWLIST now have cross-column shape CHECK constraints; "
        "remove them from LEGACY_SHAPE_ALLOWLIST and lower MAX_LEGACY_SHAPE_TABLES:\n"
        + "\n".join(f"  - {t}" for t in stale)
    )


def test_ism_phase3_tables_carry_explicit_check_contracts() -> None:
    _import_all_models()
    expected_checks = {
        "sample_evaluation_runs": {
            "ck_sample_evaluation_status",
            "ck_sample_evaluation_deletion_terminal",
        },
        "active_learning_candidates": {
            "ck_active_learning_candidate_status",
            "ck_active_learning_candidate_disposition_shape",
        },
        "training_dataset_versions": {
            "ck_training_dataset_status",
            "ck_training_dataset_ready_package",
        },
        "bug_reports": {
            "ck_bug_reports_status",
            "ck_bug_reports_duplicate_ref",
        },
        "annotation_comments": {
            "ck_annotation_comments_inactive_not_resolved",
        },
    }
    for table_name, required_names in expected_checks.items():
        table = Base.metadata.tables[table_name]
        present = {
            c.name
            for c in table.constraints
            if isinstance(c, CheckConstraint) and c.name
        }
        assert required_names <= present, (
            f"{table_name} missing CHECK constraints: {sorted(required_names - present)}"
        )
        assert table_name not in LEGACY_DOMAIN_ALLOWLIST
        assert table_name not in LEGACY_SHAPE_ALLOWLIST
