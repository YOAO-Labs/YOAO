"""Test-only asyncpg adapter for Labeling Mask GC SQL function boundary tests."""

from __future__ import annotations

import asyncio
from collections.abc import Collection
from typing import Any

from pydantic import BaseModel

from app.services.mask_gc import prepare_native_call, validate_native_result
from app.services.mask_gc_core import contract as c

GC_OPERATIONS = frozenset(
    {
        "claim_mask_gc_sweep",
        "stage_mask_gc_page",
        "inspect_mask_gc_page",
        "claim_mask_gc_deletes",
        "finish_mask_gc_delete",
        "read_mask_gc_progress",
    }
)


class AsyncpgMaskGcData:
    def __init__(
        self,
        pool: Any,
        *,
        timeout_seconds: float = 5,
        allowed_roles: Collection[str] = ("cleanup",),
    ) -> None:
        roles = frozenset(allowed_roles)
        if not roles or not roles <= {"cleanup"} or not 0 < timeout_seconds <= 60:
            raise ValueError("invalid Labeling Mask GC database scope")
        self._pool = pool
        self._roles = roles
        self._timeout = timeout_seconds

    async def call(self, operation: str, request: BaseModel) -> BaseModel:
        if operation not in GC_OPERATIONS:
            raise c.MaskGcFailure("invalid_request")
        statement, arguments = prepare_native_call(operation, request)
        try:
            async with self._pool.acquire(timeout=self._timeout) as connection:
                async with connection.transaction():
                    await connection.execute(
                        "SELECT set_config('statement_timeout', $1, true)",
                        str(int(self._timeout * 1000)),
                    )
                    raw = await connection.fetchval(
                        statement, *arguments, timeout=self._timeout
                    )
                    result = validate_native_result(operation, request, raw)
            return result
        except asyncio.CancelledError:
            raise
        except c.MaskGcFailure:
            raise
        except (TypeError, ValueError, PermissionError):
            raise c.MaskGcFailure("invalid_request") from None
        except Exception:
            raise c.MaskGcFailure("storage_unavailable") from None

    async def check_ready(self) -> None:
        await self.call("read_mask_gc_progress", c.ReadMaskGcProgressRequest())
