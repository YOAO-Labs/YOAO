"""Add orthogonal execution_state/review_state and CHECK contracts to video_tracker_jobs."""

from pathlib import Path

from alembic import op
import sqlalchemy as sa

revision = "bo0532"
down_revision = "bo0531"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_BREAK = "-- aap-statement-break"
_FORWARD = "0532_ism_video_tracker_orthogonal_states.sql"
_PREVIOUS = "0532_ism_video_tracker_orthogonal_states.previous.sql"

_PREV_VIDEO_TRACKER_JOB_ROWS_VIEW = """CREATE VIEW yoao_labeling_v1.video_tracker_job_rows
WITH (security_barrier = true)
AS
SELECT
    id, task_id, dataset_item_id, annotation_id, segment_id, target_class_name,
    target_tool_unit_id, created_by, status, job_kind, track_id_snapshot,
    correction_frame, model_key, direction, from_frame, to_frame, prompt,
    staged_result, revision, event_channel, celery_task_id,
    cancel_requested_at, started_at, completed_at, error_message, created_at,
    updated_at
FROM public.video_tracker_jobs"""


def _execute(statement: str) -> None:
    op.execute(
        sa.text(statement.replace(":", r"\:")).execution_options(no_parameters=True)
    )


def _statements(filename: str) -> list[str]:
    return [
        statement.strip()
        for statement in (_SQL / filename).read_text(encoding="utf-8").split(_BREAK)
        if statement.strip()
    ]


def _acl_statements(name: str) -> tuple[str, list[str]]:
    bind = op.get_bind()
    parameters = {"name": name}
    owner = bind.execute(
        sa.text(
            "SELECT pg_catalog.format('ALTER TABLE %s OWNER TO %I', "
            "CAST(:name AS text), pg_catalog.pg_get_userbyid(object.relowner)) "
            "FROM pg_catalog.pg_class AS object "
            "WHERE object.oid = pg_catalog.to_regclass(:name)"
        ),
        parameters,
    ).scalar_one()
    grants = list(
        bind.execute(
            sa.text(
                "SELECT pg_catalog.format('GRANT %s ON TABLE %s TO %s%s', "
                "privilege.privilege_type, CAST(:name AS text), "
                "CASE WHEN privilege.grantee = 0 THEN 'PUBLIC' "
                "ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(privilege.grantee)) END, "
                "CASE WHEN privilege.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) "
                "FROM pg_catalog.pg_class AS object "
                "CROSS JOIN LATERAL pg_catalog.aclexplode(object.relacl) AS privilege "
                "WHERE object.oid = pg_catalog.to_regclass(:name) "
                "AND privilege.grantee <> object.relowner "
                "ORDER BY privilege.grantor, privilege.grantee, privilege.privilege_type"
            ),
            parameters,
        ).scalars()
    )
    return owner, grants


def _restore_acl(name: str, acl: tuple[str, list[str]]) -> None:
    owner, grants = acl
    _execute(f"REVOKE ALL ON TABLE {name} FROM PUBLIC")
    _execute(owner)
    for grant in grants:
        _execute(grant)


def upgrade() -> None:
    for statement in _statements(_FORWARD):
        _execute(statement)


def downgrade() -> None:
    view_name = "yoao_labeling_v1.video_tracker_job_rows"
    acl = _acl_statements(view_name)
    _execute(f"DROP VIEW {view_name} RESTRICT")
    _execute(_PREV_VIDEO_TRACKER_JOB_ROWS_VIEW)
    _restore_acl(view_name, acl)
    for statement in _statements(_PREVIOUS):
        _execute(statement)
