import hashlib
import struct
import sys

import numpy as np
import pytest

from app.cli.build_point_cloud_lod import main
from app.services.point_cloud_lod import ready_bundle
from app.services.point_cloud_lod_builder import publish_pcd


def _pcd(count, mode, *, attributes=False):
    fields, sizes, types = (
        ("x y z i rgb", "4 4 4 4 4", "F F F F U")
        if attributes
        else ("x y z", "4 4 4", "F F F")
    )
    return (
        f"VERSION .7\nFIELDS {fields}\nSIZE {sizes}\nTYPE {types}\nWIDTH {count}\n"
        f"HEIGHT 1\nPOINTS {count}\nDATA {mode}\n"
    ).encode()


@pytest.mark.parametrize("mode", ["binary", "binary_compressed", "ascii"])
def test_offline_pcd_produces_client_aligned_node_and_no_small_default(tmp_path, mode):
    original = tmp_path / "input.pcd"
    rows = [
        (0, -1, 4, 4, 0x123456),
        (12, 1, 5, 6, 0xABCD01),
        (float("nan"), 0, 0, 0, 0),
    ]
    if mode == "binary":
        body = b"".join(struct.pack("<ffffI", *row) for row in rows)
    elif mode == "binary_compressed":
        fields = b"".join(
            struct.pack(f"<3{kind}", *values)
            for kind, values in zip("ffffI", zip(*rows), strict=True)
        )
        compressed = b"".join(
            bytes([len(block) - 1]) + block for block in (fields[:32], fields[32:])
        )
        body = struct.pack("<II", len(compressed), len(fields)) + compressed
    else:
        body = "".join(" ".join(map(str, row)) + "\n" for row in rows).encode()
    original.write_bytes(_pcd(3, mode, attributes=True) + body)
    root = tmp_path / "media"
    with original.open("rb") as source:
        sha = hashlib.file_digest(source, "sha256").hexdigest()
    assert publish_pcd(original, root) is None
    assert ready_bundle(root, sha, original.stat().st_size) is None
    with pytest.raises(ValueError, match="pcd_source_digest_mismatch"):
        publish_pcd(original, root, expected_sha256="a" * 64, minimum_points=0)

    manifest = publish_pcd(original, root, expected_sha256=sha, minimum_points=0)
    assert manifest.total_points == 2
    assert manifest.bounds.min == (0, -1, 4)
    assert manifest.bounds.max == (12, 1, 5)
    assert manifest.attributes == ("xyz", "intensity", "rgb")
    assert manifest.source_fingerprint == f"sha256:{sha}"
    assert [
        (node.id, node.parent, node.byte_offset, node.byte_length)
        for node in manifest.nodes
    ] == [("r", None, 0, 24)]
    bundle = ready_bundle(root, sha, original.stat().st_size)
    assert bundle is not None
    expected = struct.pack("<6H", 0, 0, 0, 65535, 65535, 65535) + bytes.fromhex(
        "00ff0000 123456abcd01 0000"
    )
    assert bundle.read_node(0, 24) == expected
    assert manifest.chunk_file.sha256 == hashlib.sha256(expected).hexdigest()
    assert ready_bundle(root, sha, original.stat().st_size + 1) is None
    assert (
        publish_pcd(original, root, expected_sha256=sha, minimum_points=0) == manifest
    )


def test_octants_pack_breadth_first_and_keep_every_leaf_point(tmp_path):
    original = tmp_path / "octants.pcd"
    low_count, high_count = 240_003, 1
    points = np.empty((low_count + high_count, 3), dtype="<f4")
    points[:low_count] = (0, -10, 1)
    points[low_count:] = (20, 20, 10)
    original.write_bytes(_pcd(len(points), "binary") + points.tobytes())
    root = tmp_path / "media"
    manifest = publish_pcd(original, root, minimum_points=0)
    bundle = ready_bundle(
        root, manifest.source_fingerprint[7:], original.stat().st_size
    )
    assert bundle is not None
    nodes = manifest.nodes
    parents = {node.parent for node in nodes}
    assert [node.depth for node in nodes] == [0, 1, 1] + [2] * 8
    assert sum(node.point_count for node in nodes if node.id not in parents) == len(
        points
    )
    assert nodes[1].bounds == (0, -10, 1, 0, -10, 1)
    assert nodes[2].bounds == (20, 20, 10, 20, 20, 10)
    assert nodes[2].point_count == high_count
    root_bytes = bundle.read_node(0, nodes[0].byte_length)
    assert np.frombuffer(root_bytes, dtype="<u2").max() == 65535
    offset = 0
    for node in nodes:
        assert node.byte_offset == offset
        offset += node.byte_length
    assert offset == manifest.chunk_file.size_bytes


def test_truncated_original_never_publishes(tmp_path):
    original = tmp_path / "truncated.pcd"
    original.write_bytes(_pcd(2, "binary") + struct.pack("<fff", 1, 2, 3))
    with pytest.raises(ValueError, match="pcd_binary_length_mismatch"):
        publish_pcd(original, tmp_path / "media", minimum_points=0)
    assert not (tmp_path / "media").exists()


def test_cli_publishes_verified_original_to_the_selected_mount(tmp_path, monkeypatch):
    original = tmp_path / "input.pcd"
    payload = _pcd(1, "binary") + struct.pack("<fff", -1, 2, 3)
    original.write_bytes(payload)
    digest = hashlib.sha256(payload).hexdigest()
    root = tmp_path / "publisher"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "build_point_cloud_lod",
            str(original),
            "--output-dir",
            str(root),
            "--expected-sha256",
            digest,
            "--fixture-minimum-points",
            "0",
        ],
    )

    main()

    bundle = ready_bundle(root, digest, len(payload))
    assert bundle is not None
    assert bundle.manifest.bounds.min == (-1, 2, 3)
    assert bundle.read_node(0, 8) == bytes(8)
