"""Support multimodal 2D camera annotations, uncalibrated cameras, and camera-owned SceneTracks."""

from contextlib import contextmanager
from pathlib import Path

import sqlalchemy as sa
from alembic import op
from sqlalchemy import text

revision = "bo0550"
down_revision = "bo0549"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_SCENE_TRACK_ROWS_VIEW = "yoao_labeling_v1.scene_track_rows"
_LOCK_SCENE_TRACK_ROWS_FN = (
    "yoao_labeling_v1.lock_scene_track_rows_for_core_read(uuid[],integer)"
)
_ROUTINES = (
    "yoao_labeling_v1.annotation_statistics_command(jsonb)",
    "yoao_labeling_v1.spatial_quality_command(jsonb)",
    _LOCK_SCENE_TRACK_ROWS_FN,
)

_PREVIOUS_SENSOR_CONTEXT_CHECK = (
    "(sensor_role IS NULL AND sensor_dataset_item_id IS NULL "
    "AND sensor_visibility IS NULL AND calibration_revision IS NULL "
    "AND calibration_digest IS NULL) OR "
    "(sensor_role IS NOT NULL AND sensor_dataset_item_id IS NOT NULL "
    "AND sensor_visibility IS NOT NULL AND calibration_revision IS NOT NULL "
    "AND calibration_digest IS NOT NULL)"
)

_NEW_SENSOR_CONTEXT_CHECK = (
    "(sensor_role IS NULL AND sensor_dataset_item_id IS NULL "
    "AND sensor_visibility IS NULL AND calibration_revision IS NULL "
    "AND calibration_digest IS NULL) OR "
    "(sensor_role IS NOT NULL AND sensor_dataset_item_id IS NOT NULL "
    "AND sensor_visibility IS NOT NULL AND "
    "((calibration_revision IS NULL AND calibration_digest IS NULL) OR "
    "(calibration_revision IS NOT NULL AND calibration_digest IS NOT NULL "
    "AND calibration_revision >= 1 AND char_length(calibration_digest) = 64)))"
)

_PREVIOUS_CAMERA_MEMBER_SHAPE_CHECK = (
    "sensor_role IS NULL OR (annotation_type = 'bbox' "
    "AND geometry->>'type' = 'bbox' AND scene_track_id IS NOT NULL "
    "AND track_id IS NOT NULL)"
)

_NEW_CAMERA_MEMBER_SHAPE_CHECK = (
    "sensor_role IS NULL OR ("
    "annotation_type IN ('bbox','rotated_bbox','polygon','multi_polygon','polyline','keypoint') "
    "AND geometry->>'type' IS NOT NULL AND geometry->>'type' = annotation_type)"
)

_CAMERA_MEMBER_UNIQUE_WHERE = (
    "is_active = true AND was_cancelled = false "
    "AND scene_track_id IS NOT NULL AND sensor_role IS NOT NULL"
)

_PREV_SCENE_TRACK_ROWS_VIEW = """CREATE VIEW yoao_labeling_v1.scene_track_rows
WITH (security_barrier = true)
AS
SELECT
    id, project_id, scene_id, track_id, class_name, presence_mode, attributes,
    attributes_meta, revision, created_by, retired_at, created_at, updated_at
FROM public.scene_tracks"""

_PREV_LOCK_SCENE_TRACK_ROWS_FN = """CREATE FUNCTION yoao_labeling_v1.lock_scene_track_rows_for_core_read(
    p_track_ids uuid[], p_limit integer
)
RETURNS SETOF yoao_labeling_v1.scene_track_rows
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC'
AS $function$
BEGIN
    IF p_track_ids IS NULL OR p_limit IS NULL OR p_limit < 0 THEN
        RAISE EXCEPTION 'Invalid Labeling export lock arguments' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
    SELECT t.id, t.project_id, t.scene_id, t.track_id, t.class_name,
           t.presence_mode, t.attributes, t.attributes_meta, t.revision,
           t.created_by, t.retired_at, t.created_at, t.updated_at
    FROM public.scene_tracks AS t
    WHERE t.id = ANY(p_track_ids)
    ORDER BY t.id
    LIMIT p_limit
    FOR UPDATE NOWAIT;
END;
$function$"""


@contextmanager
def _routine_ddl():
    bind = op.get_bind()
    grants: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    owners = [
        bind.execute(
            text(
                "SELECT p.pronamespace::regnamespace::text, pg_get_userbyid(p.proowner), "
                "has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
                "FROM pg_proc AS p WHERE oid = CAST(:routine AS regprocedure)"
            ),
            {"routine": routine},
        ).one()
        for routine in _ROUTINES
    ]
    owners.append(
        bind.execute(
            text(
                "SELECT c.relnamespace::regnamespace::text, pg_get_userbyid(c.relowner), "
                "has_schema_privilege(c.relowner, c.relnamespace, 'CREATE') "
                "FROM pg_class AS c WHERE oid = pg_catalog.to_regclass(:view_name)"
            ),
            {"view_name": _SCENE_TRACK_ROWS_VIEW},
        ).one()
    )
    for schema, owner, can_create in owners:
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


def _acl_statements(kind: str, name: str) -> tuple[str, list[str]]:
    bind = op.get_bind()
    catalog, owner_column, acl_column, resolver = (
        ("pg_class", "relowner", "relacl", "to_regclass")
        if kind == "TABLE"
        else ("pg_proc", "proowner", "proacl", "to_regprocedure")
    )
    parameters = {"name": name, "kind": kind}
    owner = bind.execute(
        text(
            f"SELECT pg_catalog.format('ALTER %s %s OWNER TO %I', "
            f"CAST(:kind AS text), CAST(:name AS text), "
            f"pg_catalog.pg_get_userbyid(object.{owner_column})) "
            f"FROM pg_catalog.{catalog} AS object "
            f"WHERE object.oid = pg_catalog.{resolver}(:name)"
        ),
        parameters,
    ).scalar_one()
    grants = list(
        bind.execute(
            text(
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
                text(
                    "SELECT pg_catalog.format('GRANT %s (%I) ON TABLE %s TO %s%s', "
                    "privilege.privilege_type, attribute.attname, CAST(:name AS text), "
                    "CASE WHEN privilege.grantee = 0 THEN 'PUBLIC' "
                    "ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(privilege.grantee)) END, "
                    "CASE WHEN privilege.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) "
                    "FROM pg_catalog.pg_attribute AS attribute "
                    "CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS privilege "
                    "WHERE attribute.attrelid = pg_catalog.to_regclass(:name) "
                    "AND attribute.attnum > 0 AND NOT attribute.attisdropped "
                    "AND attribute.attname <> 'owner_sensor_role' "
                    "ORDER BY privilege.grantor, privilege.grantee, attribute.attnum"
                ),
                {"name": name},
            ).scalars()
        )
    return owner, grants


def _restore_acl(kind: str, name: str, saved: tuple[str, list[str]]) -> None:
    bind = op.get_bind()
    bind.exec_driver_sql(f"REVOKE ALL ON {kind} {name} FROM PUBLIC")
    owner, grants = saved
    bind.exec_driver_sql(owner)
    for statement in grants:
        bind.exec_driver_sql(statement)


def _execute(filename: str) -> None:
    sql = (_SQL / filename).read_text(encoding="utf-8")
    for statement in sql.split("-- aap-statement-break"):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement)


def upgrade() -> None:
    op.add_column(
        "scene_tracks",
        sa.Column("owner_sensor_role", sa.String(50), nullable=True),
    )
    op.create_check_constraint(
        "ck_scene_tracks_owner_sensor_role",
        "scene_tracks",
        "owner_sensor_role IS NULL OR owner_sensor_role LIKE 'camera_%'",
    )
    op.create_index(
        "ix_scene_tracks_scene_owner_role",
        "scene_tracks",
        ["scene_id", "owner_sensor_role"],
    )

    op.drop_constraint(
        "ck_annotations_sensor_context_complete", "annotations", type_="check"
    )
    op.create_check_constraint(
        "ck_annotations_sensor_context_complete",
        "annotations",
        _NEW_SENSOR_CONTEXT_CHECK,
    )

    op.drop_constraint(
        "ck_annotations_camera_member_shape", "annotations", type_="check"
    )
    op.create_check_constraint(
        "ck_annotations_camera_member_shape",
        "annotations",
        _NEW_CAMERA_MEMBER_SHAPE_CHECK,
    )

    op.drop_index("uq_annotations_camera_member_active", table_name="annotations")
    op.create_index(
        "uq_annotations_camera_member_active",
        "annotations",
        ["task_id", "scene_track_id", "sensor_role", "annotation_type"],
        unique=True,
        postgresql_where=sa.text(_CAMERA_MEMBER_UNIQUE_WHERE),
    )

    with _routine_ddl():
        _execute("0550_multimodal_camera_2d_annotations.sql")


def downgrade() -> None:
    objects = [
        ("TABLE", _SCENE_TRACK_ROWS_VIEW),
        ("FUNCTION", _LOCK_SCENE_TRACK_ROWS_FN),
    ]
    acls = {key: _acl_statements(*key) for key in objects}

    with _routine_ddl():
        _execute("0550_multimodal_camera_2d_annotations.previous.sql")
        bind = op.get_bind()
        bind.exec_driver_sql(f"DROP FUNCTION {_LOCK_SCENE_TRACK_ROWS_FN} RESTRICT")
        bind.exec_driver_sql(f"DROP VIEW {_SCENE_TRACK_ROWS_VIEW} RESTRICT")
        bind.exec_driver_sql(_PREV_SCENE_TRACK_ROWS_VIEW)
        bind.exec_driver_sql(_PREV_LOCK_SCENE_TRACK_ROWS_FN)
        for key in objects:
            _restore_acl(*key, acls[key])

    op.drop_index("uq_annotations_camera_member_active", table_name="annotations")
    op.create_index(
        "uq_annotations_camera_member_active",
        "annotations",
        ["task_id", "scene_track_id", "sensor_role"],
        unique=True,
        postgresql_where=sa.text(_CAMERA_MEMBER_UNIQUE_WHERE),
    )

    op.drop_constraint(
        "ck_annotations_camera_member_shape", "annotations", type_="check"
    )
    op.create_check_constraint(
        "ck_annotations_camera_member_shape",
        "annotations",
        _PREVIOUS_CAMERA_MEMBER_SHAPE_CHECK,
    )

    op.drop_constraint(
        "ck_annotations_sensor_context_complete", "annotations", type_="check"
    )
    op.create_check_constraint(
        "ck_annotations_sensor_context_complete",
        "annotations",
        _PREVIOUS_SENSOR_CONTEXT_CHECK,
    )

    op.drop_index("ix_scene_tracks_scene_owner_role", table_name="scene_tracks")
    op.drop_constraint(
        "ck_scene_tracks_owner_sensor_role", "scene_tracks", type_="check"
    )
    op.drop_column("scene_tracks", "owner_sensor_role")
