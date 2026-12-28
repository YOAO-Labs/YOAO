import pytest
from pydantic import ValidationError

from yoao_storage_gateway.audit_context import RequestAuditContext


def test_request_audit_context_keeps_its_frozen_schema_name_and_fields() -> None:
    schema = RequestAuditContext.model_json_schema()

    assert schema["title"] == "RequestAuditContext"
    assert set(schema["properties"]) == {"method", "path", "ip", "request_id"}
    assert schema["additionalProperties"] is False

    value = RequestAuditContext(method="DELETE", path="/projects/1")
    assert value.model_dump() == {
        "method": "DELETE",
        "path": "/projects/1",
        "ip": None,
        "request_id": None,
    }


def test_request_audit_context_rejects_extra_or_oversized_values() -> None:
    with pytest.raises(ValidationError):
        RequestAuditContext(untrusted="value")
    with pytest.raises(ValidationError):
        RequestAuditContext(method="D" * 9)
