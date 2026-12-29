import argparse
from dataclasses import dataclass
from email.parser import BytesHeaderParser
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from time import sleep
import tomllib
from urllib.parse import urlsplit
from zipfile import BadZipFile, ZipFile

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name, parse_wheel_filename
from packaging.version import Version

SDK = "yoao-sdk"
PLUGIN_SDK = "yoao-plugin-sdk"


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


@dataclass(frozen=True)
class Pin:
    name: str
    version: Version
    wheel: Path
    digest: str
    preview: bool

    def check_version(self, version: str, path: Path) -> None:
        if not self.preview and self.version < Version(version):
            raise ValueError(
                f"{path}: refusing to downgrade {self.name} from {version} to {self.version}"
            )

    def requirement(self) -> str:
        source = f" @ {self.wheel.as_uri()}" if self.preview else f"=={self.version}"
        return f"{self.name}{source} --hash=sha256:{self.digest}\n"


def read_pins(directory: Path, preview: bool) -> dict[str, Pin]:
    pins = {}
    for path in directory.resolve().glob("*.whl"):
        name, version, _, _ = parse_wheel_filename(path.name)
        stem = f"{name.replace('-', '_')}-{version}"
        if (
            name not in {SDK, PLUGIN_SDK}
            or name in pins
            or path.is_symlink()
            or path.name != f"{stem}-py3-none-any.whl"
        ):
            raise ValueError(f"Unexpected SDK wheel: {path}")
        if not preview and (version.is_prerelease or version.local):
            raise ValueError(f"Expected a public stable release: {path}")
        with ZipFile(path) as archive:
            dist_info = f"{stem}.dist-info"
            files = sorted(
                p
                for p in archive.namelist()
                if p.endswith((".dist-info/METADATA", ".dist-info/WHEEL"))
            )
            if files != [f"{dist_info}/METADATA", f"{dist_info}/WHEEL"]:
                raise ValueError(f"Unexpected wheel metadata: {path}")
            metadata, wheel = (
                BytesHeaderParser().parsebytes(archive.read(p)) for p in files
            )
            if (
                metadata.get_all("Name") != [name]
                or metadata.get_all("Version") != [str(version)]
                or wheel.get_all("Tag") != ["py3-none-any"]
                or wheel.get_all("Root-Is-Purelib") != ["true"]
            ):
                raise ValueError(f"Wheel metadata does not match filename: {path}")
        pins[name] = Pin(name, version, path, sha256(path), preview)
    if pins.keys() != {SDK, PLUGIN_SDK}:
        raise ValueError(
            f"Expected one {SDK} and one {PLUGIN_SDK} wheel in {directory}"
        )
    return pins


def check_previous(requirement: Requirement, pin: Pin, path: Path) -> str:
    specs = list(requirement.specifier)
    if len(specs) != 1 or specs[0].operator != "==" or "*" in specs[0].version:
        raise ValueError(f"{path}: expected an exact pin, found {requirement}")
    pin.check_version(specs[0].version, path)
    return specs[0].version


def requirements(path: Path, pins: tuple[Pin, ...]) -> str:
    if path.exists():
        expected = {pin.name: pin for pin in pins}
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            req = Requirement(line.partition(" --hash=")[0])
            pin = expected.get(canonicalize_name(req.name))
            if not pin:
                raise ValueError(f"{path}: unexpected requirement {req}")
            if not req.url:
                check_previous(req, pin, path)
    return "".join(pin.requirement() for pin in pins)


def uv_sources(project: dict) -> dict:
    return project.setdefault("tool", {}).setdefault("uv", {}).setdefault("sources", {})


def pyproject(path: Path, pins: tuple[Pin, ...]) -> str:
    text = path.read_text(encoding="utf-8")
    project = tomllib.loads(text)
    dependencies = (
        project["dependency-groups"]["plugin-tests"]
        if project["project"]["name"] == SDK
        else project["project"]["dependencies"]
    )
    pending = {pin.name: pin for pin in pins}
    for i, dependency in enumerate(dependencies):
        req = Requirement(dependency)
        name = canonicalize_name(req.name)
        if name not in {SDK, PLUGIN_SDK}:
            continue
        if name not in pending:
            raise ValueError(f"{path}: unexpected or repeated dependency {name}")
        pin = pending.pop(name)
        old = check_previous(req, pin, path)
        dependencies[i] = re.sub(
            r"(==\s*)" + re.escape(old), rf"\g<1>{pin.version}", dependency, count=1
        )
        for quote in ('"', "'"):
            text = text.replace(
                f"{quote}{dependency}{quote}", f"{quote}{dependencies[i]}{quote}"
            )
    if pending:
        raise ValueError(f"{path}: missing dependencies {sorted(pending)}")

    sources = uv_sources(project)
    for key in list(sources):
        if canonicalize_name(key) in {SDK, PLUGIN_SDK}:
            del sources[key]
            text = re.sub(rf"(?m)^[ \t]*{re.escape(key)}[ \t]*=.*\n?", "", text)
    header = "[tool.uv.sources]\n"
    overrides = ""
    for pin in pins:
        if pin.preview:
            sources[pin.name] = {"path": str(pin.wheel)}
            overrides += f"{pin.name} = {{ path = {json.dumps(str(pin.wheel))} }}\n"
    if overrides:
        if header not in text:
            text = text.rstrip() + "\n\n" + header
        text = text.replace(header, header + overrides)
    elif not sources:
        text = text.replace(header + "\n", "").replace(header, "").rstrip() + "\n"

    updated = tomllib.loads(text)
    uv_sources(updated)
    if updated != project:
        raise ValueError(f"{path}: could not isolate SDK dependencies and sources")
    return text


def verify_wheel(path: Path, package: dict, pin: Pin) -> None:
    expected_source = (
        {"path": str(pin.wheel)}
        if pin.preview
        else {"registry": "https://pypi.org/simple"}
    )
    if (
        package.get("version") != str(pin.version)
        or package["source"] != expected_source
    ):
        raise ValueError(f"{path}: unexpected version or source for {pin.name}")
    wheels = package.get("wheels", [])
    if len(wheels) != 1 or wheels[0].get("hash") != f"sha256:{pin.digest}":
        raise ValueError(
            f"{path}: expected only the verified wheel hash for {pin.name}"
        )
    if pin.preview:
        if wheels[0].get("filename") != pin.wheel.name:
            raise ValueError(f"{path}: expected preview wheel {pin.wheel.name}")
    else:
        url = urlsplit(wheels[0].get("url", ""))
        if (
            url.scheme != "https"
            or url.netloc != "files.pythonhosted.org"
            or not url.path.endswith("/" + pin.wheel.name)
        ):
            raise ValueError(f"{path}: expected PyPI wheel {pin.wheel.name}")


def packages(path: Path) -> list[dict]:
    with path.open("rb") as stream:
        return tomllib.load(stream)["package"]


def wait_for_public_wheels(requirements_file: Path) -> None:
    command = [
        "uv",
        "pip",
        "install",
        "--python",
        sys.executable,
        "--dry-run",
        "--reinstall",
        "--no-deps",
        "--only-binary=:all:",
        "-r",
        requirements_file,
    ]
    for delay in (10, 20, 30, 60, 120, 180, 180):
        result = subprocess.run(command)
        if result.returncode != 1:
            result.check_returncode()
            return
        print(f"Waiting {delay}s for the SDK wheels to appear on PyPI", flush=True)
        sleep(delay)
    subprocess.run(command, check=True)


def lock_project(
    root: Path, pins: tuple[Pin, ...], plugin_tests: Pin | None = None
) -> None:
    path = root / "uv.lock"
    expected = {pin.name: pin for pin in pins}
    for package in packages(path):
        if pin := expected.get(package["name"]):
            pin.check_version(package["version"], path)
    env = os.environ.copy()
    env.pop("UV_PYTHON", None)
    for args in ([], ["--check"]):
        subprocess.run(["uv", "lock", *args], cwd=root, env=env, check=True)
    for package in packages(path):
        name = package["name"]
        metadata = package.get("metadata", {})
        for dep in metadata.get("requires-dist", []):
            if dep["name"] in {SDK, PLUGIN_SDK} and "url" in dep:
                raise ValueError(f"{path}: remaining direct URL for {dep['name']}")
        if name == SDK and plugin_tests:
            group = metadata.get("requires-dev", {}).get("plugin-tests", [])
            tests = [dep for dep in group if dep["name"] == PLUGIN_SDK]
            source = (
                ("path", str(plugin_tests.wheel))
                if plugin_tests.preview
                else ("specifier", f"=={plugin_tests.version}")
            )
            if (
                "editable" not in package["source"]
                or len(tests) != 1
                or source not in tests[0].items()
                or "url" in tests[0]
            ):
                raise ValueError(f"{path}: expected updated plugin-tests requirement")
            plugin_tests = None
        elif name in {SDK, PLUGIN_SDK}:
            if name not in expected:
                raise ValueError(f"{path}: unexpected or repeated package {name}")
            verify_wheel(path, package, expected.pop(name))
    if expected or plugin_tests:
        raise ValueError(f"{path}: missing required SDK packages")


def write_changed(path: Path, text: str) -> None:
    if not path.exists() or path.read_text(encoding="utf-8") != text:
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_text(text, encoding="utf-8")
        temporary.replace(path)


def update_manifest(root: Path) -> None:
    path = root / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    extension = manifest["extension"]
    targets = [
        target
        for target in (extension, *extension.get("target_artifacts", []))
        if target.get("lockfile", extension.get("lockfile")) == "uv.lock"
    ]
    if not targets:
        return
    digest = sha256(root / "uv.lock")
    for target in targets:
        target["lockfile_sha256"] = digest
    write_changed(path, json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")


def update(
    platform: Path, plugin_sdk: Path, plugins: Path, wheels: Path, preview: bool
) -> None:
    pins = read_pins(wheels, preview)
    sdk, plugin = pins[SDK], pins[PLUGIN_SDK]
    sdk_root = platform / "packages/python-sdk"
    projects = {sdk_root: (plugin,)}
    for kind, selected in (("inference", (plugin, sdk)), ("trainer", (plugin,))):
        paths = sorted((plugins / "plugins" / kind).glob("*/pyproject.toml"))
        if not paths:
            raise ValueError(f"No {kind} plugin projects in {plugins}")
        projects.update((path.parent, selected) for path in paths)
    updates = {}
    for root, selected in projects.items():
        path = root / "pyproject.toml"
        updates[path] = pyproject(path, selected)
    first_party = plugins / "scripts/first-party-requirements.lock"
    for path, selected in (
        (first_party, (plugin, sdk)),
        (plugins / "scripts/plugin-sdk-requirements.lock", (plugin,)),
        (plugin_sdk / "scripts/protocol-requirements.lock", (sdk,)),
    ):
        updates[path] = requirements(path, selected)
    for path, text in updates.items():
        write_changed(path, text)
    if not preview:
        wait_for_public_wheels(first_party)
    for root, selected in projects.items():
        lock_project(root, selected, plugin if root == sdk_root else None)
        if root.parent.name == "trainer":
            update_manifest(root)
    for app in ("api", "inference", "training-executor"):
        lock_project(platform / "apps" / app, (), plugin)
    for action in ("--write", "--check"):
        subprocess.run(
            [sys.executable, "scripts/validate-catalog.py", action],
            cwd=plugins,
            check=True,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Update SDK consumers in disposable checkouts."
    )
    for arg in ("--platform", "--plugin-sdk", "--plugins", "--wheels"):
        parser.add_argument(arg, type=Path, required=True)
    parser.add_argument(
        "--preview", action="store_true", help="Use local wheels instead of PyPI."
    )
    try:
        update(**vars(parser.parse_args()))
    except (ValueError, OSError, BadZipFile, subprocess.CalledProcessError) as exc:
        sys.exit(f"SDK pin update failed: {exc}")
