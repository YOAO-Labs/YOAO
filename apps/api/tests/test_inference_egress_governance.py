from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import threading

import httpx
from pydantic import ValidationError
import pytest

from app.config import Settings
from yoao_inference.host_guard import (
    InferenceHostDenied,
    build_pinned_http_transport,
    effective_inference_security_profile,
    normalize_inference_address,
    resolve_pinned_inference_ips,
    validate_inference_plugin_url,
)


def test_security_profile_defaults_to_strict_and_preserves_legacy_lan_upgrade() -> None:
    default_settings = Settings(_env_file=None)
    assert default_settings.plugin_security_profile == "strict"
    assert default_settings.plugin_lan_policy_enabled is False
    assert (
        effective_inference_security_profile(
            default_settings.plugin_security_profile,
            lan_policy_enabled=default_settings.plugin_lan_policy_enabled,
        )
        == "strict"
    )

    legacy_lan = Settings(_env_file=None, plugin_security_profile="lan")
    assert legacy_lan.plugin_security_profile == "lan"
    assert legacy_lan.plugin_lan_policy_enabled is False
    assert (
        effective_inference_security_profile(
            legacy_lan.plugin_security_profile,
            lan_policy_enabled=legacy_lan.plugin_lan_policy_enabled,
        )
        == "strict"
    )

    opted_in_lan = Settings(
        _env_file=None,
        plugin_security_profile="lan",
        plugin_lan_policy_enabled=True,
    )
    assert (
        effective_inference_security_profile(
            opted_in_lan.plugin_security_profile,
            lan_policy_enabled=opted_in_lan.plugin_lan_policy_enabled,
        )
        == "lan"
    )

    with pytest.raises(ValidationError):
        Settings(_env_file=None, plugin_security_profile="permissive")


def test_normalize_inference_address_adds_http_scheme_and_blocks_metadata_literals() -> (
    None
):
    assert (
        normalize_inference_address("192.168.1.100:8080") == "http://192.168.1.100:8080"
    )
    assert normalize_inference_address("127.0.0.1:8080/") == "http://127.0.0.1:8080"
    assert (
        normalize_inference_address("https://gpu.lan:8443/") == "https://gpu.lan:8443"
    )
    with pytest.raises(InferenceHostDenied):
        normalize_inference_address("169.254.169.254:80")
    with pytest.raises(InferenceHostDenied):
        normalize_inference_address("http://[::ffff:169.254.169.254]:80")


@pytest.mark.parametrize(
    "blocked_url",
    [
        "http://169.254.169.254:8080",
        "http://100.100.100.200:8080",
        "http://0.0.0.0:8080",
        "http://0.1.2.3:8080",
        "http://[fe80::1]:8080",
        "http://[::ffff:169.254.169.254]:8080",
        "http://[::ffff:100.100.100.200]:8080",
        "http://224.0.0.1:8080",
        "http://240.0.0.1:8080",
    ],
)
def test_hard_blocked_addresses_cannot_be_overridden_by_allowlist(
    blocked_url: str,
) -> None:
    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            blocked_url,
            private_host_allowlist=("0.0.0.0/0", "::/0"),
            loopback_host_allowlist=("127.0.0.1", "::1", "localhost"),
        )


def test_private_loopback_and_mixed_dns_enforcement() -> None:
    for addr in (
        "http://127.0.0.1:9000",
        "http://[::1]:9000",
        "http://172.17.0.2:9000",
        "http://192.168.1.50:9000",
    ):
        with pytest.raises(InferenceHostDenied):
            resolve_pinned_inference_ips(addr)

    host, ips = resolve_pinned_inference_ips(
        "http://127.0.0.1:9000",
        loopback_host_allowlist=("127.0.0.1",),
    )
    assert host == "127.0.0.1"
    assert ips == ["127.0.0.1"]

    host2, ips2 = resolve_pinned_inference_ips(
        "https://192.168.1.50:9000",
        private_host_allowlist=("192.168.1.50",),
    )
    assert host2 == "192.168.1.50"
    assert ips2 == ["192.168.1.50"]

    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "https://mixed.example.com:8443",
            private_host_allowlist=("192.168.1.0/24",),
            resolver=lambda _host: ["192.168.1.10", "169.254.169.254"],
        )

    for bad_url in (
        "https://user:pass@192.168.1.50:9000",
        "https://192.168.1.50:9000?x=1",
        "https://192.168.1.50:9000#frag",
    ):
        with pytest.raises(InferenceHostDenied):
            validate_inference_plugin_url(bad_url)


@pytest.mark.asyncio
async def test_live_pinned_transport_does_not_follow_302_redirect_to_metadata() -> None:
    hits: list[str] = []

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            hits.append(self.path)
            self.send_response(302)
            self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
            self.end_headers()

        def log_message(self, format: str, *args) -> None:
            return None

    server = HTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        transport = build_pinned_http_transport(
            loopback_host_allowlist=("127.0.0.1",),
            enforce_private_and_loopback=True,
        )
        async with httpx.AsyncClient(
            transport=transport,
            follow_redirects=False,
            trust_env=False,
            timeout=5.0,
        ) as client:
            resp = await client.get(f"http://127.0.0.1:{port}/health")
            assert resp.status_code == 302
            assert hits == ["/health"]
    finally:
        server.shutdown()
        server.server_close()
