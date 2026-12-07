import json
from pathlib import Path

OPENAPI_SNAPSHOT = Path(__file__).resolve().parents[1] / "openapi.snapshot.json"

FORBIDDEN_QUERY_PARAMS = frozenset({"offset", "page", "page_size"})
FORBIDDEN_SCHEMA_FIELDS = frozenset({"offset", "page", "page_size", "pages"})
NON_PAGINATION_SCHEMA_FIELD_ALLOWLIST = frozenset(
    {
        ("AgentChunkAck", "offset"),
        ("Mention", "offset"),
        ("StorageMigrationInventoryCounts", "pages"),
        ("StorageMigrationInventoryLimits", "page_size"),
    }
)


def _load_snapshot() -> dict:
    return json.loads(OPENAPI_SNAPSHOT.read_text(encoding="utf-8"))


def test_openapi_has_no_legacy_offset_or_page_query_params():
    spec = _load_snapshot()
    violations: list[tuple[str, str, str]] = []
    for path, methods in spec.get("paths", {}).items():
        for method, operation in methods.items():
            if not isinstance(operation, dict):
                continue
            for param in operation.get("parameters", []):
                if (
                    param.get("in") == "query"
                    and param.get("name") in FORBIDDEN_QUERY_PARAMS
                ):
                    violations.append((method.upper(), path, param["name"]))
    assert violations == [], (
        "Paginated list routes must use cursor/limit/include_total, not offset/page/page_size: "
        f"{violations}"
    )


def test_openapi_has_no_legacy_pagination_schema_fields():
    spec = _load_snapshot()
    found: set[tuple[str, str]] = set()
    for schema_name, schema in spec.get("components", {}).get("schemas", {}).items():
        for prop_name in schema.get("properties", {}):
            if prop_name in FORBIDDEN_SCHEMA_FIELDS:
                found.add((schema_name, prop_name))
    unexpected = sorted(found - NON_PAGINATION_SCHEMA_FIELD_ALLOWLIST)
    stale = sorted(NON_PAGINATION_SCHEMA_FIELD_ALLOWLIST - found)
    assert unexpected == [], (
        "Response/request schemas must not expose legacy offset/page/page_size/pages pagination fields: "
        f"{unexpected}"
    )
    assert stale == [], f"Remove stale non-pagination allowlist entries: {stale}"
