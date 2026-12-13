"""Extend SceneTrack, cross-frame writes, and cross-frame jobs to 2D Image Scenes."""

from contextlib import contextmanager
from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "bo0549"
down_revision = "bo0548"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_ROUTINES = (
    "yoao_labeling_v1.annotation_write_command(jsonb)",
    "yoao_labeling_v1.scene_read_query(jsonb)",
    "yoao_labeling_v1.cross_frame_write_command(jsonb)",
    "yoao_jobs_v1.active_cross_frame_job(uuid,text)",
    "yoao_jobs_v1.cross_frame_birth_identity_matches(uuid,uuid,uuid,jsonb)",
    "yoao_jobs_v1.cross_frame_job_birth(uuid,uuid,uuid,jsonb)",
    "yoao_jobs_v1.cross_frame_job_count(uuid,text)",
    "yoao_jobs_v1.cross_frame_job_page(uuid,text,integer)",
    "yoao_jobs_v1.fixture_job_dataset_scope(uuid,text,jsonb,uuid,uuid)",
    "yoao_jobs_v1.record_worker_job_dataset_scope()",
)


@contextmanager
def _routine_ddl():
    bind = op.get_bind()
    grants: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for routine in _ROUTINES:
        schema, owner, can_create = bind.execute(
            text(
                "SELECT p.pronamespace::regnamespace::text, pg_get_userbyid(p.proowner), "
                "has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
                "FROM pg_proc AS p WHERE oid = CAST(:routine AS regprocedure)"
            ),
            {"routine": routine},
        ).one()
        key = (schema, owner)
        if not can_create and key not in seen:
            target = f"{schema} TO {bind.dialect.identifier_preparer.quote(owner)}"
            bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {target}")
            grants.append(key)
            seen.add(key)
    try:
        yield
    finally:
        for schema, owner in grants:
            target = f"{schema} FROM {bind.dialect.identifier_preparer.quote(owner)}"
            bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {target}")


def _execute(filename: str) -> None:
    sql = (_SQL / filename).read_text(encoding="utf-8")
    for statement in sql.split("-- aap-statement-break"):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement)


def _backfill_2d_scene_tracks() -> None:
    op.execute(
        """
        CREATE TEMP TABLE tmp_scene_track_2d_members ON COMMIT DROP AS
        SELECT
            a.id AS annotation_id,
            a.task_id,
            a.project_id AS annotation_project_id,
            t.project_id AS task_project_id,
            a.track_id,
            a.class_name,
            COALESCE(direct_item.scene_id, linked_item.scene_id) AS scene_id,
            COALESCE(direct_item.frame_index, linked_item.frame_index) AS frame_index
        FROM public.annotations AS a
        JOIN public.tasks AS t ON t.id = a.task_id
        LEFT JOIN public.dataset_items AS direct_item
          ON direct_item.id = t.dataset_item_id
        LEFT JOIN LATERAL (
            SELECT di.scene_id, di.frame_index
            FROM public.task_dataset_item_links AS l
            JOIN public.dataset_items AS di ON di.id = l.dataset_item_id
            WHERE l.task_id = t.id AND l.role = 'primary_lidar'
            LIMIT 1
        ) AS linked_item ON TRUE
        WHERE a.is_active IS TRUE
          AND a.was_cancelled IS FALSE
          AND a.sensor_role IS NULL
          AND a.track_id IS NOT NULL
          AND a.scene_track_id IS NULL
          AND (a.geometry ->> 'type') IN (
              'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint'
          )
        """
    )
    op.execute(
        """
        CREATE TEMP TABLE tmp_legal_scene_tracks_2d ON COMMIT DROP AS
        SELECT
            task_project_id AS project_id,
            track_id,
            (array_agg(scene_id ORDER BY scene_id))[1] AS scene_id,
            (array_agg(class_name ORDER BY class_name))[1] AS class_name,
            MIN(frame_index) AS start_frame,
            MAX(frame_index) AS end_frame
        FROM tmp_scene_track_2d_members
        GROUP BY task_project_id, track_id
        HAVING COUNT(*) FILTER (
                   WHERE annotation_project_id IS NULL
                      OR annotation_project_id <> task_project_id
                      OR scene_id IS NULL
                      OR frame_index IS NULL
               ) = 0
           AND COUNT(DISTINCT scene_id) = 1
           AND COUNT(DISTINCT class_name) = 1
           AND COUNT(*) = COUNT(DISTINCT frame_index)
        """
    )
    op.execute(
        """
        INSERT INTO public.scene_tracks (
            id, project_id, scene_id, track_id, class_name,
            attributes, attributes_meta, revision
        )
        SELECT
            gen_random_uuid(), project_id, scene_id, track_id, class_name,
            '{}'::jsonb, '{}'::jsonb, 1
        FROM tmp_legal_scene_tracks_2d
        ON CONFLICT (project_id, scene_id, track_id) DO NOTHING
        """
    )
    op.execute(
        """
        INSERT INTO public.scene_track_intervals (
            id, scene_track_id, start_frame, end_frame, source, version
        )
        SELECT
            gen_random_uuid(), st.id, legal.start_frame, legal.end_frame,
            'legacy_envelope', 1
        FROM tmp_legal_scene_tracks_2d AS legal
        JOIN public.scene_tracks AS st
          ON st.project_id = legal.project_id
         AND st.scene_id = legal.scene_id
         AND st.track_id = legal.track_id
        WHERE st.class_name = legal.class_name
          AND st.retired_at IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.scene_track_intervals AS existing
              WHERE existing.scene_track_id = st.id
          )
        """
    )
    op.execute(
        """
        UPDATE public.annotations AS a
        SET scene_track_id = st.id
        FROM tmp_scene_track_2d_members AS member
        JOIN tmp_legal_scene_tracks_2d AS legal
          ON legal.project_id = member.task_project_id
         AND legal.scene_id = member.scene_id
         AND legal.track_id = member.track_id
        JOIN public.scene_tracks AS st
          ON st.project_id = legal.project_id
         AND st.scene_id = legal.scene_id
         AND st.track_id = legal.track_id
        WHERE a.id = member.annotation_id
          AND a.scene_track_id IS NULL
          AND st.class_name = member.class_name
          AND st.retired_at IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.annotations AS existing
              WHERE existing.task_id = a.task_id
                AND existing.scene_track_id = st.id
                AND existing.sensor_role IS NULL
                AND existing.is_active IS TRUE
                AND existing.was_cancelled IS FALSE
                AND existing.id <> a.id
          )
        """
    )


def upgrade() -> None:
    with _routine_ddl():
        _execute("0549_scene_track_2d_and_cross_frame_jobs.sql")
    _backfill_2d_scene_tracks()


def downgrade() -> None:
    with _routine_ddl():
        _execute("0549_scene_track_2d_and_cross_frame_jobs.previous.sql")
