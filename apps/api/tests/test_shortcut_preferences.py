"""Portable account preference policy for keyboard layout selection."""

import pytest

from app.modules.identity.preferences import (
    PreferenceValidationError,
    patch_preferences,
    read_preferences,
)


def test_mode_is_sparse_and_survives_command_writes_and_resets():
    shortcuts = {"image": {"image.tool.select": []}}
    existing = {"workbench": {"shortcuts": shortcuts}}
    assert (
        read_preferences(existing)["workbench"]["shortcuts"]["matchMode"] == "character"
    )

    stored, public = patch_preferences(
        existing, {"workbench": {"shortcuts": {"matchMode": "physical"}}}
    )
    assert stored["workbench"]["shortcuts"] == {**shortcuts, "matchMode": "physical"}
    assert public["workbench"]["shortcuts"]["schemaVersion"] == 1
    for value in [[{"key": "g", "modifiers": ["shift"]}], None]:
        stored, public = patch_preferences(
            stored, {"workbench": {"shortcuts": {"video": {"video.tool.box": value}}}}
        )
        assert public["workbench"]["shortcuts"]["matchMode"] == "physical"
        assert public["workbench"]["shortcuts"]["image"] == shortcuts["image"]
    _, public = patch_preferences(
        stored, {"workbench": {"shortcuts": {"matchMode": "character"}}}
    )
    assert public["workbench"]["shortcuts"]["matchMode"] == "character"


@pytest.mark.parametrize("value", [True, None, "auto", 1, {}])
def test_mode_rejects_invalid_writes(value):
    with pytest.raises(PreferenceValidationError):
        patch_preferences({}, {"workbench": {"shortcuts": {"matchMode": value}}})


def test_mode_patch_does_not_replace_damaged_entries():
    damaged = {"image.tool.box": [{"key": "shift"}], "old.command": []}
    stored, public = patch_preferences(
        {"workbench": {"shortcuts": {"schemaVersion": 1, "image": damaged}}},
        {"workbench": {"shortcuts": {"matchMode": "physical"}}},
    )
    assert stored["workbench"]["shortcuts"]["image"] == damaged
    assert public["workbench"]["shortcuts"]["image"] == damaged
    assert public["workbench"]["shortcuts"]["matchMode"] == "physical"


def test_future_shortcut_mode_is_opaque_on_read():
    future = {"schemaVersion": 2, "matchMode": "future", "profiles": ["x"]}
    stored, public = patch_preferences({"workbench": {"shortcuts": future}}, {})
    assert stored["workbench"]["shortcuts"] == future
    assert public["workbench"]["shortcuts"] == future
