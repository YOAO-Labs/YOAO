#!/usr/bin/env python3
"""Stage Python wheels from an explicitly identified, hash-verified manifest."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from urllib.parse import urljoin, urlsplit
from urllib.request import urlopen


HEX = re.compile(r"[0-9a-f]{64}\Z")


def canonical(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def checked(data, expected, label):
    if not isinstance(expected, str) or not HEX.fullmatch(expected):
        raise ValueError(f"invalid SHA256 for {label}")
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"artifact hash mismatch: {label}")
    return data


def fetch(manifest, sha256, output, packages=(), *, keep_manifest=False):
    if not isinstance(manifest, str) or not manifest.strip():
        raise ValueError("manifest path or URL is required")
    if not isinstance(sha256, str) or not HEX.fullmatch(sha256):
        raise ValueError("invalid SHA256 for manifest")
    parsed = urlsplit(manifest)
    if parsed.scheme in ("http", "https", "file"):

        def read_artifact(name=None):
            url = urljoin(manifest, name) if name else manifest
            with urlopen(url, timeout=120) as response:
                return response.read()

    elif not parsed.scheme or (
        len(parsed.scheme) == 1
        and manifest[1:2] == ":"
        and manifest[2:3] in ("/", "\\")
    ):
        source = Path(manifest)

        def read_artifact(name=None):
            return (source.parent / name if name else source).read_bytes()

    else:
        raise ValueError(f"unsupported manifest URL scheme: {parsed.scheme}")

    manifest_data = checked(read_artifact(), sha256, "manifest")
    document = json.loads(manifest_data)
    wanted = {canonical(name) for name in packages}
    selected = {}
    for item in document["files"]:
        name = item["file"]
        if (
            not isinstance(name, str)
            or Path(name).name != name
            or "\\" in name
            or name in ("", ".", "..")
        ):
            raise ValueError("invalid artifact filename")
        if not name.endswith(".whl"):
            continue
        if len(name[:-4].split("-")) < 5:
            raise ValueError(f"invalid wheel filename: {name}")
        distribution = canonical(name.split("-", 1)[0])
        if wanted and distribution not in wanted:
            continue
        if distribution == "yoao-plugin-sdk" and sha256 != PLUGIN_MANIFEST_SHA256:
            raise ValueError("Plugin-SDK must come from the pinned SDK wheel manifest")
        if distribution in selected:
            raise ValueError(f"multiple wheels for {distribution}")
        selected[distribution] = (name, item["sha256"])
    missing = wanted - selected.keys()
    if missing:
        raise ValueError(f"requested wheels absent from manifest: {sorted(missing)}")
    if not selected:
        raise ValueError("manifest contains no selected wheels")
    verified = [
        (name, checked(read_artifact(name), digest, name))
        for name, digest in selected.values()
    ]
    output.mkdir(parents=True, exist_ok=True)
    if keep_manifest:
        verified.append(("manifest.json", manifest_data))
    with TemporaryDirectory(dir=output) as temporary:
        for name, data in verified:
            destination = output / name
            if (
                not destination.is_symlink()
                and destination.is_file()
                and destination.read_bytes() == data
            ):
                continue
            staged = Path(temporary) / name
            staged.write_bytes(data)
            staged.replace(destination)
    return [output / name for name, _ in verified if name.endswith(".whl")]


PLUGIN_MANIFEST_SHA256 = (
    "9b977a5b528a03489336bd5d41da0f572315b62030da06c32886a4daa91c3d51"
)
DEFAULT_PLUGIN_MANIFEST_URL = (
    "https://github.com/YOAO-Labs/Plugin-SDK/releases/download/"
    "v0.1.0-rc.20261227/manifest.json"
)


def stage_plugin_sdk(output, cache_from=None, *, release_manifest=None):
    output = output.absolute()
    if output.resolve() != output:
        raise ValueError(
            f"Plugin-SDK artifact directory must be local to this checkout: {output}"
        )
    options = {"packages": ("yoao-plugin-sdk",), "keep_manifest": True}
    for directory in (output, cache_from):
        if directory is None:
            continue
        manifest = directory / "manifest.json"
        if (
            manifest.is_file()
            and hashlib.sha256(manifest.read_bytes()).hexdigest()
            == PLUGIN_MANIFEST_SHA256
        ):
            try:
                return fetch(str(manifest), PLUGIN_MANIFEST_SHA256, output, **options)
            except FileNotFoundError:
                continue
    if not release_manifest:
        raise ValueError(
            "Missing pinned Plugin-SDK wheel. Set YOAO_INFERENCE_MANIFEST or pass "
            "--plugin-manifest with the published "
            "SDK pair manifest or --cache-from with the output of "
            "Plugin-SDK/scripts/build-inference-wheels.py "
            f"(manifest SHA256 {PLUGIN_MANIFEST_SHA256})."
        )
    return fetch(release_manifest, PLUGIN_MANIFEST_SHA256, output, **options)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--manifest", help="custom manifest path or URL with its wheels alongside it"
    )
    parser.add_argument("--sha256", help="SHA256 of the custom manifest bytes")
    parser.add_argument("--output", type=Path)
    parser.add_argument(
        "--package",
        action="append",
        default=[],
        help="distribution from the custom manifest",
    )
    parser.add_argument(
        "--cache-from",
        type=Path,
        help="reuse a primary checkout's verified Plugin-SDK artifacts",
    )
    parser.add_argument(
        "--plugin-manifest", help="URL or path of the pinned SDK pair manifest"
    )
    args = parser.parse_args()
    if args.manifest is not None or args.sha256 is not None or args.package:
        if (
            not args.manifest
            or not args.sha256
            or args.cache_from
            or args.plugin_manifest
            or not args.output
        ):
            parser.error(
                "a custom selection requires only --manifest, --sha256, --output and optional --package"
            )
        wheels = fetch(args.manifest, args.sha256, args.output, args.package)
    else:
        output = (
            args.output
            or Path(__file__).resolve().parents[2] / ".artifacts/python/plugin-sdk"
        )
        wheels = stage_plugin_sdk(
            output,
            args.cache_from,
            release_manifest=args.plugin_manifest
            or os.environ.get("YOAO_INFERENCE_MANIFEST")
            or DEFAULT_PLUGIN_MANIFEST_URL,
        )
    for wheel in wheels:
        print(wheel.resolve())
