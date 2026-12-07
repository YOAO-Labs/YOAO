"""Native Mask function argument and response validation shared by both adapters."""

from typing import Any

from pydantic import BaseModel

from . import contract as c


def prepare_native_call(
    operation: str,
    request: BaseModel,
) -> tuple[str, tuple[Any, ...]]:
    definition = c.OPERATIONS.get(operation)
    if definition is None or type(request) is not definition.request:
        raise TypeError("invalid Labeling Mask GC operation/request pair")
    payload = c.json_bytes(request)
    if len(payload) > c.MAX_REQUEST_BYTES:
        raise c.MaskGcFailure("invalid_request")
    return (
        f"SELECT yoao_labeling_v1.{operation}($1::jsonb)",
        (payload.decode("utf-8"),),
    )


def validate_native_result(operation: str, request: BaseModel, raw: Any) -> BaseModel:
    try:
        return c.decode_reply(operation, request, raw)
    except c.MaskGcFailure:
        raise
    except (TypeError, ValueError):
        raise c.MaskGcFailure("invalid_response") from None


GC_OPERATIONS = frozenset(
    {
        "claim_mask_gc_sweep",
        "stage_mask_gc_page",
        "claim_mask_gc_deletes",
        "finish_mask_gc_delete",
        "read_mask_gc_progress",
        "inspect_mask_gc_page",
    }
)
