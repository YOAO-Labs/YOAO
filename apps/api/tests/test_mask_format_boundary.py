"""AST boundary guard enforcing ADR-0188 purity across mask_formats modules."""

from __future__ import annotations

import ast
import hashlib
import io
import json
import uuid
import zipfile
from pathlib import Path

import pytest

from app.services.mask_formats.catalog import registry
from app.services.mask_formats.contracts import (
    FormatProjectContext,
    ParsedImportBatch,
    StagedObject,
)

MASK_FORMATS_DIR = (
    Path(__file__).resolve().parents[1] / "app" / "services" / "mask_formats"
)

MASK_FORMATS_PACKAGE = "app.services.mask_formats"

PURE_MODULES = (
    "contracts.py",
    "registry.py",
    "planning.py",
    "adapters.py",
    "image_adapters.py",
    "image_codecs.py",
    "image_export.py",
    "image_parsers.py",
    "png_contract.py",
    "video_adapters.py",
    "catalog.py",
    "remote_adapter.py",
)

FORBIDDEN_IMPORT_PREFIXES = (
    "sqlalchemy",
    "app.db.models",
    "app.services.raster_mask_storage",
    "app.services.raster_mask_references",
    "app.services.exporting",
    "app.services.predictions_import",
    "app.services.annotations_import",
    "app.services.mask_formats.runtime",
    "app.services.mask_formats.service",
    "app.services.mask_formats.dynamic_registry",
)


def _iter_imported_modules_from_source(
    source: str,
    *,
    package: str = MASK_FORMATS_PACKAGE,
    filename: str = "<memory>",
) -> list[tuple[int, str]]:
    tree = ast.parse(source, filename=filename)
    package_parts = package.split(".") if package else []
    imports: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append((node.lineno, alias.name))
        elif isinstance(node, ast.ImportFrom):
            if node.level > 0:
                drop = node.level - 1
                anchor_parts = (
                    package_parts[: len(package_parts) - drop]
                    if drop <= len(package_parts)
                    else []
                )
                base = (
                    ".".join([*anchor_parts, node.module])
                    if node.module
                    else ".".join(anchor_parts)
                )
            else:
                base = node.module or ""
            if base:
                imports.append((node.lineno, base))
            for alias in node.names:
                if alias.name != "*":
                    imports.append(
                        (
                            node.lineno,
                            f"{base}.{alias.name}" if base else alias.name,
                        )
                    )
    return imports


def _iter_imported_modules(path: Path) -> list[tuple[int, str]]:
    return _iter_imported_modules_from_source(
        path.read_text(encoding="utf-8"),
        filename=str(path),
    )


def _is_forbidden(module_name: str) -> bool:
    return any(
        module_name == prefix or module_name.startswith(f"{prefix}.")
        for prefix in FORBIDDEN_IMPORT_PREFIXES
    )


def test_ast_guard_catches_alias_and_relative_import_bypasses() -> None:
    forbidden_snippets = (
        "from app.services import exporting\n",
        "from app.db import models\n",
        "from ..exporting import packaging\n",
        "from .. import exporting\n",
        "from . import service\n",
        "from . import runtime\n",
        "from .dynamic_registry import resolve_format_adapter\n",
        "from app.services.predictions_import import _parse_yolo_yaml_names\n",
        "from .. import predictions_import\n",
        "from app.services import annotations_import\n",
    )
    for snippet in forbidden_snippets:
        imported = [name for _line, name in _iter_imported_modules_from_source(snippet)]
        assert any(_is_forbidden(name) for name in imported), (
            f"expected forbidden import for {snippet!r}, got {imported!r}"
        )

    allowed_snippet = "from .adapters import LegacyPackagingAdapter\n"
    allowed_imported = [
        name for _line, name in _iter_imported_modules_from_source(allowed_snippet)
    ]
    assert not any(_is_forbidden(name) for name in allowed_imported)


@pytest.mark.parametrize("filename", PURE_MODULES)
def test_mask_format_module_has_no_forbidden_imports(filename: str) -> None:
    path = MASK_FORMATS_DIR / filename
    assert path.is_file(), f"expected module missing: {path}"
    violations = [
        f"{filename}:{lineno} imports {module_name}"
        for lineno, module_name in _iter_imported_modules(path)
        if _is_forbidden(module_name)
    ]
    assert not violations, "ADR-0188 boundary violation:\n" + "\n".join(violations)


def test_every_builtin_image_adapter_binds_export_renderer() -> None:
    image_adapters = registry.list(media_type="image", direction="export")
    assert {a.descriptor.format_id for a in image_adapters} == {
        "coco",
        "yolo",
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
        "native_json",
        "label-studio-brush",
        "binary-png",
        "indexed-png",
        "voc",
    }
    for adapter in image_adapters:
        assert callable(getattr(adapter, "render_export", None))
        assert getattr(adapter, "_export_renderer", None) is not None


class _EmptyFormatHost:
    async def resolve_task(self, match):
        del match
        return None

    async def resolve_task_by_stem(self, file_path):
        del file_path
        return None, "task not found in project"

    async def resolve_image_task(self, media_path, *, stem_only=False):
        del media_path, stem_only
        return None

    async def resolve_video_task(self, sequence):
        del sequence
        return None

    async def resolve_video_frame_count(self, task_id):
        del task_id
        return None


def _minimal_prediction_payload(format_id: str) -> tuple[str, bytes]:
    if format_id == "coco":
        return (
            "coco.json",
            json.dumps({"images": [], "annotations": [], "categories": []}).encode(),
        )
    if format_id == "native_json":
        return (
            "native.json",
            json.dumps(
                {
                    "schema_version": "2.0",
                    "format": "yoao",
                    "exported_from": {"platform": "yoao"},
                    "tasks": [],
                }
            ).encode(),
        )
    if format_id in {"yolo", "yolo-det", "yolo-obb", "yolo-seg"}:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("classes.txt", "car\n")
        return "yolo.zip", buf.getvalue()
    raise AssertionError(f"unexpected prediction format: {format_id}")


@pytest.mark.asyncio
async def test_every_prediction_capable_builtin_adapter_implements_parse_import(
    tmp_path: Path,
) -> None:
    prediction_adapters = registry.list(direction="import", target="predictions")
    assert {adapter.descriptor.format_id for adapter in prediction_adapters} == {
        "coco",
        "native_json",
        "yolo",
        "yolo-det",
        "yolo-obb",
        "yolo-seg",
    }
    host = _EmptyFormatHost()
    project = FormatProjectContext(
        project_id=uuid.uuid4(),
        data_type="image",
        project_classes=("car",),
    )

    for adapter in prediction_adapters:
        assert callable(getattr(adapter, "parse_import", None))
        filename, content = _minimal_prediction_payload(adapter.descriptor.format_id)
        local_path = tmp_path / filename
        local_path.write_bytes(content)
        staged = StagedObject(
            object_key=f"test/{filename}",
            sha256=hashlib.sha256(content).hexdigest(),
            local_path=str(local_path),
            size_bytes=len(content),
        )
        batch = await adapter.parse_import(
            host,
            project=project,
            staged=staged,
            options={},
            target="predictions",
        )
        assert isinstance(batch, ParsedImportBatch)
        assert batch == ParsedImportBatch()

    non_prediction = [
        adapter
        for adapter in registry.list()
        if adapter.descriptor.import_capability is None
        or "predictions" not in adapter.descriptor.import_capability.targets
    ]
    dummy_path = tmp_path / "dummy.bin"
    dummy_path.write_bytes(b"{}")
    dummy_staged = StagedObject(
        object_key="test/dummy.bin",
        sha256=hashlib.sha256(b"{}").hexdigest(),
        local_path=str(dummy_path),
        size_bytes=2,
    )
    for adapter in non_prediction:
        with pytest.raises(ValueError, match="format_import_target_unsupported"):
            await adapter.parse_import(
                host,
                project=project,
                staged=dummy_staged,
                options={},
                target="predictions",
            )
