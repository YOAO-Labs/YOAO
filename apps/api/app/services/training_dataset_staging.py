"""Stage training data on disk and preserve physical cleanup failures."""

import os
import shutil
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import Path

from app.services import storage_access


@contextmanager
def temporary_directory(*, prefix: str):
    if (
        os.name == "nt"
        and os.environ.get("YOAO_RUNTIME") == "desktop"
        and os.environ.get("YOAO_SUPERVISOR_SERVICE")
    ):
        from yoao.contracts.inference.os_primitives import check_private_path

        root = Path(os.environ["TMPDIR"])
        check_private_path(root, expect_dir=True)
        directory = root / f"{prefix}{uuid.uuid4().hex}"
        directory.mkdir()
    else:
        directory = Path(tempfile.mkdtemp(prefix=prefix))
    try:
        yield str(directory)
    finally:
        try:
            shutil.rmtree(directory)
        except BaseException as exc:
            raise storage_access.mark_unsettled(exc)
