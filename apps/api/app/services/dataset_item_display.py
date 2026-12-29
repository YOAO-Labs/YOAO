"""Read display facts and qualified thumbnail URLs for dataset items."""

import uuid

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.reference_keys import is_reference


async def _published_posters(db, items, actor_id):
    """Sign only the current embedded media publication, without probing or scheduling work."""
    from app.config import settings
    from app.services.assets_media import browser_media_url, media_gateway
    from yoao_media.contract import MediaFailure, ReadSourceRequest
    from yoao_media_runtime.control import cache_key
    from yoao_media_runtime.database import validate_native_result

    if not actor_id or settings.assets_media_url:
        return {}
    videos = {
        item.id: item
        for item in items
        if item.file_type == "video"
        and not item.directory_owned
        and not is_reference(item.file_path)
        and item.thumbnail_path
        and item.thumbnail_path.startswith("media-assets/")
    }
    if not videos:
        return {}
    rows = await db.execute(
        text(
            "SELECT id, yoao_assets_v1.read_media_source(CAST(:actor AS uuid), id, NULL) "
            "FROM unnest(CAST(:ids AS uuid[])) AS ids(id)"
        ),
        {"actor": actor_id, "ids": list(videos)},
    )
    posters: dict[uuid.UUID, str | None] = dict.fromkeys(videos)
    async with media_gateway(db, caller_transaction=True) as media:
        for item_id, raw in rows:
            item = videos[item_id]
            try:
                source = validate_native_result(
                    "read_media_source",
                    ReadSourceRequest(actor_id=actor_id, dataset_item_id=item_id),
                    raw,
                )
                key = source.video_metadata.get("poster_frame_path")
                if (
                    source.file_type == "video"
                    and not source.source_drifted
                    and source.materialized_generation == source.source_generation
                    and source.dataset_id == item.dataset_id
                    and source.file_path == item.file_path
                    and source.content_hash == item.content_hash
                    and key == source.thumbnail_path == item.thumbnail_path
                    and key.endswith("/poster.webp")
                ):
                    posters[item_id] = browser_media_url(
                        await media.storage.sign_cache(cache_key(source, key))
                    )
            except MediaFailure:
                continue
    return posters


async def list_items(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    limit: int = 50,
    offset: int = 0,
    item_ids: list[uuid.UUID] | None = None,
    actor_id: uuid.UUID | None = None,
    include_total: bool = True,
) -> tuple[list[dict], int | None]:
    if db.autoflush:
        await db.flush()
    total = (
        await db.scalar(
            text("SELECT yoao_assets_v1.dataset_item_count(CAST(:id AS uuid))"),
            {"id": dataset_id},
        )
        if include_total
        else None
    )
    items = (
        await db.execute(
            text(
                "SELECT * FROM yoao_assets_v1.dataset_display_item_page("
                "CAST(:id AS uuid), CAST(:item_ids AS uuid[]), :limit, CAST(:offset AS bigint))"
            ),
            {
                "id": dataset_id,
                "item_ids": item_ids,
                "limit": limit,
                "offset": offset,
            },
        )
    ).all()

    posters = await _published_posters(db, items, actor_id)
    out = []
    for item in items:
        d = _item_dict(item)
        directory_owned = item.directory_owned
        if directory_owned:
            d["blurhash"] = None
            d["thumbnail_url"] = None
        if is_reference(item.file_path):
            d["file_url"] = None
            out.append(d)
            continue
        d["file_url"] = None
        if item.file_type == "video":
            from app.services import video_derivatives

            d["thumbnail_url"] = None
            d["blurhash"] = None
            if item.id in posters:
                d["thumbnail_url"] = posters[item.id]
            elif not directory_owned:
                checked = await video_derivatives.thumbnail(db, item_id=item.id)
                if checked is not None and checked[0] == item.thumbnail_path:
                    d["thumbnail_url"] = checked[1]
        elif item.thumbnail_path and not directory_owned:
            from app.services import image_pyramid_objects, thumbnail_outputs

            d["thumbnail_url"] = await image_pyramid_objects.thumbnail_url(
                db,
                "dataset_item",
                item.id,
                item.thumbnail_path,
                actor_id=actor_id,
            )
            if d["thumbnail_url"] is None:
                d["thumbnail_url"] = await thumbnail_outputs.thumbnail_url(
                    db, "dataset_item", item.id, item.thumbnail_path
                )
        out.append(d)
    return out, total


def _item_dict(item) -> dict:
    return {
        "id": item.id,
        "dataset_id": item.dataset_id,
        "file_name": item.file_name,
        "file_path": item.file_path,
        "file_type": item.file_type,
        "original_identity_path": (
            f"/api/v1/datasets/{item.dataset_id}/items/{item.id}/original-identity"
            if not is_reference(item.file_path)
            else None
        ),
        "file_size": item.file_size,
        "content_hash": item.content_hash,
        "width": item.width,
        "height": item.height,
        "blurhash": item.blurhash,
        "metadata": item.metadata_,
        "created_at": item.created_at,
    }
