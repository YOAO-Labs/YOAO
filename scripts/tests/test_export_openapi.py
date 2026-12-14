from pathlib import Path

import pytest

from export_openapi import _check_snapshot


def test_check_ignores_object_order_and_formatting_without_rewriting(tmp_path: Path):
    snapshot = tmp_path / "openapi.snapshot.json"
    original = '{"openapi":"3.1.0","info":{"version":"1","title":"API"}}'
    snapshot.write_text(original, encoding="utf-8")
    schema = {"info": {"title": "API", "version": "1"}, "openapi": "3.1.0"}

    assert _check_snapshot(snapshot, schema) == 0
    assert snapshot.read_text(encoding="utf-8") == original


@pytest.mark.parametrize(
    ("stored", "schema"),
    [
        ('{"paths":{}}', {"paths": {"/tasks": {}}}),
        ('{"enum":["a","b"]}', {"enum": ["b", "a"]}),
        ('{"default":true}', {"default": 1}),
        ("{", {}),
        (None, {}),
    ],
)
def test_check_rejects_drift_or_unusable_snapshot(tmp_path: Path, stored, schema):
    snapshot = tmp_path / "openapi.snapshot.json"
    if stored is not None:
        snapshot.write_text(stored, encoding="utf-8")

    assert _check_snapshot(snapshot, schema) == 1
