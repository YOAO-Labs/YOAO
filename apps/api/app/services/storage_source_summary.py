"""Bounded navigation over visible sources and their retained job attempts."""

from sqlalchemy import func, select, text

from app.core.cursor import (
    CREATED_ID_DESC_ORDER,
    decode_created_uuid_cursor,
    encode_created_cursor,
    keyset_after,
    slice_cursor_page,
)
from app.services import dataset_source_access as access
from app.services import storage_location
from app.services.assets_dataset_data import visible_sources
from app.services.jobs_domain_query_data import JobsDomainQueryPostgresData
from app.services.storage_source_diagnostics import diagnostics
from app.services.storage_source_usage import read_usage
from app.services.dataset_scan_data import external_protection


async def summary(
    db,
    location_id,
    actor,
    *,
    limit,
    cursor=None,
    jobs_limit,
    jobs_cursor=None,
    include_total=None,
):
    actor = await access.require_manager(db, actor.id)
    location = await storage_location.get_visible(db, location_id, actor)
    usage = await read_usage(db, location, actor)
    sources = visible_sources(actor.id, location_id=location_id)
    sources_want_total = (cursor is None) if include_total is None else include_total
    jobs_want_total = (jobs_cursor is None) if include_total is None else include_total
    totals = (
        await db.execute(
            select(func.count(), func.count(func.distinct(sources.c.dataset_id)))
        )
    ).one()
    source_query = select(sources)
    if cursor is not None:
        after_created_at, after_id = decode_created_uuid_cursor(cursor)
        source_query = source_query.where(
            keyset_after(
                [(sources.c.created_at, after_created_at, "desc", False)],
                sources.c.id,
                after_id,
                tie_direction="desc",
            )
        )
    raw_rows = (
        await db.execute(
            source_query.order_by(
                sources.c.created_at.desc(), sources.c.id.desc()
            ).limit(limit + 1)
        )
    ).all()
    sliced_sources = slice_cursor_page(
        raw_rows,
        limit,
        lambda row: encode_created_cursor(
            row.created_at, row.id, order=CREATED_ID_DESC_ORDER
        ),
    )
    rows = sliced_sources.items
    dataset_ids = {source.dataset_id for source in rows if source.dataset_id}
    names = dict(
        (
            await db.execute(
                text(
                    "SELECT * FROM yoao_assets_v1.directory_dataset_names("
                    "CAST(:actor_id AS uuid), CAST(:location_id AS uuid), CAST(:ids AS uuid[]))"
                ),
                {
                    "actor_id": actor.id,
                    "location_id": location_id,
                    "ids": list(dataset_ids),
                },
            )
        ).all()
    )
    evidence = await diagnostics(db, [source.id for source in rows], actor)
    jobs = JobsDomainQueryPostgresData(db)
    job_after_created_at = None
    job_after_id = None
    if jobs_cursor is not None:
        job_after_created_at, job_after_id = decode_created_uuid_cursor(jobs_cursor)
    job_total = (
        await jobs.directory_job_total(actor.id, location_id)
        if jobs_want_total
        else None
    )
    raw_job_rows = await jobs.directory_job_page_cursor(
        actor.id,
        location_id,
        jobs_limit,
        after_created_at=job_after_created_at,
        after_id=job_after_id,
    )
    sliced_jobs = slice_cursor_page(
        raw_job_rows,
        jobs_limit,
        lambda row: encode_created_cursor(
            row["created_at"], row["id"], order=CREATED_ID_DESC_ORDER
        ),
    )
    return {
        "location_id": location_id,
        "usage": usage,
        "items": [
            {
                "source_id": source.id,
                "source_name": source.name,
                "dataset_id": source.dataset_id,
                "dataset_name": names.get(source.dataset_id),
                "enabled": source.enabled,
                "unregistered_at": source.unregistered_at,
                "external_protection": external_protection(source),
                "diagnostics": evidence[source.id],
            }
            for source in rows
        ],
        "next_cursor": sliced_sources.next_cursor,
        "has_more": sliced_sources.has_more,
        "total": totals[0] if sources_want_total else None,
        "dataset_count": totals[1],
        "jobs": {
            "items": list(sliced_jobs.items),
            "next_cursor": sliced_jobs.next_cursor,
            "has_more": sliced_jobs.has_more,
            "total": job_total,
        },
    }
