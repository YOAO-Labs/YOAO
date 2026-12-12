from typing import Annotated
from uuid import UUID

from fastapi import (
    APIRouter,
    Depends,
    Header,
    HTTPException,
    Path,
    Query,
    Request,
    Response,
)
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from app.config import settings
from app.deps import get_current_user, get_db, require_scopes
from app.services import media_item_reads, original_binary, point_cloud_lod
from app.services.content_snapshot import ContentError
from app.services.dataset_content import content_http_error
from app.services.identity_contracts import IdentityActorFacts
from app.services.playback_range import select_range

router = APIRouter(dependencies=[Depends(require_scopes("tasks:read"))])
_NO_STORE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}


async def ready_lod_url(task_id: UUID, identity: dict | None) -> str | None:
    root = settings.point_cloud_lod_dir
    if root is None or identity is None:
        return None
    bundle = await run_in_threadpool(
        point_cloud_lod.ready_bundle, root, identity["sha256"], identity["size_bytes"]
    )
    if bundle is None:
        return None
    return point_cloud_lod.task_url(task_id, identity["content_id"], identity["sha256"])


async def _authorized_bundle(
    db, task_id, request, actor, source_content_id, source_sha256
):
    try:
        context = await original_binary.authorize_original(
            db,
            original_binary.Resource(kind="task", task_id=task_id),
            actor,
            request=request,
            api_key_id=getattr(request.state, "api_key_id", None),
            expected_content_id=source_content_id,
            expected_sha256=source_sha256,
        )
    except ContentError as exc:
        raise content_http_error(exc) from None
    source = context.source
    root = settings.point_cloud_lod_dir
    if root is None or source.relation.file_type != "point_cloud":
        raise HTTPException(404, detail={"code": "point_cloud_lod_not_ready"})
    bundle = await run_in_threadpool(
        point_cloud_lod.ready_bundle, root, source.sha256, source.size_bytes
    )
    if bundle is None:
        raise HTTPException(404, detail={"code": "point_cloud_lod_not_ready"})
    return context, bundle


async def _recheck(db, context):
    try:
        await original_binary.recheck_original(db, context, captured=True)
    except ContentError as exc:
        raise content_http_error(exc) from None


@router.get(
    "/{task_id}/point-cloud/lod",
    response_model=point_cloud_lod.PointCloudLodManifest,
)
async def get_point_cloud_lod(
    task_id: UUID,
    request: Request,
    response: Response,
    source_content_id: UUID,
    source_sha256: Annotated[str, Query(pattern=point_cloud_lod.SHA_PATTERN)],
    db: AsyncSession = Depends(get_db),
    current_user: IdentityActorFacts = Depends(get_current_user),
):
    context, bundle = await _authorized_bundle(
        db, task_id, request, current_user, source_content_id, source_sha256
    )
    item_id = context.source.item_id
    axis = None
    if item_id is not None:
        item = (await media_item_reads.read_items(db, [item_id])).get(item_id)
        if item is not None:
            axis = item.axis_convention
    await _recheck(db, context)

    manifest = bundle.manifest
    chunk = manifest.chunk_file.model_copy(
        update={
            "url": point_cloud_lod.task_url(
                task_id,
                source_content_id,
                source_sha256,
                chunk_sha256=manifest.chunk_file.sha256,
            ),
        }
    )
    response.headers.update(_NO_STORE)
    return manifest.model_copy(
        update={
            "axis_convention": axis or manifest.axis_convention,
            "chunk_file": chunk,
        }
    )


@router.get(
    "/{task_id}/point-cloud/lod/chunks/{chunk_sha256}",
    response_class=Response,
    status_code=206,
    responses={
        206: {
            "description": "One verified packed octree node from the immutable chunk file",
            "content": {
                "application/octet-stream": {
                    "schema": {"type": "string", "format": "binary"},
                }
            },
            "headers": {
                "Content-Range": {"schema": {"type": "string"}},
                "Accept-Ranges": {"schema": {"type": "string", "const": "bytes"}},
            },
        },
        416: {"description": "The range does not select exactly one published node"},
    },
)
async def get_point_cloud_lod_chunk(
    task_id: UUID,
    request: Request,
    chunk_sha256: Annotated[str, Path(pattern=point_cloud_lod.SHA_PATTERN)],
    source_content_id: UUID,
    source_sha256: Annotated[str, Query(pattern=point_cloud_lod.SHA_PATTERN)],
    range_header: Annotated[str | None, Header(alias="Range")] = None,
    if_range: Annotated[str | None, Header()] = None,
    db: AsyncSession = Depends(get_db),
    current_user: IdentityActorFacts = Depends(get_current_user),
):
    context, bundle = await _authorized_bundle(
        db, task_id, request, current_user, source_content_id, source_sha256
    )
    chunk = bundle.manifest.chunk_file
    if chunk.sha256 != chunk_sha256:
        raise HTTPException(404, detail={"code": "point_cloud_lod_chunk_not_found"})
    etag = f'"sha256:{chunk.sha256}"'
    selected = select_range(
        chunk.size_bytes, etag, range_header=range_header, if_range=if_range
    )
    key = (selected.start, selected.length)
    if selected.content_range is None or key not in bundle.node_digests:
        raise HTTPException(
            416,
            detail={"code": "point_cloud_lod_node_range_required"},
            headers={
                "Content-Range": f"bytes */{chunk.size_bytes}",
                "Accept-Ranges": "bytes",
            },
        )
    try:
        data = await run_in_threadpool(bundle.read_node, *key)
    except (OSError, ValueError):
        raise HTTPException(
            503, detail={"code": "point_cloud_lod_chunk_unavailable"}
        ) from None
    await _recheck(db, context)
    return Response(
        content=data,
        status_code=206,
        media_type="application/octet-stream",
        headers={
            **_NO_STORE,
            "ETag": etag,
            "X-Content-SHA256": chunk.sha256,
            "Accept-Ranges": "bytes",
            "Content-Range": selected.content_range,
        },
    )
