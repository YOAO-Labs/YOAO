"""Runtime security policy and readiness helpers for platform plugins."""

from __future__ import annotations

from yoao_inference.host_guard import (
    InferenceSecurityProfile,
    normalize_trusted_internal_networks,
    resolve_inference_security_profile,
)

from app.config import settings


def get_inference_security_profile() -> InferenceSecurityProfile:
    return resolve_inference_security_profile(settings.plugin_security_profile)


def get_trusted_internal_networks() -> tuple[str, ...]:
    return normalize_trusted_internal_networks(settings.trusted_internal_networks)


def read_plugin_runtime_readiness() -> dict[str, object]:
    profile = get_inference_security_profile()
    return {
        "plugin_security_profile": profile,
        "trusted_internal_networks": list(get_trusted_internal_networks())
        if profile == "strict"
        else [],
        "training_enabled": bool(settings.training_enabled),
        "training_heartbeat_timeout_seconds": int(
            settings.training_heartbeat_timeout_seconds
        ),
        "notification_channel_verify_rate_limit_per_minute": int(
            settings.notification_channel_verify_rate_limit_per_minute
        ),
        "notification_channel_sweep_interval_seconds": int(
            settings.notification_channel_sweep_interval_seconds
        ),
    }
