"""Pure unit tests for settings-independent legacy storage identity validation."""

from __future__ import annotations

import subprocess
import sys
import uuid

import pytest

from app.services.storage_identity import (
    LEGACY_LOCATION_ID,
    format_endpoint_url,
    validate_legacy_location_identity,
)


def test_storage_identity_module_does_not_import_app_config() -> None:
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys; "
                "from app.services import storage_identity; "
                "assert 'app.config' not in sys.modules, list(sys.modules); "
                "print(storage_identity.LEGACY_LOCATION_ID)"
            ),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    assert completed.stdout.strip() == str(LEGACY_LOCATION_ID)


def test_validate_legacy_location_identity_accepts_exact_match() -> None:
    ident = validate_legacy_location_identity(
        location_id=LEGACY_LOCATION_ID,
        kind="s3",
        enabled=True,
        config_revision=1,
        config={"endpoint": "172.17.0.1:9000", "use_ssl": False},
        connection_id=None,
        expected_endpoint="172.17.0.1:9000",
        expected_use_ssl=False,
        require_no_connection=True,
    )
    assert ident.location_id == LEGACY_LOCATION_ID
    assert ident.endpoint == "172.17.0.1:9000"
    assert ident.use_ssl is False
    assert ident.endpoint_url == "http://172.17.0.1:9000"


@pytest.mark.parametrize(
    ("expected_endpoint", "expected_use_ssl"),
    [
        ("127.0.0.1:9000", False),
        ("localhost:9000", False),
        ("minio:9000", False),
        ("172.17.0.1:9000", True),
    ],
)
def test_validate_legacy_location_identity_rejects_aliased_hosts_and_tls_drift(
    expected_endpoint: str, expected_use_ssl: bool
) -> None:
    with pytest.raises(ValueError, match="location_endpoint_mismatch"):
        validate_legacy_location_identity(
            location_id=LEGACY_LOCATION_ID,
            kind="s3",
            enabled=True,
            config_revision=1,
            config={"endpoint": "172.17.0.1:9000", "use_ssl": False},
            expected_endpoint=expected_endpoint,
            expected_use_ssl=expected_use_ssl,
            require_no_connection=True,
        )


def test_validate_legacy_location_identity_rejects_disabled_revision_and_connection() -> (
    None
):
    with pytest.raises(ValueError, match="location_disabled"):
        validate_legacy_location_identity(
            location_id=LEGACY_LOCATION_ID,
            kind="s3",
            enabled=False,
            config_revision=1,
            config={"endpoint": "172.17.0.1:9000", "use_ssl": False},
        )
    with pytest.raises(ValueError, match="location_revision_unexpected"):
        validate_legacy_location_identity(
            location_id=LEGACY_LOCATION_ID,
            kind="s3",
            enabled=True,
            config_revision=2,
            config={"endpoint": "172.17.0.1:9000", "use_ssl": False},
        )
    with pytest.raises(ValueError, match="legacy_connection_unexpected"):
        validate_legacy_location_identity(
            location_id=LEGACY_LOCATION_ID,
            kind="s3",
            enabled=True,
            config_revision=1,
            config={"endpoint": "172.17.0.1:9000", "use_ssl": False},
            connection_id=uuid.uuid4(),
            require_no_connection=True,
        )
    with pytest.raises(ValueError, match="location_config_invalid"):
        validate_legacy_location_identity(
            location_id=LEGACY_LOCATION_ID,
            kind="s3",
            enabled=True,
            config_revision=1,
            config={"endpoint": "172.17.0.1:9000", "use_ssl": 0},
        )
    with pytest.raises(ValueError):
        format_endpoint_url("http://172.17.0.1:9000", False)


def test_original_sources_platform_location_reuses_strict_legacy_validator(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from app.config import settings
    from app.services.content_snapshot import ContentError
    from app.services.original_sources import _platform_location

    monkeypatch.setattr(settings, "minio_endpoint", "127.0.0.1:9000")
    monkeypatch.setattr(settings, "minio_use_ssl", False)
    registered = SimpleNamespace(
        id=LEGACY_LOCATION_ID,
        kind="s3",
        enabled=True,
        config_revision=1,
        config={"endpoint": "172.17.0.1:9000", "use_ssl": False},
        connection_id=None,
    )
    with pytest.raises(ContentError) as exc_info:
        _platform_location(registered)
    assert exc_info.value.code == "location_unavailable"

    monkeypatch.setattr(settings, "minio_endpoint", "172.17.0.1:9000")
    endpoint_url, facts = _platform_location(registered)
    assert endpoint_url == "http://172.17.0.1:9000"
    assert facts.endpoint == "172.17.0.1:9000"
    assert facts.use_ssl is False
