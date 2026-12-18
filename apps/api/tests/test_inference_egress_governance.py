from __future__ import annotations

import asyncio
from http.server import BaseHTTPRequestHandler, HTTPServer
import threading

import httpx
import pytest
from pydantic import ValidationError

from app.config import Settings
from app.services.plugin_egress_settings import normalize_plugin_allowlist
from yoao_inference.host_guard import (
    EgressPolicyContext,
    InferenceHostDenied,
    authorize_inference_egress,
    build_pinned_http_transport,
    parse_scoped_egress_target,
    validate_inference_plugin_url,
)


def test_security_profile_defaults_to_strict_and_rejects_unknown() -> None:
    default_settings = Settings(_env_file=None)
    assert default_settings.plugin_security_profile == "strict"
    assert default_settings.allow_project_admin_direct_inference is False

    lan_settings = Settings(_env_file=None, plugin_security_profile="lan")
    assert lan_settings.plugin_security_profile == "lan"

    with pytest.raises(ValidationError):
        Settings(_env_file=None, plugin_security_profile="permissive")


@pytest.mark.parametrize(
    "bad_url",
    [
        "http://user:pass@192.168.1.50:8001",
        "http://192.168.1.50:8001?foo=bar",
        "http://192.168.1.50:8001#frag",
        "http://192.168.1.50:",
        "http://192.168.1.50:99999",
        "ftp://192.168.1.50:8001",
    ],
)
def test_url_validation_rejects_malformed_shapes(bad_url: str) -> None:
    with pytest.raises(InferenceHostDenied):
        validate_inference_plugin_url(bad_url)


@pytest.mark.parametrize(
    "blocked_ip",
    [
        "169.254.169.254",
        "fe80::1",
        "::ffff:169.254.169.254",
        "0.0.0.0",
        "0.1.2.3",
        "100.100.100.200",
        "::ffff:100.100.100.200",
        "224.0.0.1",
        "240.0.0.1",
    ],
)
def test_hard_blocked_addresses_cannot_be_overridden_by_allowlist(
    blocked_ip: str,
) -> None:
    policy = EgressPolicyContext(
        security_profile="lan",
        policy_revision="rev-1",
        private_host_allowlist=("0.0.0.0/0", "::/0"),
        loopback_host_allowlist=("127.0.0.1", "::1"),
    )
    with pytest.raises(InferenceHostDenied):
        authorize_inference_egress(
            "https://plugin.internal:8443/predict",
            purpose="inference",
            policy=policy,
            resolver=lambda _host: [blocked_ip],
        )

    with pytest.raises(InferenceHostDenied):
        authorize_inference_egress(
            "https://plugin.internal:8443/predict",
            purpose="inference",
            policy=policy,
            resolver=lambda _host: ["192.168.1.50", blocked_ip],
        )

    with pytest.raises(ValueError):
        normalize_plugin_allowlist(
            "inference_plugin_private_host_allowlist", [blocked_ip]
        )


def test_scoped_lan_target_enforces_exact_scheme_host_port_path_purpose_and_revision() -> (
    None
):
    target = parse_scoped_egress_target(
        "http://192.168.1.50:8001/v2",
        purposes=("inference", "observation"),
        allow_http=True,
        policy_revision="rev-42",
    )
    policy = EgressPolicyContext(
        security_profile="lan",
        policy_revision="rev-42",
        expected_policy_revision="rev-42",
        scoped_targets=(target,),
    )

    host, ips = authorize_inference_egress(
        "http://192.168.1.50:8001/v2/predict",
        purpose="inference",
        policy=policy,
    )
    assert host == "192.168.1.50"
    assert ips == ["192.168.1.50"]

    for denied_url, purpose in (
        ("http://192.168.1.50:8002/v2/predict", "inference"),
        ("http://192.168.1.51:8001/v2/predict", "inference"),
        ("https://192.168.1.50:8001/v2/predict", "inference"),
        ("http://192.168.1.50:8001/other/predict", "inference"),
        ("http://192.168.1.50:8001/v2/models/prepare", "weights"),
    ):
        with pytest.raises(InferenceHostDenied):
            authorize_inference_egress(denied_url, purpose=purpose, policy=policy)

    stale_policy = EgressPolicyContext(
        security_profile="lan",
        policy_revision="rev-43",
        expected_policy_revision="rev-42",
        scoped_targets=(target,),
    )
    with pytest.raises(InferenceHostDenied, match="stale"):
        authorize_inference_egress(
            "http://192.168.1.50:8001/v2/predict",
            purpose="inference",
            policy=stale_policy,
        )

    denied_by_upper = EgressPolicyContext(
        security_profile="lan",
        policy_revision="rev-42",
        deployment_deny_hosts=("192.168.1.50",),
        scoped_targets=(target,),
    )
    with pytest.raises(InferenceHostDenied, match="denied by deployment policy"):
        authorize_inference_egress(
            "http://192.168.1.50:8001/v2/predict",
            purpose="inference",
            policy=denied_by_upper,
        )


def test_loopback_private_and_project_intersection_rules() -> None:
    empty_policy = EgressPolicyContext(
        security_profile="strict", policy_revision="rev-1"
    )
    for addr in (
        "http://127.0.0.1:8001/health",
        "http://[::1]:8001/health",
        "http://172.17.0.2:8001/health",
        "http://192.168.1.50:8001/health",
    ):
        with pytest.raises(InferenceHostDenied):
            authorize_inference_egress(addr, purpose="observation", policy=empty_policy)

    loopback_target = parse_scoped_egress_target(
        "http://127.0.0.1:8001",
        purposes=("observation",),
        allow_http=True,
        allow_loopback=True,
    )
    granted = EgressPolicyContext(
        security_profile="lan",
        policy_revision="rev-2",
        scoped_targets=(loopback_target,),
    )
    assert authorize_inference_egress(
        "http://127.0.0.1:8001/health", purpose="observation", policy=granted
    ) == (
        "127.0.0.1",
        ["127.0.0.1"],
    )

    with pytest.raises(InferenceHostDenied, match="project-scoped"):
        parse_scoped_egress_target(
            "http://192.168.1.50:8443",
            allow_http=True,
            project_id="proj-a",
        )
    with pytest.raises(InferenceHostDenied, match="project-scoped"):
        parse_scoped_egress_target(
            "https://127.0.0.1:8443",
            allow_loopback=True,
            project_id="proj-a",
        )

    proj_target = parse_scoped_egress_target(
        "https://192.168.1.50:8443/api",
        purposes=("inference",),
        project_id="proj-a",
    )
    proj_policy = EgressPolicyContext(
        security_profile="lan",
        policy_revision="rev-3",
        private_host_allowlist=("192.168.1.50",),
        project_targets=(proj_target,),
    )
    assert authorize_inference_egress(
        "https://192.168.1.50:8443/api/predict", purpose="inference", policy=proj_policy
    ) == ("192.168.1.50", ["192.168.1.50"])
    with pytest.raises(InferenceHostDenied):
        authorize_inference_egress(
            "https://192.168.1.50:8443/other", purpose="inference", policy=proj_policy
        )


def test_dns_rebinding_and_302_redirect_never_dial_forbidden_target() -> None:
    calls = {"count": 0}

    def rebinding_resolver(_host: str) -> list[str]:
        calls["count"] += 1
        return ["192.168.1.50"] if calls["count"] == 1 else ["169.254.169.254"]

    policy = EgressPolicyContext(
        security_profile="lan",
        policy_revision="rev-1",
        private_host_allowlist=("plugin.internal", "192.168.1.50"),
    )
    authorize_inference_egress(
        "https://plugin.internal:8443/health",
        policy=policy,
        resolver=rebinding_resolver,
    )
    with pytest.raises(InferenceHostDenied):
        authorize_inference_egress(
            "https://plugin.internal:8443/health",
            policy=policy,
            resolver=rebinding_resolver,
        )

    received_paths: list[str] = []

    class RedirectHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            received_paths.append(self.path)
            self.send_response(302)
            self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
            self.end_headers()

        def log_message(self, format, *args):
            return

    server = HTTPServer(("127.0.0.1", 0), RedirectHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        scoped = parse_scoped_egress_target(
            f"http://127.0.0.1:{port}",
            purposes=("observation",),
            allow_http=True,
            allow_loopback=True,
        )
        live_policy = EgressPolicyContext(
            security_profile="lan",
            policy_revision="rev-live",
            scoped_targets=(scoped,),
        )
        transport = build_pinned_http_transport(
            policy=live_policy, purpose="observation"
        )

        async def _call() -> httpx.Response:
            async with httpx.AsyncClient(
                transport=transport, follow_redirects=False, trust_env=False
            ) as client:
                return await client.get(f"http://127.0.0.1:{port}/health")

        resp = asyncio.run(_call())
        assert resp.status_code == 302
        assert received_paths == ["/health"]
    finally:
        server.shutdown()
        server.server_close()
