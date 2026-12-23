"""Database round trip for multi-target export metadata."""

from datetime import datetime, timedelta, timezone
import uuid

from app.db.models.export_artifact import ExportArtifact
from tests.factory import create_project


async def test_multi_target_metadata_round_trips(db_session, super_admin):
    project = await create_project(db_session, owner_id=super_admin[0].id)
    targets = "aap_json,binary-png,coco,indexed-png,label-studio-brush,yolo-det,yolo-obb,yolo-seg"
    artifact = ExportArtifact(
        cache_key=uuid.uuid4().hex,
        project_id=project.id,
        batch_id=None,
        format=targets,
        object_key="test/export.zip",
        file_count=1,
        size_bytes=1,
        expires_at=datetime.now(timezone.utc) + timedelta(days=7),
    )
    db_session.add(artifact)
    await db_session.flush()
    await db_session.refresh(artifact)
    assert artifact.format == targets
