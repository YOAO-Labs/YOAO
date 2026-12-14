"""All-role desensitized plugin catalog status and URL manifest preflight endpoints."""

from __future__ import annotations

import logging
from typing import Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, StrictStr
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.ratelimit import limiter
from app.deps import get_current_user, get_db
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStorePostgresData,
)
from app.modules.notifications.channel_store_postgres import (
    NotificationChannelStorePostgresData,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_topology_data import InferenceTopologyData
from app.services.plugin_url_inspector import (
    PluginUrlInspectResponse,
    inspect_plugin_url,
)
from app.services.trainer_plugins_data import TrainerPluginsPostgresData

router = APIRouter()
log = logging.getLogger(__name__)


class PublicPluginCatalogStatusItem(BaseModel):
    """Desensitized platform plugin availability item safe for all authenticated roles."""

    extension_point: Literal[
        "inference", "trainer", "format_adapter", "notification_channel"
    ]
    plugin_id: str
    version: str
    display_name: str
    description: str | None = None
    homepage: str | None = None
    source_tier: Literal["official", "third_party"] = "third_party"
    status: Literal[
        "prepared",
        "registered",
        "qualified",
        "active",
        "enabled",
        "disabled",
        "retired",
    ]
    capabilities: list[str] = Field(default_factory=list)


class PluginUrlInspectRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_url: StrictStr = Field(min_length=1, max_length=1024)


@router.get(
    "/catalog-status",
    response_model=list[PublicPluginCatalogStatusItem],
)
async def get_plugin_catalog_status(
    db: AsyncSession = Depends(get_db),
    _user: IdentityActorFacts = Depends(get_current_user),
) -> list[PublicPluginCatalogStatusItem]:
    """Return desensitized enabled/registered status for platform plugins across all 4 domains."""
    items: list[PublicPluginCatalogStatusItem] = []

    try:
        installations = await InferenceTopologyData(db).list_plugin_installations()
        for inst_resp in installations:
            inst = inst_resp.installation
            if inst.status == "retired":
                continue
            manifest = inst.manifest
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="inference",
                    plugin_id=manifest.plugin_id,
                    version=manifest.version,
                    display_name=manifest.display_name or manifest.plugin_id,
                    description=manifest.description,
                    homepage=manifest.homepage,
                    source_tier=inst.source_tier or "third_party",
                    status=inst.status,
                    capabilities=list(manifest.capabilities),
                )
            )
    except Exception:
        log.warning("Failed to read inference plugin catalog status", exc_info=True)

    try:
        trainers = await TrainerPluginsPostgresData(db).list_plugins(
            include_retired=False
        )
        for trainer in trainers:
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="trainer",
                    plugin_id=trainer.plugin_id,
                    version=trainer.version,
                    display_name=trainer.display_name,
                    description=trainer.description,
                    homepage=trainer.homepage,
                    source_tier=trainer.source_tier,
                    status=trainer.status,
                    capabilities=list(trainer.capabilities),
                )
            )
    except Exception:
        log.warning("Failed to read trainer plugin catalog status", exc_info=True)

    try:
        adapters = await FormatAdapterStorePostgresData(db).list_plugins(
            include_retired=False
        )
        for adapter in adapters:
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="format_adapter",
                    plugin_id=adapter.format_id,
                    version=adapter.adapter_version,
                    display_name=adapter.display_name,
                    description=adapter.description,
                    homepage=adapter.homepage,
                    source_tier=adapter.source_tier,
                    status=adapter.status,
                    capabilities=list(adapter.capabilities),
                )
            )
    except Exception:
        log.warning("Failed to read format adapter catalog status", exc_info=True)

    try:
        channels = await NotificationChannelStorePostgresData(db).list_channels(
            include_retired=False
        )
        for ch in channels:
            ch_id = str(ch.get("channel_id") or "")
            if not ch_id:
                continue
            items.append(
                PublicPluginCatalogStatusItem(
                    extension_point="notification_channel",
                    plugin_id=ch_id,
                    version=str(ch.get("version") or "1.0.0"),
                    display_name=str(ch.get("display_name") or ch_id),
                    description=ch.get("description"),
                    homepage=ch.get("homepage"),
                    source_tier=(
                        "official"
                        if ch.get("source_tier") == "official"
                        else "third_party"
                    ),
                    status=ch.get("status") or "disabled",
                    capabilities=list(ch.get("capabilities") or []),
                )
            )
    except Exception:
        log.warning("Failed to read notification channel catalog status", exc_info=True)

    return items


@router.post(
    "/inspect-url",
    response_model=PluginUrlInspectResponse,
)
@limiter.limit("20/minute")
async def inspect_third_party_plugin_url(
    request: Request,
    payload: PluginUrlInspectRequest,
    _user: IdentityActorFacts = Depends(get_current_user),
) -> PluginUrlInspectResponse:
    """Offline-safe preflight inspection of a third-party plugin repository or manifest URL."""
    _ = request
    return await inspect_plugin_url(payload.source_url)
