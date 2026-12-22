"""API-side configuration and execution helpers for built-in notification channels."""

from __future__ import annotations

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
from app.modules.notifications.delivery_config import optional_notification_secret


def channel_encryption_key() -> str:
    return (
        optional_notification_secret(
            settings.notification_channel_encryption_key,
            settings.notification_channel_encryption_key_file,
        )
        or ""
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
    public_base_url: str | None = None
    if session_factory is not None:
        from app.services.system_settings_service import SystemSettingsService

        async with session_factory() as settings_db:
            public_base_url = await SystemSettingsService.frontend_base_url(settings_db)

    from app.modules.notifications.org_drivers import OrgChannelDispatcher
    from app.modules.notifications.personal_drivers import PersonalChannelDispatcher

    worker = NotificationChannelDeliveryWorker(
        data,
        encryption_key=channel_encryption_key(),
        org_dispatcher=OrgChannelDispatcher(public_base_url=public_base_url),
        personal_dispatcher=PersonalChannelDispatcher(public_base_url=public_base_url),
    )
    return await worker.run_once()
