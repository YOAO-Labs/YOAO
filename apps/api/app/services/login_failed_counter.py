"""Settings-bound edge access to the Identity-owned login failure counter."""

from __future__ import annotations

from app.modules.identity.login_counter import RedisLoginCounter
from app.config import settings


def _counter(window_seconds: int | None = None) -> RedisLoginCounter:
    return RedisLoginCounter(
        settings.redis_url,
        window_seconds=(
            window_seconds
            if window_seconds is not None
            else settings.login_failed_window_seconds
        ),
    )


async def get_count(ip: str, *, window_seconds: int | None = None) -> int:
    return await _counter(window_seconds).get_count(ip)


async def increment(ip: str, *, window_seconds: int | None = None) -> int:
    return await _counter(window_seconds).increment(ip)


async def reset(ip: str) -> None:
    await _counter().reset(ip)
