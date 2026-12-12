"""Immutable, offline-published point-cloud derivatives on a private media mount."""

from dataclasses import dataclass
from functools import lru_cache
import hashlib
import os
from pathlib import Path
import re
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, StringConstraints

from app.modules.assets_catalog.spatial_values import LidarAxisConvention

SCHEMA_VERSION = "aap-pointcloud-lod/v1"
NODE_FORMAT = "aap-pcnode-packed-v1"
GENERATION = 1
MIN_POINTS = 5_000_000
NODE_POINTS = 120_000
SHA_PATTERN = r"^[0-9a-f]{64}$"
Sha256 = Annotated[str, StringConstraints(pattern=SHA_PATTERN)]
Attribute = Literal["xyz", "intensity", "rgb"]
Vec3 = tuple[float, float, float]
Bounds6 = tuple[float, float, float, float, float, float]
MAX_DESCRIPTOR_BYTES = 32 * 1024**2


class Bounds(BaseModel):
    min: Vec3
    max: Vec3


class Node(BaseModel):
    id: str
    parent: str | None
    depth: int
    point_count: int
    spacing: float
    bounds: Bounds6
    byte_offset: int
    byte_length: int


class ChunkFile(BaseModel):
    content_id: str
    sha256: Sha256
    size_bytes: int
    url: str | None = None


class PointCloudLodManifest(BaseModel):
    schema_version: Literal["aap-pointcloud-lod/v1"] = SCHEMA_VERSION
    generation: Literal[1] = GENERATION
    source_fingerprint: str
    total_points: int
    axis_convention: LidarAxisConvention = "iso_8855"
    bounds: Bounds
    attributes: tuple[Attribute, ...]
    node_format: Literal["aap-pcnode-packed-v1"] = NODE_FORMAT
    chunk_file: ChunkFile
    nodes: tuple[Node, ...]


class Publication(BaseModel):
    source_size_bytes: int
    manifest: PointCloudLodManifest
    node_digests: tuple[Sha256, ...]


def align4(n: int) -> int:
    return (n + 3) & ~3


def bundle_directory(root: Path, source_sha256: str) -> Path:
    if not re.fullmatch(SHA_PATTERN, source_sha256):
        raise ValueError("invalid_source_sha256")
    return root / f"v{GENERATION}" / source_sha256


def task_url(
    task_id: UUID,
    content_id: UUID,
    source_sha256: str,
    *,
    chunk_sha256: str | None = None,
) -> str:
    suffix = f"/chunks/{chunk_sha256}" if chunk_sha256 is not None else ""
    return (
        f"/api/v1/tasks/{task_id}/point-cloud/lod{suffix}"
        f"?source_content_id={content_id}&source_sha256={source_sha256}"
    )


@dataclass(frozen=True)
class ReadyBundle:
    manifest: PointCloudLodManifest
    pack_path: Path
    node_digests: dict[tuple[int, int], str]

    def read_node(self, offset: int, length: int) -> bytes:
        digest = self.node_digests[offset, length]
        with self.pack_path.open("rb") as source:
            if os.fstat(source.fileno()).st_size != self.manifest.chunk_file.size_bytes:
                raise ValueError("point_cloud_lod_pack_changed")
            source.seek(offset)
            data = source.read(length)
        if len(data) != length or hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("point_cloud_lod_pack_changed")
        return data


@lru_cache(maxsize=16)
def _verified_bundle(
    directory: Path, revision: tuple[int, int, int, int, int], source_size: int
) -> ReadyBundle:
    with (directory / "publication.json").open("rb") as file:
        data = file.read(MAX_DESCRIPTOR_BYTES + 1)
    if len(data) > MAX_DESCRIPTOR_BYTES:
        raise ValueError("point_cloud_lod_descriptor_too_large")
    publication = Publication.model_validate_json(data)
    manifest = publication.manifest
    pack_path = directory / "nodes.bin"
    if (
        publication.source_size_bytes != source_size
        or manifest.source_fingerprint != f"sha256:{directory.name}"
        or manifest.chunk_file.content_id != f"sha256:{manifest.chunk_file.sha256}"
        or manifest.total_points < 1
        or not manifest.nodes
        or not manifest.attributes
        or manifest.attributes[0] != "xyz"
        or len(set(manifest.attributes)) != len(manifest.attributes)
    ):
        raise ValueError("point_cloud_lod_publication_invalid")

    ranges: dict[tuple[int, int], str] = {}
    offset = 0
    for node, digest in zip(manifest.nodes, publication.node_digests, strict=True):
        count = node.point_count
        length = (
            align4(count * 6)
            + (align4(count) if "intensity" in manifest.attributes else 0)
            + (align4(count * 3) if "rgb" in manifest.attributes else 0)
        )
        if not 0 < count <= NODE_POINTS or (node.byte_offset, node.byte_length) != (
            offset,
            length,
        ):
            raise ValueError("point_cloud_lod_node_invalid")
        ranges[offset, length] = digest
        offset += length
    if offset != manifest.chunk_file.size_bytes:
        raise ValueError("point_cloud_lod_pack_size_invalid")
    return ReadyBundle(manifest, pack_path, ranges)


def ready_bundle(
    root: Path, source_sha256: str, source_size: int
) -> ReadyBundle | None:
    try:
        directory = bundle_directory(root, source_sha256)
        stamp = (directory / "publication.json").stat()
        bundle = _verified_bundle(
            directory,
            (
                stamp.st_dev,
                stamp.st_ino,
                stamp.st_mtime_ns,
                stamp.st_ctime_ns,
                stamp.st_size,
            ),
            source_size,
        )
        if bundle.pack_path.stat().st_size == bundle.manifest.chunk_file.size_bytes:
            return bundle
    except (OSError, ValueError):
        pass
    return None
