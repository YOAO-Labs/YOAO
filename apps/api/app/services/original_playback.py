"""Prepare verified video originals without giving native media a bearer token."""

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import tempfile
import threading
from uuid import UUID

from app.services import original_binary as originals
from app.services.content_snapshot import ContentError
from app.services.original_playback_registry import MAX_STAGE_BYTES
from app.services.verified_original_cache import capture_with_cache

COPY_SECONDS = 900
_copy_slots = threading.BoundedSemaphore(8)


@dataclass(frozen=True)
class PlaybackContext:
    original: originals.AuthorizedOriginal = field(repr=False)
    session_id: UUID
    playback_generation_id: UUID | None = None


def owned_playback_contexts(
    task_ids: Iterable[UUID], dataset_ids: Iterable[UUID]
) -> Callable[[object], bool]:
    tasks, datasets = frozenset(task_ids), frozenset(dataset_ids)

    def matches(context: object) -> bool:
        if not isinstance(context, PlaybackContext) or not isinstance(
            context.original, originals.AuthorizedOriginal
        ):
            return False
        resource = context.original.resource
        if not isinstance(resource, originals.Resource):
            return False
        return (resource.kind == "task" and resource.task_id in tasks) or (
            resource.kind == "item" and resource.dataset_id in datasets
        )

    return matches


async def capture_video(spec, **read_options):
    return await capture_with_cache(
        spec,
        max_bytes=MAX_STAGE_BYTES,
        timeout_seconds=COPY_SECONDS,
        admission=_copy_slots,
        transport_timeout_seconds=30,
        **read_options,
    )


async def _prepare_compatible(db, context, actor, request, registry, expires_at):
    """Pin only the verified playback copy belonging to this original and generation."""
    from app.services import video_derivative_originals as inputs
    from app.services import video_derivatives as outputs
    from app.services.managed_original_reader import BinaryStage
    from app.services.original_binary_response import close_stage

    original = context.original
    resource = original.resource
    if resource.kind != "task" or not original.source.item_id:
        raise ContentError("video_playback_unavailable", 409)
    authority = await inputs.authorize(db, resource.task_id, actor, request)
    item = await outputs.item_row(db, original.source.item_id)
    output = await outputs.metadata(db, item, original.source)
    if output.id != context.playback_generation_id:
        raise ContentError("video_metadata_generation_changed", 409)
    identity = outputs.playback_identity(output)
    if identity is None:
        raise ContentError("video_playback_unavailable", 409)
    await db.commit()

    async def capture():
        stage = BinaryStage(
            tempfile.TemporaryFile(), identity["sha256"], identity["size_bytes"], {}
        )
        try:
            await outputs.verified(
                db, output, authority, relative="playback.mp4", sink=stage.file
            )
            if stage.file.tell() != stage.size:
                raise ContentError("content_mismatch", 409)
            stage.file.seek(0)
            return stage
        except BaseException:
            await close_stage(stage)
            raise

    return await registry.prepare(
        key=context,
        context=context,
        size_bytes=identity["size_bytes"],
        factory=capture,
        expires_at=expires_at,
        media_type="video/mp4",
    )


async def prepare(db, resource, actor, payload, request, registry):
    original = await originals.authorize_original(
        db,
        resource,
        actor,
        request=request,
        api_key_id=getattr(request.state, "api_key_id", None),
        expected_content_id=payload.content_id,
        expected_sha256=payload.sha256,
    )
    if original.source.media_type != "video":
        raise ContentError("original_playback_requires_video", 415)
    context = PlaybackContext(
        original, payload.session_id, payload.playback_generation_id
    )
    expires_at = datetime.now(timezone.utc) + timedelta(hours=1)
    proof = original.proof
    if proof.jwt is not None:
        expires_at = min(expires_at, proof.jwt.expires_at)
    if proof.key_proof is not None and proof.key_proof[2] is not None:
        expires_at = min(expires_at, proof.key_proof[2])

    if context.playback_generation_id is not None:
        return await _prepare_compatible(
            db, context, actor, request, registry, expires_at
        )

    async def capture():
        return await originals.capture_authorized(db, original, capture_video)

    return await registry.prepare(
        key=context,
        context=context,
        size_bytes=original.source.size_bytes,
        factory=capture,
        expires_at=expires_at,
        media_type="application/octet-stream",
    )
