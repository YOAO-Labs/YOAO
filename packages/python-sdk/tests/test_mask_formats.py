import json
from uuid import uuid4

import httpx
import pytest
from typer.testing import CliRunner

from yoao.cli.main import app as cli_app
from yoao.mask_format_models import FormatDescriptor

from .conftest import API

PROJECT_ID = str(uuid4())


def _sample_descriptors() -> list[dict]:
    return [
        {
            "format_id": "coco",
            "label": "COCO",
            "description": "通用检测 / 分割 / 关键点，单 annotations.json。",
            "source_tier": "builtin",
            "runtime": "in_process",
            "adapter_version": "2.0.0",
            "manifest_version": "1",
            "media_types": ["image"],
            "import_capability": {
                "targets": ["annotations", "predictions"],
                "accept": [".json"],
                "options": {},
            },
            "export_capability": {
                "options": {},
                "includes_media": False,
                "delivery": "async_zip",
                "host_panels": [],
                "supports_task_selection": True,
                "ui_visible": True,
            },
            "required_by": [],
        },
        {
            "format_id": "yolo-det",
            "label": "YOLO 检测",
            "group": "yolo",
            "group_label": "YOLO",
            "source_tier": "builtin",
            "runtime": "in_process",
            "adapter_version": "1.0.0",
            "manifest_version": "1",
            "media_types": ["image"],
            "import_capability": None,
            "export_capability": {
                "options": {},
                "includes_media": False,
                "delivery": "async_zip",
                "host_panels": [],
                "supports_task_selection": True,
                "ui_visible": True,
            },
            "required_by": ["training:ultralytics-yolo"],
        },
    ]


def test_list_formats_sends_filters_and_parses_descriptors(client, respx_mock):
    route = respx_mock.get(f"{API}/projects/{PROJECT_ID}/formats").mock(
        return_value=httpx.Response(200, json=_sample_descriptors())
    )
    items = client.mask_formats.list(
        PROJECT_ID, direction="import", target="annotations"
    )
    assert route.calls.last.request.url.params["direction"] == "import"
    assert route.calls.last.request.url.params["target"] == "annotations"
    assert [item.format_id for item in items] == ["coco", "yolo-det"]
    assert isinstance(items[0], FormatDescriptor)
    assert items[0].import_capability is not None
    assert items[0].import_capability.targets == ["annotations", "predictions"]
    assert items[1].import_capability is None
    assert items[1].required_by == ["training:ultralytics-yolo"]


def test_cli_mask_formats_list_handles_nullable_capabilities(
    monkeypatch, client, respx_mock
):
    respx_mock.get(f"{API}/projects/{PROJECT_ID}/formats").mock(
        return_value=httpx.Response(200, json=_sample_descriptors())
    )
    monkeypatch.setattr("yoao.cli.mask_formats.get_client", lambda _json: client)
    result = CliRunner().invoke(
        cli_app, ["mask-formats", "list", PROJECT_ID, "--direction", "export"]
    )
    assert result.exit_code == 0, result.output
    lines = [line.split() for line in result.output.strip().splitlines()]
    assert lines == [
        ["coco", "COCO", "import=True", "export=True"],
        ["yolo-det", "YOLO", "检测", "import=False", "export=True"],
    ]


def test_cli_mask_formats_list_json_output(monkeypatch, client, respx_mock):
    route = respx_mock.get(f"{API}/projects/{PROJECT_ID}/formats").mock(
        return_value=httpx.Response(200, json=_sample_descriptors())
    )
    monkeypatch.setattr("yoao.cli.mask_formats.get_client", lambda _json: client)
    result = CliRunner().invoke(
        cli_app,
        ["mask-formats", "list", PROJECT_ID, "--direction", "import", "--json"],
    )
    assert result.exit_code == 0, result.output
    assert route.calls.last.request.url.params["direction"] == "import"
    payload = json.loads(result.output)
    assert [item["format_id"] for item in payload] == ["coco", "yolo-det"]
    assert payload[0]["import_capability"]["accept"] == [".json"]
    assert payload[1]["import_capability"] is None
    assert payload[1]["required_by"] == ["training:ultralytics-yolo"]


@pytest.mark.parametrize(
    ("flag", "value", "expected_msg"),
    [
        ("--direction", "both", "direction must be 'import' or 'export'"),
        ("--target", "labels", "target must be 'annotations' or 'predictions'"),
    ],
)
def test_cli_mask_formats_list_rejects_invalid_filters(
    monkeypatch, flag, value, expected_msg
):
    called = False

    def _unexpected_client(_json):
        nonlocal called
        called = True
        raise AssertionError("client should not be opened on invalid CLI options")

    monkeypatch.setattr("yoao.cli.mask_formats.get_client", _unexpected_client)
    result = CliRunner().invoke(
        cli_app, ["mask-formats", "list", PROJECT_ID, flag, value]
    )
    assert result.exit_code == 2
    assert expected_msg in result.output
    assert not called
