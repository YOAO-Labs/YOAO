"""Prove a saved test S3 image's Docker ID from the pinned RustFS index."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile

REPOSITORY = "rustfs/rustfs"
INDEX_DIGEST = "sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620"
REGISTRY_IMAGE = f"{REPOSITORY}@{INDEX_DIGEST}"


def verified_manifest(path: Path, digest: str) -> dict:
    raw = path.read_bytes()
    if f"sha256:{hashlib.sha256(raw).hexdigest()}" != digest:
        raise ValueError(f"Wrong digest for {path.name}")
    return json.loads(raw)


def amd64_manifest_digest(directory: Path) -> str:
    index = verified_manifest(directory / "index.json", INDEX_DIGEST)
    (descriptor,) = [
        entry
        for entry in index["manifests"]
        if entry["platform"] == {"os": "linux", "architecture": "amd64"}
    ]
    return descriptor["digest"]


def archived_image_id(directory: Path) -> str:
    manifest = verified_manifest(
        directory / "amd64.json", amd64_manifest_digest(directory)
    )
    return manifest["config"]["digest"]


def verify_archive(directory: Path) -> str:
    image_id = archived_image_id(directory)
    with tarfile.open(directory / "image.tar") as archive:
        (entry,) = json.load(archive.extractfile("manifest.json"))
        config = archive.extractfile(entry["Config"]).read()
        if (
            entry.get("RepoTags")
            or f"sha256:{hashlib.sha256(config).hexdigest()}" != image_id
        ):
            raise ValueError(
                "Expected one untagged image matching the pinned linux/amd64 config"
            )
    return image_id


def fetch_manifest(path: Path, image: str) -> None:
    raw = subprocess.check_output(
        ["docker", "buildx", "imagetools", "inspect", "--raw", image]
    )
    path.write_bytes(raw)


def prepare(directory: Path) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    image = REGISTRY_IMAGE
    subprocess.run(["docker", "pull", "--platform", "linux/amd64", image], check=True)
    fetch_manifest(directory / "index.json", image)
    fetch_manifest(
        directory / "amd64.json",
        f"docker.io/{REPOSITORY}@{amd64_manifest_digest(directory)}",
    )
    image_id = archived_image_id(directory)
    actual = subprocess.check_output(
        ["docker", "image", "inspect", "--format", "{{.Id}}", image], text=True
    )
    if actual.strip() != image_id:
        raise ValueError("Pulled image does not match the pinned linux/amd64 manifest")
    subprocess.run(
        ["docker", "save", "--output", directory / "image.tar", image_id], check=True
    )


if __name__ == "__main__":
    operation, path = sys.argv[1:]
    if operation == "prepare":
        prepare(Path(path))
    elif operation == "verify":
        print(verify_archive(Path(path)))
    else:
        raise SystemExit("expected prepare or verify")
