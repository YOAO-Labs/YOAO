"""The bounded, application-owned subset of Dockview 8 layout persistence."""

import json
import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

WorkspaceContext = Literal[
    "annotate:image",
    "annotate:video",
    "annotate:3d",
    "review:image",
    "review:video",
    "review:3d",
]
FIXED_PANEL_IDS = (
    "canvas",
    "task-queue",
    "class-palette",
    "inspector",
    "discussion",
    "history",
    "ai-task",
    "video-tracker",
    "video-chapters",
    "track-workbench",
    "plugin-panel",
    "tri-view",
    "camera-view",
)
FixedPanelId = Literal[
    "canvas",
    "task-queue",
    "class-palette",
    "inspector",
    "discussion",
    "history",
    "ai-task",
    "video-tracker",
    "video-chapters",
    "track-workbench",
    "plugin-panel",
    "tri-view",
    "camera-view",
]
FIXED_PANEL_SET = frozenset(FIXED_PANEL_IDS)
PLUGIN_PANEL_KEY_PATTERN = (
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r":[a-z0-9]+(?:[._-][a-z0-9]+)*$"
)
DETACHED_PLUGIN_PANEL_PATTERN = (
    r"^plugin-detached:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r":[a-z0-9]+(?:[._-][a-z0-9]+)*$"
)
_DETACHED_PLUGIN_PANEL_RE = re.compile(DETACHED_PLUGIN_PANEL_PATTERN)
_PLUGIN_PANEL_KEY_RE = re.compile(PLUGIN_PANEL_KEY_PATTERN)

PanelId = Annotated[str, Field(min_length=1, max_length=128)]
GroupId = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")]
PresetId = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")]
CORE_PANELS = {"canvas", "task-queue", "class-palette", "inspector", "discussion"}
TOOL_PANELS = {"ai-task", "video-tracker"}
THREE_D_PANELS = {"tri-view", "camera-view"}
HISTORY_PANELS = {"history"}
CHAPTER_PANELS = {"video-chapters"}
TRACK_WORKBENCH_PANELS = {"track-workbench"}
PLUGIN_PANELS = {"plugin-panel"}
MAX_DETACHED_PLUGIN_PANELS = 8
MAX_PLUGIN_HOST_TAB_ORDER = 32
MAX_SNAPSHOT_BYTES = 64 * 1024
MAX_NAMED_PRESETS = 5
MAX_PRESET_NAME_LENGTH = 40


def is_detached_plugin_panel_id(value: str) -> bool:
    return (
        isinstance(value, str)
        and len(value) <= 128
        and _DETACHED_PLUGIN_PANEL_RE.fullmatch(value) is not None
    )


def _validate_panel_token(value: str) -> str:
    if value in FIXED_PANEL_SET or is_detached_plugin_panel_id(value):
        return value
    raise ValueError(f"invalid panel identifier: {value!r}")


class WorkspaceModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class WorkspacePosition(WorkspaceModel):
    left: float
    top: float
    width: float = Field(gt=0)
    height: float = Field(gt=0)


class WorkspaceDockReturn(WorkspaceModel):
    reference: PanelId
    anchors: list[PanelId] = Field(min_length=1, max_length=20)
    direction: Literal["left", "right", "above", "below"]
    width: float = Field(gt=0, le=1_000_000)
    height: float = Field(gt=0, le=1_000_000)

    @field_validator("reference")
    @classmethod
    def _valid_ref(cls, value: str) -> str:
        return _validate_panel_token(value)

    @field_validator("anchors")
    @classmethod
    def _valid_anchors(cls, values: list[str]) -> list[str]:
        return [_validate_panel_token(v) for v in values]


class WorkspaceReturn(WorkspaceModel):
    group: GroupId
    index: int = Field(ge=0, le=20)
    position: WorkspacePosition | None = None
    dock: WorkspaceDockReturn | None = None

    @model_validator(mode="after")
    def _legal_destination(self):
        if self.group in {"canvas", "parking", "compact-overlay"}:
            raise ValueError("return destination must be a user group")
        return self


class WorkspaceGroup(WorkspaceModel):
    id: GroupId
    views: list[PanelId] = Field(max_length=21)
    activeView: PanelId | None = None
    locked: bool | Literal["no-drop-target"] | None = None
    hideHeader: bool | None = None

    @field_validator("views")
    @classmethod
    def _valid_views(cls, values: list[str]) -> list[str]:
        return [_validate_panel_token(v) for v in values]

    @field_validator("activeView")
    @classmethod
    def _valid_active(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _validate_panel_token(value)

    @model_validator(mode="after")
    def _legal_group(self):
        if self.id == "compact-overlay":
            raise ValueError("compact overlay is runtime-only")
        if not self.views and self.id != "parking":
            raise ValueError("user groups must contain a panel")
        if self.activeView is not None and self.activeView not in self.views:
            raise ValueError("activeView must belong to its group")
        return self


class WorkspaceLeaf(WorkspaceModel):
    type: Literal["leaf"]
    data: WorkspaceGroup
    size: float | None = Field(default=None, ge=0)
    visible: bool | None = None


class WorkspaceBranch(WorkspaceModel):
    type: Literal["branch"]
    data: list["WorkspaceNode"] = Field(min_length=1, max_length=21)
    size: float | None = Field(default=None, ge=0)
    visible: bool | None = None


WorkspaceNode = Annotated[WorkspaceLeaf | WorkspaceBranch, Field(discriminator="type")]


class WorkspaceMaximizedNode(WorkspaceModel):
    location: list[Annotated[int, Field(ge=0, le=20)]] = Field(max_length=12)


class WorkspaceGrid(WorkspaceModel):
    root: WorkspaceNode
    width: float = Field(gt=0)
    height: float = Field(gt=0)
    orientation: Literal["HORIZONTAL", "VERTICAL"]
    maximizedNode: WorkspaceMaximizedNode | None = None


class WorkspacePanel(WorkspaceModel):
    id: PanelId
    contentComponent: Literal["workbench-panel"]
    title: str | None = Field(default=None, max_length=128)
    renderer: Literal["always", "onlyWhenVisible"]

    @field_validator("id")
    @classmethod
    def _valid_id(cls, value: str) -> str:
        return _validate_panel_token(value)


class WorkspaceFloatingGroup(WorkspaceModel):
    data: WorkspaceGroup
    position: WorkspacePosition


class WorkspaceLayout(WorkspaceModel):
    grid: WorkspaceGrid
    panels: dict[PanelId, WorkspacePanel] = Field(min_length=5, max_length=21)
    activeGroup: GroupId | None = None
    floatingGroups: list[WorkspaceFloatingGroup] = Field(
        default_factory=list, max_length=21
    )

    @field_validator("panels")
    @classmethod
    def _valid_panel_keys(
        cls, value: dict[str, WorkspacePanel]
    ) -> dict[str, WorkspacePanel]:
        for key in value:
            _validate_panel_token(key)
        return value


class WorkspacePluginHostState(WorkspaceModel):
    activePanelKey: str | None = Field(default=None, max_length=112)
    tabOrder: list[str] = Field(
        default_factory=list, max_length=MAX_PLUGIN_HOST_TAB_ORDER
    )

    @field_validator("activePanelKey")
    @classmethod
    def _valid_active_key(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if _PLUGIN_PANEL_KEY_RE.fullmatch(value) is None:
            raise ValueError("invalid pluginHost.activePanelKey")
        return value

    @field_validator("tabOrder")
    @classmethod
    def _valid_tab_order(cls, values: list[str]) -> list[str]:
        if len(values) != len(set(values)):
            raise ValueError("pluginHost.tabOrder must not contain duplicates")
        for item in values:
            if len(item) > 112 or _PLUGIN_PANEL_KEY_RE.fullmatch(item) is None:
                raise ValueError(f"invalid pluginHost.tabOrder key: {item!r}")
        return values


class WorkspaceSnapshot(WorkspaceModel):
    layout: WorkspaceLayout
    returns: dict[PanelId, WorkspaceReturn] = Field(max_length=20)
    visibilityIntent: (
        dict[
            Literal["ai-task", "video-tracker", "tri-view", "camera-view"],
            Literal["shown", "hidden"],
        ]
        | None
    ) = None
    cameraPresentation: Literal["floating", "docked"] | None = None
    pluginHost: WorkspacePluginHostState | None = None

    @field_validator("returns")
    @classmethod
    def _valid_return_keys(
        cls, value: dict[str, WorkspaceReturn]
    ) -> dict[str, WorkspaceReturn]:
        for key in value:
            _validate_panel_token(key)
        return value

    @model_validator(mode="before")
    @classmethod
    def _bounded_json(cls, value):
        try:
            encoded = json.dumps(
                value, ensure_ascii=False, allow_nan=False, separators=(",", ":")
            ).encode("utf-8")
        except (ValueError, TypeError, RecursionError, UnicodeError) as exc:
            raise ValueError("snapshot must contain finite JSON values") from exc
        if len(encoded) > MAX_SNAPSHOT_BYTES:
            raise ValueError("workspace snapshot exceeds 64 KiB")
        return value


class WorkspaceContextEnvelope(WorkspaceModel):
    schemaVersion: Literal[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    snapshot: WorkspaceSnapshot

    @field_validator("schemaVersion", mode="before")
    @classmethod
    def _integer_version(cls, value):
        if type(value) is not int:
            raise ValueError("schemaVersion must be an integer")
        return value

    @model_validator(mode="after")
    def _version_grammar(self):
        snapshot = self.snapshot
        layout = snapshot.layout
        expected_fixed = (
            CORE_PANELS | TOOL_PANELS if self.schemaVersion >= 3 else CORE_PANELS
        )
        if self.schemaVersion >= 5:
            expected_fixed |= THREE_D_PANELS
        if self.schemaVersion >= 6:
            expected_fixed |= HISTORY_PANELS
        if self.schemaVersion >= 7:
            expected_fixed |= CHAPTER_PANELS
        if self.schemaVersion >= 8:
            expected_fixed |= TRACK_WORKBENCH_PANELS
        if self.schemaVersion >= 9:
            expected_fixed |= PLUGIN_PANELS

        panel_keys = set(layout.panels)
        dynamic_panels = {p for p in panel_keys if is_detached_plugin_panel_id(p)}
        fixed_panels = panel_keys - dynamic_panels

        if self.schemaVersion < 10:
            if dynamic_panels:
                raise ValueError(
                    "detached plugin panels require schemaVersion 10 or later"
                )
            if snapshot.pluginHost is not None:
                raise ValueError("pluginHost requires schemaVersion 10 or later")
        else:
            if len(dynamic_panels) > MAX_DETACHED_PLUGIN_PANELS:
                raise ValueError("too many detached plugin panels")

        if fixed_panels != expected_fixed:
            raise ValueError("panel set does not match schemaVersion")

        allowed_panels = expected_fixed | dynamic_panels
        max_panels = (
            len(expected_fixed) + MAX_DETACHED_PLUGIN_PANELS
            if self.schemaVersion >= 10
            else len(expected_fixed)
        )
        max_peripheral = max_panels - 1

        if any(key != panel.id for key, panel in layout.panels.items()):
            raise ValueError("panel map keys must match panel IDs")
        if layout.panels["canvas"].renderer != "always":
            raise ValueError("canvas must use the always renderer")
        for dyn_id in dynamic_panels:
            if layout.panels[dyn_id].renderer != "onlyWhenVisible":
                raise ValueError(
                    "detached plugin panels must use onlyWhenVisible renderer"
                )

        if snapshot.visibilityIntent is not None and self.schemaVersion < 3:
            raise ValueError("visibilityIntent requires schemaVersion 3 or later")
        if self.schemaVersion < 5:
            if (
                snapshot.cameraPresentation is not None
                or set(snapshot.visibilityIntent or {}) & THREE_D_PANELS
            ):
                raise ValueError("3D presentation requires schemaVersion 5")
        elif (
            snapshot.cameraPresentation is None
            or set(snapshot.visibilityIntent or {}) != TOOL_PANELS | THREE_D_PANELS
        ):
            raise ValueError(
                "schemaVersion 5 requires camera presentation and tool visibility"
            )

        if (
            "canvas" in snapshot.returns
            or not set(snapshot.returns) <= allowed_panels
            or len(snapshot.returns) > max_peripheral
        ):
            raise ValueError("returns can only describe peripheral panels")
        for panel, destination in snapshot.returns.items():
            if destination.index > max_peripheral:
                raise ValueError("return index exceeds schemaVersion limits")
            if panel == "camera-view" and destination.position is not None:
                raise ValueError("camera gallery cannot return to a native float")
            if destination.dock is not None and (
                self.schemaVersion < 5
                or destination.dock.reference == panel
                or destination.dock.reference not in allowed_panels
                or destination.dock.reference not in destination.dock.anchors
                or panel in destination.dock.anchors
                or not set(destination.dock.anchors) <= allowed_panels
                or len(destination.dock.anchors) > max_peripheral
                or len(set(destination.dock.anchors)) != len(destination.dock.anchors)
            ):
                raise ValueError("invalid dock return")

        max_nodes = (
            88
            if self.schemaVersion >= 10
            else 56
            if self.schemaVersion >= 9
            else 52
            if self.schemaVersion >= 8
            else 48
            if self.schemaVersion >= 7
            else 44
            if self.schemaVersion >= 6
            else 40
            if self.schemaVersion >= 5
            else 32
        )
        pending = [(layout.grid.root, 1, True)]
        groups: list[tuple[WorkspaceGroup, bool, bool]] = []
        nodes = 0
        while pending:
            node, depth, parent_visible = pending.pop()
            nodes += 1
            if depth > 12 or nodes > max_nodes:
                raise ValueError("workspace grid exceeds node/depth limits")
            visible = parent_visible and node.visible is not False
            if isinstance(node, WorkspaceBranch):
                if len(node.data) > max_panels:
                    raise ValueError("workspace branch exceeds schemaVersion limits")
                pending.extend((child, depth + 1, visible) for child in node.data)
            else:
                if len(node.data.views) > max_panels:
                    raise ValueError(
                        "workspace group views exceed schemaVersion limits"
                    )
                groups.append((node.data, True, visible))
        if len(layout.floatingGroups) > max_panels:
            raise ValueError("floatingGroups exceed schemaVersion limits")
        groups.extend(
            (floating.data, False, True) for floating in layout.floatingGroups
        )
        ids = [group.id for group, _, _ in groups]
        max_total_groups = (
            22
            if self.schemaVersion >= 10
            else 14
            if self.schemaVersion >= 9
            else 13
            if self.schemaVersion >= 8
            else 12
            if self.schemaVersion >= 7
            else 11
            if self.schemaVersion >= 6
            else 10
            if self.schemaVersion >= 5
            else 8
        )
        max_non_parking_groups = max_total_groups - 1
        if (
            len(ids) != len(set(ids))
            or len(ids) > max_total_groups
            or sum(id != "parking" for id in ids) > max_non_parking_groups
        ):
            raise ValueError("workspace group IDs must be unique and within limits")
        if layout.activeGroup is not None and (
            layout.activeGroup
            not in {group.id for group, _, visible in groups if visible}
        ):
            raise ValueError("activeGroup must reference a visible user group")
        views = [panel for group, _, _ in groups for panel in group.views]
        if len(views) != len(set(views)) or set(views) != allowed_panels:
            raise ValueError("every panel must occur in exactly one group")
        for group, docked, visible in groups:
            if "camera-view" in group.views:
                if not docked:
                    raise ValueError("camera gallery must remain docked")
                if snapshot.cameraPresentation == "floating" and group.id != "parking":
                    raise ValueError("floating cameras require the gallery in parking")
            if group.id == "parking":
                if not docked or visible or group.hideHeader is not True:
                    raise ValueError("parking must be docked, invisible and headerless")
                if any(is_detached_plugin_panel_id(v) for v in group.views):
                    raise ValueError(
                        "detached plugin panels cannot be placed in parking"
                    )
            elif not visible and self.schemaVersion < 4:
                raise ValueError("hidden panels must use parking")
            if "canvas" in group.views:
                if not docked or not visible or group.views != ["canvas"]:
                    raise ValueError(
                        "canvas must be the only panel in a visible docked group"
                    )
                if group.id != "canvas":
                    raise ValueError("canvas requires the stable canvas group")
        if layout.grid.maximizedNode is not None:
            node = layout.grid.root
            for index in layout.grid.maximizedNode.location:
                if not isinstance(node, WorkspaceBranch) or index >= len(node.data):
                    raise ValueError("maximizedNode must reference canvas")
                node = node.data[index]
            if not isinstance(node, WorkspaceLeaf) or node.data.views != ["canvas"]:
                raise ValueError("only canvas may be maximized")
        return self


class NamedWorkspacePreset(WorkspaceContextEnvelope):
    """A layout the user explicitly saved, alongside the live per-context snapshot."""

    name: str = Field(min_length=1, max_length=MAX_PRESET_NAME_LENGTH)
    context: WorkspaceContext

    @field_validator("name")
    @classmethod
    def _visible_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("preset name cannot be blank")
        return value


def _require_three_d_parking(
    context: WorkspaceContext, envelope: WorkspaceContextEnvelope
) -> None:
    if context.endswith(":3d"):
        if any(is_detached_plugin_panel_id(p) for p in envelope.snapshot.layout.panels):
            raise ValueError("detached plugin panels are not supported in 3D contexts")
        return
    if envelope.schemaVersion < 5:
        return
    pending = [envelope.snapshot.layout.grid.root]
    while pending:
        node = pending.pop()
        if isinstance(node, WorkspaceBranch):
            pending.extend(node.data)
        elif node.data.id != "parking" and set(node.data.views) & THREE_D_PANELS:
            raise ValueError("3D panels require parking outside 3D contexts")
    if any(
        set(group.data.views) & THREE_D_PANELS
        for group in envelope.snapshot.layout.floatingGroups
    ):
        raise ValueError("3D panels require parking outside 3D contexts")


class WorkbenchWorkspacePreferences(WorkspaceModel):
    engine: Literal["dockview@8"]
    contexts: dict[WorkspaceContext, WorkspaceContextEnvelope] = Field(
        default_factory=dict, max_length=6
    )
    namedPresets: dict[PresetId, NamedWorkspacePreset] = Field(
        default_factory=dict, max_length=MAX_NAMED_PRESETS
    )

    @model_validator(mode="after")
    def _three_d_scope(self):
        for context, envelope in self.contexts.items():
            _require_three_d_parking(context, envelope)
        for preset in self.namedPresets.values():
            _require_three_d_parking(preset.context, preset)
        return self

    @model_validator(mode="after")
    def _distinct_preset_names(self):
        names = [preset.name.strip() for preset in self.namedPresets.values()]
        if len(names) != len(set(names)):
            raise ValueError("preset names must be unique")
        return self
