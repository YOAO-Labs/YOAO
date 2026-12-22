from fastapi import APIRouter

from app.api.v1.admin_inference_data_channels import (
    router as admin_inference_data_channels_router,
)
from app.api.v1.admin_plugin_bundles import router as admin_plugin_bundles_router
from app.api.v1.admin_remote_nodes import router as admin_remote_nodes_router
from app.assembly.builders import mount_api_v1_routers
from app.assembly.modules.platform import (
    _e2e_seed_routes_enabled as _platform_e2e_seed_routes_enabled,
)
from app.config import settings as _settings


def _e2e_seed_routes_enabled() -> bool:
    return _platform_e2e_seed_routes_enabled(_settings)


api_router = APIRouter()
mount_api_v1_routers(api_router, _settings)
api_router.include_router(admin_plugin_bundles_router)
api_router.include_router(admin_inference_data_channels_router)
api_router.include_router(admin_remote_nodes_router)
