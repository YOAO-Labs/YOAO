"""Build the packed v1 octree from a local copy of a verified PCD original."""

from collections import deque
import errno
import hashlib
from itertools import islice
from math import cbrt
import os
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile
from typing import BinaryIO

import numpy as np

from app.services.exporting.lidar_pcd import (
    MAX_ROW_BYTES,
    PcdField,
    PcdInfo,
    iter_pcd_lzf,
    read_pcd_compressed_lengths,
    read_pcd_header,
)
from app.services.point_cloud_lod import (
    MAX_DESCRIPTOR_BYTES,
    MIN_POINTS,
    NODE_POINTS,
    Attribute,
    Bounds,
    ChunkFile,
    Node,
    PointCloudLodManifest,
    Publication,
    align4,
    bundle_directory,
    ready_bundle,
)

MAX_BYTES = 2 * 1024**3
MAX_POINTS = 50_000_000
MORTON_BITS = 18
COPY_BYTES = 1024**2
SCALARS = {"F": "f", "I": "i", "U": "u"}


def _scalar(field: PcdField) -> str:
    return f"<{SCALARS[field.kind]}{field.size}"


def _dimensions(fields: tuple[PcdField, ...]):
    by_name = {field.name: field for field in fields if field.count == 1}

    def select(*names):
        return next((by_name[name] for name in names if name in by_name), None)

    intensity = select("intensity", "i")
    packed_rgb = select("rgb", "rgba")
    channels = (select("r", "red"), select("g", "green"), select("b", "blue"))
    if packed_rgb is not None and packed_rgb.size == 4:
        rgb = (packed_rgb,)
    elif all(channel is not None for channel in channels):
        rgb = channels
    else:
        rgb = ()
    return intensity, rgb


def _ascii_batches(file: BinaryIO, fields: tuple[PcdField, ...], selected):
    columns = {}
    width = 0
    for field in fields:
        columns[field.name] = width
        width += field.count

    def rows():
        while line := file.readline(MAX_ROW_BYTES + 1):
            if len(line) > MAX_ROW_BYTES:
                raise ValueError("pcd_row_budget_exceeded")
            data = line.partition(b"#")[0].strip()
            if data:
                if len(data.split()) != width:
                    raise ValueError("pcd_ascii_row_invalid")
                yield data

    source = rows()
    dtype = [(field.name, _scalar(field)) for field in selected]
    usecols = [columns[field.name] for field in selected]
    while batch := list(islice(source, 16_384)):
        yield np.loadtxt(batch, dtype=dtype, usecols=usecols, ndmin=1, comments=None)


def _batches(file: BinaryIO, info: PcdInfo, fields: tuple[PcdField, ...], selected):
    count, stride = info.point_count, info.point_stride
    expected = count * stride
    if info.data_kind == "ascii":
        yield from _ascii_batches(file, fields, selected)
        return
    body_size = info.size_bytes - info.body_offset
    if info.data_kind == "binary":
        if body_size != expected:
            raise ValueError("pcd_binary_length_mismatch")
        dtype = [
            (field.name, _scalar(field))
            if field.count == 1
            else (field.name, _scalar(field), (field.count,))
            for field in fields
        ]
        records = np.memmap(
            file, mode="r", dtype=dtype, offset=info.body_offset, shape=(count,)
        )
        for start in range(0, count, 65_536):
            yield records[start : start + 65_536]
        return
    compressed, decoded = read_pcd_compressed_lengths(file)
    if compressed + 8 != body_size or decoded != expected or decoded > MAX_BYTES:
        raise ValueError("pcd_compressed_length_mismatch")
    with TemporaryFile() as decompressed:
        decompressed.writelines(iter_pcd_lzf(file, compressed, decoded))
        decompressed.flush()
        columns = {}
        offset = 0
        for field in fields:
            if field in selected:
                columns[field.name] = np.memmap(
                    decompressed,
                    mode="r",
                    dtype=_scalar(field),
                    offset=offset,
                    shape=(count,),
                )
            offset += field.size * field.count * count
        for start in range(0, count, 65_536):
            yield {
                name: values[start : start + 65_536] for name, values in columns.items()
            }


def _read_points(file: BinaryIO, info: PcdInfo, fields: tuple[PcdField, ...]):
    intensity, rgb = _dimensions(fields)
    selected = tuple(field for field in fields if field.name in {"x", "y", "z"})
    if intensity is not None:
        selected += (intensity,)
    selected += rgb
    xyz = np.empty((info.point_count, 3), dtype=np.float32)
    reflectance = np.empty(info.point_count, dtype=np.float64) if intensity else None
    colors = np.empty((info.point_count, 3), dtype=np.uint8) if rgb else None
    seen = usable = 0
    for batch in _batches(file, info, fields, selected):
        with np.errstate(over="ignore", invalid="ignore"):
            coords = np.column_stack([batch[axis] for axis in "xyz"]).astype(
                np.float32, copy=False
            )
        seen += len(coords)
        if seen > info.point_count:
            raise ValueError("pcd_point_count_mismatch")
        finite = np.isfinite(coords).all(axis=1)
        end = usable + int(finite.sum())
        xyz[usable:end] = coords[finite]
        if reflectance is not None:
            reflectance[usable:end] = batch[intensity.name][finite]
        if len(rgb) == 1:
            packed = batch[rgb[0].name].view("<u4")[finite]
            for axis, shift in enumerate((16, 8, 0)):
                colors[usable:end, axis] = (packed >> shift) & 255
        elif rgb:
            for axis, field in enumerate(rgb):
                channel = batch[field.name][finite].astype(np.float64, copy=False)
                if field.kind == "F":
                    channel = np.where(channel <= 1, channel * 255, channel)
                colors[usable:end, axis] = _bytes(channel)
        usable = end
    if seen != info.point_count:
        raise ValueError("pcd_point_count_mismatch")
    if usable == 0:
        raise ValueError("pcd_no_finite_points")
    if reflectance is not None:
        values = reflectance[:usable]
        finite = np.isfinite(values)
        low = values.min(where=finite, initial=np.inf)
        high = values.max(where=finite, initial=-np.inf)
        values[~finite] = low if low < np.inf else 0
        if low < high and not 0 <= low < high <= 1:
            divisor = max(abs(low), abs(high), 1)
            values /= divisor
            values -= low / divisor
            values /= high / divisor - low / divisor
        np.clip(values, 0, 1, out=values)
        values *= 255
        values += 0.5
        reflectance = values.astype(np.uint8)
    return xyz[:usable], reflectance, colors[:usable] if colors is not None else None


def _bytes(values):
    scaled = np.where(np.isfinite(values), values, 0).clip(0, 255)
    return np.floor(scaled + 0.5).astype(np.uint8)


def _morton_spread(value):
    value = (value | (value << 32)) & 0x001F00000000FFFF
    value = (value | (value << 16)) & 0x001F0000FF0000FF
    value = (value | (value << 8)) & 0x100F00F00F00F00F
    value = (value | (value << 4)) & 0x10C30C30C30C30C3
    return (value | (value << 2)) & 0x1249249249249249


def _order(xyz, minimum, maximum):
    codes = np.zeros(len(xyz), dtype=np.uint64)
    for axis in range(3):
        span = maximum[axis] - minimum[axis]
        if span > 0:
            scaled = xyz[:, axis].astype(np.float64)
            scaled -= minimum[axis]
            scaled *= (1 << MORTON_BITS) / span
            np.minimum(scaled, (1 << MORTON_BITS) - 1, out=scaled)
            codes |= _morton_spread(scaled.astype(np.uint64)) << axis
    order = np.argsort(codes, kind="stable")
    return order, codes[order]


def _children(codes, start, end, bit):
    first, last = int(codes[start]), int(codes[end - 1])
    if first == last:
        chunk = (end - start + 7) // 8
        for i, offset in enumerate(range(start, end, chunk)):
            yield i, offset, min(offset + chunk, end), bit
        return
    while first >> bit == last >> bit:
        bit -= 3
    base = (first >> (bit + 3)) << 3
    cursor = start
    view = codes[start:end]
    for i in range(8):
        limit = start + int(view.searchsorted(np.uint64((base + i + 1) << bit)))
        if limit > cursor:
            yield i, cursor, limit, bit - 3
            cursor = limit


def _pack(xyz, intensity, rgb, low, high):
    count = len(xyz)
    intensity_start = align4(count * 6)
    rgb_start = intensity_start + (align4(count) if intensity is not None else 0)
    payload = bytearray(rgb_start + (align4(count * 3) if rgb is not None else 0))
    target = np.ndarray((count, 3), dtype="<u2", buffer=payload)
    for axis, span in enumerate(high - low):
        if span > 1e-12:
            scaled = xyz[:, axis].astype(np.float64)
            scaled -= low[axis]
            scaled *= 65535 / span
            scaled += 0.5
            np.clip(scaled, 0, 65535, out=scaled)
            target[:, axis] = scaled
    if intensity is not None:
        target_intensity = np.frombuffer(
            payload, dtype=np.uint8, count=count, offset=intensity_start
        )
        target_intensity[:] = intensity
    if rgb is not None:
        target_rgb = np.ndarray(
            (count, 3), dtype=np.uint8, buffer=payload, offset=rgb_start
        )
        target_rgb[:] = rgb
    return payload


def _build_pack(file: BinaryIO, xyz, intensity, rgb, source_sha256: str):
    minimum = xyz.min(axis=0).astype(np.float64)
    maximum = xyz.max(axis=0).astype(np.float64)
    order, codes = _order(xyz, minimum, maximum)
    queue = deque([("r", None, 0, 0, len(xyz), (MORTON_BITS - 1) * 3)])
    nodes, digests = [], []
    attributes: list[Attribute] = ["xyz"]
    if intensity is not None:
        attributes.append("intensity")
    if rgb is not None:
        attributes.append("rgb")
    packed_sha256 = hashlib.sha256()
    byte_offset = 0
    while queue:
        name, parent, depth, start, end, bit = queue.popleft()
        count = end - start
        indexes = order[start:end]
        positions = xyz[indexes] if depth or count <= NODE_POINTS else None
        if depth:
            low = positions.min(axis=0).astype(np.float64)
            high = positions.max(axis=0).astype(np.float64)
        else:
            low, high = minimum, maximum
        if count > NODE_POINTS:
            children = tuple(_children(codes, start, end, bit))
            queue.extend(
                (f"{name}{octant}", name, depth + 1, left, right, next_bit)
                for octant, left, right, next_bit in children
            )
            capacity = count - len(children)
            spare = NODE_POINTS - len(children)
            samples = []
            previous = 0
            for child, (_, left, right, _) in enumerate(children, start=1):
                extra = (right - start - child) * spare // capacity
                quota = 1 + extra - previous
                previous = extra
                width = right - left
                samples.append(left + (np.arange(quota) * width + width // 2) // quota)
            indexes = order[np.concatenate(samples)]
            positions = xyz[indexes]
        payload = _pack(
            positions,
            intensity[indexes] if intensity is not None else None,
            rgb[indexes] if rgb is not None else None,
            low,
            high,
        )
        file.write(payload)
        packed_sha256.update(payload)
        digests.append(hashlib.sha256(payload).hexdigest())
        nodes.append(
            Node(
                id=name,
                parent=parent,
                depth=depth,
                point_count=len(indexes),
                spacing=float(max(high - low) / cbrt(len(indexes))),
                bounds=(*low.tolist(), *high.tolist()),
                byte_offset=byte_offset,
                byte_length=len(payload),
            )
        )
        byte_offset += len(payload)
    sha = packed_sha256.hexdigest()
    return (
        PointCloudLodManifest(
            source_fingerprint=f"sha256:{source_sha256}",
            total_points=len(xyz),
            bounds=Bounds(min=minimum.tolist(), max=maximum.tolist()),
            attributes=tuple(attributes),
            chunk_file=ChunkFile(
                content_id=f"sha256:{sha}", sha256=sha, size_bytes=byte_offset
            ),
            nodes=tuple(nodes),
        ),
        tuple(digests),
    )


def _sync_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish_pcd(
    original: Path,
    root: Path,
    *,
    expected_sha256: str | None = None,
    minimum_points: int = MIN_POINTS,
) -> PointCloudLodManifest | None:
    """Build once from stable bytes; the final directory appears in one rename."""
    if not 0 <= minimum_points < MAX_POINTS:
        raise ValueError("invalid_point_cloud_lod_threshold")
    with original.open("rb") as source, TemporaryFile() as stable:
        size = os.fstat(source.fileno()).st_size
        if size > MAX_BYTES:
            raise ValueError("pcd_byte_budget_exceeded")
        info, _ = read_pcd_header(source, size, max_points=MAX_POINTS)
        if info.point_count <= minimum_points:
            return None
        source.seek(0)
        digest = hashlib.sha256()
        copied = 0
        while block := source.read(COPY_BYTES):
            copied += len(block)
            if copied > size:
                raise ValueError("pcd_source_changed")
            digest.update(block)
            stable.write(block)
        if copied != size:
            raise ValueError("pcd_source_changed")
        source_sha256 = digest.hexdigest()
        if expected_sha256 is not None and expected_sha256 != source_sha256:
            raise ValueError("pcd_source_digest_mismatch")
        if ready := ready_bundle(root, source_sha256, size):
            return ready.manifest
        stable.seek(0)
        info, fields = read_pcd_header(stable, size, max_points=MAX_POINTS)
        if info.point_count <= minimum_points:
            return None
        xyz, intensity, rgb = _read_points(stable, info, fields)
        if len(xyz) <= minimum_points:
            return None

    destination = bundle_directory(root, source_sha256)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".building-", dir=destination.parent) as temporary:
        stage = Path(temporary) / "bundle"
        stage.mkdir()
        with (stage / "nodes.bin").open("wb") as pack:
            manifest, digests = _build_pack(pack, xyz, intensity, rgb, source_sha256)
            pack.flush()
            os.fsync(pack.fileno())
        descriptor = Publication(
            source_size_bytes=size, manifest=manifest, node_digests=digests
        )
        data = descriptor.model_dump_json().encode()
        if len(data) > MAX_DESCRIPTOR_BYTES:
            raise ValueError("point_cloud_lod_descriptor_too_large")
        with (stage / "publication.json").open("wb") as metadata:
            metadata.write(data)
            metadata.flush()
            os.fsync(metadata.fileno())
        for path in stage.iterdir():
            path.chmod(0o444)
        _sync_directory(stage)
        try:
            stage.rename(destination)
        except OSError as exc:
            if exc.errno not in {errno.EEXIST, errno.ENOTEMPTY}:
                raise
            if ready := ready_bundle(root, source_sha256, size):
                return ready.manifest
            raise ValueError("point_cloud_lod_existing_publication_invalid") from exc
        _sync_directory(destination.parent)
    return manifest
