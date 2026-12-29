from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

from yoao_media.contract import MEDIA_SCHEMA

from app.config import settings
from app.services import assets_media
from app.services.dataset_item_display import _published_posters


async def test_only_current_authorized_upload_posters_are_signed(monkeypatch):
    monkeypatch.setattr(settings, "assets_media_url", "")
    actor, dataset = uuid4(), uuid4()
    items, rows = [], []
    for case in ("ready", "drift", "stale", "other", "directory", "reference"):
        key = f"media-assets/{uuid4()}/g1/a{uuid4()}/poster.webp"
        item = SimpleNamespace(
            id=uuid4(),
            dataset_id=dataset,
            file_type="video",
            thumbnail_path=key,
            file_path="__aap_reference__/test" if case == "reference" else "test.webm",
            content_hash=None,
            directory_owned=case == "directory",
        )
        items.append(item)
        if case in {"directory", "reference"}:
            continue
        data = dict(
            dataset_item_id=str(uuid4() if case == "other" else item.id),
            dataset_id=str(dataset),
            file_path=item.file_path,
            file_type="video",
            file_name="test.webm",
            file_size=42,
            content_hash=None,
            width=320,
            height=180,
            object_identity=None,
            source_snapshot="a" * 64,
            timetable_revision=0,
            source_generation=1,
            materialized_generation=0 if case == "stale" else 1,
            source_drifted=case == "drift",
            thumbnail_path=key,
            blurhash=None,
            video_metadata={"poster_frame_path": key},
        )
        rows.append((item.id, {"schema": MEDIA_SCHEMA, "ok": True, "data": data}))
    db = AsyncMock()
    db.execute.return_value = rows
    gateway = MagicMock()
    sign = gateway.return_value.__aenter__.return_value.storage.sign_cache
    sign.return_value = "https://cdn.example/poster"
    monkeypatch.setattr(assets_media, "media_gateway", gateway)
    assert await _published_posters(db, items, None) == {}
    result = await _published_posters(db, items, actor)
    db.execute.assert_awaited_once()
    assert db.execute.await_args.args[1] == {
        "actor": actor,
        "ids": [row[0] for row in rows],
    }
    sign.assert_awaited_once_with(items[0].thumbnail_path)
    assert result[items[0].id] == sign.return_value
    assert not any(result.get(item.id) for item in items[1:])
