from __future__ import annotations

import asyncio

import pytest

from yoao_server_core.pg_role_guard import (
    FunctionRoleUnavailable,
    verify_function_only_role,
)


class _StubConnection:
    def __init__(self, signatures: list[str], denied: bool) -> None:
        self._signatures = signatures
        self._denied = denied
        self.fetchval_args: tuple[object, ...] = ()

    async def fetch(self, _sql: str) -> list[dict[str, str]]:
        return [{"signature": sig} for sig in self._signatures]

    async def fetchval(self, _sql: str, *args: object) -> bool:
        self.fetchval_args = args
        return self._denied


def test_verify_function_only_role_accepts_exact_inventory() -> None:
    conn = _StubConnection(
        signatures=["yoao_demo_v1.ping(uuid)"],
        denied=False,
    )
    asyncio.run(
        verify_function_only_role(
            conn,
            schema="yoao_demo_v1",
            functions={("ping", "uuid")},
            role="yoao_demo_client",
        )
    )
    assert conn.fetchval_args == ("yoao_demo_client", "yoao_demo_v1")


def test_verify_function_only_role_rejects_mismatched_inventory_or_extra_grants() -> (
    None
):
    wrong_fn = _StubConnection(signatures=["yoao_demo_v1.extra()"], denied=False)
    with pytest.raises(FunctionRoleUnavailable):
        asyncio.run(
            verify_function_only_role(
                wrong_fn,
                schema="yoao_demo_v1",
                functions={("ping", "uuid")},
            )
        )

    extra_grant = _StubConnection(
        signatures=["yoao_demo_v1.ping(uuid)"],
        denied=True,
    )
    with pytest.raises(FunctionRoleUnavailable):
        asyncio.run(
            verify_function_only_role(
                extra_grant,
                schema="yoao_demo_v1",
                functions={("ping", "uuid")},
            )
        )
