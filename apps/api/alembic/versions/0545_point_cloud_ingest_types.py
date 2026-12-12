"""Classify point-cloud originals and keep native image leases under their job owner."""

from alembic import op
from sqlalchemy import text

revision = "bo0545"
down_revision = "bo0544"
branch_labels = depends_on = None

_TABLE = "public.dataset_upload_intents"
_CONSTRAINT = "dataset_upload_intents_file_type_check"
_OLD_TYPES = "'image', 'video', 'other'"
_NEW_TYPES = "'image', 'video', 'point_cloud', 'other'"
_MIME_IMAGE = "WHEN p_content_type LIKE 'image/%' THEN 'image'"
_ZIP_IMAGE = (
    "WHEN pg_catalog.left(p_value ->> 'content_type', 6) = 'image/' THEN 'image'"
)
_OLD_EXTENSIONS = "('pcd', 'bin', 'las', 'ply')"
_NEW_EXTENSIONS = "('pcd', 'bin', 'las', 'laz', 'ply')"
_EXPIRED = (
    "(g.status = 'building' AND g.lease_expires_at IS NOT NULL AND g.lease_expires_at <= p_now)\n"
    "           OR (g.status = 'pending' AND g.updated_at <= p_now - interval '30 minutes')"
)
_ROUTINE_CHANGES = (
    (
        "yoao_assets_v1.reap_expired_image_pyramid_generations(timestamptz,integer)",
        f"WHERE {_EXPIRED}",
        f"WHERE g.job_id IS NULL AND ({_EXPIRED})",
    ),
    (
        "yoao_assets_v1.reserve_dataset_upload(uuid,uuid,uuid,text,text)",
        _MIME_IMAGE,
        "WHEN p_file_name ~* '[.](pcd|las|laz|ply)$' THEN 'point_cloud'\n"
        f"        {_MIME_IMAGE}",
    ),
    (
        "yoao_assets_v1._dataset_source_ingest_scan_file_type(text)",
        _OLD_EXTENSIONS,
        _NEW_EXTENSIONS,
    ),
    (
        "yoao_assets_v1._dataset_source_ingest_source_valid(jsonb,text,text)",
        _ZIP_IMAGE,
        "WHEN yoao_assets_v1._dataset_source_ingest_scan_file_type(\n"
        "                p_value ->> 'relpath'\n"
        "            ) = 'point_cloud' THEN 'point_cloud'\n"
        f"            {_ZIP_IMAGE}",
    ),
    (
        "yoao_assets_v1._dataset_import_file_type(text)",
        _OLD_EXTENSIONS,
        _NEW_EXTENSIONS,
    ),
)


def _replace_body(signature: str, old: str, new: str) -> None:
    bind = op.get_bind()
    definition, schema, owner, can_create = bind.execute(
        text(
            "SELECT pg_get_functiondef(p.oid), p.pronamespace::regnamespace::text, "
            "pg_get_userbyid(p.proowner), "
            "has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_proc AS p WHERE oid = CAST(:routine AS regprocedure)"
        ),
        {"routine": signature},
    ).one()
    if definition.count(old) != 1:
        raise RuntimeError(f"Unexpected definition for {signature}")
    quoted_owner = bind.dialect.identifier_preparer.quote(owner)
    if not can_create:
        bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {schema} TO {quoted_owner}")
    bind.exec_driver_sql(definition.replace(old, new))
    if not can_create:
        bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {schema} FROM {quoted_owner}")


def _set_upload_types(types: str) -> None:
    op.get_bind().exec_driver_sql(
        f"ALTER TABLE {_TABLE} DROP CONSTRAINT {_CONSTRAINT}, "
        f"ADD CONSTRAINT {_CONSTRAINT} CHECK (file_type IN ({types}))"
    )


def upgrade() -> None:
    _set_upload_types(_NEW_TYPES)
    for signature, old, new in _ROUTINE_CHANGES:
        _replace_body(signature, old, new)


def downgrade() -> None:
    _set_upload_types(_OLD_TYPES)
    for signature, old, new in reversed(_ROUTINE_CHANGES):
        _replace_body(signature, new, old)
