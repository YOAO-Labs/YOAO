from contextlib import nullcontext
from dataclasses import replace
import hashlib
import struct
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from app.api.v1.tasks import point_cloud_lod as routes
from app.services import original_binary, point_cloud_lod
from app.services.comment_attachment_authority import Authority
from app.services.original_sources import OriginalSource, TaskRelation
from app.services.point_cloud_lod_builder import publish_pcd


def test_chunk_http_checks_canonical_source_current_authority_and_exact_bytes(
    tmp_path, monkeypatch
):
    original = tmp_path / "input.pcd"
    payload = (
        b"FIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nWIDTH 2\nHEIGHT 1\nDATA binary\n"
        + struct.pack("<6f", 0, 0, 0, 1, 2, 3)
    )
    original.write_bytes(payload)
    digest = hashlib.sha256(payload).hexdigest()
    root = tmp_path / "media"
    task_id, content_id, actor_id, key_id = (uuid4() for _ in range(4))
    relation = TaskRelation(
        task_id,
        uuid4(),
        None,
        "original.pcd",
        "point_cloud",
        content_id,
        None,
        None,
        None,
        None,
        (),
    )
    source = OriginalSource(
        "task_original",
        content_id,
        digest,
        len(payload),
        "application/octet-stream",
        None,
        relation,
        "originals",
        "original.pcd",
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    actor = SimpleNamespace(id=actor_id)
    visible = True

    async def authn(request: Request):
        auth = request.headers.get("authorization")
        if auth not in {"Bearer reader", "Bearer scoped-out"}:
            raise HTTPException(401)
        request.state.api_key_id = key_id
        request.state.api_key_scopes = (
            ("tasks:read",) if auth == "Bearer reader" else ("datasets:read",)
        )
        return actor

    async def credentials(db, current_actor, request):
        return Authority(current_actor.id, request.state.api_key_id, None, None)

    async def actor_and_key(db, actor_id, key_id, scope, proof):
        return actor, (key_id, ("tasks:read",), None)

    async def visible_task(db, requested_task, current_actor, **kwargs):
        if requested_task != task_id or not visible:
            raise HTTPException(404)

    async def resolve_source(db, requested_task, **kwargs):
        return source

    async def commit():
        pass

    monkeypatch.setattr(routes.settings, "point_cloud_lod_dir", root)
    monkeypatch.setattr(original_binary.access, "capture_credentials", credentials)
    monkeypatch.setattr(original_binary.access, "actor_and_key", actor_and_key)
    monkeypatch.setattr(original_binary.access, "visible_task", visible_task)
    monkeypatch.setattr(
        original_binary.original_sources, "resolve_task", resolve_source
    )
    app = FastAPI()
    app.include_router(routes.router, prefix="/api/v1/tasks")
    app.dependency_overrides[routes.get_current_user] = authn
    app.dependency_overrides[routes.get_db] = lambda: SimpleNamespace(
        no_autoflush=nullcontext(), commit=commit
    )

    with TestClient(app) as client:
        auth = {"Authorization": "Bearer reader"}
        url = (
            f"/api/v1/tasks/{task_id}/point-cloud/lod"
            f"?source_content_id={content_id}&source_sha256={digest}"
        )
        assert client.get(url, headers=auth).status_code == 404
        publish_pcd(original, root, expected_sha256=digest, minimum_points=0)
        assert client.get(url).status_code == 401
        assert (
            client.get(url, headers={"Authorization": "Bearer scoped-out"}).status_code
            == 403
        )
        response = client.get(url, headers=auth)
        assert response.status_code == 200
        manifest = response.json()
        chunk = manifest["chunk_file"]
        chunk_url = chunk["url"]
        node_headers = {**auth, "Range": "bytes=0-11"}
        assert client.get(chunk_url, headers={"Range": "bytes=0-11"}).status_code == 401
        other_task = chunk_url.replace(str(task_id), str(uuid4()))
        assert client.get(other_task, headers=node_headers).status_code == 404
        different_chunk = chunk_url.replace(chunk["sha256"], "a" * 64)
        assert client.get(different_chunk, headers=node_headers).status_code == 404
        for url_to_check in (url, chunk_url):
            for wrong in (
                url_to_check.replace(str(content_id), str(uuid4())),
                url_to_check.replace(
                    f"source_sha256={digest}", f"source_sha256={'a' * 64}"
                ),
            ):
                assert client.get(wrong, headers=node_headers).status_code == 409
        response = client.get(chunk_url, headers=node_headers)
        assert response.status_code == 206
        assert response.headers["content-range"] == "bytes 0-11/12"
        assert response.headers["etag"] == f'"sha256:{chunk["sha256"]}"'
        assert response.content == struct.pack("<6H", 0, 0, 0, 65535, 65535, 65535)
        assert (
            client.get(chunk_url, headers={**auth, "Range": "bytes=0-6"}).status_code
            == 416
        )
        assert client.get(chunk_url, headers=auth).status_code == 416
        stale_range = client.get(
            chunk_url, headers={**node_headers, "If-Range": '"old"'}
        )
        assert stale_range.status_code == 416

        original_reader = point_cloud_lod.ReadyBundle.read_node

        def lose_visibility(bundle, offset, length):
            nonlocal visible
            content = original_reader(bundle, offset, length)
            visible = False
            return content

        with monkeypatch.context() as patch:
            patch.setattr(point_cloud_lod.ReadyBundle, "read_node", lose_visibility)
            assert client.get(chunk_url, headers=node_headers).status_code == 404
        visible = True
        with monkeypatch.context() as patch:

            def replace_source(bundle, offset, length):
                nonlocal source
                content = original_reader(bundle, offset, length)
                source = replace(source, sha256="a" * 64)
                return content

            patch.setattr(point_cloud_lod.ReadyBundle, "read_node", replace_source)
            assert client.get(chunk_url, headers=node_headers).status_code == 409
        source = replace(source, sha256=digest)
        pack = point_cloud_lod.bundle_directory(root, digest) / "nodes.bin"
        pack.chmod(0o644)
        pack.write_bytes(bytes(12))
        assert client.get(chunk_url, headers=node_headers).status_code == 503
