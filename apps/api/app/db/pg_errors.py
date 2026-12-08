"""Shared PostgreSQL error classification for direct SQLAlchemy queries."""

from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.exc import DBAPIError

PG_LOCK_NOT_AVAILABLE = "55P03"
PG_DEADLOCK_DETECTED = "40P01"
PG_SERIALIZATION_FAILURE = "40001"
PG_UNIQUE_VIOLATION = "23505"
PG_FOREIGN_KEY_VIOLATION = "23503"
PG_CHECK_VIOLATION = "23514"

_RETRYABLE_CONTENTION_SQLSTATES = frozenset(
    {
        PG_LOCK_NOT_AVAILABLE,
        PG_DEADLOCK_DETECTED,
        PG_SERIALIZATION_FAILURE,
    }
)


def pg_sqlstate(exc: BaseException) -> str | None:
    """Return the PostgreSQL SQLSTATE from a SQLAlchemy DBAPIError or asyncpg error."""
    orig = exc.orig if isinstance(exc, DBAPIError) else exc
    code = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
    return str(code) if code else None


def is_pg_contention_error(exc: BaseException) -> bool:
    """Return True for lock_not_available (55P03), deadlock (40P01), or serialization (40001)."""
    return pg_sqlstate(exc) in _RETRYABLE_CONTENTION_SQLSTATES


def raise_for_pg_contention(
    exc: BaseException,
    *,
    detail: str = "资源正在被其他操作修改，请稍后重试",
    status_code: int = 409,
) -> None:
    """Translate PostgreSQL lock/serialization contention into an HTTP conflict."""
    if is_pg_contention_error(exc):
        raise HTTPException(status_code=status_code, detail=detail) from exc
