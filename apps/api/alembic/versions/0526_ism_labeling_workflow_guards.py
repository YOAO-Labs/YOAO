"""ISM-07: Explicit Task submission/review state, TaskBatch guards, and VideoSegment invariants."""

from pathlib import Path

from alembic import op
import sqlalchemy as sa

revision = "bo0526"
down_revision = "bo0525"
branch_labels = depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"
_TASK_ROWS_FUNCTIONS = (
    "lock_task_for_core_read(uuid,text,boolean,uuid)",
    "lock_task_rows_for_core_read(uuid[],uuid,uuid)",
    "lock_task_rows_for_core_read_share(uuid[],uuid,uuid)",
    "lock_active_learning_feedback_task_rows(uuid,uuid[])",
)

_PREV_TASK_ROWS_VIEW = """CREATE VIEW yoao_labeling_v1.task_rows
WITH (security_barrier = true)
AS
SELECT
    id, project_id, dataset_item_id, display_id, file_name, file_path, file_type,
    media_source_generation, media_object_identity, media_source_drifted, tags,
    status, assignee_id, assignee_is_override, assigned_at, is_labeled, overlap,
    total_annotations, total_predictions, precomputed_agreement, sequence_order,
    thumbnail_path, blurhash, batch_id, version, submitted_at, reviewer_id,
    reviewer_is_override, reviewer_claimed_at, review_round_id,
    first_review_eligible, first_reviewed_at, first_review_result,
    first_review_contributor_ids, annotation_contributor_ids,
    review_contributor_ids, review_submitter_id, reviewed_at, reject_reason,
    reject_reason_type, skip_reason, skipped_at, reopened_count, last_reopened_at,
    created_at, updated_at, thumbnail_output_id, original_id
FROM public.tasks"""


def _statements(filename: str) -> list[str]:
    return [
        statement.strip()
        for statement in (_SQL_DIR / filename)
        .read_text(encoding="utf-8")
        .split("-- aap-statement-break")
        if statement.strip()
    ]


def _execute(statement: str) -> None:
    op.execute(sa.text(statement).execution_options(no_parameters=True))


def _acl_statements(kind: str, name: str) -> tuple[str, list[str]]:
    bind = op.get_bind()
    catalog, owner_column, acl_column, resolver = (
        ("pg_class", "relowner", "relacl", "to_regclass")
        if kind == "TABLE"
        else ("pg_proc", "proowner", "proacl", "to_regprocedure")
    )
    parameters = {"name": name, "kind": kind}
    owner = bind.execute(
        sa.text(
            f"SELECT pg_catalog.format('ALTER %s %s OWNER TO %I', "
            f"CAST(:kind AS text), CAST(:name AS text), pg_catalog.pg_get_userbyid(object.{owner_column})) "
            f"FROM pg_catalog.{catalog} AS object "
            f"WHERE object.oid = pg_catalog.{resolver}(:name)"
        ),
        parameters,
    ).scalar_one()
    grants = list(
        bind.execute(
            sa.text(
                "SELECT pg_catalog.format('GRANT %s ON %s %s TO %s%s', "
                "privilege.privilege_type, CAST(:kind AS text), CAST(:name AS text), "
                "CASE WHEN privilege.grantee = 0 THEN 'PUBLIC' "
                "ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(privilege.grantee)) END, "
                "CASE WHEN privilege.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) "
                f"FROM pg_catalog.{catalog} AS object "
                f"CROSS JOIN LATERAL pg_catalog.aclexplode(object.{acl_column}) AS privilege "
                f"WHERE object.oid = pg_catalog.{resolver}(:name) "
                f"AND privilege.grantee <> object.{owner_column} "
                "ORDER BY privilege.grantor, privilege.grantee, privilege.privilege_type"
            ),
            parameters,
        ).scalars()
    )
    if kind == "TABLE":
        grants.extend(
            bind.execute(
                sa.text(
                    "SELECT pg_catalog.format('GRANT %s (%I) ON TABLE %s TO %s%s', "
                    "privilege.privilege_type, attribute.attname, CAST(:name AS text), "
                    "CASE WHEN privilege.grantee = 0 THEN 'PUBLIC' "
                    "ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(privilege.grantee)) END, "
                    "CASE WHEN privilege.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) "
                    "FROM pg_catalog.pg_attribute AS attribute "
                    "CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS privilege "
                    "WHERE attribute.attrelid = pg_catalog.to_regclass(:name) "
                    "AND attribute.attnum > 0 AND NOT attribute.attisdropped "
                    "AND attribute.attname NOT IN ('submission_kind', 'review_outcome') "
                    "ORDER BY privilege.grantor, privilege.grantee, attribute.attnum"
                ),
                {"name": name},
            ).scalars()
        )
    return owner, grants


def _restore_acl(kind: str, name: str, saved: tuple[str, list[str]]) -> None:
    catalog, owner_column, acl_column, resolver = (
        ("pg_class", "relowner", "relacl", "to_regclass")
        if kind == "TABLE"
        else ("pg_proc", "proowner", "proacl", "to_regprocedure")
    )
    bind = op.get_bind()
    revokes = (
        bind.execute(
            sa.text(
                "SELECT DISTINCT pg_catalog.format('REVOKE ALL ON %s %s FROM %s CASCADE', "
                "CAST(:kind AS text), CAST(:name AS text), CASE WHEN privilege.grantee = 0 THEN 'PUBLIC' "
                "ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(privilege.grantee)) END) "
                f"FROM pg_catalog.{catalog} AS object "
                f"CROSS JOIN LATERAL pg_catalog.aclexplode(object.{acl_column}) AS privilege "
                f"WHERE object.oid = pg_catalog.{resolver}(:name) "
                f"AND privilege.grantee <> object.{owner_column}"
            ),
            {"kind": kind, "name": name},
        )
        .scalars()
        .all()
    )
    for statement in revokes:
        bind.exec_driver_sql(statement)
    owner, grants = saved
    bind.exec_driver_sql(owner)
    for statement in grants:
        bind.exec_driver_sql(statement)


def upgrade() -> None:
    op.add_column("tasks", sa.Column("submission_kind", sa.String(20), nullable=True))
    op.add_column("tasks", sa.Column("review_outcome", sa.String(20), nullable=True))

    for stmt in (
        """
        UPDATE public.tasks
        SET status = 'pending'
        WHERE status IS NULL
           OR status NOT IN ('uploading', 'pending', 'in_progress', 'review', 'completed', 'rejected')
        """,
        """
        UPDATE public.tasks
        SET reopened_count = 0
        WHERE reopened_count < 0
        """,
        """
        UPDATE public.tasks
        SET submission_kind = CASE
                WHEN status IN ('review', 'completed', 'rejected') THEN
                    CASE
                        WHEN skipped_at IS NOT NULL AND submitted_at IS NOT NULL AND skipped_at = submitted_at
                        THEN 'skipped'
                        ELSE 'annotated'
                    END
                ELSE NULL
            END,
            review_outcome = CASE
                WHEN status = 'completed' THEN 'approved'
                WHEN status = 'rejected' THEN 'rejected'
                ELSE NULL
            END
        """,
        """
        UPDATE public.task_batches
        SET status = 'draft'
        WHERE status IS NULL
           OR status NOT IN ('draft', 'active', 'pre_annotated', 'annotating', 'reviewing', 'approved', 'rejected', 'archived')
        """,
        """
        UPDATE public.task_batches
        SET total_tasks = GREATEST(total_tasks, 0),
            completed_tasks = GREATEST(completed_tasks, 0),
            review_tasks = GREATEST(review_tasks, 0),
            approved_tasks = GREATEST(approved_tasks, 0),
            rejected_tasks = GREATEST(rejected_tasks, 0)
        """,
        """
        UPDATE public.task_batches
        SET admin_lock_reason = NULL,
            admin_locked_at = NULL,
            admin_locked_by = NULL
        WHERE admin_locked IS FALSE
          AND (admin_lock_reason IS NOT NULL OR admin_locked_at IS NOT NULL OR admin_locked_by IS NOT NULL)
        """,
        """
        UPDATE public.video_segments
        SET status = 'open'
        WHERE status IS NULL
           OR status NOT IN ('open', 'assigned', 'locked', 'completed')
        """,
        """
        UPDATE public.video_segments
        SET locked_by = NULL,
            locked_at = NULL,
            lock_expires_at = NULL
        WHERE status = 'completed'
           OR locked_by IS NULL
           OR lock_expires_at IS NULL
        """,
        """
        UPDATE public.video_segments
        SET status = CASE WHEN assignee_id IS NOT NULL THEN 'assigned' ELSE 'open' END
        WHERE status = 'locked'
          AND (locked_by IS NULL OR lock_expires_at IS NULL)
        """,
    ):
        _execute(stmt)

    op.create_check_constraint(
        "ck_tasks_status",
        "tasks",
        "status IN ('uploading', 'pending', 'in_progress', 'review', 'completed', 'rejected')",
    )
    op.create_check_constraint(
        "ck_tasks_submission_kind",
        "tasks",
        "submission_kind IS NULL OR submission_kind IN ('annotated', 'skipped')",
    )
    op.create_check_constraint(
        "ck_tasks_review_outcome",
        "tasks",
        "review_outcome IS NULL OR review_outcome IN ('approved', 'rejected')",
    )
    op.create_check_constraint(
        "ck_tasks_pending_clean",
        "tasks",
        "status <> 'pending' OR (submission_kind IS NULL AND review_outcome IS NULL)",
    )
    op.create_check_constraint(
        "ck_tasks_review_outcome_status",
        "tasks",
        "(review_outcome IS NULL) "
        "OR (review_outcome = 'approved' AND status = 'completed') "
        "OR (review_outcome = 'rejected' AND status = 'rejected')",
    )
    op.create_check_constraint(
        "ck_tasks_skipped_kind",
        "tasks",
        "submission_kind IS DISTINCT FROM 'skipped' OR skipped_at IS NOT NULL",
    )
    op.create_check_constraint(
        "ck_tasks_reopened_count",
        "tasks",
        "reopened_count >= 0",
    )

    op.create_check_constraint(
        "ck_task_batches_status",
        "task_batches",
        "status IN ('draft', 'active', 'pre_annotated', 'annotating', 'reviewing', 'approved', 'rejected', 'archived')",
    )
    op.create_check_constraint(
        "ck_task_batches_counters_nonneg",
        "task_batches",
        "total_tasks >= 0 AND completed_tasks >= 0 AND review_tasks >= 0 "
        "AND approved_tasks >= 0 AND rejected_tasks >= 0",
    )
    op.create_check_constraint(
        "ck_task_batches_admin_lock_fields",
        "task_batches",
        "admin_locked IS TRUE "
        "OR (admin_lock_reason IS NULL AND admin_locked_at IS NULL AND admin_locked_by IS NULL)",
    )

    op.create_check_constraint(
        "ck_video_segments_status",
        "video_segments",
        "status IN ('open', 'assigned', 'locked', 'completed')",
    )
    op.create_check_constraint(
        "ck_video_segments_frame_bounds",
        "video_segments",
        "segment_index >= 0 AND start_frame >= 0 AND end_frame >= start_frame",
    )
    op.create_check_constraint(
        "ck_video_segments_lock_fields",
        "video_segments",
        "((locked_by IS NULL AND locked_at IS NULL AND lock_expires_at IS NULL) "
        "OR (locked_by IS NOT NULL AND lock_expires_at IS NOT NULL)) "
        "AND (status <> 'completed' OR locked_by IS NULL) "
        "AND (status <> 'locked' OR (locked_by IS NOT NULL AND lock_expires_at IS NOT NULL))",
    )

    for statement in _statements("0526_ism_labeling_workflow_guards.sql"):
        _execute(statement)


def downgrade() -> None:
    objects = [
        ("TABLE", "yoao_labeling_v1.task_rows"),
        *(("FUNCTION", f"yoao_labeling_v1.{sig}") for sig in _TASK_ROWS_FUNCTIONS),
    ]
    acls = {key: _acl_statements(*key) for key in objects}

    for statement in _statements("0526_ism_labeling_workflow_guards.previous.sql"):
        _execute(statement)

    for sig in _TASK_ROWS_FUNCTIONS:
        _execute(f"DROP FUNCTION yoao_labeling_v1.{sig} RESTRICT")
    _execute("DROP VIEW yoao_labeling_v1.task_rows RESTRICT")
    _execute(_PREV_TASK_ROWS_VIEW)

    upgraded_statements = _statements("0526_ism_labeling_workflow_guards.sql")
    for stmt in upgraded_statements:
        if stmt.lstrip().startswith(
            "CREATE OR REPLACE FUNCTION yoao_labeling_v1.lock_"
        ):
            _execute(
                stmt.replace(
                    "task.thumbnail_output_id, task.original_id, task.submission_kind, task.review_outcome",
                    "task.thumbnail_output_id, task.original_id",
                )
            )
    for key in objects:
        _restore_acl(*key, acls[key])

    op.drop_constraint("ck_video_segments_lock_fields", "video_segments", type_="check")
    op.drop_constraint(
        "ck_video_segments_frame_bounds", "video_segments", type_="check"
    )
    op.drop_constraint("ck_video_segments_status", "video_segments", type_="check")

    op.drop_constraint(
        "ck_task_batches_admin_lock_fields", "task_batches", type_="check"
    )
    op.drop_constraint("ck_task_batches_counters_nonneg", "task_batches", type_="check")
    op.drop_constraint("ck_task_batches_status", "task_batches", type_="check")

    op.drop_constraint("ck_tasks_reopened_count", "tasks", type_="check")
    op.drop_constraint("ck_tasks_skipped_kind", "tasks", type_="check")
    op.drop_constraint("ck_tasks_review_outcome_status", "tasks", type_="check")
    op.drop_constraint("ck_tasks_pending_clean", "tasks", type_="check")
    op.drop_constraint("ck_tasks_review_outcome", "tasks", type_="check")
    op.drop_constraint("ck_tasks_submission_kind", "tasks", type_="check")
    op.drop_constraint("ck_tasks_status", "tasks", type_="check")

    op.drop_column("tasks", "review_outcome")
    op.drop_column("tasks", "submission_kind")
