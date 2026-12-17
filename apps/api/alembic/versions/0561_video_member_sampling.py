"""Freeze FPS sampling on each accepted video member."""

from alembic import op
from sqlalchemy import text

revision = "bo0561"
down_revision = "bo0560"
branch_labels = depends_on = None


def _validate_fps(arg: str) -> str:
    return f"""BEGIN
    IF {arg} ? 'target_fps' THEN
        IF pg_catalog.jsonb_typeof({arg} -> 'target_fps') IS DISTINCT FROM 'number'
           OR ({arg} ->> 'target_fps')::double precision <= 0
           OR {arg} #>> '{{sampling,step}}' IS DISTINCT FROM '1' THEN
            RETURN false;
        END IF;
        {arg} := {arg} - 'target_fps';
    END IF;"""


_SAMPLING = "v_manifest.selection -> 'sampling'"
_MEMBER_SAMPLING = """(CASE WHEN v_member.sampling_step IS NULL THEN v_manifest.selection -> 'sampling'
            ELSE pg_catalog.jsonb_set(v_manifest.selection -> 'sampling','{step}',pg_catalog.to_jsonb(v_member.sampling_step)) END)"""
_CAPTURE = "INSERT INTO public.asset_accepted_video_members(job_id,ordinal"
_CAPTURE_FPS = """v_member.sampling_step := NULL;
        IF p_selection ? 'target_fps' THEN
            v_member.sampling_step := 1;
            IF v_error IS NULL AND pg_catalog.jsonb_typeof(v_item.metadata #> '{video,fps}') = 'number' THEN
                v_member.sampling_step := GREATEST(1, pg_catalog.round(
                    (v_item.metadata #>> '{video,fps}')::double precision /
                    (p_selection ->> 'target_fps')::double precision
                ))::integer;
            END IF;
        END IF;
        INSERT INTO public.asset_accepted_video_members(sampling_step,job_id,ordinal"""
_SEED = "IF p_selection -> 'task_ids' <> 'null'::jsonb THEN"
_SEED_FPS = (
    """IF p_selection ? 'target_fps' THEN
        v_fields := v_fields || ARRAY[pg_catalog.encode(pg_catalog.float8send(
            (p_selection ->> 'target_fps')::double precision), 'hex')];
    END IF;
    """
    + _SEED
)
_MEMBER = "public.asset_accepted_video_members"
_ROUTINES = {
    "yoao_assets_v1._video_input_selection_valid(jsonb)": (
        ("BEGIN", _validate_fps("p_data")),
    ),
    "yoao_jobs_v1._video_input_selection_valid(jsonb)": (
        ("BEGIN", _validate_fps("p_selection")),
    ),
    "yoao_labeling_v1._video_input_manifest_selection_valid(jsonb)": (
        ("BEGIN", _validate_fps("p_selection")),
    ),
    "yoao_assets_v1._video_input_selection_seed(uuid,uuid,uuid,jsonb,bigint,bigint)": (
        (_SEED, _SEED_FPS),
    ),
    f"yoao_assets_v1._video_input_capture_digest(text,{_MEMBER})": (
        (
            "(p_row).capture_error])",
            """(p_row).capture_error] ||
            CASE WHEN (p_row).sampling_step IS NULL THEN ARRAY[]::text[]
                 ELSE ARRAY[(p_row).sampling_step::text] END)""",
        ),
    ),
    f"yoao_assets_v1._video_input_member({_MEMBER})": (
        (
            "'error',(p_row).error_code)",
            """'error',(p_row).error_code)
        || CASE WHEN (p_row).sampling_step IS NULL THEN '{}'::jsonb
                ELSE pg_catalog.jsonb_build_object('sampling_step',(p_row).sampling_step) END""",
        ),
    ),
    "yoao_assets_v1.capture_accepted_video_manifest(uuid,uuid,uuid,jsonb)": (
        (
            "item.media_timetable_revision,item.media_object_identity",
            "item.media_timetable_revision,item.media_object_identity,item.metadata",
        ),
        (
            "v_item.media_timetable_revision,v_item.media_object_identity",
            "v_item.media_timetable_revision,v_item.media_object_identity,v_item.metadata",
        ),
        (_CAPTURE, _CAPTURE_FPS),
        (
            "VALUES(p_job_id,v_seen,v_previous",
            "VALUES(v_member.sampling_step,p_job_id,v_seen,v_previous",
        ),
    ),
    "yoao_assets_v1.prepare_accepted_video_member(uuid,uuid,uuid,text,bigint,uuid,text,bigint,jsonb,text)": (
        (_SAMPLING, _MEMBER_SAMPLING),
    ),
    "yoao_assets_v1._video_input_complete_member(uuid,text,text)": (
        (
            "v_manifest.project_id <> v_input.project_id OR v_manifest.selection -> 'sampling' IS DISTINCT FROM v_input.sampling THEN",
            "v_manifest.project_id <> v_input.project_id THEN",
        ),
        (
            "IF NOT FOUND OR (v_member.task - 'batch_id')",
            f"IF NOT FOUND OR {_MEMBER_SAMPLING} IS DISTINCT FROM v_input.sampling\n       OR (v_member.task - 'batch_id')",
        ),
    ),
    "yoao_assets_v1.seal_accepted_video_manifest(uuid,uuid,uuid,text)": (
        (_SAMPLING, _MEMBER_SAMPLING),
    ),
}


def _replace_routines(*, downgrade: bool) -> None:
    bind = op.get_bind()
    for signature, changes in _ROUTINES.items():
        definition, schema, owner, can_create = bind.execute(
            text(
                "SELECT pg_catalog.pg_get_functiondef(p.oid), p.pronamespace::regnamespace::text, "
                "pg_catalog.pg_get_userbyid(p.proowner), "
                "pg_catalog.has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
                "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
            ),
            {"signature": signature},
        ).one()
        for before, after in changes:
            if downgrade:
                before, after = after, before
            if definition.count(before) != 1:
                raise RuntimeError(
                    f"Unexpected video sampling contract for {signature}"
                )
            definition = definition.replace(before, after, 1)
        owner = bind.dialect.identifier_preparer.quote(owner)
        if not can_create:
            bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {schema} TO {owner}")
        bind.exec_driver_sql(definition)
        if not can_create:
            bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {schema} FROM {owner}")


def upgrade() -> None:
    op.execute(
        f"ALTER TABLE {_MEMBER} ADD COLUMN sampling_step integer CHECK (sampling_step >= 1)"
    )
    _replace_routines(downgrade=False)


def downgrade() -> None:
    op.execute(
        f"LOCK TABLE {_MEMBER}, public.asset_accepted_video_manifests IN ACCESS EXCLUSIVE MODE"
    )
    if op.get_bind().scalar(
        text(
            "SELECT EXISTS (SELECT FROM public.asset_accepted_video_manifests WHERE selection ? 'target_fps')"
        )
    ):
        raise RuntimeError("Cannot downgrade retained FPS video manifests")
    _replace_routines(downgrade=True)
    op.execute(f"ALTER TABLE {_MEMBER} DROP COLUMN sampling_step")
