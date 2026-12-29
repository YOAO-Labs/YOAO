"""Private workspaces for media workers, including restricted Windows roles."""

from contextlib import contextmanager, suppress
import os
from pathlib import Path
import shutil
import stat
import tempfile
from uuid import uuid4


def create_workspace(*, prefix: str, root: Path | None = None) -> Path:
    if os.name == "nt" and os.environ.get("YOAO_SUPERVISOR_SERVICE"):
        scratch = Path(os.environ["TMPDIR"])
        parent = root if root is not None else scratch
        if parent.resolve().is_relative_to(scratch.resolve()):
            parent.mkdir(parents=True, exist_ok=True)
            directory = parent / f"{prefix}{uuid4().hex}"
            directory.mkdir()
            return directory
    if root is not None:
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
    return Path(tempfile.mkdtemp(prefix=prefix, dir=root))


def temporary_workspace(*, prefix: str, root: Path | None = None):
    """Allocate eagerly so callers can distinguish setup errors from task failures."""
    return _managed_workspace(create_workspace(prefix=prefix, root=root))


@contextmanager
def _managed_workspace(directory: Path):
    try:
        yield directory
    finally:
        if os.name == "nt":
            for current, dirs, files in os.walk(directory):
                for name in (*files, *dirs):
                    item = Path(current) / name
                    if not item.is_symlink():
                        with suppress(OSError):
                            item.chmod(stat.S_IWRITE | stat.S_IREAD)
        shutil.rmtree(directory)


def unlink_workspace_file(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except PermissionError:
        if os.name != "nt" or path.is_symlink():
            raise
        path.chmod(stat.S_IWRITE | stat.S_IREAD)
        path.unlink(missing_ok=True)
