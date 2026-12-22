#!/usr/bin/env python3
"""Read-only database probe for primary development storage identity.

Invoked via the primary checkout's ``apps/api/.venv/bin/python``. Never imports
``app.config`` so repository root ``.env`` values cannot leak into validation,
and executes all queries inside ``SET TRANSACTION READ ONLY``.
"""

from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
import sys
from typing import Any


def _load_storage_identity(project_dir: Path):
    module_path = (
        project_dir / "apps" / "api" / "app" / "services" / "storage_identity.py"
    )
    if not module_path.is_file():
        raise RuntimeError(f"storage_identity_missing:{module_path}")
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "_yoao_storage_identity_pure", module_path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError("storage_identity_load_failed")
    had_app_config = "app.config" in sys.modules
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    if not had_app_config and "app.config" in sys.modules:
        raise RuntimeError("app_config_imported_unexpectedly")
    return module


def _parse_dotenv_key(path: Path, key: str) -> str | None:
    if not path.is_file():
        return None
    value: str | None = None
    for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip() != key:
            continue
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
            v = v[1:-1]
        value = v
    return value


def resolve_database_dsn(
    *,
    env_files: list[Path],
    database_url_file: Path | None,
) -> str:
    raw: str | None = None
    if database_url_file is not None and database_url_file.is_file():
        raw = database_url_file.read_text(encoding="utf-8").strip()
    if not raw:
        for path in env_files:
            found = _parse_dotenv_key(path, "DATABASE_URL")
            if found:
                raw = found
    if not raw:
        raise RuntimeError("database_url_missing")
    if raw.startswith("postgresql+asyncpg://"):
        return "postgresql://" + raw[len("postgresql+asyncpg://") :]
    if raw.startswith("postgresql://") or raw.startswith("postgres://"):
        return raw
    raise RuntimeError("database_url_scheme_unsupported")


def evaluate_storage_snapshot(
    identity_module,
    *,
    database_name: str,
    locations: list[dict[str, Any]],
    bindings: list[dict[str, Any]],
    gate: dict[str, Any] | None,
    task_counts: dict[str, int] | None = None,
    reference_counts: dict[str, int | None] | None = None,
    active_migrations: int = 0,
) -> dict[str, Any]:
    """Purely evaluate queried storage metadata into a redacted diagnostic payload."""
    legacy_id = str(identity_module.LEGACY_LOCATION_ID)
    required_purposes = tuple(identity_module.REQUIRED_STORAGE_PURPOSES)
    errors: list[dict[str, str]] = []

    legacy_rows = [row for row in locations if str(row.get("id")) == legacy_id]
    legacy_identity = None
    if not legacy_rows:
        errors.append(
            {
                "code": "legacy_location_missing",
                "message": "Built-in legacy storage location is missing from location_metadata",
            }
        )
    else:
        row = legacy_rows[0]
        raw_config = row.get("config")
        if isinstance(raw_config, str):
            try:
                raw_config = json.loads(raw_config)
            except ValueError:
                raw_config = None
        try:
            validated = identity_module.validate_legacy_location_identity(
                location_id=row.get("id"),
                kind=row.get("kind"),
                enabled=row.get("enabled"),
                config_revision=row.get("config_revision"),
                config=raw_config,
                connection_id=row.get("connection_id"),
                require_no_connection=True,
            )
            legacy_identity = {
                "location_id": str(validated.location_id),
                "kind": validated.kind,
                "enabled": validated.enabled,
                "config_revision": validated.config_revision,
                "endpoint": validated.endpoint,
                "use_ssl": validated.use_ssl,
                "endpoint_url": validated.endpoint_url,
                "connection_id": (
                    str(validated.connection_id)
                    if validated.connection_id is not None
                    else None
                ),
            }
        except ValueError as exc:
            errors.append(
                {
                    "code": str(exc) or "legacy_location_invalid",
                    "message": "Built-in legacy storage location failed identity validation",
                }
            )

    gate_state = gate.get("state") if isinstance(gate, dict) else "active"
    gate_revision = gate.get("revision") if isinstance(gate, dict) else 1
    if gate_state != "active":
        errors.append(
            {
                "code": "storage_maintenance_active",
                "message": f"Storage maintenance gate is not active (state={gate_state})",
            }
        )
    if active_migrations > 0:
        errors.append(
            {
                "code": "storage_migration_in_progress",
                "message": f"Detected {active_migrations} active storage migration run(s)",
            }
        )

    binding_map: dict[str, dict[str, Any]] = {}
    duplicate_purposes: list[str] = []
    for row in bindings:
        purpose = str(row.get("purpose", ""))
        if purpose in binding_map:
            duplicate_purposes.append(purpose)
        binding_map[purpose] = {
            "purpose": purpose,
            "location_id": str(row.get("location_id")),
            "bucket": str(row.get("bucket")),
            "generation": row.get("generation"),
        }
    if duplicate_purposes:
        errors.append(
            {
                "code": "duplicate_purpose_binding",
                "message": f"Duplicate purpose bindings: {', '.join(sorted(set(duplicate_purposes)))}",
            }
        )
    missing_purposes = [p for p in required_purposes if p not in binding_map]
    if missing_purposes:
        errors.append(
            {
                "code": "missing_purpose_binding",
                "message": f"Missing required purpose bindings: {', '.join(missing_purposes)}",
            }
        )

    all_locations_by_id = {str(row.get("id")): row for row in locations}
    for purpose, binfo in sorted(binding_map.items()):
        loc = all_locations_by_id.get(binfo["location_id"])
        if loc is None:
            errors.append(
                {
                    "code": "binding_location_unknown",
                    "message": f"Purpose '{purpose}' references unknown location {binfo['location_id']}",
                }
            )
        elif loc.get("enabled") is not True:
            errors.append(
                {
                    "code": "binding_location_disabled",
                    "message": f"Purpose '{purpose}' references disabled location {binfo['location_id']}",
                }
            )
        elif not isinstance(binfo.get("generation"), int) or binfo["generation"] < 1:
            errors.append(
                {
                    "code": "binding_generation_invalid",
                    "message": f"Purpose '{purpose}' has invalid binding generation",
                }
            )

    return {
        "ok": not errors and legacy_identity is not None,
        "database_name": database_name,
        "legacy_location": legacy_identity,
        "gate": {
            "state": gate_state,
            "revision": gate_revision,
        },
        "purpose_bindings": binding_map,
        "location_count": len(locations),
        "non_legacy_location_ids": sorted(
            loc_id for loc_id in all_locations_by_id if loc_id != legacy_id
        ),
        "task_counts": task_counts or {},
        "reference_counts": reference_counts or {},
        "active_migrations": active_migrations,
        "errors": errors,
    }


async def _query_database(
    identity_module,
    dsn: str,
    timeout: float,
) -> dict[str, Any]:
    import asyncpg

    conn = await asyncpg.connect(dsn, timeout=timeout)
    try:
        async with conn.transaction(readonly=True):
            database_name = await conn.fetchval("SELECT current_database()")
            location_rows = await conn.fetch(
                """
                SELECT id::text, name, kind, enabled, config_revision, config, connection_id::text
                FROM yoao_assets_storage_v1.location_metadata
                ORDER BY id
                """
            )
            binding_rows = await conn.fetch(
                """
                SELECT purpose, location_id::text, bucket, generation
                FROM yoao_assets_storage_v1.purpose_bindings
                ORDER BY purpose
                """
            )
            gate_row = None
            try:
                gate_row = await conn.fetchrow(
                    "SELECT state, revision FROM yoao_assets_storage_v1.gate_facts($1::uuid, NULL)",
                    str(identity_module.LEGACY_LOCATION_ID),
                )
            except asyncpg.UndefinedFunctionError:
                gate_row = None

            task_counts: dict[str, int] = {}
            try:
                counts_row = await conn.fetchrow(
                    """
                    SELECT count(*)::int AS total,
                           count(*) FILTER (WHERE original_id IS NOT NULL)::int AS with_task_original,
                           count(*) FILTER (WHERE dataset_item_id IS NOT NULL)::int AS with_dataset_item
                    FROM public.tasks
                    """
                )
                if counts_row is not None:
                    task_counts = dict(counts_row)
            except asyncpg.PostgresError:
                task_counts = {}

            reference_counts: dict[str, int | None] = {
                "task_originals_null_ref": None,
                "task_originals_saved_ref": None,
                "asset_replicas_null_ref": None,
                "asset_replicas_saved_ref": None,
            }
            for table_name, prefix in (
                ("task_originals", "task_originals"),
                ("asset_replicas", "asset_replicas"),
            ):
                try:
                    async with conn.transaction(readonly=True):
                        ref_row = await conn.fetchrow(
                            f"""
                            SELECT count(*) FILTER (WHERE storage_ref IS NULL)::int AS null_ref,
                                   count(*) FILTER (WHERE storage_ref IS NOT NULL)::int AS saved_ref
                            FROM {table_name}
                            """
                        )
                        if ref_row is not None:
                            reference_counts[f"{prefix}_null_ref"] = ref_row["null_ref"]
                            reference_counts[f"{prefix}_saved_ref"] = ref_row[
                                "saved_ref"
                            ]
                except asyncpg.PostgresError:
                    pass

            active_migrations = 0
            try:
                async with conn.transaction(readonly=True):
                    mig_exists = await conn.fetchval(
                        """
                        SELECT to_regclass('yoao_assets_storage_v1.migration_runs') IS NOT NULL
                        """
                    )
                    if mig_exists:
                        active_migrations = (
                            await conn.fetchval(
                                """
                                SELECT count(*)::int
                                FROM yoao_assets_storage_v1.migration_runs
                                WHERE status NOT IN ('completed', 'failed', 'cancelled', 'aborted', 'rolled_back')
                                """
                            )
                            or 0
                        )
            except asyncpg.PostgresError:
                active_migrations = 0

            return evaluate_storage_snapshot(
                identity_module,
                database_name=str(database_name),
                locations=[dict(r) for r in location_rows],
                bindings=[dict(r) for r in binding_rows],
                gate=dict(gate_row) if gate_row is not None else None,
                task_counts=task_counts,
                reference_counts=reference_counts,
                active_migrations=active_migrations,
            )
    finally:
        await conn.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-dir", type=Path, required=True)
    parser.add_argument(
        "--env-file",
        dest="env_files",
        action="append",
        type=Path,
        default=[],
    )
    parser.add_argument("--database-url-file", type=Path, default=None)
    parser.add_argument("--timeout", type=float, default=5.0)
    args = parser.parse_args(argv)

    try:
        if "app.config" in sys.modules:
            raise RuntimeError("app_config_imported_unexpectedly")
        identity_module = _load_storage_identity(args.project_dir.resolve())
        if "app.config" in sys.modules:
            raise RuntimeError("app_config_imported_unexpectedly")
        dsn = resolve_database_dsn(
            env_files=args.env_files,
            database_url_file=args.database_url_file,
        )
        payload = asyncio.run(_query_database(identity_module, dsn, args.timeout))
    except Exception as exc:
        payload = {
            "ok": False,
            "error_type": type(exc).__name__,
            "error_code": (
                str(exc).split(":", 1)[0]
                if isinstance(exc, RuntimeError)
                and (
                    ":" not in str(exc)
                    or str(exc).startswith(
                        ("storage_identity_", "database_url_", "app_config_")
                    )
                )
                else "database_unavailable"
            ),
        }
        print(json.dumps(payload, ensure_ascii=False))
        return 2

    print(json.dumps(payload, ensure_ascii=False))
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
