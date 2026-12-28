#!/usr/bin/env python3
"""Synchronize YOAO application release versions, changelog, lockfile, and OpenAPI artifacts."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import date
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

SEMVER_RE = re.compile(
    r"^v?(?P<major>0|[1-9]\d*)\.(?P<minor>0|[1-9]\d*)\.(?P<patch>0|[1-9]\d*)"
    r"(?:-(?P<prerelease>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$"
)
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CONFIG_VERSION_RE = re.compile(r'^(\s*app_version:\s*str\s*=\s*")([^"]+)(")', re.M)
CHANGELOG_HEADING_RE = re.compile(
    r"^## \[(?P<label>[^\]]+)\](?:\s*-\s*(?P<date>\d{4}-\d{2}-\d{2}))?\s*$",
    re.M,
)


@dataclass(frozen=True)
class SemVer:
    major: int
    minor: int
    patch: int
    prerelease: str | None = None

    @property
    def text(self) -> str:
        base = f"{self.major}.{self.minor}.{self.patch}"
        return f"{base}-{self.prerelease}" if self.prerelease else base

    @property
    def minor_line(self) -> str:
        return f"{self.major}.{self.minor}.x"

    @property
    def minor_pair(self) -> tuple[int, int]:
        return (self.major, self.minor)


def parse_version(raw: str) -> SemVer:
    match = SEMVER_RE.fullmatch(raw.strip())
    if not match:
        raise ValueError(f"Invalid SemVer version: {raw!r}")
    return SemVer(
        major=int(match.group("major")),
        minor=int(match.group("minor")),
        patch=int(match.group("patch")),
        prerelease=match.group("prerelease"),
    )


def _atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(path)


def _split_changelog(text: str) -> tuple[str, list[tuple[str, str | None, str]]]:
    matches = list(CHANGELOG_HEADING_RE.finditer(text))
    if not matches:
        raise ValueError("CHANGELOG.md contains no `## [...]` headings")
    preamble = text[: matches[0].start()]
    sections: list[tuple[str, str | None, str]] = []
    for idx, match in enumerate(matches):
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
        body = text[match.end() : end]
        sections.append((match.group("label"), match.group("date"), body))
    return preamble, sections


def _insert_history_table_row(preamble: str, minor_line: str, rel_path: str) -> str:
    if f"({rel_path})" in preamble:
        return preamble
    lines = preamble.splitlines(keepends=True)
    for idx, line in enumerate(lines):
        if re.match(r"^\|\s*-+\s*\|\s*-+\s*\|", line):
            row = f"| {minor_line} | [{rel_path}]({rel_path}) |\n"
            lines.insert(idx + 1, row)
            return "".join(lines)
    raise ValueError("Could not locate history table separator in CHANGELOG.md")


def plan_changelog_update(
    changelog_text: str,
    version: SemVer,
    release_date: str,
    *,
    allow_empty_unreleased: bool = False,
) -> tuple[str, tuple[str, str] | None]:
    if not DATE_RE.fullmatch(release_date):
        raise ValueError(f"Release date must be YYYY-MM-DD, got {release_date!r}")

    preamble, sections = _split_changelog(changelog_text)
    if sections[0][0] != "Unreleased":
        raise ValueError("Top section of CHANGELOG.md must be `## [Unreleased]`")

    for label, _, _ in sections[1:]:
        if label == version.text:
            raise ValueError(f"CHANGELOG.md already contains section [{version.text}]")

    unreleased_body = sections[0][2].strip("\r\n")
    if not unreleased_body.strip() and not allow_empty_unreleased:
        raise ValueError(
            "CHANGELOG.md `## [Unreleased]` is empty; add entries or pass --allow-empty-unreleased"
        )

    existing_releases = sections[1:]
    archive_spec: tuple[str, str] | None = None
    kept_releases = list(existing_releases)

    if existing_releases:
        latest_ver = parse_version(existing_releases[0][0])
        if latest_ver.minor_pair != version.minor_pair:
            to_archive = []
            remaining = []
            for entry in existing_releases:
                entry_ver = parse_version(entry[0])
                if entry_ver.minor_pair == latest_ver.minor_pair:
                    to_archive.append(entry)
                else:
                    remaining.append(entry)
            if to_archive:
                rel_path = f"docs/changelogs/{latest_ver.minor_line}.md"
                archive_chunks = [
                    f"# Changelog · {latest_ver.minor_line}\n\n"
                    "> 最新版本见 [主变更日志](../../CHANGELOG.md)。\n"
                ]
                for label, sec_date, body in to_archive:
                    heading = (
                        f"## [{label}] - {sec_date}" if sec_date else f"## [{label}]"
                    )
                    archive_chunks.append(f"\n{heading}\n\n{body.strip()}\n")
                archive_spec = (rel_path, "".join(archive_chunks))
                preamble = _insert_history_table_row(
                    preamble, latest_ver.minor_line, rel_path
                )
                kept_releases = remaining

    parts = [preamble.rstrip("\n"), "\n\n## [Unreleased]\n\n"]
    parts.append(f"## [{version.text}] - {release_date}\n")
    if unreleased_body.strip():
        parts.append(f"\n{unreleased_body.strip()}\n")
    for label, sec_date, body in kept_releases:
        heading = f"## [{label}] - {sec_date}" if sec_date else f"## [{label}]"
        parts.append(f"\n{heading}\n")
        if body.strip():
            parts.append(f"\n{body.strip()}\n")
    return "".join(parts), archive_spec


def extract_changelog_notes(repo_root: Path, version: SemVer) -> str:
    candidates = [
        repo_root / "CHANGELOG.md",
        repo_root / "docs" / "changelogs" / f"{version.minor_line}.md",
    ]
    for path in candidates:
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        _, sections = _split_changelog(text)
        for label, _, body in sections:
            if label == version.text:
                cleaned = body.strip()
                if not cleaned:
                    raise ValueError(f"Release section [{version.text}] is empty")
                return cleaned + "\n"
    raise ValueError(f"Release section [{version.text}] not found in CHANGELOG.md")


def _update_config_py(text: str, version: str) -> str:
    matches = list(CONFIG_VERSION_RE.finditer(text))
    if len(matches) != 1:
        raise ValueError(
            f"Expected exactly 1 app_version field in config.py, found {len(matches)}"
        )
    return CONFIG_VERSION_RE.sub(rf"\g<1>{version}\g<3>", text, count=1)


def _read_config_version(text: str) -> str | None:
    match = CONFIG_VERSION_RE.search(text)
    return match.group(2) if match else None


def _update_pyproject_toml(text: str, version: str) -> str:
    lines = text.splitlines(keepends=True)
    in_project = False
    replaced = 0
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_project = stripped == "[project]"
            continue
        if in_project:
            match = re.match(r'^(\s*version\s*=\s*")([^"]+)(".*)$', line)
            if match:
                lines[idx] = f"{match.group(1)}{version}{match.group(3)}\n"
                replaced += 1
    if replaced != 1:
        raise ValueError(
            f"Expected exactly 1 [project].version entry in pyproject.toml, found {replaced}"
        )
    return "".join(lines)


def _read_pyproject_version(text: str) -> str | None:
    in_project = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_project = stripped == "[project]"
            continue
        if in_project:
            match = re.match(r'^\s*version\s*=\s*"([^"]+)"\s*$', line)
            if match:
                return match.group(1)
    return None


def _update_package_json(text: str, version: str) -> str:
    data = json.loads(text)
    if "version" not in data:
        raise ValueError("package.json has no top-level `version` field")
    data["version"] = version
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def _read_uv_lock_api_version(text: str) -> str | None:
    blocks = text.split("[[package]]")
    for block in blocks[1:]:
        name_m = re.search(r'^name\s*=\s*"([^"]+)"\s*$', block, re.M)
        if name_m and name_m.group(1) == "api":
            ver_m = re.search(r'^version\s*=\s*"([^"]+)"\s*$', block, re.M)
            return ver_m.group(1) if ver_m else None
    return None


def _resolve_python(venv_python: Path) -> list[str]:
    if venv_python.is_file():
        return [str(venv_python)]
    return [sys.executable]


def _run(cmd: list[str], *, cwd: Path) -> None:
    proc = subprocess.run(cmd, cwd=cwd, check=False)
    if proc.returncode != 0:
        raise RuntimeError(
            f"Command failed (exit {proc.returncode}) in {cwd}: {' '.join(cmd)}"
        )


def check_release_sync(repo_root: Path, version: SemVer) -> list[str]:
    problems: list[str] = []

    changelog_path = repo_root / "CHANGELOG.md"
    if not changelog_path.is_file():
        problems.append("CHANGELOG.md is missing")
    else:
        _, sections = _split_changelog(changelog_path.read_text(encoding="utf-8"))
        found = any(
            label == version.text and sec_date is not None
            for label, sec_date, _ in sections
        )
        if not found:
            archive_path = (
                repo_root / "docs" / "changelogs" / f"{version.minor_line}.md"
            )
            if archive_path.is_file():
                _, archived = _split_changelog(archive_path.read_text(encoding="utf-8"))
                found = any(
                    label == version.text and sec_date is not None
                    for label, sec_date, _ in archived
                )
        if not found:
            problems.append(
                f"CHANGELOG.md missing released heading `## [{version.text}] - YYYY-MM-DD`"
            )

    config_path = repo_root / "apps" / "api" / "app" / "config.py"
    cfg_ver = (
        _read_config_version(config_path.read_text(encoding="utf-8"))
        if config_path.is_file()
        else None
    )
    if cfg_ver != version.text:
        problems.append(
            f"apps/api/app/config.py app_version={cfg_ver!r} != {version.text!r}"
        )

    pyproject_path = repo_root / "apps" / "api" / "pyproject.toml"
    py_ver = (
        _read_pyproject_version(pyproject_path.read_text(encoding="utf-8"))
        if pyproject_path.is_file()
        else None
    )
    if py_ver != version.text:
        problems.append(
            f"apps/api/pyproject.toml [project].version={py_ver!r} != {version.text!r}"
        )

    web_pkg_path = repo_root / "apps" / "web" / "package.json"
    web_ver = (
        json.loads(web_pkg_path.read_text(encoding="utf-8")).get("version")
        if web_pkg_path.is_file()
        else None
    )
    if web_ver != version.text:
        problems.append(
            f"apps/web/package.json version={web_ver!r} != {version.text!r}"
        )

    desktop_pkg_path = repo_root / "apps" / "desktop" / "package.json"
    desktop_ver = (
        json.loads(desktop_pkg_path.read_text(encoding="utf-8")).get("version")
        if desktop_pkg_path.is_file()
        else None
    )
    if desktop_ver != version.text:
        problems.append(
            f"apps/desktop/package.json version={desktop_ver!r} != {version.text!r}"
        )

    uv_lock_path = repo_root / "apps" / "api" / "uv.lock"
    lock_ver = (
        _read_uv_lock_api_version(uv_lock_path.read_text(encoding="utf-8"))
        if uv_lock_path.is_file()
        else None
    )
    if lock_ver != version.text:
        problems.append(
            f"apps/api/uv.lock api version={lock_ver!r} != {version.text!r}"
        )

    openapi_path = repo_root / "apps" / "api" / "openapi.snapshot.json"
    openapi_ver = (
        (json.loads(openapi_path.read_text(encoding="utf-8")).get("info") or {}).get(
            "version"
        )
        if openapi_path.is_file()
        else None
    )
    if openapi_ver != version.text:
        problems.append(
            f"apps/api/openapi.snapshot.json info.version={openapi_ver!r} != {version.text!r}"
        )

    catalog_path = (
        repo_root
        / "packages"
        / "python-sdk"
        / "src"
        / "yoao"
        / "_operation_catalog.generated.json"
    )
    catalog_ver = (
        json.loads(catalog_path.read_text(encoding="utf-8")).get("openapi_version")
        if catalog_path.is_file()
        else None
    )
    if catalog_ver != version.text:
        problems.append(
            f"packages/python-sdk/src/yoao/_operation_catalog.generated.json "
            f"openapi_version={catalog_ver!r} != {version.text!r}"
        )

    return problems


def prepare_release(
    repo_root: Path,
    version: SemVer,
    release_date: str,
    *,
    dry_run: bool = False,
    skip_regen: bool = False,
    allow_empty_unreleased: bool = False,
) -> list[str]:
    changelog_path = repo_root / "CHANGELOG.md"
    config_path = repo_root / "apps" / "api" / "app" / "config.py"
    pyproject_path = repo_root / "apps" / "api" / "pyproject.toml"
    web_pkg_path = repo_root / "apps" / "web" / "package.json"
    desktop_pkg_path = repo_root / "apps" / "desktop" / "package.json"

    new_changelog, archive_spec = plan_changelog_update(
        changelog_path.read_text(encoding="utf-8"),
        version,
        release_date,
        allow_empty_unreleased=allow_empty_unreleased,
    )
    if archive_spec is not None:
        archive_path = repo_root / archive_spec[0]
        if archive_path.exists():
            raise ValueError(f"Changelog archive already exists: {archive_spec[0]}")

    new_config = _update_config_py(
        config_path.read_text(encoding="utf-8"), version.text
    )
    new_pyproject = _update_pyproject_toml(
        pyproject_path.read_text(encoding="utf-8"), version.text
    )
    new_web_pkg = _update_package_json(
        web_pkg_path.read_text(encoding="utf-8"), version.text
    )
    new_desktop_pkg = _update_package_json(
        desktop_pkg_path.read_text(encoding="utf-8"), version.text
    )

    touched = [
        "CHANGELOG.md",
        "apps/api/app/config.py",
        "apps/api/pyproject.toml",
        "apps/web/package.json",
        "apps/desktop/package.json",
    ]
    if archive_spec is not None:
        touched.insert(1, archive_spec[0])

    if dry_run:
        if not skip_regen:
            touched.extend(
                [
                    "apps/api/uv.lock (via uv lock --offline)",
                    "apps/api/openapi.snapshot.json (via export_openapi.py)",
                    "packages/python-sdk/src/yoao/_operation_catalog.generated.json (via generate_operation_catalog.py)",
                ]
            )
        return touched

    _atomic_write_text(changelog_path, new_changelog)
    if archive_spec is not None:
        _atomic_write_text(repo_root / archive_spec[0], archive_spec[1])
    _atomic_write_text(config_path, new_config)
    _atomic_write_text(pyproject_path, new_pyproject)
    _atomic_write_text(web_pkg_path, new_web_pkg)
    _atomic_write_text(desktop_pkg_path, new_desktop_pkg)

    if not skip_regen:
        uv_bin = shutil.which("uv")
        if not uv_bin:
            raise RuntimeError("`uv` executable not found in PATH")
        api_dir = repo_root / "apps" / "api"
        _run([uv_bin, "lock", "--offline"], cwd=api_dir)
        touched.append("apps/api/uv.lock")

        api_python = _resolve_python(api_dir / ".venv" / "bin" / "python")
        export_openapi = repo_root / "scripts" / "ops" / "export_openapi.py"
        _run([*api_python, str(export_openapi)], cwd=api_dir)
        _run([*api_python, str(export_openapi), "--check"], cwd=api_dir)
        touched.append("apps/api/openapi.snapshot.json")

        sdk_dir = repo_root / "packages" / "python-sdk"
        sdk_python = _resolve_python(sdk_dir / ".venv" / "bin" / "python")
        gen_catalog = sdk_dir / "scripts" / "generate_operation_catalog.py"
        _run([*sdk_python, str(gen_catalog)], cwd=sdk_dir)
        _run([*sdk_python, str(gen_catalog), "--check"], cwd=sdk_dir)
        touched.append("packages/python-sdk/src/yoao/_operation_catalog.generated.json")

    return touched


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="Target SemVer version (e.g. 1.0.0 or v1.0.0)")
    parser.add_argument(
        "--date",
        default=date.today().isoformat(),
        help="Release date in YYYY-MM-DD format (default: today)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate and list planned changes without writing files",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify all release artifacts already match the given version",
    )
    parser.add_argument(
        "--print-notes",
        action="store_true",
        help="Print the CHANGELOG.md section body for the given version and exit",
    )
    parser.add_argument(
        "--skip-regen",
        action="store_true",
        help="Skip regenerating uv.lock, OpenAPI snapshot, and SDK catalog",
    )
    parser.add_argument(
        "--allow-empty-unreleased",
        action="store_true",
        help="Allow promoting an empty `## [Unreleased]` section",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parents[2],
        help="Repository root directory (default: auto-detected)",
    )
    args = parser.parse_args(argv)

    try:
        version = parse_version(args.version)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    repo_root = args.repo_root.resolve()

    if args.print_notes:
        try:
            sys.stdout.write(extract_changelog_notes(repo_root, version))
            return 0
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1

    if args.check:
        problems = check_release_sync(repo_root, version)
        if problems:
            for item in problems:
                print(f"MISMATCH: {item}", file=sys.stderr)
            return 1
        print(f"OK: release artifacts match {version.text}")
        return 0

    try:
        touched = prepare_release(
            repo_root,
            version,
            args.date,
            dry_run=args.dry_run,
            skip_regen=args.skip_regen,
            allow_empty_unreleased=args.allow_empty_unreleased,
        )
    except (ValueError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    prefix = "[dry-run] would update" if args.dry_run else "Updated"
    print(f"{prefix} release {version.text} ({args.date}):")
    for rel in touched:
        print(f"  - {rel}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
