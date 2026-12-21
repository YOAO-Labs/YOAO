"""Standalone verified uv package extraction, also executed by Python over SSH."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import stat
import sys
import tarfile
import tempfile
import zipfile


def _digest(stream) -> str:
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()


def _verify_tree(fresh: Path, cached: Path) -> None:
    if cached.is_symlink() or not cached.is_dir():
        raise ValueError("插件包缓存不是普通目录")
    if {p.name for p in fresh.iterdir()} != {p.name for p in cached.iterdir()}:
        raise ValueError("插件包缓存文件与归档不一致")
    for source in fresh.iterdir():
        target = cached / source.name
        if source.is_dir():
            _verify_tree(source, target)
        elif target.is_symlink() or not target.is_file():
            raise ValueError(f"插件包缓存不是普通文件：{source.name}")
        else:
            with source.open("rb") as a, target.open("rb") as b:
                if _digest(a) != _digest(b):
                    raise ValueError(f"插件包缓存内容与归档不一致：{source.name}")


def extract_verified_package(archive: Path, expected_sha256: str) -> Path:
    """Never replace a tree used by a running installation or trust a marker file."""
    if archive.is_symlink() or not archive.is_file():
        raise ValueError("插件包归档不是普通文件")
    destination = archive.with_suffix(".unpacked")
    with (
        archive.open("rb") as stream,
        tempfile.TemporaryDirectory(dir=archive.parent) as tmp,
    ):
        if _digest(stream) != expected_sha256:
            raise ValueError("官方 uv 插件包 SHA-256 校验失败")
        staging = Path(tmp) / "package"
        staging.mkdir(mode=0o700)
        is_zip = zipfile.is_zipfile(stream)
        stream.seek(0)
        if is_zip:
            with zipfile.ZipFile(stream) as zf:
                for info in zf.infolist():
                    path = Path(info.filename)
                    if path.is_absolute() or ".." in path.parts:
                        raise ValueError(f"插件包包含越界路径：{path}")
                    if stat.S_ISLNK(info.external_attr >> 16):
                        raise ValueError(f"插件包禁止包含符号链接：{path}")
                    zf.extract(info, staging)
        else:
            with tarfile.open(fileobj=stream, mode="r:*") as tf:
                for member in tf:
                    path = Path(member.name)
                    if path.is_absolute() or ".." in path.parts:
                        raise ValueError(f"插件包包含越界路径：{path}")
                    if not (member.isfile() or member.isdir()):
                        raise ValueError(f"插件包禁止包含符号链接或特殊文件：{path}")
                tf.extractall(staging)
        entries = [e for e in staging.iterdir() if not e.name.startswith(".")]
        if len(entries) == 1 and entries[0].is_dir():
            staging = entries[0]
        if destination.exists() or destination.is_symlink():
            _verify_tree(staging, destination)
        else:
            os.rename(staging, destination)
    return destination


if __name__ == "__main__":
    print(extract_verified_package(Path(sys.argv[1]), sys.argv[2]))
