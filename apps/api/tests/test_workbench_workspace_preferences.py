"""Unit tests for Workbench workspace layout schema v9 (`plugin-panel`) and legacy v1-v8 strictness."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.modules.identity.preferences import (
    PreferencePolicyError,
    patch_preferences,
)
from app.modules.identity.workbench_workspace import (
    WorkbenchWorkspacePreferences,
    WorkspaceContextEnvelope,
)


def _expected_panels(version: int) -> list[str]:
    panels = ["canvas", "task-queue", "class-palette", "inspector", "discussion"]
    if version >= 3:
        panels.extend(["ai-task", "video-tracker"])
    if version >= 5:
        panels.extend(["tri-view", "camera-view"])
    if version >= 6:
        panels.append("history")
    if version >= 7:
        panels.append("video-chapters")
    if version >= 8:
        panels.append("track-workbench")
    if version >= 9:
        panels.append("plugin-panel")
    return panels


def _make_envelope(
    version: int,
    *,
    dock_plugin_panel: bool = False,
    returns: dict | None = None,
    floating_plugin: bool = False,
) -> dict:
    panels = _expected_panels(version)
    visible_panels = ["task-queue", "class-palette", "inspector", "discussion"]
    if version >= 6:
        visible_panels.append("history")
    if dock_plugin_panel and "plugin-panel" in panels:
        visible_panels.append("plugin-panel")
    parked = [
        p
        for p in panels
        if p != "canvas"
        and p not in visible_panels
        and not (floating_plugin and p == "plugin-panel")
    ]
    children: list[dict] = [
        {
            "type": "leaf",
            "data": {"id": "canvas", "views": ["canvas"], "activeView": "canvas"},
            "size": 900,
        },
        {
            "type": "leaf",
            "data": {
                "id": "side",
                "views": visible_panels,
                "activeView": visible_panels[0],
            },
            "size": 300,
        },
    ]
    if parked:
        children.append(
            {
                "type": "leaf",
                "data": {
                    "id": "parking",
                    "views": parked,
                    "activeView": parked[0],
                    "locked": "no-drop-target",
                    "hideHeader": True,
                },
                "size": 0,
                "visible": False,
            }
        )
    floating_groups: list[dict] = []
    if floating_plugin and "plugin-panel" in panels:
        floating_groups.append(
            {
                "data": {
                    "id": "plugin-panel",
                    "views": ["plugin-panel"],
                    "activeView": "plugin-panel",
                },
                "position": {
                    "left": 80.0,
                    "top": 80.0,
                    "width": 360.0,
                    "height": 480.0,
                },
            }
        )
    snapshot: dict = {
        "layout": {
            "grid": {
                "root": {"type": "branch", "data": children, "size": 800},
                "width": 1200,
                "height": 800,
                "orientation": "HORIZONTAL",
            },
            "panels": {
                p: {
                    "id": p,
                    "contentComponent": "workbench-panel",
                    "title": p,
                    "renderer": "always" if p == "canvas" else "onlyWhenVisible",
                }
                for p in panels
            },
            "activeGroup": "canvas",
            "floatingGroups": floating_groups,
        },
        "returns": returns or {},
    }
    if version >= 5:
        snapshot["visibilityIntent"] = {
            "ai-task": "hidden",
            "video-tracker": "hidden",
            "tri-view": "hidden",
            "camera-view": "hidden",
        }
        snapshot["cameraPresentation"] = "floating"
    elif version >= 3:
        snapshot["visibilityIntent"] = {
            "ai-task": "hidden",
            "video-tracker": "hidden",
        }
    return {"schemaVersion": version, "snapshot": snapshot}


def test_schema_v9_accepts_13_panels_12_returns_and_floating_plugin_panel() -> None:
    peripheral = [p for p in _expected_panels(9) if p != "canvas"]
    assert len(peripheral) == 12
    all_returns = {
        p: {
            "group": "side",
            "index": idx,
            **(
                {
                    "dock": {
                        "reference": "canvas",
                        "anchors": ["canvas", *(x for x in peripheral if x != p)],
                        "direction": "right",
                        "width": 360.0,
                        "height": 480.0,
                    }
                }
                if p == "plugin-panel"
                else {}
            ),
        }
        for idx, p in enumerate(peripheral)
    }
    env = WorkspaceContextEnvelope.model_validate(
        _make_envelope(9, dock_plugin_panel=True, returns=all_returns)
    )
    assert env.schemaVersion == 9
    assert len(env.snapshot.layout.panels) == 13
    assert len(env.snapshot.returns) == 12

    floating_env = WorkspaceContextEnvelope.model_validate(
        _make_envelope(9, floating_plugin=True)
    )
    assert floating_env.snapshot.layout.floatingGroups[0].data.views == ["plugin-panel"]


def test_schema_v8_strictly_rejects_plugin_panel_and_v9_limits() -> None:
    v8 = _make_envelope(8)
    WorkspaceContextEnvelope.model_validate(v8)

    v8_with_plugin = _make_envelope(9)
    v8_with_plugin["schemaVersion"] = 8
    with pytest.raises(ValidationError):
        WorkspaceContextEnvelope.model_validate(v8_with_plugin)

    v8_overflow_return = _make_envelope(
        8, returns={"inspector": {"group": "side", "index": 12}}
    )
    with pytest.raises(ValidationError):
        WorkspaceContextEnvelope.model_validate(v8_overflow_return)


def test_schema_v9_accepts_max_13_user_groups_and_named_presets() -> None:
    panels = _expected_panels(9)
    leaves = [
        {
            "type": "leaf",
            "data": {"id": p, "views": [p], "activeView": p},
            "size": 100,
        }
        for p in panels
    ]
    env = _make_envelope(9)
    env["snapshot"]["cameraPresentation"] = "docked"
    env["snapshot"]["layout"]["grid"]["root"] = {
        "type": "branch",
        "data": leaves,
        "size": 1300,
    }
    env["snapshot"]["layout"]["grid"]["maximizedNode"] = {"location": [0]}
    prefs = WorkbenchWorkspacePreferences.model_validate(
        {
            "engine": "dockview@8",
            "contexts": {"annotate:3d": env, "review:video": _make_envelope(9)},
            "namedPresets": {
                f"preset-{i}": {
                    "name": f"布局 {i}",
                    "context": "annotate:image",
                    **_make_envelope(9, dock_plugin_panel=(i == 0)),
                }
                for i in range(5)
            },
        }
    )
    assert len(prefs.namedPresets) == 5
    assert prefs.contexts["annotate:3d"].schemaVersion == 9

    with pytest.raises(ValidationError):
        WorkspaceContextEnvelope.model_validate(
            {**_make_envelope(9), "schemaVersion": 10}
        )


def test_preferences_v8_to_v9_upgrade_downgrade_and_named_preset_conflict() -> None:
    existing = {
        "workbench": {
            "layout": {
                "workspace": {
                    "engine": "dockview@8",
                    "contexts": {"annotate:image": _make_envelope(8)},
                    "namedPresets": {
                        "legacy-p1": {
                            "name": "旧版布局",
                            "context": "annotate:image",
                            **_make_envelope(8),
                        },
                        "future-p2": {
                            "name": "未来布局",
                            "context": "annotate:image",
                            "schemaVersion": 10,
                            "snapshot": {"opaque": True},
                        },
                    },
                }
            }
        }
    }

    merged_live, _ = patch_preferences(
        existing,
        {
            "workbench": {
                "layout": {
                    "workspace": {
                        "engine": "dockview@8",
                        "contexts": {
                            "annotate:image": _make_envelope(9, dock_plugin_panel=True)
                        },
                    }
                }
            }
        },
    )
    assert (
        merged_live["workbench"]["layout"]["workspace"]["contexts"]["annotate:image"][
            "schemaVersion"
        ]
        == 9
    )

    with pytest.raises(PreferencePolicyError) as downgrade_exc:
        patch_preferences(
            merged_live,
            {
                "workbench": {
                    "layout": {
                        "workspace": {
                            "engine": "dockview@8",
                            "contexts": {"annotate:image": _make_envelope(8)},
                        }
                    }
                }
            },
        )
    assert downgrade_exc.value.status_code == 409
    assert downgrade_exc.value.detail == "layout_schema_downgrade"

    merged_preset, read_out = patch_preferences(
        merged_live,
        {
            "namedPresetsRevision": "0",
            "workbench": {
                "layout": {
                    "workspace": {
                        "namedPresets": {
                            "legacy-p1": {
                                "name": "旧版布局",
                                "context": "annotate:image",
                                **_make_envelope(8),
                            },
                            "future-p2": existing["workbench"]["layout"]["workspace"][
                                "namedPresets"
                            ]["future-p2"],
                            "v9-p3": {
                                "name": "质检布局",
                                "context": "annotate:image",
                                **_make_envelope(9, dock_plugin_panel=True),
                            },
                        }
                    }
                }
            },
        },
    )
    assert (
        "future-p2" in merged_preset["workbench"]["layout"]["workspace"]["namedPresets"]
    )
    assert "v9-p3" in merged_preset["workbench"]["layout"]["workspace"]["namedPresets"]
    assert read_out["namedPresetsRevision"] != "0"

    with pytest.raises(PreferencePolicyError) as conflict_exc:
        patch_preferences(
            merged_preset,
            {
                "namedPresetsRevision": "0",
                "workbench": {
                    "layout": {
                        "workspace": {
                            "namedPresets": {
                                "v9-p3": {
                                    "name": "并发写入",
                                    "context": "annotate:image",
                                    **_make_envelope(9),
                                }
                            }
                        }
                    }
                },
            },
        )
    assert conflict_exc.value.status_code == 409
    assert isinstance(conflict_exc.value.detail, dict)
    assert conflict_exc.value.detail["code"] == "named_presets_conflict"
