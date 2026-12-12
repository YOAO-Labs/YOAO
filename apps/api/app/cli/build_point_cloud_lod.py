"""Build an immutable LOD bundle without a database or storage credential."""

import argparse
from pathlib import Path
import re

from app.services.point_cloud_lod import MIN_POINTS, SHA_PATTERN
from app.services.point_cloud_lod_builder import publish_pcd


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "original", type=Path, help="Local copy of the accepted PCD original"
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        required=True,
        help="Writable publication mount; set POINT_CLOUD_LOD_DIR on the API to its read-only mount",
    )
    parser.add_argument(
        "--expected-sha256",
        required=True,
        help="Verified original SHA-256 from the task's original identity",
    )
    parser.add_argument(
        "--fixture-minimum-points",
        type=int,
        default=MIN_POINTS,
        help="Lower the default threshold for isolated fixtures only; do not use on production mounts",
    )
    args = parser.parse_args()
    if not re.fullmatch(SHA_PATTERN, args.expected_sha256):
        parser.error("--expected-sha256 must be 64 lowercase hexadecimal digits")
    try:
        manifest = publish_pcd(
            args.original,
            args.output_dir,
            expected_sha256=args.expected_sha256,
            minimum_points=args.fixture_minimum_points,
        )
    except (OSError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")
    if manifest is None:
        print(
            f"No LOD published: requires more than {args.fixture_minimum_points:,} finite points."
        )
    else:
        print(
            f"Ready: {manifest.source_fingerprint}, generation {manifest.generation}, "
            f"{manifest.total_points:,} points, {len(manifest.nodes):,} nodes, "
            f"{manifest.chunk_file.size_bytes:,} packed bytes"
        )


if __name__ == "__main__":
    main()
