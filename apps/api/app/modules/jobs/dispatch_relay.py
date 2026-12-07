"""Recover saved Jobs dispatch envelopes through the broker publisher."""

from __future__ import annotations

import builtins
from typing import Any, Protocol

from .dispatch_data import JobsDispatchDataClient


class QueueEnvelopePublisher(Protocol):
    async def publish_envelope(self, envelope: dict[str, Any]) -> str: ...


class JobsDispatchRelay:
    """Publish claims and acknowledge only the exact lease that was claimed."""

    def __init__(
        self,
        ledger: JobsDispatchDataClient,
        publisher: QueueEnvelopePublisher,
        publication_database_url: str,
        *,
        batch_size: int = 100,
        lease_seconds: int = 30,
    ):
        self._ledger = ledger
        self._publisher = publisher
        self._batch_size = batch_size
        self._publication_database_url = publication_database_url
        self._lease_seconds = lease_seconds

    async def run_once(self) -> int:
        from .dispatch_contract import JobsDispatchRejected
        from .queue_contract import JobsQueueNotSent, JobsQueueUnavailable

        accepted_count = 0
        for _ in range(self._batch_size):
            leases = await self._ledger.claim(
                limit=1, lease_seconds=self._lease_seconds
            )
            if not leases:
                break
            lease = leases[0]
            accepted = False
            from .publication_postgres import (
                PublicationUnavailable,
                publication_session,
                refuse_publication,
                settle_publication,
            )

            try:
                async with publication_session(
                    self._publication_database_url, lease
                ) as (connection, arguments, needs_publish):
                    if needs_publish:
                        try:
                            accepted_id = await self._publisher.publish_envelope(
                                lease.envelope
                            )
                        except JobsQueueNotSent as exc:
                            try:
                                await refuse_publication(connection, arguments)
                            except Exception as recording:
                                raise builtins.ExceptionGroup(
                                    "Jobs pre-request refusal and owner recording failed",
                                    [exc, recording],
                                ) from None
                            raise
                        accepted = accepted_id == lease.execution_id
                        if not accepted:
                            raise JobsQueueUnavailable()
                        await settle_publication(connection, arguments)
                    else:
                        accepted = True
            except (JobsQueueUnavailable, PublicationUnavailable):
                pass
            try:
                await self._ledger.finish(lease, accepted=accepted)
            except JobsDispatchRejected as rejection:
                if rejection.code != "stale_lease":
                    raise
                continue
            accepted_count += int(accepted)
        return accepted_count
