"""API-side configuration and execution helpers for external notification channels."""

from __future__ import annotations

from collections.abc import Sequence

from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError

from app.config import settings
from app.modules.notifications.channel_delivery_postgres import (
    NotificationChannelDeliveryPostgresData,
    NotificationChannelDeliverySessionData,
    NotificationChannelDeliveryUnavailable,
)
from app.modules.notifications.channel_delivery_worker import (
    NotificationChannelDeliveryWorker,
)
from app.modules.notifications.channel_http_client import NotificationChannelHttpClient
from app.modules.notifications.delivery_config import optional_notification_secret


def channel_encryption_key() -> str:
    return (
        optional_notification_secret(
            settings.notification_channel_encryption_key,
            settings.notification_channel_encryption_key_file,
        )
        or ""
    )


def build_channel_http_client(
    *,
    host_allowlist: Sequence[str] | None = None,
    allow_insecure_http_hosts: Sequence[str] | None = None,
) -> NotificationChannelHttpClient:
    return NotificationChannelHttpClient(
        allow_insecure_http_hosts=(
            settings.notification_channel_allow_insecure_http_hosts
            if allow_insecure_http_hosts is None
            else allow_insecure_http_hosts
        ),
        host_allowlist=(
            settings.notification_channel_host_allowlist
            if host_allowlist is None
            else host_allowlist
        ),
    )


async def run_notification_channel_deliveries(*, session_factory) -> dict[str, int]:
    try:
        dsn = optional_notification_secret(
            settings.notification_channel_delivery_database_url,
            settings.notification_channel_delivery_database_url_file,
        )
        if dsn:
            dsn = (
                make_url(dsn)
                .set(drivername="postgresql")
                .render_as_string(hide_password=False)
            )
    except (ArgumentError, ValueError):
        raise NotificationChannelDeliveryUnavailable() from None

    data = (
        NotificationChannelDeliveryPostgresData(dsn)
        if dsn
        else NotificationChannelDeliverySessionData(session_factory)
    )
    host_allowlist: list[str] | None = None
    insecure_hosts: list[str] | None = None
    personal_egress_allowlist: list[str] = list(
        settings.personal_notification_egress_host_allowlist
    )
    public_base_url: str | None = None
    if session_factory is not None:
        from app.services.plugin_egress_settings import (
            get_notification_channel_allowlists,
            get_personal_notification_egress_allowlist,
        )
        from app.services.system_settings_service import SystemSettingsService

        async with session_factory() as settings_db:
            (
                host_allowlist,
                insecure_hosts,
            ) = await get_notification_channel_allowlists(settings_db)
            personal_egress_allowlist = (
                await get_personal_notification_egress_allowlist(settings_db)
            )
            public_base_url = await SystemSettingsService.frontend_base_url(settings_db)

    from app.modules.notifications.personal_drivers import PersonalChannelDispatcher

    worker = NotificationChannelDeliveryWorker(
        data,
        build_channel_http_client(
            host_allowlist=host_allowlist,
            allow_insecure_http_hosts=insecure_hosts,
        ),
        encryption_key=channel_encryption_key(),
        personal_dispatcher=PersonalChannelDispatcher(
            custom_egress_allowlist=personal_egress_allowlist,
            public_base_url=public_base_url,
        ),
    )
    return await worker.run_once()
