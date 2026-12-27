"""Build and exercise the desktop reader wheels offline using the API test Python."""

from __future__ import annotations

import hashlib
from importlib.metadata import version
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
READER = ROOT / "packages" / "filesystem-read"


def run(*args: str | Path) -> None:
    subprocess.run(args, cwd=ROOT, check=True)


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="yoao-reader-") as temp:
        directory = Path(temp)
        run(
            "uvx",
            "--offline",
            "maturin",
            "build",
            "--locked",
            "--offline",
            "--release",
            "--manifest-path",
            "native/crates/yoao-native-py/Cargo.toml",
            "--interpreter",
            sys.executable,
            "--out",
            directory,
        )
        run(
            "uv",
            "build",
            "--offline",
            "--python",
            sys.executable,
            "--wheel",
            READER,
            "--out-dir",
            directory,
        )
        wheels = sorted(directory.glob("*.whl"))
        for wheel in wheels:
            with wheel.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
                print(wheel.name, digest, flush=True)

        env = directory / "venv"
        run("uv", "venv", "--offline", "--python", sys.executable, env)
        executable = "Scripts/python.exe" if sys.platform == "win32" else "bin/python"
        python = env / executable
        install = ("uv", "pip", "install", "--offline", "--python", python)
        run(*install, "--no-index", *wheels)
        run(*install, f"pytest=={version('pytest')}")
        run(
            python,
            "-I",
            "-c",
            "import yoao_filesystem_read as reader, yoao_native; "
            "assert reader.NATIVE_SAFE_ROOT_AVAILABLE; "
            "print(reader.__file__, yoao_native.__file__)",
        )
        run(
            python,
            "-I",
            "-m",
            "pytest",
            "-q",
            "-p",
            "no:cacheprovider",
            "-o",
            "pythonpath=",
            "--import-mode=importlib",
            READER / "tests" / "test_stage.py",
        )


if __name__ == "__main__":
    main()
