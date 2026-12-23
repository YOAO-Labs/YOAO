"""Loopback-only services owned by a single test run."""

from contextlib import contextmanager
import os
import subprocess


@contextmanager
def disposable_service(image: str, port: int, environment: dict[str, str], *args: str):
    container = subprocess.check_output(
        [
            "docker",
            "run",
            "--detach",
            "--publish",
            f"127.0.0.1::{port}",
            *(f"--env={key}" for key in environment),
            image,
            *args,
        ],
        env={**os.environ, **environment},
        text=True,
    ).strip()
    try:
        binding = subprocess.check_output(
            ["docker", "port", container, f"{port}/tcp"], text=True, timeout=10
        ).strip()
        host, _, published = binding.rpartition(":")
        if host != "127.0.0.1":
            raise RuntimeError(f"Expected a single loopback binding, got {binding!r}")
        yield int(published)
    finally:
        subprocess.run(
            ["docker", "rm", "-fv", container],
            check=True,
            stdout=subprocess.DEVNULL,
            timeout=30,
        )
