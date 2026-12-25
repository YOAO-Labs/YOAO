"""Shared macOS Seatbelt (`/usr/bin/sandbox-exec`) isolation helper.

Single authoritative owner of macOS sandbox probing and SBPL profile generation
used by `yoao_host.py`, `stdio_runner.py`, and `_plugin_uv.py`.

Security invariants:
- Accepts only SIP-protected `/usr/bin/sandbox-exec` (never falls back to PATH).
- Fails closed whenever `/usr/bin/sandbox-exec` is unavailable or fails a live
  offline file-deny + EPERM network-deny kernel enforcement probe.
- Canonicalizes every embedded path with `os.path.realpath` (resolving `/var` ->
  `/private/var`, `/tmp` -> `/private/tmp`) so Seatbelt vnode matching cannot
  silently miss rules.
- Rejects control characters (`\0`, `\r`, `\n`) and escapes quotes/backslashes
  before embedding any path into SBPL.
- In `strict_allowlist` mode: `(deny default)`, `(signal (target same-sandbox))`,
  no broad `/dev` read (preventing `/dev/ttys*` reads), GPU access scoped via
  Apple's `(system-graphics)` instead of unrestricted `iokit-open`, and runtime
  prefix allowlists exclude `/opt/homebrew/var`, `/usr/local/var`, `~`, and
  `~/.local`.
- In `deny_secrets` mode: denies `file-read-data`, `file-write*`, and
  `network-outbound` (blocking `AF_UNIX` `connect(2)` to Docker sockets), emits
  final `hard_deny_paths` LAST, and pins every ancestor directory of denied
  paths against `file-write*` so `os.rename(ancestor, ...)` cannot escape path
  rules.
"""

from __future__ import annotations

from collections.abc import Iterable
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Literal

NetworkPolicy = Literal["none", "loopback", "allow"]

_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec"
_SYSTEM_RO_SUBPATHS: tuple[str, ...] = (
    "/usr/lib",
    "/usr/share",
    "/usr/bin",
    "/bin",
    "/System/Library",
    "/Library/Apple",
    "/private/var/db/timezone",
)
_BREW_SAFE_SUBDIRS: tuple[str, ...] = (
    "Cellar",
    "opt",
    "lib",
    "Frameworks",
    "bin",
    "share",
)

_PROBED_MACOS_SANDBOX: bool | None = None


def reset_macos_sandbox_probe_cache() -> None:
    global _PROBED_MACOS_SANDBOX
    _PROBED_MACOS_SANDBOX = None


def sandbox_exec_path() -> str | None:
    if sys.platform != "darwin":
        return None
    if os.path.isfile(_SANDBOX_EXEC_PATH) and os.access(_SANDBOX_EXEC_PATH, os.X_OK):
        return _SANDBOX_EXEC_PATH
    return None


def _canonical_path_str(path: Path | str) -> str:
    raw = str(path)
    if not raw or "\x00" in raw or "\n" in raw or "\r" in raw:
        raise ValueError(f"Unsafe path for macOS sandbox profile: {raw!r}")
    resolved = os.path.realpath(os.path.abspath(os.path.expanduser(raw)))
    if (
        not resolved.startswith("/")
        or "\x00" in resolved
        or "\n" in resolved
        or "\r" in resolved
    ):
        raise ValueError(
            f"Unsafe resolved path for macOS sandbox profile: {resolved!r}"
        )
    return resolved


def _sbpl_quote(text: str) -> str:
    if "\x00" in text or "\n" in text or "\r" in text:
        raise ValueError(f"Control character forbidden in SBPL string: {text!r}")
    escaped = text.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _sbpl_path_filters(
    paths: Iterable[Path | str], *, literal_files: bool = False
) -> list[str]:
    seen: set[tuple[str, str]] = set()
    filters: list[str] = []
    for item in paths:
        canonical = _canonical_path_str(item)
        kind = "literal" if (literal_files and os.path.isfile(canonical)) else "subpath"
        key = (kind, canonical)
        if key in seen:
            continue
        seen.add(key)
        filters.append(f"({kind} {_sbpl_quote(canonical)})")
    return filters


def _ancestor_literal_filters(paths: Iterable[Path | str]) -> list[str]:
    """Emit `(literal "<ancestor>")` filters for every non-root ancestor directory.

    Denying `file-write*` on `(literal "<ancestor>")` prevents `os.rename(ancestor, ...)`
    from relocating a denied secret subtree out of Seatbelt's path rules while still
    allowing sibling writes inside that directory when permitted by other rules.
    """
    seen: set[str] = set()
    filters: list[str] = []
    for item in paths:
        canonical = _canonical_path_str(item)
        current = Path(canonical).parent
        while str(current) not in {"/", ""}:
            cur_str = str(current)
            if cur_str not in seen:
                seen.add(cur_str)
                filters.append(f"(literal {_sbpl_quote(cur_str)})")
            if current.parent == current:
                break
            current = current.parent
    return filters


def _dedup_real_paths(paths: Iterable[Path | str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for p in paths:
        c = _canonical_path_str(p)
        if c not in seen:
            seen.add(c)
            out.append(c)
    return out


def _protected_broad_roots() -> frozenset[str]:
    roots: set[str] = {
        "/",
        "/Users",
        "/home",
        "/root",
        "/opt",
        "/opt/homebrew",
        "/usr/local",
        "/var",
        "/private",
        "/private/var",
        "/tmp",
        "/private/tmp",
    }
    home_candidates = [Path.home()]
    env_home = os.environ.get("HOME", "").strip()
    if env_home:
        home_candidates.append(Path(env_home))
    for home in home_candidates:
        try:
            canon_home = Path(os.path.realpath(str(home)))
        except OSError:
            continue
        for sub in (
            canon_home,
            canon_home / ".local",
            canon_home / ".local" / "share",
            canon_home / ".local" / "state",
            canon_home / "Library",
            canon_home / "Library" / "Application Support",
        ):
            roots.add(str(sub))
    return frozenset(roots)


def _append_brew_runtime_subdirs(target_str: str, out: list[Path]) -> bool:
    for brew_root in ("/opt/homebrew", "/usr/local"):
        if target_str == brew_root or target_str.startswith(f"{brew_root}/"):
            base = Path(brew_root)
            for subdir in _BREW_SAFE_SUBDIRS:
                cand = base / subdir
                if cand.is_dir():
                    out.append(cand)
            return True
    return False


def safe_macos_runtime_ro_paths(
    executable: Path | str,
    *,
    include_sys_prefix: bool = False,
) -> list[Path]:
    """Compute minimal read-only runtime roots for an interpreter/binary on macOS.

    Never allowlists `/opt/homebrew` or `/usr/local` wholesale (which expose
    `/opt/homebrew/var/postgresql@16` and `etc/`) and never allowlists user home
    or `~/.local` (which expose `~/.ssh` and `~/.local/share/yoao-dev/keys`).
    """
    resolved = Path(_canonical_path_str(executable))
    protected = _protected_broad_roots()
    out: list[Path] = []
    exe_str = str(resolved)

    if not exe_str.startswith("/usr/") or exe_str.startswith("/usr/local/"):
        if not _append_brew_runtime_subdirs(exe_str, out):
            bind_root = resolved.parent.parent
            if bind_root.is_dir() and str(bind_root) not in protected:
                out.append(bind_root)
            elif resolved.parent.is_dir() and str(resolved.parent) not in protected:
                out.append(resolved.parent)
            else:
                out.append(resolved)

    if include_sys_prefix:
        prefix = Path(_canonical_path_str(sys.prefix))
        prefix_str = str(prefix)
        if not _append_brew_runtime_subdirs(prefix_str, out):
            if prefix.is_dir() and prefix_str not in protected:
                out.append(prefix)

    deduped: list[Path] = []
    seen: set[str] = set()
    for p in out:
        key = str(p)
        if key not in seen:
            seen.add(key)
            deduped.append(p)
    return deduped


def _network_rules(network: NetworkPolicy) -> list[str]:
    if network == "none":
        return []
    if network == "loopback":
        return [
            '(allow network-bind (local ip "localhost:*"))',
            '(allow network-inbound (local ip "localhost:*"))',
            '(allow network-outbound (remote ip "localhost:*"))',
        ]
    if network == "allow":
        return ["(allow network*)"]
    raise ValueError(f"Unsupported network policy: {network!r}")


def build_strict_allowlist_profile(
    *,
    read_only_paths: Iterable[Path | str] = (),
    read_write_paths: Iterable[Path | str] = (),
    network: NetworkPolicy = "none",
    allow_gpu: bool = False,
) -> str:
    """Build a strict `(deny default)` SBPL profile for untrusted/plugin children."""
    ro_filters = _sbpl_path_filters(
        [*_SYSTEM_RO_SUBPATHS, *read_only_paths, *read_write_paths]
    )
    rw_filters = ['(literal "/dev/null")', *_sbpl_path_filters(read_write_paths)]

    lines = [
        "(version 1)",
        "(deny default)",
        '(import "bsd.sb")',
        "(allow process-exec process-fork)",
        "(allow signal (target same-sandbox))",
        "(allow process-info* (target self))",
        "(allow file-read-metadata)",
        "(allow file-map-executable)",
    ]
    if allow_gpu:
        lines.extend(
            [
                "(system-graphics)",
                '(allow mach-lookup (global-name-prefix "com.apple.metal") (global-name-prefix "com.apple.GPURawCounter"))',
            ]
        )
    if ro_filters:
        lines.append("(allow file-read*")
        for flt in ro_filters:
            lines.append(f"  {flt}")
        lines.append(")")
    if rw_filters:
        lines.append("(allow file-write*")
        for flt in rw_filters:
            lines.append(f"  {flt}")
        lines.append(")")
    lines.extend(_network_rules(network))
    return "\n".join(lines) + "\n"


def build_deny_secrets_profile(
    *,
    deny_read_write_paths: Iterable[Path | str] = (),
    deny_write_paths: Iterable[Path | str] = (),
    allow_read_paths: Iterable[Path | str] = (),
    allow_write_paths: Iterable[Path | str] = (),
    hard_deny_paths: Iterable[Path | str] = (),
    network: NetworkPolicy = "allow",
    read_only_root: bool = False,
) -> str:
    """Build a role-scoped SBPL profile for host workers and deployers.

    Seatbelt evaluates rules last-match-wins:
    1. `(allow default)` sets base OS access for Python/Postgres/Valkey/S3 clients.
    2. When `read_only_root=True`, denies `file-write*` globally except standard
       device nodes (`/dev/null`, `/dev/zero`, `/dev/tty`, `/dev/fd`) and
       explicit `allow_write_paths`, matching Linux `bwrap --ro-bind / /`.
    3. `deny_read_write_paths` blocks parent secret/capability/private home trees
       and `AF_UNIX` `network-outbound` socket connections.
    4. `deny_write_paths` makes additional shared data roots read-only.
    5. `allow_read_paths` and `allow_write_paths` carve out ONLY this role's own
       capabilities, secret files, and writable scratch/state subdirectories.
    6. `hard_deny_paths` is emitted LAST for `file-read-data`, `file-write*`, and
       `network-outbound`, followed by `(deny file-write* (literal "<ancestor>"))`
       on all ancestors of denied paths to block `os.rename(ancestor, ...)` escapes.
    """
    deny_rw_list = list(deny_read_write_paths)
    hard_deny_list = list(hard_deny_paths)

    lines = ["(version 1)", "(allow default)"]
    if network == "none":
        lines.append("(deny network*)")
    elif network == "loopback":
        lines.append("(deny network*)")
        lines.extend(_network_rules("loopback"))

    if read_only_root:
        lines.extend(
            [
                "(deny file-write*)",
                "(allow file-write*",
                '  (literal "/dev/null")',
                '  (literal "/dev/zero")',
                '  (literal "/dev/tty")',
                '  (subpath "/dev/fd")',
                ")",
            ]
        )

    deny_rw = _sbpl_path_filters(deny_rw_list, literal_files=True)
    if deny_rw:
        lines.append("(deny file-read-data file-write* network-outbound")
        for flt in deny_rw:
            lines.append(f"  {flt}")
        lines.append(")")

    deny_w = _sbpl_path_filters(deny_write_paths)
    if deny_w:
        lines.append("(deny file-write*")
        for flt in deny_w:
            lines.append(f"  {flt}")
        lines.append(")")

    allow_r = _sbpl_path_filters(allow_read_paths, literal_files=True)
    if allow_r:
        lines.append("(allow file-read-data")
        for flt in allow_r:
            lines.append(f"  {flt}")
        lines.append(")")

    allow_w = _sbpl_path_filters(allow_write_paths)
    if allow_w:
        lines.append("(allow file-read-data file-write*")
        for flt in allow_w:
            lines.append(f"  {flt}")
        lines.append(")")

    hard_deny = _sbpl_path_filters(hard_deny_list, literal_files=True)
    if hard_deny:
        lines.append("(deny file-read-data file-write* network-outbound")
        for flt in hard_deny:
            lines.append(f"  {flt}")
        lines.append(")")

    ancestor_pins = _ancestor_literal_filters([*deny_rw_list, *hard_deny_list])
    if ancestor_pins:
        lines.append("(deny file-write*")
        for flt in ancestor_pins:
            lines.append(f"  {flt}")
        lines.append(")")

    return "\n".join(lines) + "\n"


def probe_macos_sandbox() -> bool:
    """Verify `/usr/bin/sandbox-exec` enforces BOTH file-read and offline EPERM network denial."""
    global _PROBED_MACOS_SANDBOX
    if _PROBED_MACOS_SANDBOX is not None:
        return _PROBED_MACOS_SANDBOX
    if sys.platform != "darwin":
        _PROBED_MACOS_SANDBOX = False
        return False
    if os.environ.get("YOAO_DISABLE_MACOS_SANDBOX", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }:
        _PROBED_MACOS_SANDBOX = False
        return False
    sbx = sandbox_exec_path()
    py = Path(os.path.realpath(sys.executable))
    if not sbx or not py.is_file():
        _PROBED_MACOS_SANDBOX = False
        return False
    try:
        with tempfile.TemporaryDirectory(prefix="yoao-macos-sbx-probe-") as tmp:
            root = Path(tmp).resolve()
            ok_dir = root / "ok"
            secret_dir = root / "secret"
            ok_dir.mkdir()
            secret_dir.mkdir()
            (ok_dir / "in.txt").write_text("ok", encoding="utf-8")
            (secret_dir / "master.key").write_text("TOP-SECRET", encoding="utf-8")
            ro_roots: list[Path] = [
                ok_dir,
                *safe_macos_runtime_ro_paths(py, include_sys_prefix=True),
            ]
            profile = build_strict_allowlist_profile(
                read_only_paths=ro_roots,
                read_write_paths=(),
                network="none",
            )
            probe_code = (
                "import errno, pathlib, socket\n"
                f"assert pathlib.Path({str(ok_dir / 'in.txt')!r}).read_text() == 'ok'\n"
                "try:\n"
                f"    pathlib.Path({str(secret_dir / 'master.key')!r}).read_text()\n"
                "    raise SystemExit(2)\n"
                "except PermissionError:\n"
                "    pass\n"
                "try:\n"
                "    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
                "    s.bind(('127.0.0.1', 0))\n"
                "    raise SystemExit(3)\n"
                "except PermissionError as exc:\n"
                "    if exc.errno != errno.EPERM:\n"
                "        raise SystemExit(4)\n"
                "try:\n"
                "    s2 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
                "    s2.connect(('127.0.0.1', 1))\n"
                "    raise SystemExit(5)\n"
                "except PermissionError as exc:\n"
                "    if exc.errno != errno.EPERM:\n"
                "        raise SystemExit(6)\n"
            )
            proc = subprocess.run(
                [sbx, "-p", profile, str(py), "-I", "-c", probe_code],
                cwd=str(ok_dir),
                capture_output=True,
                timeout=5,
                check=False,
            )
            _PROBED_MACOS_SANDBOX = proc.returncode == 0
    except Exception:
        _PROBED_MACOS_SANDBOX = False
    return _PROBED_MACOS_SANDBOX


def wrap_macos_strict_allowlist(
    argv: list[str],
    *,
    read_only_paths: Iterable[Path | str] = (),
    read_write_paths: Iterable[Path | str] = (),
    network: NetworkPolicy = "none",
    allow_gpu: bool = False,
) -> list[str]:
    sbx = sandbox_exec_path()
    if not sbx or not probe_macos_sandbox():
        raise RuntimeError(
            "macOS Seatbelt sandbox (/usr/bin/sandbox-exec) is unavailable or failed enforcement probe"
        )
    profile = build_strict_allowlist_profile(
        read_only_paths=_dedup_real_paths(read_only_paths),
        read_write_paths=_dedup_real_paths(read_write_paths),
        network=network,
        allow_gpu=allow_gpu,
    )
    return [sbx, "-p", profile, *argv]


def wrap_macos_deny_secrets(
    argv: list[str],
    *,
    deny_read_write_paths: Iterable[Path | str] = (),
    deny_write_paths: Iterable[Path | str] = (),
    allow_read_paths: Iterable[Path | str] = (),
    allow_write_paths: Iterable[Path | str] = (),
    hard_deny_paths: Iterable[Path | str] = (),
    network: NetworkPolicy = "allow",
    read_only_root: bool = False,
) -> list[str]:
    sbx = sandbox_exec_path()
    if not sbx or not probe_macos_sandbox():
        raise RuntimeError(
            "macOS Seatbelt sandbox (/usr/bin/sandbox-exec) is unavailable or failed enforcement probe"
        )
    profile = build_deny_secrets_profile(
        deny_read_write_paths=deny_read_write_paths,
        deny_write_paths=deny_write_paths,
        allow_read_paths=allow_read_paths,
        allow_write_paths=allow_write_paths,
        hard_deny_paths=hard_deny_paths,
        network=network,
        read_only_root=read_only_root,
    )
    return [sbx, "-p", profile, *argv]
