"""Project lease fence_epoch and lease_fence_epoch through learning views and lease functions."""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

revision = "bo0566"
down_revision = "bo0565"
branch_labels = depends_on = None

_ATTEMPT_FACTS_VIEW = """
CREATE OR REPLACE VIEW yoao_learning_v1._training_attempt_facts AS
SELECT id, run_id, ordinal, status, resume_from_id, executor_id, boot_id, claim_id,
       finish_request_digest, resource_id, runtime, upload_inventory, artifacts,
       observation_state, failure, native_budget, native_accounting, error_message,
       heartbeat_at, started_at, completed_at, created_at, lease_fence_epoch
FROM public.training_attempts
""".strip()

_PREVIEW_FACTS_VIEW = """
CREATE OR REPLACE VIEW yoao_learning_v1._training_preview_facts AS
SELECT id, project_id, dataset_id, creator_id, async_job_id, request_digest, request,
       input_digest, spec, storage_ref, "authorization", status, resource_id,
       executor_id, boot_id, claim_id, finish_digest, runtime, upload_inventory,
       artifacts, error_message, heartbeat_at, started_at, completed_at,
       put_expires_at, expires_at, created_at, lease_fence_epoch
FROM public.training_previews
""".strip()

_UPGRADE_LEASE_FUNCTIONS: tuple[tuple[str, str], ...] = (
    (
        "yoao_learning_v1.training_gpu_lease(text)",
        """
CREATE FUNCTION yoao_learning_v1.training_gpu_lease(p_resource text)
RETURNS TABLE (
    resource_id varchar,
    attempt_id uuid,
    executor_id varchar,
    boot_id uuid,
    runtime jsonb,
    last_seen_at timestamptz,
    fence_epoch bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
SELECT l.resource_id, l.attempt_id, l.executor_id, l.boot_id, l.runtime, l.last_seen_at, l.fence_epoch
FROM public.training_resource_leases AS l WHERE l.resource_id = p_resource;
$function$
""".strip(),
    ),
    (
        "yoao_learning_v1.training_lock_gpu_lease(text)",
        """
CREATE FUNCTION yoao_learning_v1.training_lock_gpu_lease(p_resource text)
RETURNS TABLE (
    resource_id varchar,
    attempt_id uuid,
    executor_id varchar,
    boot_id uuid,
    runtime jsonb,
    last_seen_at timestamptz,
    fence_epoch bigint
)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
INSERT INTO public.training_resource_leases (resource_id, runtime) VALUES (p_resource, '{}'::jsonb)
ON CONFLICT DO NOTHING;
SELECT l.resource_id, l.attempt_id, l.executor_id, l.boot_id, l.runtime, l.last_seen_at, l.fence_epoch
FROM public.training_resource_leases AS l WHERE l.resource_id = p_resource FOR UPDATE;
$function$
""".strip(),
    ),
    (
        "yoao_learning_v1.training_cpu_lease(text)",
        """
CREATE FUNCTION yoao_learning_v1.training_cpu_lease(p_resource text)
RETURNS TABLE (
    resource_id varchar,
    preview_id uuid,
    executor_id varchar,
    boot_id uuid,
    runtime jsonb,
    last_seen_at timestamptz,
    fence_epoch bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
SELECT l.resource_id, l.preview_id, l.executor_id, l.boot_id, l.runtime, l.last_seen_at, l.fence_epoch
FROM public.training_preview_resource_leases AS l WHERE l.resource_id = p_resource;
$function$
""".strip(),
    ),
    (
        "yoao_learning_v1.training_lock_cpu_lease(text)",
        """
CREATE FUNCTION yoao_learning_v1.training_lock_cpu_lease(p_resource text)
RETURNS TABLE (
    resource_id varchar,
    preview_id uuid,
    executor_id varchar,
    boot_id uuid,
    runtime jsonb,
    last_seen_at timestamptz,
    fence_epoch bigint
)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
INSERT INTO public.training_preview_resource_leases (resource_id, runtime) VALUES (p_resource, '{}'::jsonb)
ON CONFLICT DO NOTHING;
SELECT l.resource_id, l.preview_id, l.executor_id, l.boot_id, l.runtime, l.last_seen_at, l.fence_epoch
FROM public.training_preview_resource_leases AS l WHERE l.resource_id = p_resource FOR UPDATE;
$function$
""".strip(),
    ),
)

_DOWNGRADE_LEASE_FUNCTIONS: tuple[tuple[str, str], ...] = (
    (
        "yoao_learning_v1.training_gpu_lease(text)",
        """
CREATE FUNCTION yoao_learning_v1.training_gpu_lease(p_resource text)
RETURNS TABLE (resource_id varchar, attempt_id uuid, executor_id varchar, boot_id uuid, runtime jsonb, last_seen_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
SELECT l.resource_id, l.attempt_id, l.executor_id, l.boot_id, l.runtime, l.last_seen_at
FROM public.training_resource_leases AS l WHERE l.resource_id = p_resource;
$function$
""".strip(),
    ),
    (
        "yoao_learning_v1.training_lock_gpu_lease(text)",
        """
CREATE FUNCTION yoao_learning_v1.training_lock_gpu_lease(p_resource text)
RETURNS TABLE (resource_id varchar, attempt_id uuid, executor_id varchar, boot_id uuid, runtime jsonb, last_seen_at timestamptz)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
INSERT INTO public.training_resource_leases (resource_id, runtime) VALUES (p_resource, '{}'::jsonb)
ON CONFLICT DO NOTHING;
SELECT l.resource_id, l.attempt_id, l.executor_id, l.boot_id, l.runtime, l.last_seen_at
FROM public.training_resource_leases AS l WHERE l.resource_id = p_resource FOR UPDATE;
$function$
""".strip(),
    ),
    (
        "yoao_learning_v1.training_cpu_lease(text)",
        """
CREATE FUNCTION yoao_learning_v1.training_cpu_lease(p_resource text)
RETURNS TABLE (resource_id varchar, preview_id uuid, executor_id varchar, boot_id uuid, runtime jsonb, last_seen_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
SELECT l.resource_id, l.preview_id, l.executor_id, l.boot_id, l.runtime, l.last_seen_at
FROM public.training_preview_resource_leases AS l WHERE l.resource_id = p_resource;
$function$
""".strip(),
    ),
    (
        "yoao_learning_v1.training_lock_cpu_lease(text)",
        """
CREATE FUNCTION yoao_learning_v1.training_lock_cpu_lease(p_resource text)
RETURNS TABLE (resource_id varchar, preview_id uuid, executor_id varchar, boot_id uuid, runtime jsonb, last_seen_at timestamptz)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
INSERT INTO public.training_preview_resource_leases (resource_id, runtime) VALUES (p_resource, '{}'::jsonb)
ON CONFLICT DO NOTHING;
SELECT l.resource_id, l.preview_id, l.executor_id, l.boot_id, l.runtime, l.last_seen_at
FROM public.training_preview_resource_leases AS l WHERE l.resource_id = p_resource FOR UPDATE;
$function$
""".strip(),
    ),
)


def _replace_view_preserving_owner(view_regclass: str, ddl: str) -> None:
    bind = op.get_bind()
    schema, owner, can_create = bind.execute(
        text(
            "SELECT c.relnamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(c.relowner), "
            "pg_catalog.has_schema_privilege(c.relowner, c.relnamespace, 'CREATE') "
            "FROM pg_catalog.pg_class c WHERE c.oid = CAST(:rel AS regclass)"
        ),
        {"rel": view_regclass},
    ).one()
    preparer = bind.dialect.identifier_preparer
    quoted_owner = preparer.quote(owner)
    quoted_schema = preparer.quote(schema)
    if not can_create:
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        bind.exec_driver_sql(ddl)
    finally:
        bind.execute(text("RESET ROLE"))
        if not can_create:
            bind.execute(
                text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
            )


def _replace_function_preserving_acl(signature: str, ddl: str) -> None:
    bind = op.get_bind()
    owner = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_userbyid(p.proowner) "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:sig AS regprocedure)"
        ),
        {"sig": signature},
    ).scalar_one()
    grants = bind.execute(
        text(
            "SELECT CASE WHEN a.grantee = 0 THEN NULL ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee, "
            "a.privilege_type, a.is_grantable "
            "FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a "
            "WHERE p.oid = CAST(:sig AS regprocedure) "
            "  AND a.grantee <> p.proowner"
        ),
        {"sig": signature},
    ).all()

    preparer = bind.dialect.identifier_preparer
    quoted_owner = preparer.quote(owner)
    bind.exec_driver_sql(f"DROP FUNCTION {signature}")
    bind.exec_driver_sql(ddl)
    bind.exec_driver_sql(f"REVOKE ALL ON FUNCTION {signature} FROM PUBLIC")
    bind.exec_driver_sql(f"ALTER FUNCTION {signature} OWNER TO {quoted_owner}")
    for grantee, privilege_type, is_grantable in grants:
        target = "PUBLIC" if grantee is None else preparer.quote(grantee)
        suffix = " WITH GRANT OPTION" if is_grantable else ""
        bind.exec_driver_sql(
            f"GRANT {privilege_type} ON FUNCTION {signature} TO {target}{suffix}"
        )


def upgrade() -> None:
    _replace_view_preserving_owner(
        "yoao_learning_v1._training_attempt_facts", _ATTEMPT_FACTS_VIEW
    )
    _replace_view_preserving_owner(
        "yoao_learning_v1._training_preview_facts", _PREVIEW_FACTS_VIEW
    )
    for signature, ddl in _UPGRADE_LEASE_FUNCTIONS:
        _replace_function_preserving_acl(signature, ddl)


def downgrade() -> None:
    for signature, ddl in _DOWNGRADE_LEASE_FUNCTIONS:
        _replace_function_preserving_acl(signature, ddl)
