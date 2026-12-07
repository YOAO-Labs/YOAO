"""Run each allowlisted Labeling GC operation in its own transaction."""

from asyncpg import Pool
from pydantic import BaseModel

from app.services.mask_gc_core import contract as c
from app.services.mask_gc_core.native import (
    GC_OPERATIONS,
    prepare_native_call,
    validate_native_result,
)


class AsyncpgMaskGcData:
    def __init__(self, pool: Pool, *, timeout_seconds: float = 5) -> None:
        self._pool = pool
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
                    return validate_native_result(operation, request, raw)
        except c.MaskGcFailure:
            raise
        except Exception:
            raise c.MaskGcFailure("storage_unavailable") from None
