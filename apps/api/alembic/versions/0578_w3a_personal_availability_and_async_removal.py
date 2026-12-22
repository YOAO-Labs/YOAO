"""W3a personal on-demand availability, direct credential rotation, and async removal jobs."""

from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "bo0578"
down_revision = "bo0577"
branch_labels = depends_on = None

_SQL_PATH = (
    Path(__file__).resolve().parent.parent
    / "sql"
    / "0578_w3a_personal_availability_and_async_removal.sql"
)
_REF = "yoao_inference_topology_v1.prepare_plugin_installation(text)"
_PUBLIC_ROUTINES = (
    "yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(uuid,uuid,uuid,boolean)",
    "yoao_inference_topology_v1.lock_native_prediction_route_for_edition(uuid,uuid,uuid,boolean)",
    "yoao_inference_topology_v1.update_direct_plugin_credentials(uuid,integer,text,text,text)",
    "yoao_inference_topology_v1.enqueue_plugin_removal_job(jsonb)",
    "yoao_inference_topology_v1.get_plugin_removal_job(uuid)",
    "yoao_inference_topology_v1.list_plugin_removal_jobs(uuid)",
    "yoao_inference_topology_v1.update_plugin_removal_job(jsonb)",
)


def _exec_as_topology_owner(statements: list[str]) -> None:
    bind = op.get_bind()
    schema, owner, can_create = bind.execute(
        text(
            "SELECT pronamespace::regnamespace::text, "
            "quote_ident(pg_get_userbyid(proowner)), "
            "has_schema_privilege(proowner, pronamespace, 'CREATE') "
            "FROM pg_proc WHERE oid = CAST(:sig AS regprocedure)"
        ),
        {"sig": _REF},
    ).one()
    if not can_create:
        bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {schema} TO {owner}")
    bind.exec_driver_sql(f"SET LOCAL ROLE {owner}")
    for stmt in statements:
        bind.exec_driver_sql(stmt)
    bind.exec_driver_sql("RESET ROLE")
    if not can_create:
        bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {schema} FROM {owner}")


def upgrade() -> None:
    statements = [
        chunk.strip()
        for chunk in _SQL_PATH.read_text(encoding="utf-8").split(
            "-- aap-statement-break"
        )
        if chunk.strip()
    ]
    _exec_as_topology_owner(statements[:-1])
    op.execute(text(statements[-1]))

    bind = op.get_bind()
    grantees = (
        bind.execute(
            text(
                "SELECT DISTINCT pg_catalog.pg_get_userbyid(acl.grantee) "
                "FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) AS acl "
                "WHERE p.oid = pg_catalog.to_regprocedure(:sig) "
                "AND acl.privilege_type = 'EXECUTE' AND acl.grantee <> 0 "
                "AND acl.grantee <> p.proowner"
            ),
            {"sig": _REF},
        )
        .scalars()
        .all()
    )
    for grantee in grantees:
        quoted = '"' + str(grantee).replace('"', '""') + '"'
        for sig in _PUBLIC_ROUTINES:
            bind.exec_driver_sql(f"GRANT EXECUTE ON FUNCTION {sig} TO {quoted}")


def downgrade() -> None:
    raise NotImplementedError("Forward-only migration bo0578")
