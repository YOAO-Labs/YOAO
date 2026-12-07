"""Reconcile installations initialized from the schema-only bo0540 snapshot.

Missing migration-owned rollback records identify the snapshot lineage. Historical
installations may have added explicit routine grants since applying bo0540.
"""

from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "bo0541"
down_revision = "bo0540"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_PUBLIC_GRANTS = text("""
    SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid)
    FROM unnest(CAST(:identities AS text[])) AS baseline(signature)
    JOIN pg_proc AS p ON p.oid = to_regprocedure(baseline.signature)
    WHERE (:missing_history OR p.proacl IS NULL)
      AND EXISTS (
          SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
          WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
      )
""")


def upgrade() -> None:
    bind = op.get_bind()
    search_path = bind.exec_driver_sql("SHOW search_path").scalar_one()
    bind.exec_driver_sql("SET LOCAL search_path = pg_catalog, pg_temp")
    missing_history = False
    for filename in (
        "0541_checkpoints_downgrade_definitions.sql",
        "0541_routing_downgrade_definitions.sql",
    ):
        inserted = bind.exec_driver_sql((_SQL / filename).read_text(encoding="utf-8"))
        missing_history |= inserted.rowcount > 0

    grants = {
        "missing_history": missing_history,
        "identities": (_SQL / "0541_private_routines.txt")
        .read_text(encoding="utf-8")
        .splitlines(),
    }
    public_routines = bind.scalar(_PUBLIC_GRANTS, grants)
    if public_routines:
        bind.exec_driver_sql(f"REVOKE EXECUTE ON ROUTINE {public_routines} FROM PUBLIC")
        if bind.scalar(_PUBLIC_GRANTS, grants):
            raise RuntimeError(
                "Migration owner could not repair baseline routine privileges"
            )

    bind.exec_driver_sql(
        (_SQL / "0541_restore_installation_state.sql").read_text(encoding="utf-8")
    )
    bind.execute(
        text("SELECT pg_catalog.set_config('search_path', :previous, true)"),
        {"previous": search_path},
    )


def downgrade() -> None:
    """Repaired data and grants already belong to the original bo0540 schema."""
