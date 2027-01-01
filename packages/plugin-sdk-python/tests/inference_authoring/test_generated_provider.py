"""Behavior of the generated CPU algorithm and bundled fixtures."""

import importlib.util
from pathlib import Path

import pytest
from PIL import Image

from yoao_plugin_sdk.inference.authoring import Detection
from yoao_plugin_sdk.inference.authoring.check import _assert_matches, load_fixtures
from yoao_plugin_sdk.inference.authoring.cli import (
    _format_dev_check_command,
    _resolve_dev_fixtures_hint,
    init_project,
)


def test_generated_color_region_bounds_and_empty_image(tmp_path):
    project = tmp_path / "project"
    init_project(project)
    spec = importlib.util.spec_from_file_location(
        "color_demo", project / "my_color_region_plugin.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    model = module.Provider().load("colors", "cpu", {})
    image = Image.new("RGB", (10, 8), "black")
    image.putpixel((2, 3), (200, 80, 80))
    image.putpixel((8, 6), (255, 0, 0))
    image.putpixel((0, 0), (199, 0, 0))
    assert model.predict(image, {}) == [Detection(2, 3, 9, 7, 0, 1.0)]
    image.putpixel((1, 1), (0, 200, 0))
    image.putpixel((3, 2), (80, 255, 80))
    image.putpixel((9, 7), (0, 0, 255))
    assert model.predict(image, {}) == [
        Detection(2, 3, 9, 7, 0, 1.0),
        Detection(1, 1, 4, 3, 1, 1.0),
        Detection(9, 7, 10, 8, 2, 1.0),
    ]
    assert model.predict(Image.new("RGB", (10, 8), (255, 81, 0)), {}) == []
    with pytest.raises(ValueError):
        module.Provider().load("colors", "cuda:0", {})
    model.close()
    with pytest.raises(RuntimeError, match="closed"):
        model.predict(image, {})


def test_generated_fixtures_match_color_region_predictions(tmp_path: Path) -> None:
    project = tmp_path / "demo"
    init_project(project)
    fixtures_file = project / "fixtures" / "fixtures.json"
    assert fixtures_file.is_file()
    fixtures, image_paths = load_fixtures(fixtures_file)

    spec = importlib.util.spec_from_file_location(
        "color_demo_fixtures", project / "my_color_region_plugin.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    model = module.Provider().load("colors", "cpu", {})

    for case_name in ("multi", "empty"):
        with Image.open(image_paths[case_name]) as image:
            width, height = image.size
            detections = model.predict(image, {})
        actual = [
            {
                "type": "rectanglelabels",
                "native_class_index": item.class_index,
                "score": item.score,
                "value": {
                    "x": item.x1 / width * 100.0,
                    "y": item.y1 / height * 100.0,
                    "width": (item.x2 - item.x1) / width * 100.0,
                    "height": (item.y2 - item.y1) / height * 100.0,
                    "rectanglelabels": [model.classes[item.class_index]],
                },
            }
            for item in detections
        ]
        _assert_matches(case_name, actual, fixtures[case_name])


def test_dev_check_command_formats_loopback_port_token_file_and_fixtures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "my plugin"
    init_project(project)
    monkeypatch.chdir(project)
    hint = _resolve_dev_fixtures_hint(None)
    assert Path(hint).resolve() == (project / "fixtures" / "fixtures.json").resolve()
    token_file = tmp_path / "state dir" / "token"
    cmd = _format_dev_check_command(
        port=18923, token_file=token_file, fixtures_hint=hint
    )
    assert "YOAO_PLUGIN_TOKEN_FILE=" in cmd
    assert "http://127.0.0.1:18923" in cmd
    assert "yoao-plugin check" in cmd
    assert "fixtures.json" in cmd
