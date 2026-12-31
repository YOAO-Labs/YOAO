import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from "dockview-react";
import {
  WORKBENCH_PANEL_REGISTRY,
  defaultDockWidth,
  panelMinimumWidth,
} from "./workbenchPanelRegistry";
import {
  createWorkspacePreset,
  PANEL_DEFAULT_POSITION,
  type WorkspacePresetId,
  type ThreeDWorkspacePresetId,
} from "./workbenchLayoutPresets";
import {
  PANEL_IDS,
  MAX_DETACHED_PLUGIN_PANELS,
  clampWorkspaceRect,
  detachedPluginPanelId,
  isDetachedPluginPanelId,
  parseDetachedPluginPanelId,
  sanitizeWorkspaceSnapshot,
  type DetachedPluginPanelId,
  type PanelId,
  type CameraPresentation,
  type PanelReturn,
  type WorkspaceBounds,
  type WorkspaceGroup,
  type WorkspaceNode,
  type WorkspacePanelId,
  type WorkspacePluginHostState,
  type WorkspaceRect,
  type WorkspaceSnapshot,
} from "./workbenchLayoutSnapshot";

type SidePanelId = Exclude<PanelId, "canvas">;
type PeripheralId = Exclude<WorkspacePanelId, "canvas">;
type PluginPanelId = "plugin-panel" | DetachedPluginPanelId;
type DockReturn = NonNullable<PanelReturn["dock"]>;
type DockPosition = "left" | "right" | "above" | "below";
type Axis = "HORIZONTAL" | "VERTICAL";
export type CanvasPlacement = "left" | "right" | "above" | "below" | "center";
export type WorkspaceSide = "left" | "right";
export type WorkspaceSideState = "empty" | "open" | "collapsed";
export type CameraDisplayState = "floating" | "docked" | "docked-collapsed" | "hidden";
type Tree = (
  | { group: WorkspaceGroup; size: number }
  | { axis: Axis; children: Tree[]; size: number }
) & { visible?: boolean };
type SuspendedPluginPanel = {
  id: PluginPanelId;
  placement: PanelReturn;
  alternatives: DockReturn[];
  active: boolean;
  replacementTab?: string;
  collapsed: boolean;
};
const PLUGIN_PANEL = "plugin-panel";
const opposite = (axis: Axis): Axis => (axis === "HORIZONTAL" ? "VERTICAL" : "HORIZONTAL");

function forgetDetached(returns: WorkspaceSnapshot["returns"], id: DetachedPluginPanelId) {
  delete returns[id];
  for (const entry of Object.values(returns)) {
    const dock = entry?.dock;
    if (!dock?.anchors.includes(id)) continue;
    dock.anchors = dock.anchors.filter((anchor) => anchor !== id);
    if (!dock.anchors.length) dock.anchors.push("canvas");
    if (dock.reference === id) dock.reference = dock.anchors[0];
  }
}

function treeFromNode(node: WorkspaceNode, axis: Axis, includeHidden = false): Tree | null {
  if (!includeHidden && node.visible === false) return null;
  const visibility = node.visible === false ? { visible: false } : {};
  if (node.type === "leaf")
    return node.data.id === "parking"
      ? null
      : { group: node.data, size: node.size ?? 1, ...visibility };
  const children = node.data
    .map((child) => treeFromNode(child, opposite(axis), includeHidden))
    .filter((child): child is Tree => child !== null);
  if (!children.length) return null;
  if (children.length === 1)
    return { ...children[0], size: node.size ?? children[0].size, ...visibility };
  return { axis, children, size: node.size ?? 1, ...visibility };
}
function gridSizes(snapshot: WorkspaceSnapshot): Map<string, WorkspaceBounds> {
  const sizes = new Map<string, WorkspaceBounds>();
  function visit(node: WorkspaceNode, axis: Axis, box: WorkspaceBounds) {
    if (node.type === "leaf") {
      if (node.data.id !== "parking") sizes.set(node.data.id, box);
      return;
    }
    const dimension = axis === "HORIZONTAL" ? "width" : "height";
    node.data.forEach((child) =>
      visit(child, opposite(axis), { ...box, [dimension]: child.size ?? box[dimension] }),
    );
  }
  visit(snapshot.layout.grid.root, snapshot.layout.grid.orientation, snapshot.layout.grid);
  return sizes;
}
function restoreSuspendedSizes(
  snapshot: WorkspaceSnapshot,
  original: Map<string, WorkspaceBounds>,
  projected: Map<string, WorkspaceBounds>,
  current: Map<string, WorkspaceBounds>,
) {
  function visit(node: WorkspaceNode, axis: Axis): WorkspaceBounds & { live: boolean } {
    if (node.type === "leaf") {
      const id = node.data.id;
      const before = original.get(id);
      const after = projected.get(id);
      const now = current.get(id);
      const size = (dimension: keyof WorkspaceBounds) =>
        before && (!now || now[dimension] === after?.[dimension])
          ? before[dimension]
          : now![dimension];
      return { width: size("width"), height: size("height"), live: !!now };
    }
    const along = axis === "HORIZONTAL" ? "width" : "height";
    const across = axis === "HORIZONTAL" ? "height" : "width";
    const sizes = node.data
      .filter((child) => child.type !== "leaf" || child.data.id !== "parking")
      .map((child) => {
        const size = visit(child, opposite(axis));
        child.size = size[along];
        return size;
      });
    const live = sizes.filter((size) => size.live);
    const sum = sizes.reduce((value, size) => value + size[along], 0);
    const max = Math.max(...(live.length ? live : sizes).map((size) => size[across]));
    return {
      width: along === "width" ? sum : max,
      height: along === "height" ? sum : max,
      live: !!live.length,
    };
  }
  visit(snapshot.layout.grid.root, snapshot.layout.grid.orientation);
}
function sideGroups(snapshot: WorkspaceSnapshot, side: WorkspaceSide): string[] {
  function visit(
    node: WorkspaceNode,
    axis: Axis,
  ): { canvas: boolean; groups: string[]; side: string[] } {
    if (node.type === "leaf")
      return {
        canvas: node.data.id === "canvas",
        groups: node.data.id === "parking" ? [] : [node.data.id],
        side: [],
      };
    const children = node.data.map((child) => visit(child, opposite(axis)));
    const canvasIndex = children.findIndex((child) => child.canvas);
    return {
      canvas: canvasIndex !== -1,
      groups: children.flatMap((child) => child.groups),
      side:
        canvasIndex === -1
          ? []
          : [
              ...children[canvasIndex].side,
              ...(axis === "HORIZONTAL"
                ? children
                    .filter((_child, index) =>
                      side === "left" ? index < canvasIndex : index > canvasIndex,
                    )
                    .flatMap((child) => child.groups)
                : []),
            ],
    };
  }
  return visit(snapshot.layout.grid.root, snapshot.layout.grid.orientation).side;
}
function shape(tree: Tree): unknown {
  return "group" in tree
    ? { id: tree.group.id, views: tree.group.views, activeView: tree.group.activeView }
    : { axis: tree.axis, children: tree.children.map(shape) };
}
function groupsIn(node: WorkspaceNode): WorkspaceGroup[] {
  return node.type === "leaf" ? [node.data] : node.data.flatMap(groupsIn);
}
function findNode(node: WorkspaceNode, id: string): WorkspaceNode | undefined {
  if (node.type === "leaf") return node.data.id === id ? node : undefined;
  return node.data.map((child) => findNode(child, id)).find(Boolean);
}
function findCanvasPath(node: WorkspaceNode, path: number[] = []): number[] | undefined {
  if (node.type === "leaf") return node.data.id === "canvas" ? path : undefined;
  return node.data.map((child, index) => findCanvasPath(child, [...path, index])).find(Boolean);
}
function takeCanvas(tree: Tree): { canvas: Tree | null; rest: Tree | null } {
  if ("group" in tree)
    return tree.group.id === "canvas" ? { canvas: tree, rest: null } : { canvas: null, rest: tree };
  let canvas: Tree | null = null;
  const children: Tree[] = [];
  for (const child of tree.children) {
    const taken = takeCanvas(child);
    if (taken.canvas) {
      if (canvas) throw new Error("Duplicate canvas tree");
      canvas = taken.canvas;
    }
    if (taken.rest) children.push(taken.rest);
  }
  const rest =
    children.length === 0
      ? null
      : children.length === 1
        ? { ...children[0], size: tree.size }
        : { ...tree, children };
  return { canvas, rest };
}
function normalizeTree(tree: Tree): Tree {
  if ("group" in tree) return tree;
  const children = tree.children.flatMap((child) => {
    const clean = normalizeTree(child);
    if (!("axis" in clean) || clean.axis !== tree.axis || clean.visible === false) return [clean];
    const total = clean.children.reduce((sum, item) => sum + (item.size || 1), 0);
    return clean.children.map((item) => ({
      ...item,
      size: (clean.size * (item.size || 1)) / total,
    }));
  });
  return children.length === 1 ? { ...children[0], size: tree.size } : { ...tree, children };
}
function nodeFromTree(tree: Tree): WorkspaceNode {
  const visibility = tree.visible === false ? { visible: false } : {};
  return "group" in tree
    ? { type: "leaf", data: structuredClone(tree.group), size: tree.size, ...visibility }
    : { type: "branch", data: tree.children.map(nodeFromTree), size: tree.size, ...visibility };
}
function placeCanvas(
  input: WorkspaceSnapshot,
  placement: Exclude<CanvasPlacement, "center">,
  bounds: WorkspaceBounds,
): WorkspaceSnapshot {
  const snapshot = structuredClone(input);
  const current = treeFromNode(snapshot.layout.grid.root, snapshot.layout.grid.orientation, true);
  if (!current) throw new Error("Workspace has no visible tree");
  const { canvas, rest } = takeCanvas(current);
  if (!canvas) throw new Error("Workspace has no canvas");
  if (!rest) return snapshot;
  const horizontal = placement === "left" || placement === "right";
  const extent = horizontal ? bounds.width : bounds.height;
  const canvasSize = Math.max(horizontal ? 480 : 320, extent * 0.65);
  canvas.size = canvasSize;
  rest.size = Math.max(1, extent - canvasSize);
  const root = normalizeTree({
    axis: horizontal ? "HORIZONTAL" : "VERTICAL",
    children: placement === "left" || placement === "above" ? [canvas, rest] : [rest, canvas],
    size: horizontal ? bounds.height : bounds.width,
  });
  const node = nodeFromTree(root);
  const parking = findNode(snapshot.layout.grid.root, "parking");
  if (parking && node.type === "branch") node.data.push(structuredClone(parking));
  snapshot.layout.grid.root = node;
  snapshot.layout.grid.orientation = (
    horizontal ? "HORIZONTAL" : "VERTICAL"
  ) as WorkspaceSnapshot["layout"]["grid"]["orientation"];
  delete snapshot.layout.grid.maximizedNode;
  return sanitizeWorkspaceSnapshot(snapshot, bounds);
}
function insertionSteps(tree: Tree): { id: string; reference: string; direction: DockPosition }[] {
  const steps: { id: string; reference: string; direction: DockPosition }[] = [];
  function peel(current: Tree): Tree {
    if ("group" in current) return current;
    const nested = current.children.findIndex((child) => !("group" in child));
    if (nested !== -1) current.children[nested] = peel(current.children[nested]);
    else {
      const index = current.children.findIndex(
        (child) => "group" in child && child.group.id !== "canvas",
      );
      const referenceIndex = index === 0 ? 1 : index - 1;
      const child = current.children[index],
        reference = current.children[referenceIndex];
      if (!("group" in child) || !("group" in reference)) throw new Error("Invalid replay tree");
      steps.push({
        id: child.group.id,
        reference: reference.group.id,
        direction:
          current.axis === "HORIZONTAL"
            ? index < referenceIndex
              ? "left"
              : "right"
            : index < referenceIndex
              ? "above"
              : "below",
      });
      current.children.splice(index, 1);
    }
    return current.children.length === 1 ? { ...current.children[0], size: current.size } : current;
  }
  let remaining = structuredClone(tree);
  while (!("group" in remaining)) remaining = peel(remaining);
  if (remaining.group.id !== "canvas") throw new Error("Replay requires canvas anchor");
  return steps.reverse();
}

export interface WorkbenchLayoutExecutor {
  preserveGridSizes(): (resizedGroup?: string) => void;
  reassertReservedGroups(): void;
  syncConstraints(): void;
  capture(): WorkspaceSnapshot;
  setPluginPanelAvailable(available: boolean): void;
  detachPluginPanel(panelKey: string, mode: "split" | "float"): void;
  redockPluginPanel(panelKey: string): void;
  focusPluginPanel(panelKey: string): boolean;
  listDetachedPluginPanelKeys(): string[];
  syncAvailablePluginPanelKeys(availableKeys: readonly string[]): void;
  getPluginHostState(): WorkspacePluginHostState | undefined;
  setPluginHostState(state: WorkspacePluginHostState | undefined): void;
  restore(snapshot: WorkspaceSnapshot): void;
  recover(snapshot: WorkspaceSnapshot): void;
  setReturns(returns: WorkspaceSnapshot["returns"], sourceSnapshot?: WorkspaceSnapshot): void;
  setPresentation(
    snapshot: Pick<WorkspaceSnapshot, "cameraPresentation" | "visibilityIntent">,
  ): void;
  setCameraPresentation(mode: CameraPresentation): void;
  getCameraPresentation(): CameraPresentation;
  getCameraDisplayState(): CameraDisplayState;
  applyThreeDPreset(preset: ThreeDWorkspacePresetId): void;
  show(id: PanelId): void;
  hide(id: WorkspacePanelId): void;
  redock(id: WorkspacePanelId): void;
  moveCanvas(position: "left" | "right" | "above" | "below"): void;
  toggleCanvasMaximized(): void;
  isCanvasMaximized(): boolean;
  getSides(): Record<WorkspaceSide, WorkspaceSideState>;
  toggleSide(side: WorkspaceSide): void;
  resizeSide(side: WorkspaceSide, percent: number): void;
  tab(id: PanelId, target: PanelId): void;
  float(id: WorkspacePanelId, rect?: WorkspaceRect): void;
  applyPreset(preset: WorkspacePresetId): void;
  enterCompact(): void;
  exitCompact(): boolean;
  resizeCompact(): void;
  isCompact(): boolean;
  isVisible(id: PanelId): boolean;
}

export function resolveFloatingPanelRect(
  id: WorkspacePanelId,
  bounds: WorkspaceBounds,
  options?: {
    pointer?: { left: number; top: number };
    size?: { width: number; height: number };
  },
): WorkspaceRect {
  const spec = WORKBENCH_PANEL_REGISTRY[isDetachedPluginPanelId(id) ? "plugin-panel" : id];
  const width = Math.round(options?.size?.width ?? Math.max(360, spec.width));
  const height = Math.round(options?.size?.height ?? Math.max(400, Math.min(520, spec.height)));
  return clampWorkspaceRect(
    {
      left: options?.pointer ? Math.round(options.pointer.left - width / 2) : 32,
      top: options?.pointer ? Math.round(options.pointer.top - 16) : 32,
      width,
      height,
    },
    bounds,
  );
}

export function createWorkbenchLayoutExecutor(
  api: DockviewApi,
  getBounds: () => WorkspaceBounds,
): WorkbenchLayoutExecutor {
  let returns: WorkspaceSnapshot["returns"] = {};
  let cameraPresentation: CameraPresentation = "floating";
  let cameraIntent: "shown" | "hidden" = "hidden";
  let compactCameraIntent: "shown" | "hidden" | undefined;
  const requestedDockSizes = new Map<string, WorkspaceBounds>();
  let desktop: WorkspaceSnapshot | null = null;
  let pluginPanelAvailable = true;
  let availablePluginKeys: ReadonlySet<string> | undefined;
  let pluginHostState: WorkspacePluginHostState | undefined;
  let suspension: {
    panels: SuspendedPluginPanel[];
    original: Map<string, WorkspaceBounds>;
    projected: Map<string, WorkspaceBounds>;
    activeGroup?: string;
    projectedActiveGroup?: string;
  } | null = null;
  let compactPluginOpen = false;
  let restoreMaximizedSizes: ReturnType<typeof rememberGridSizes> | undefined;
  const pendingShows = new Set<SidePanelId>();
  const constraints = new WeakMap<object, string>();
  let hiddenSizes = new Map<string, WorkspaceBounds>();
  let maximizedSides: Record<WorkspaceSide, WorkspaceSideState> = { left: "empty", right: "empty" };
  const getGroup = (id: string) => api.groups.find((group) => group.id === id);
  const specIdFor = (id: WorkspacePanelId): PanelId =>
    isDetachedPluginPanelId(id) ? "plugin-panel" : id;
  const canvas = () => {
    const group = getGroup("canvas");
    if (
      !group ||
      group.panels.length !== 1 ||
      group.panels[0].id !== "canvas" ||
      group.api.location.type !== "grid"
    )
      throw new Error("Canvas anchor is unavailable");
    return group;
  };
  const panel = (id: WorkspacePanelId) => {
    const value = api.getPanel(id);
    if (!value) throw new Error(`Missing workspace panel: ${id}`);
    return value;
  };
  function syncConstraints() {
    const { width: workspaceWidth } = getBounds();
    for (const group of api.groups) {
      if (["parking", "compact-overlay"].includes(group.id) || !group.panels.length) continue;
      const specs = group.panels.map(
        (item) => WORKBENCH_PANEL_REGISTRY[specIdFor(item.id as WorkspacePanelId)],
      );
      const floating = group.api.location.type === "floating";
      const minimumWidth = Math.max(
        floating ? 320 : 0,
        ...specs.map((spec) => panelMinimumWidth(spec.id, workspaceWidth)),
      );
      const minimumHeight = Math.max(floating ? 320 : 0, ...specs.map((spec) => spec.minHeight));
      const signature = `${minimumWidth}:${minimumHeight}:${floating}`;
      if (constraints.get(group) === signature) continue;
      constraints.set(group, signature);
      for (const item of group.panels) {
        const specId = specIdFor(item.id as WorkspacePanelId);
        item.api.setConstraints({
          minimumWidth: panelMinimumWidth(specId, workspaceWidth),
          minimumHeight: WORKBENCH_PANEL_REGISTRY[specId].minHeight,
        });
      }
      group.api.setConstraints({
        minimumWidth,
        minimumHeight,
        maximumWidth: floating ? 720 : Number.POSITIVE_INFINITY,
        maximumHeight: floating ? 900 : Number.POSITIVE_INFINITY,
      });
      if (floating) {
        const rect = group.element.closest(".dv-resize-container")?.getBoundingClientRect();
        if (rect) {
          const width = Math.min(720, Math.max(minimumWidth, rect.width));
          const height = Math.min(900, Math.max(minimumHeight, rect.height));
          if (width !== rect.width || height !== rect.height) group.api.setSize({ width, height });
        }
      } else if (group.api.isVisible) {
        group.api.setSize({ width: group.api.width, height: group.api.height });
      }
    }
  }
  function preserveGridSizes() {
    if (desktop) return () => {};
    if (api.hasMaximizedGroup()) {
      const restore = restoreMaximizedSizes;
      return (resizedGroup?: string) => {
        if (api.hasMaximizedGroup()) return;
        restoreMaximizedSizes = undefined;
        restore?.(resizedGroup);
      };
    }
    return rememberGridSizes();
  }
  function rememberGridSizes() {
    const previous = new Map(
      api.groups
        .filter(
          (group) =>
            group.id !== "parking" && group.api.location.type === "grid" && group.api.isVisible,
        )
        .map((group) => [group.id, { width: group.api.width, height: group.api.height }]),
    );
    for (const [id, size] of hiddenSizes) {
      const group = getGroup(id);
      if (group?.api.location.type === "grid" && !group.api.isVisible) previous.set(id, size);
    }
    return (resizedGroup?: string, bounds = getBounds()) => {
      if (api.hasMaximizedGroup()) return;
      if (resizedGroup) previous.delete(resizedGroup);
      for (const [id, size] of requestedDockSizes) previous.set(id, size);
      requestedDockSizes.clear();
      syncConstraints();
      const snapshot = rawSnapshot();
      const tree = treeFromNode(snapshot.layout.grid.root, snapshot.layout.grid.orientation);
      if (tree) sizeTree(tree, bounds, previous);
    };
  }
  function maximizeCanvas() {
    if (api.hasMaximizedGroup()) return;
    maximizedSides = getSides(true);
    restoreMaximizedSizes = rememberGridSizes();
    canvas().api.maximize();
  }
  function exitCanvasMaximized() {
    const restore = restoreMaximizedSizes;
    restoreMaximizedSizes = undefined;
    api.exitMaximizedGroup();
    restore?.(undefined, { width: api.width, height: api.height });
  }
  function stable(action: () => void, resizedPanel?: WorkspacePanelId, keepMaximized = false) {
    const maximized = !desktop && keepMaximized && api.hasMaximizedGroup();
    if (!desktop) exitCanvasMaximized();
    const restoreSizes = preserveGridSizes();
    action();
    restoreSizes(
      resizedPanel && api.getPanel(resizedPanel) ? panel(resizedPanel).group.id : undefined,
    );
    if (maximized) maximizeCanvas();
  }
  function ensureParking() {
    const group =
      getGroup("parking") ??
      api.addGroup({
        id: "parking",
        direction: "right",
        skipSetActive: true,
        hideHeader: true,
        locked: "no-drop-target",
      });
    group.api.locked = "no-drop-target";
    group.header.hidden = true;
    group.api.setVisible(false);
    return group;
  }
  function ensureGroup(id: string, reference = "canvas", direction: DockPosition = "right") {
    return (
      getGroup(id) ??
      api.addGroup({ id, referenceGroup: reference, direction, skipSetActive: true })
    );
  }
  function move(id: WorkspacePanelId, group: DockviewGroupPanel, index?: number) {
    if (id === "canvas") throw new Error("Canvas cannot move");
    const item = panel(id);
    if (item.group === group && (index === undefined || group.panels.indexOf(item) === index))
      return;
    item.api.moveTo({ group, position: "center", index, skipSetActive: true });
  }
  function removeEmptyGroups(except: string[] = []) {
    for (const group of [...api.groups])
      if (!group.panels.length && !except.includes(group.id) && group.id !== "canvas")
        api.removeGroup(group);
  }
  function liveReturns() {
    if (!suspension?.panels.some(({ id }) => isDetachedPluginPanelId(id))) return returns;
    const live = structuredClone(returns);
    for (const { id } of suspension.panels)
      if (isDetachedPluginPanelId(id)) forgetDetached(live, id);
    return live;
  }
  function rawSnapshot(bounds: WorkspaceBounds = getBounds()): WorkspaceSnapshot {
    const maximized = api.hasMaximizedGroup();
    if (maximized) exitCanvasMaximized();
    let layout: WorkspaceSnapshot["layout"];
    try {
      layout = api.toJSON() as unknown as WorkspaceSnapshot["layout"];
    } finally {
      if (maximized) maximizeCanvas();
    }
    if (maximized) layout.grid.maximizedNode = { location: [] };
    function prune(node: typeof layout.grid.root) {
      if (node.type !== "branch") return;
      node.data.forEach(prune);
      node.data = node.data.filter(
        (child) => !(child.type === "branch" && child.data.length === 0 && child.size === 0),
      );
    }
    prune(layout.grid.root);
    function restoreHiddenExtents(node: WorkspaceNode, axis: Axis): WorkspaceBounds {
      if (node.type === "leaf") {
        const size = hiddenSizes.get(node.data.id);
        return (
          size ?? {
            width: getGroup(node.data.id)?.api.width ?? 0,
            height: getGroup(node.data.id)?.api.height ?? 0,
          }
        );
      }
      const sizes = node.data.map((child) => {
        const size = restoreHiddenExtents(child, opposite(axis));
        if (child.visible === false && !(child.type === "leaf" && child.data.id === "parking"))
          child.size = size[axis === "HORIZONTAL" ? "width" : "height"];
        return size;
      });
      return {
        width:
          axis === "HORIZONTAL"
            ? sizes.reduce((sum, size) => sum + size.width, 0)
            : Math.max(...sizes.map((size) => size.width)),
        height:
          axis === "VERTICAL"
            ? sizes.reduce((sum, size) => sum + size.height, 0)
            : Math.max(...sizes.map((size) => size.height)),
      };
    }
    if (hiddenSizes.size) restoreHiddenExtents(layout.grid.root, layout.grid.orientation);
    if (layout.grid.maximizedNode) {
      const location = findCanvasPath(layout.grid.root);
      if (location) layout.grid.maximizedNode.location = location;
    }
    if (layout.activeGroup && !getGroup(layout.activeGroup)?.api.isVisible)
      layout.activeGroup = "canvas";
    return sanitizeWorkspaceSnapshot(
      {
        layout,
        returns: liveReturns(),
        cameraPresentation,
        visibilityIntent: { "camera-view": cameraIntent },
        ...(pluginHostState ? { pluginHost: pluginHostState } : {}),
      },
      bounds,
    );
  }
  function getPanelReturn(
    id: PeripheralId,
    saveDock: boolean,
    alternatives?: DockReturn[],
  ): PanelReturn | undefined {
    const item = panel(id),
      group = item.group;
    if (["parking", "compact-overlay"].includes(group.id)) return;
    const entry: PanelReturn = { group: group.id, index: group.panels.indexOf(item) };
    if (saveDock && group.api.location.type === "grid") {
      const layout = api.toJSON();
      const savedSize = !group.api.isVisible ? hiddenSizes.get(group.id) : undefined;
      const width = Math.max(
        1,
        savedSize?.width || group.api.width || defaultDockWidth(getBounds().width),
      );
      const height = Math.max(1, savedSize?.height || group.api.height || 260);
      const locate = (node: WorkspaceNode, axis: Axis): boolean => {
        if (node.type === "leaf") return node.data.id === group.id;
        const index = node.data.findIndex((child) => locate(child, opposite(axis)));
        if (index === -1) return false;
        if (entry.dock && !alternatives) return true;
        const neighbors = node.data
          .map((child, i) => ({ child, i }))
          .filter(({ i }) => i !== index)
          .sort((a, b) => Math.abs(a.i - index) - Math.abs(b.i - index));
        for (const { child, i } of neighbors) {
          const anchors = groupsIn(child)
            .filter((g) => g.id !== "parking")
            .flatMap((g) => g.views);
          if (!anchors.length) continue;
          const dock: DockReturn = {
            reference: anchors[0],
            anchors,
            direction:
              axis === "HORIZONTAL"
                ? index < i
                  ? "left"
                  : "right"
                : index < i
                  ? "above"
                  : "below",
            width,
            height,
          };
          if (!entry.dock) entry.dock = dock;
          else alternatives?.push(dock);
          if (!alternatives) break;
        }
        return true;
      };
      locate(layout.grid.root as WorkspaceNode, layout.grid.orientation);
    }
    if (group.api.location.type === "floating") {
      const floating = api.toJSON().floatingGroups?.find((f) => f.data?.id === group.id);
      if (floating) {
        const bounds = getBounds(),
          p = floating.position;
        entry.position = clampWorkspaceRect(
          {
            left: "left" in p ? p.left : bounds.width - p.right - p.width,
            top: "top" in p ? p.top : bounds.height - p.bottom - p.height,
            width: p.width,
            height: p.height,
          },
          bounds,
        );
      }
    }
    return entry;
  }
  function remember(id: PeripheralId, saveDock = id === "camera-view") {
    const entry = getPanelReturn(id, saveDock);
    if (entry) returns[id] = entry;
  }
  function hide(id: WorkspacePanelId) {
    if (id === "canvas") return;
    if (isDetachedPluginPanelId(id)) {
      const existing = api.getPanel(id);
      if (!existing) return;
      forgetDetached(returns, id);
      api.removePanel(existing);
      ensureParking();
      canvas().api.setActive();
      removeEmptyGroups(["parking"]);
      return;
    }
    if (id === "camera-view") {
      cameraIntent = "hidden";
      if (desktop) compactCameraIntent = cameraIntent;
    }
    if (desktop) {
      pendingShows.delete(id);
      if (id === PLUGIN_PANEL) compactPluginOpen = false;
    } else remember(id);
    move(id, ensureParking());
    ensureParking();
    canvas().api.setActive();
    removeEmptyGroups(["parking"]);
  }
  function defaultGroup(id: SidePanelId) {
    if (
      (id === "ai-task" ||
        id === "video-chapters" ||
        id === "track-workbench" ||
        id === "plugin-panel") &&
      panel("inspector").group.id !== "parking"
    )
      return panel("inspector").group;
    if (id === "history" && panel("discussion").group.id !== "parking")
      return panel("discussion").group;
    const existing = getGroup(id);
    const group =
      existing && existing.id !== "canvas"
        ? existing
        : ensureGroup(id, "canvas", PANEL_DEFAULT_POSITION[id]);
    const spec = WORKBENCH_PANEL_REGISTRY[id];
    group.api.moveTo({
      group: canvas(),
      position: spec.defaultPosition === "below" ? "bottom" : spec.defaultPosition,
      skipSetActive: true,
    });
    group.api.setVisible(true);
    group.api.setSize({
      width: defaultDockWidth(getBounds().width),
      ...(id === "discussion" || id === "history" ? { height: spec.height } : {}),
    });
    return group;
  }
  function setFloat(item: DockviewGroupPanel | IDockviewPanel, position: WorkspaceRect) {
    if (item.id === "canvas" || item.id === "parking")
      throw new Error("Reserved group cannot float");
    api.addFloatingGroup(item, {
      x: position.left,
      y: position.top,
      width: position.width,
      height: position.height,
      position: { left: position.left, top: position.top },
    });
    const group = "group" in item ? item.group : item;
    if (group.id !== "compact-overlay")
      group.api.setConstraints({
        minimumWidth: Math.min(320, getBounds().width),
        minimumHeight: Math.min(320, getBounds().height),
        maximumWidth: 720,
        maximumHeight: 900,
      });
  }
  function compactShow(id: SidePanelId) {
    compactPluginOpen = false;
    for (const other of PANEL_IDS)
      if (other !== "canvas" && other !== id && panel(other).group.id !== "parking")
        move(other, ensureParking());
    const group = ensureGroup("compact-overlay");
    move(id, group);
    const position = clampWorkspaceRect(
      { left: 16, top: 16, width: 360, height: 480 },
      getBounds(),
      true,
    );
    group.api.locked = "no-drop-target";
    group.api.setConstraints({
      minimumWidth: position.width,
      maximumWidth: position.width,
      minimumHeight: position.height,
      maximumHeight: position.height,
    });
    setFloat(group, position);
    group.api.setVisible(true);
    panel(id).api.setActive();
    ensureParking();
  }
  function show(id: PanelId) {
    if (id === PLUGIN_PANEL && !sharedPluginAvailable()) return;
    if (id === "canvas") {
      canvas().api.setActive();
      return;
    }
    if (id === "camera-view") {
      cameraIntent = "shown";
      if (desktop) compactCameraIntent = cameraIntent;
      if (cameraPresentation === "floating") return;
    }
    if (desktop) {
      if (
        !groupsIn(
          nodeFromTree(treeFromNode(desktop.layout.grid.root, desktop.layout.grid.orientation)!),
        ).some((g) => g.views.includes(id)) &&
        !desktop.layout.floatingGroups?.some((group) => group.data?.views.includes(id))
      )
        pendingShows.add(id);
      compactShow(id);
      return;
    }
    exitCanvasMaximized();
    const item = panel(id);
    if (item.group.id === "parking") {
      const saved = returns[id];
      const existing = saved && getGroup(saved.group);
      if (
        existing &&
        !["canvas", "parking", "compact-overlay"].includes(existing.id) &&
        (existing.api.location.type === "grid" || (!saved.dock && id !== "camera-view"))
      ) {
        revealGroup(existing);
        move(id, existing, saved.index);
      } else if (saved?.dock) {
        restoreDock(id, saved);
      } else if (saved?.position) {
        setFloat(item, clampWorkspaceRect(saved.position, getBounds()));
        const previousGroup = saved.group;
        for (const entry of Object.values(returns))
          if (entry?.group === previousGroup) entry.group = item.group.id;
      } else {
        const target = defaultGroup(id);
        revealGroup(target);
        move(id, target);
      }
    }
    revealGroup(item.group);
    item.api.setActive();
    ensureParking();
  }
  function focusDetachedPanel(item: IDockviewPanel) {
    revealGroup(item.group);
    if (item.group.activePanel === item) item.group.api.setActive();
    else item.api.setActive();
  }

  function revealGroup(group: DockviewGroupPanel) {
    const snapshot = rawSnapshot();
    let changed = !group.api.isVisible;
    for (const side of ["left", "right"] as const) {
      const ids = sideGroups(snapshot, side);
      if (!ids.includes(group.id)) continue;
      for (const id of ids) {
        const member = getGroup(id);
        if (member && !member.api.isVisible) {
          member.api.setVisible(true);
          changed = true;
        }
      }
    }
    if (changed) group.api.setVisible(true);
  }
  function float(id: WorkspacePanelId, rect?: WorkspaceRect) {
    const specId = specIdFor(id);
    if (desktop || id === "canvas" || !WORKBENCH_PANEL_REGISTRY[specId].capabilities.float) return;
    exitCanvasMaximized();
    const item = panel(id);
    if (item.group.api.location.type === "grid") remember(id, true);
    const bounds = getBounds();
    setFloat(
      item.group.api.location.type === "floating" && item.group.panels.length === 1
        ? item.group
        : item,
      rect ? clampWorkspaceRect(rect, bounds) : resolveFloatingPanelRect(specId, bounds),
    );
    panel(id).api.setActive();
    ensureParking();
  }
  function redock(id: WorkspacePanelId) {
    if (desktop || id === "canvas" || panel(id).group.api.location.type !== "floating") return;
    const saved = returns[id];
    if (saved?.dock) {
      if (!isDetachedPluginPanelId(id)) {
        move(id, ensureParking());
        show(id);
      } else {
        const group = getGroup(saved.group);
        if (group?.api.location.type === "grid") {
          revealGroup(group);
          move(id, group, saved.index);
          panel(id).api.setActive();
        } else {
          restoreDock(id, saved);
        }
      }
      return;
    }
    const specId = specIdFor(id);
    const position = specId === "canvas" ? "right" : PANEL_DEFAULT_POSITION[specId];
    const safeGroupId = isDetachedPluginPanelId(id) ? newPluginGroupId() : `dock-${id}`;
    const group = ensureGroup(safeGroupId, "canvas", position);
    move(id, group);
    group.api.moveTo({
      group: canvas(),
      position: position === "below" ? "bottom" : position,
      skipSetActive: true,
    });
    group.api.setVisible(true);
    if (position === "left" || position === "right") revealGroup(group);
    group.api.setSize(
      position === "below" ? { height: 260 } : { width: defaultDockWidth(getBounds().width) },
    );
    panel(id).api.setActive();
    ensureParking();
  }
  function tab(id: PanelId, target: PanelId) {
    if (desktop || id === "canvas" || target === "canvas") return;
    if (id === "camera-view" && panel(target).group.api.location.type === "floating") return;
    if (id === "camera-view") {
      cameraPresentation = "docked";
      cameraIntent = "shown";
    }
    show(target);
    const group = panel(target).group;
    move(id, group);
    group.api.setVisible(true);
    const minimumWidth = Math.max(
      ...group.panels.map((p) => panelMinimumWidth(p.id as WorkspacePanelId, getBounds().width)),
    );
    const minimumHeight = Math.max(
      ...group.panels.map(
        (p) => WORKBENCH_PANEL_REGISTRY[specIdFor(p.id as WorkspacePanelId)].minHeight,
      ),
    );
    group.api.setConstraints({
      minimumWidth: Math.max(minimumWidth, group.api.location.type === "floating" ? 320 : 0),
      minimumHeight: Math.max(minimumHeight, group.api.location.type === "floating" ? 320 : 0),
    });
    panel(id).api.setActive();
    ensureParking();
  }
  function replay(input: WorkspaceSnapshot) {
    const bounds = getBounds();
    const snapshot = sanitizeWorkspaceSnapshot(input, bounds);
    const tree = treeFromNode(snapshot.layout.grid.root, snapshot.layout.grid.orientation, true);
    if (!tree) throw new Error("Empty workspace tree");
    exitCanvasMaximized();
    setPresentation(snapshot);
    pluginHostState = snapshot.pluginHost;
    api.layout(bounds.width, bounds.height);
    const targetPanelIds = new Set(Object.keys(snapshot.layout.panels));
    for (const existing of [...api.panels]) {
      if (!isDetachedPluginPanelId(existing.id)) continue;
      if (targetPanelIds.has(existing.id)) move(existing.id, ensureParking());
      else api.removePanel(existing);
    }
    for (const id of PANEL_IDS) if (id !== "canvas") move(id, ensureParking());
    for (const targetId of targetPanelIds) {
      if (isDetachedPluginPanelId(targetId) && !api.getPanel(targetId)) {
        api.addPanel({
          id: targetId,
          component: "workbench-panel",
          title: WORKBENCH_PANEL_REGISTRY["plugin-panel"].title,
          renderer: "onlyWhenVisible",
          position: { referenceGroup: ensureParking() },
        });
      }
    }
    removeEmptyGroups(["parking"]);
    for (const step of insertionSteps(tree)) ensureGroup(step.id, step.reference, step.direction);
    const docked = groupsIn(snapshot.layout.grid.root);
    for (const group of docked) {
      if (group.id === "canvas" || group.id === "parking") continue;
      const target = getGroup(group.id);
      if (!target) throw new Error("Replay group is missing");
      group.views.forEach((id, index) => move(id, target, index));
      target.api.setVisible(true);
    }
    for (const floating of snapshot.layout.floatingGroups ?? []) {
      if (!floating.data) throw new Error("Invalid floating group");
      const target = ensureGroup(floating.data.id);
      floating.data.views.forEach((id, index) => move(id as WorkspacePanelId, target, index));
      setFloat(target, floating.position as WorkspaceRect);
    }
    const parking = ensureParking();
    docked
      .find((group) => group.id === "parking")
      ?.views.forEach((id, index) => move(id, parking, index));
    if (!suspension) returns = snapshot.returns;
    for (const group of [
      ...docked,
      ...(snapshot.layout.floatingGroups ?? []).flatMap((f) => (f.data ? [f.data] : [])),
    ]) {
      if (group.activeView && group.id !== "parking")
        api.getPanel(group.activeView)?.api.setActive();
    }
    getGroup(snapshot.layout.activeGroup ?? "canvas")?.api.setActive();
    hiddenSizes = gridSizes(snapshot);
    syncConstraints();
    sizeTree(tree, bounds, hiddenSizes);
    const restoreSizes = rememberGridSizes();
    function hideCollapsed(node: WorkspaceNode, visible = true) {
      visible &&= node.visible !== false;
      if (node.type === "branch") node.data.forEach((child) => hideCollapsed(child, visible));
      else if (!visible) getGroup(node.data.id)?.api.setVisible(false);
    }
    hideCollapsed(snapshot.layout.grid.root);
    restoreSizes();
    getGroup(snapshot.layout.activeGroup ?? "canvas")?.api.setActive();
    if (snapshot.layout.grid.maximizedNode) maximizeCanvas();
    const actual = rawSnapshot();
    const actualTree = treeFromNode(actual.layout.grid.root, actual.layout.grid.orientation, true);
    if (!actualTree || JSON.stringify(shape(actualTree)) !== JSON.stringify(shape(tree)))
      throw new Error("Workspace replay changed the group tree");
    const expectedParking = docked.find((g) => g.id === "parking")?.views ?? [];
    if (
      JSON.stringify(getGroup("parking")?.panels.map((p) => p.id) ?? []) !==
      JSON.stringify(expectedParking)
    )
      throw new Error("Workspace replay changed hidden panels");
    const actualFloats = api.toJSON().floatingGroups ?? [];
    const expectedFloats = snapshot.layout.floatingGroups ?? [];
    if (actualFloats.length !== expectedFloats.length)
      throw new Error("Workspace replay changed floating groups");
    for (const expected of expectedFloats) {
      const actualFloat = actualFloats.find((f) => f.data?.id === expected.data?.id);
      if (
        !actualFloat?.data ||
        JSON.stringify(actualFloat.data.views) !== JSON.stringify(expected.data?.views) ||
        actualFloat.data.activeView !== expected.data?.activeView
      )
        throw new Error("Workspace replay changed floating tabs");
      const p = actualFloat.position,
        expectedPosition = expected.position as WorkspaceRect;
      const measured: WorkspaceRect = {
        width: p.width,
        height: p.height,
        left: "left" in p ? p.left : getBounds().width - p.right - p.width,
        top: "top" in p ? p.top : getBounds().height - p.bottom - p.height,
      };
      if (
        (["left", "top", "width", "height"] as const).some(
          (key) => Math.abs(measured[key] - expectedPosition[key]) > 1,
        )
      )
        throw new Error("Workspace floating replay exceeded one pixel tolerance");
    }
  }
  function setPresentation(
    snapshot: Pick<WorkspaceSnapshot, "cameraPresentation" | "visibilityIntent">,
  ) {
    cameraPresentation = snapshot.cameraPresentation;
    cameraIntent = snapshot.visibilityIntent["camera-view"];
  }
  function insertDock(
    snapshot: WorkspaceSnapshot,
    group: WorkspaceGroup,
    dock: DockReturn,
    projected?: SuspendedPluginPanel,
  ) {
    const tree = treeFromNode(snapshot.layout.grid.root, snapshot.layout.grid.orientation, true)!;
    const members = (node: Tree): WorkspacePanelId[] =>
      "group" in node ? node.group.views : node.children.flatMap(members);
    const available = new Set(members(tree));
    if (projected && !dock.anchors.some((id) => available.has(id))) {
      dock =
        projected.alternatives.find((entry) => entry.anchors.some((id) => available.has(id))) ??
        dock;
    }
    const anchors = dock.anchors.filter((id) => available.has(id));
    if (!anchors.length) anchors.push("canvas");
    const axis: Axis =
      dock.direction === "left" || dock.direction === "right" ? "HORIZONTAL" : "VERTICAL";
    const insert = (node: Tree, box: WorkspaceBounds, parentAxis?: Axis): Tree => {
      if ("children" in node) {
        const childIndex = node.children.findIndex((child) =>
          anchors.every((id) => members(child).includes(id)),
        );
        if (childIndex !== -1) {
          const child = node.children[childIndex];
          const dimension = node.axis === "HORIZONTAL" ? "width" : "height";
          node.children[childIndex] = insert(child, { ...box, [dimension]: child.size }, node.axis);
          return node;
        }
      }
      const dimension = axis === "HORIZONTAL" ? "width" : "height";
      const size = dock[dimension];
      const extent = (projected ? box : getBounds())[dimension];
      const sameSplit = projected && parentAxis === axis;
      const restored: Tree = {
        group,
        size,
        ...(projected?.collapsed ? { visible: false } : {}),
      };
      const target = sameSplit ? node : { ...node, size: Math.max(1, extent - size) };
      return {
        axis,
        size: sameSplit ? node.size + size : node.size,
        children:
          dock.direction === "left" || dock.direction === "above"
            ? [restored, target]
            : [target, restored],
      };
    };
    const root = normalizeTree(insert(tree, snapshot.layout.grid));
    const parking = findNode(snapshot.layout.grid.root, "parking")!;
    const node = nodeFromTree(root);
    if (node.type !== "branch" || !("axis" in root))
      throw new Error("Panel dock requires a branch");
    node.data.push(parking);
    snapshot.layout.grid.root = node;
    snapshot.layout.grid.orientation =
      root.axis as WorkspaceSnapshot["layout"]["grid"]["orientation"];
  }
  function removeParkedPanel(snapshot: WorkspaceSnapshot, panelId: SidePanelId) {
    const parking = findNode(snapshot.layout.grid.root, "parking");
    if (parking?.type !== "leaf") return;
    const index = parking.data.views.indexOf(panelId);
    if (index !== -1) parking.data.views.splice(index, 1);
    if (parking.data.activeView === panelId) parking.data.activeView = parking.data.views[0];
  }
  function restoreDock(panelId: PeripheralId, saved: PanelReturn) {
    const dock = saved.dock!;
    let groupId = saved.group;
    for (let index = 0; getGroup(groupId); index++)
      groupId = `${specIdFor(panelId)}-return-${index}`;
    const snapshot = rawSnapshot();
    if (isDetachedPluginPanelId(panelId)) {
      const floating = snapshot.layout.floatingGroups!;
      const index = floating.findIndex((entry) => entry.data?.views.includes(panelId));
      const group = floating[index].data!;
      group.views.splice(group.views.indexOf(panelId), 1);
      if (!group.views.length) floating.splice(index, 1);
      else if (group.activeView === panelId) group.activeView = group.views[0];
    } else {
      removeParkedPanel(snapshot, panelId);
    }
    insertDock(snapshot, { id: groupId, views: [panelId], activeView: panelId }, dock);
    const parking = findNode(snapshot.layout.grid.root, "parking")!;
    const revealIds = new Set<string>([groupId]);
    for (const side of ["left", "right"] as const) {
      const ids = sideGroups(snapshot, side);
      if (ids.includes(groupId)) ids.forEach((id) => revealIds.add(id));
    }
    const clearHidden = (current: WorkspaceNode): boolean => {
      if (current.type === "leaf") {
        if (!revealIds.has(current.data.id)) return false;
        delete current.visible;
        return true;
      }
      let touched = false;
      for (const child of current.data) {
        if (clearHidden(child)) touched = true;
      }
      if (touched) delete current.visible;
      return touched;
    };
    if (clearHidden(snapshot.layout.grid.root)) {
      const revealedTree = normalizeTree(
        treeFromNode(snapshot.layout.grid.root, snapshot.layout.grid.orientation, true)!,
      );
      const normalizedNode = nodeFromTree(revealedTree);
      if (normalizedNode.type === "branch" && "axis" in revealedTree) {
        normalizedNode.data.push(parking);
        snapshot.layout.grid.root = normalizedNode;
        snapshot.layout.grid.orientation =
          revealedTree.axis as WorkspaceSnapshot["layout"]["grid"]["orientation"];
      }
    }
    delete snapshot.layout.grid.maximizedNode;
    snapshot.layout.activeGroup = groupId;
    replay(snapshot);
    requestedDockSizes.set(groupId, { width: dock.width, height: dock.height });
  }
  function sharedPluginAvailable() {
    if (!pluginPanelAvailable) return false;
    if (!availablePluginKeys) return true;
    for (const key of availablePluginKeys)
      if (desktop || !api.getPanel(detachedPluginPanelId(key))) return true;
    return false;
  }

  function newPluginGroupId() {
    let index = 0;
    let id: string;
    do {
      id = `plugin-d-${index++}`;
    } while (
      getGroup(id) ||
      suspension?.panels.some((panel) => panel.placement.group === id) ||
      Object.values(returns).some((entry) => entry?.group === id)
    );
    return id;
  }

  function syncPluginPanels() {
    if (desktop) {
      if (!sharedPluginAvailable() && panel(PLUGIN_PANEL).group.id === "compact-overlay") {
        move(PLUGIN_PANEL, ensureParking());
        compactPluginOpen = true;
      } else if (sharedPluginAvailable() && compactPluginOpen) {
        compactShow(PLUGIN_PANEL);
      }
      return;
    }
    const available = (id: PluginPanelId) =>
      id === PLUGIN_PANEL
        ? sharedPluginAvailable()
        : !availablePluginKeys || availablePluginKeys.has(parseDetachedPluginPanelId(id)!);
    if (suspension?.panels.some(({ id }) => available(id))) {
      restore(capture());
      return;
    }
    const unavailable = api.panels.filter(
      ({ id, group }) =>
        (id === PLUGIN_PANEL || isDetachedPluginPanelId(id)) &&
        group.id !== "parking" &&
        !available(id),
    );
    if (!unavailable.length) return;
    const before = capture();
    const panels = suspension?.panels ?? [];
    suspension = {
      panels,
      original: gridSizes(before),
      projected: new Map(),
      activeGroup: before.layout.activeGroup,
    };
    stable(
      () => {
        for (const item of unavailable) {
          const id = item.id as PluginPanelId;
          const group = item.group;
          const alternatives: DockReturn[] = [];
          const placement = getPanelReturn(id, true, alternatives)!;
          const active = group.activePanel?.id === id;
          const collapsed = !group.api.isVisible;
          if (id === PLUGIN_PANEL) move(id, ensureParking());
          else api.removePanel(item);
          panels.push({
            id,
            placement,
            alternatives,
            active,
            replacementTab: getGroup(group.id)?.activePanel?.id,
            collapsed,
          });
        }
        removeEmptyGroups(["parking"]);
        ensureParking();
      },
      undefined,
      true,
    );
    const after = rawSnapshot();
    suspension.projected = gridSizes(after);
    suspension.projectedActiveGroup = after.layout.activeGroup;
  }

  function capture(bounds = getBounds()): WorkspaceSnapshot {
    if (desktop) return structuredClone(desktop);
    const snapshot = rawSnapshot(bounds);
    if (!suspension) return snapshot;
    const { panels, original, projected, activeGroup, projectedActiveGroup } = suspension;
    const { layout } = snapshot;
    const current = gridSizes(snapshot);
    let inserted = false;
    for (let i = panels.length - 1; i >= 0; i--) {
      const suspended = panels[i];
      const { id, placement, active, replacementTab } = suspended;
      const docked = findNode(layout.grid.root, placement.group);
      const floating = layout.floatingGroups?.find((entry) => entry.data?.id === placement.group);
      const target =
        docked?.type === "leaf" ? docked.data : (floating?.data as WorkspaceGroup | undefined);
      if (id === PLUGIN_PANEL) removeParkedPanel(snapshot, id);
      else layout.panels[id] = { id, contentComponent: "workbench-panel" };
      if (target) {
        target.views.splice(placement.index, 0, id);
        if (!target.activeView || (active && target.activeView === replacementTab)) {
          target.activeView = id;
        }
      } else {
        const group: WorkspaceGroup = { id: placement.group, views: [id], activeView: id };
        if (placement.position) {
          (layout.floatingGroups ??= []).push({ data: group, position: placement.position });
        } else {
          insertDock(snapshot, group, placement.dock!, suspended);
          inserted = true;
        }
      }
    }
    if (inserted) {
      restoreSuspendedSizes(snapshot, original, projected, current);
      if (layout.grid.maximizedNode)
        layout.grid.maximizedNode.location = findCanvasPath(layout.grid.root)!;
    }
    if (
      activeGroup &&
      layout.activeGroup === projectedActiveGroup &&
      !getGroup(activeGroup) &&
      panels.some((panel) => panel.placement.group === activeGroup && !panel.collapsed)
    ) {
      layout.activeGroup = activeGroup;
    }
    snapshot.returns = returns;
    return sanitizeWorkspaceSnapshot(snapshot, bounds);
  }

  function restore(snapshot: WorkspaceSnapshot) {
    suspension = null;
    replay(snapshot);
    syncPluginPanels();
  }

  function changeCameraPresentation(mode: CameraPresentation) {
    if (desktop) return;
    if (mode === "floating") {
      hide("camera-view");
      cameraPresentation = mode;
      cameraIntent = "shown";
    } else {
      cameraPresentation = mode;
      show("camera-view");
    }
  }
  function sizeTree(tree: Tree, bounds: WorkspaceBounds, previous?: Map<string, WorkspaceBounds>) {
    const sizes = new Map<string, WorkspaceRect>();
    const containsCanvas = (node: Tree): boolean =>
      "group" in node ? node.group.id === "canvas" : node.children.some(containsCanvas);
    const hasPreviousSize = (node: Tree): boolean =>
      "group" in node ? !!previous?.has(node.group.id) : node.children.some(hasPreviousSize);
    const extent = (node: Tree, dimension: "width" | "height"): number => {
      if ("group" in node)
        return (
          previous?.get(node.group.id)?.[dimension] ??
          (previous && dimension === "width"
            ? defaultDockWidth(bounds.width)
            : getGroup(node.group.id)!.api[dimension])
        );
      const alongAxis = (node.axis === "HORIZONTAL") === (dimension === "width");
      const retained = alongAxis ? [] : node.children.filter(hasPreviousSize);
      const values = (retained.length ? retained : node.children).map((child) =>
        extent(child, dimension),
      );
      return alongAxis ? values.reduce((sum, value) => sum + value, 0) : Math.max(...values);
    };
    const limits = (node: Tree, dimension: "Width" | "Height", maximum = false): number => {
      if ("group" in node) {
        const group = getGroup(node.group.id)!;
        return maximum ? group[`maximum${dimension}`] : group[`minimum${dimension}`];
      }
      const values = node.children.map((child) => limits(child, dimension, maximum));
      const alongAxis = (node.axis === "HORIZONTAL") === (dimension === "Width");
      return alongAxis
        ? values.reduce((sum, size) => sum + size, 0)
        : maximum
          ? Math.min(...values)
          : Math.max(...values);
    };
    function measure(node: Tree, box: WorkspaceRect) {
      if ("group" in node) {
        sizes.set(node.group.id, box);
        return;
      }
      const dimension = node.axis === "HORIZONTAL" ? "Width" : "Height";
      const axis = node.axis === "HORIZONTAL" ? "width" : "height";
      const coordinate = node.axis === "HORIZONTAL" ? "left" : "top";
      const minimum = node.children.map((child) => limits(child, dimension));
      const maximum = node.children.map((child) => limits(child, dimension, true));
      let available = Math.max(
        box[axis],
        minimum.reduce((sum, size) => sum + size, 0),
      );
      const canvasIndex = node.children.findIndex(containsCanvas);
      const splitColumn =
        previous &&
        axis === "height" &&
        canvasIndex === -1 &&
        node.children.length === 2 &&
        node.children.some((child) => !hasPreviousSize(child));
      const weights = node.children.map((child) =>
        splitColumn ? 1 : previous ? extent(child, axis) : child.size || 1,
      );
      if (previous && canvasIndex !== -1)
        weights[canvasIndex] = Math.max(
          1,
          available -
            weights.reduce((sum, value, index) => sum + (index === canvasIndex ? 0 : value), 0),
        );
      const fixed = new Map<number, number>();
      if (previous && canvasIndex !== -1) {
        const requested = weights.map((value, index) =>
          Math.min(maximum[index], Math.max(minimum[index], value)),
        );
        const sideSpace = requested.reduce(
          (sum, value, index) => sum + (index === canvasIndex ? 0 : value),
          0,
        );
        if (sideSpace + minimum[canvasIndex] <= available) {
          requested.forEach((value, index) => {
            if (index !== canvasIndex) fixed.set(index, value);
          });
          available -= sideSpace;
        }
      }
      while (fixed.size < node.children.length) {
        const weight = node.children.reduce(
          (sum, _child, index) => sum + (fixed.has(index) ? 0 : weights[index]),
          0,
        );
        const unclamped = available;
        let changed = false;
        node.children.forEach((child, index) => {
          if (fixed.has(index)) return;
          const requested = (unclamped * weights[index]) / weight;
          if (requested < minimum[index] || requested > maximum[index]) {
            const size = Math.min(maximum[index], Math.max(minimum[index], requested));
            fixed.set(index, size);
            available -= size;
            changed = true;
          }
        });
        if (!changed) {
          node.children.forEach((child, index) => {
            if (!fixed.has(index)) fixed.set(index, (available * weights[index]) / weight);
          });
        }
      }
      let offset = box[coordinate];
      node.children.forEach((child, index) => {
        const size = fixed.get(index)!;
        measure(child, { ...box, [coordinate]: offset, [axis]: size });
        offset += size;
      });
    }
    measure(tree, { ...bounds, left: 0, top: 0 });
    const constraints = [...sizes].map(([id, rect]) => {
      const group = getGroup(id)!;
      return {
        group,
        rect,
        previous: {
          minimumWidth: group.minimumWidth,
          maximumWidth: group.maximumWidth,
          minimumHeight: group.minimumHeight,
          maximumHeight: group.maximumHeight,
        },
      };
    });
    try {
      for (const { group, rect } of constraints) {
        group.api.setConstraints({
          minimumWidth: rect.width,
          maximumWidth: rect.width,
          minimumHeight: rect.height,
          maximumHeight: rect.height,
        });
        group.api.setSize({ width: rect.width, height: rect.height });
      }
    } finally {
      for (const { group, previous } of constraints) group.api.setConstraints(previous);
      for (const { group, rect } of constraints)
        group.api.setSize({ width: rect.width, height: rect.height });
    }
    for (const { group, rect } of constraints) {
      if (
        Math.abs(group.api.width - rect.width) > 1 ||
        Math.abs(group.api.height - rect.height) > 1
      )
        throw new Error("Workspace replay exceeded one pixel tolerance");
      const actual = group.api.boundingBox;
      if (
        actual &&
        actual.width > 0 &&
        actual.height > 0 &&
        (Math.abs(actual.left - rect.left) > 1 || Math.abs(actual.top - rect.top) > 1)
      )
        throw new Error("Workspace replay changed group position");
    }
  }

  function getSides(restoringDesktop = false): Record<WorkspaceSide, WorkspaceSideState> {
    if (desktop && !restoringDesktop) return { left: "empty", right: "empty" };
    if (api.hasMaximizedGroup()) return maximizedSides;
    const snapshot = rawSnapshot();
    const visible = new Set(
      groupsIn(
        nodeFromTree(treeFromNode(snapshot.layout.grid.root, snapshot.layout.grid.orientation)!),
      ).map((group) => group.id),
    );
    const state = (side: WorkspaceSide): WorkspaceSideState => {
      const groups = sideGroups(snapshot, side);
      return !groups.length ? "empty" : groups.some((id) => visible.has(id)) ? "open" : "collapsed";
    };
    return { left: state("left"), right: state("right") };
  }

  function getCameraDisplayState(): CameraDisplayState {
    if (desktop) {
      if (cameraPresentation === "floating") {
        return (compactCameraIntent ?? cameraIntent) === "shown" ? "floating" : "hidden";
      }
      return panel("camera-view").group.id === "compact-overlay" ? "docked" : "hidden";
    }
    if (cameraPresentation === "floating") {
      return cameraIntent === "shown" ? "floating" : "hidden";
    }
    const group = panel("camera-view").group;
    if (group.id === "parking") return "hidden";
    return group.api.isVisible ? "docked" : "docked-collapsed";
  }

  return {
    preserveGridSizes,
    reassertReservedGroups() {
      const parking = getGroup("parking");
      if (parking && parking.api.location.type === "grid") parking.api.setVisible(false);
    },
    syncConstraints,
    capture,
    setPluginPanelAvailable(available) {
      pluginPanelAvailable = available;
      syncPluginPanels();
    },
    detachPluginPanel(panelKey, mode) {
      if (desktop || (availablePluginKeys && !availablePluginKeys.has(panelKey))) return;
      const id = detachedPluginPanelId(panelKey);
      const existing = api.getPanel(id);
      if (existing) {
        if (mode === "float" && existing.group.api.location.type !== "floating") {
          stable(() => float(id));
        } else {
          focusDetachedPanel(existing);
        }
        return;
      }
      const count =
        api.panels.filter((p) => isDetachedPluginPanelId(p.id)).length +
        (suspension?.panels.filter((p) => isDetachedPluginPanelId(p.id)).length ?? 0);
      if (count >= MAX_DETACHED_PLUGIN_PANELS) return;
      stable(() => {
        const pluginGroup = api.getPanel(PLUGIN_PANEL)?.group;
        const hasVisiblePluginGroup =
          pluginGroup &&
          pluginGroup.id !== "parking" &&
          pluginGroup.api.location.type === "grid" &&
          pluginGroup.api.isVisible;
        const groupIdStr = newPluginGroupId();
        const refGroupId = hasVisiblePluginGroup ? pluginGroup.id : "canvas";
        const dir: DockPosition = hasVisiblePluginGroup ? "below" : "right";
        const targetGroup = ensureGroup(groupIdStr, refGroupId, dir);
        api.addPanel({
          id,
          component: "workbench-panel",
          title: WORKBENCH_PANEL_REGISTRY["plugin-panel"].title,
          renderer: "onlyWhenVisible",
          position: { referenceGroup: targetGroup },
        });
        targetGroup.api.setVisible(true);
        if (mode === "float") {
          float(id);
        } else {
          panel(id).api.setActive();
        }
        syncConstraints();
        ensureParking();
      });
      syncPluginPanels();
    },
    redockPluginPanel(panelKey) {
      const id = detachedPluginPanelId(panelKey);
      if (!api.getPanel(id)) return;
      stable(() => hide(id), undefined, true);
      syncPluginPanels();
      if (sharedPluginAvailable()) stable(() => show(PLUGIN_PANEL));
    },
    focusPluginPanel(panelKey) {
      const id = detachedPluginPanelId(panelKey);
      const existing = api.getPanel(id);
      if (!existing) return false;
      focusDetachedPanel(existing);
      return true;
    },
    listDetachedPluginPanelKeys() {
      const keys: string[] = [];
      for (const p of api.panels) {
        const parsed = parseDetachedPluginPanelId(p.id);
        if (parsed) keys.push(parsed);
      }
      return keys;
    },
    syncAvailablePluginPanelKeys(availableKeys) {
      availablePluginKeys = new Set(availableKeys);
      syncPluginPanels();
    },
    getPluginHostState: () => pluginHostState,
    setPluginHostState(state) {
      pluginHostState = state ? structuredClone(state) : undefined;
      if (desktop) desktop.pluginHost = pluginHostState;
    },
    restore(snapshot) {
      if (desktop) throw new Error("Desktop restore is disabled in compact mode");
      restore(snapshot);
    },
    recover(snapshot) {
      desktop = null;
      compactPluginOpen = false;
      pendingShows.clear();
      restore(snapshot);
    },
    setReturns(value, sourceSnapshot) {
      desktop = null;
      suspension = null;
      pluginHostState = sourceSnapshot?.pluginHost;
      returns = structuredClone(value);
      hiddenSizes.clear();
      hiddenSizes = gridSizes(sourceSnapshot ?? rawSnapshot());
    },
    setPresentation,
    setCameraPresentation: (mode) => stable(() => changeCameraPresentation(mode)),
    getCameraPresentation: () => cameraPresentation,
    getCameraDisplayState,
    applyThreeDPreset(preset) {
      if (desktop) return;
      stable(() => {
        if (preset === "box-refinement") {
          hide("camera-view");
          show("tri-view");
        } else if (preset === "sensor-fusion") {
          hide("tri-view");
          show("camera-view");
        } else {
          hide("tri-view");
          hide("camera-view");
        }
      });
    },
    show: (id) => stable(() => show(id)),
    hide(id) {
      stable(() => hide(id), undefined, true);
      if (isDetachedPluginPanelId(id)) syncPluginPanels();
    },
    redock: (id) => stable(() => redock(id), id),
    moveCanvas(position) {
      if (desktop) return;
      const next = placeCanvas(capture(), position, getBounds());
      restore(next);
    },
    toggleCanvasMaximized() {
      if (desktop) return;
      if (api.hasMaximizedGroup()) exitCanvasMaximized();
      else maximizeCanvas();
    },
    isCanvasMaximized: () => api.hasMaximizedGroup(),
    getSides,
    resizeSide(side, percent) {
      if (desktop || !Number.isFinite(percent) || api.hasMaximizedGroup()) return;
      const width = (getBounds().width * Math.min(35, Math.max(10, percent))) / 100;
      stable(() => {
        for (const id of sideGroups(rawSnapshot(), side)) {
          const group = getGroup(id);
          if (group?.api.isVisible) requestedDockSizes.set(id, { width, height: group.api.height });
        }
      });
    },
    toggleSide(side) {
      if (desktop) return;
      exitCanvasMaximized();
      const groups = sideGroups(rawSnapshot(), side).map((id) => getGroup(id)!);
      const expand = !groups.some((group) => group.api.isVisible);
      if (suspension) {
        const saved = sideGroups(capture(), side);
        for (const panel of suspension.panels)
          if (saved.includes(panel.placement.group)) panel.collapsed = !expand;
      }
      const restoreSizes = rememberGridSizes();
      for (const group of groups)
        if (group.api.isVisible)
          hiddenSizes.set(group.id, { width: group.api.width, height: group.api.height });
      for (const group of groups) group.api.setVisible(expand);
      canvas().api.setActive();
      restoreSizes();
    },
    tab: (id, target) => stable(() => tab(id, target)),
    float: (id, rect) => stable(() => float(id, rect)),
    applyPreset(preset) {
      if (desktop) return;
      if (preset === "focus") {
        if (api.hasMaximizedGroup()) exitCanvasMaximized();
        else maximizeCanvas();
      } else {
        restore(createWorkspacePreset(preset, getBounds()));
      }
    },
    enterCompact() {
      if (desktop) return;
      desktop = capture({ width: api.width, height: api.height });
      suspension = null;
      compactPluginOpen = false;
      pendingShows.clear();
      compactCameraIntent = undefined;
      exitCanvasMaximized();
      for (const existing of [...api.panels]) {
        if (isDetachedPluginPanelId(existing.id)) {
          api.removePanel(existing);
        }
      }
      for (const id of PANEL_IDS) if (id !== "canvas") move(id, ensureParking());
      removeEmptyGroups(["parking"]);
      ensureParking();
      canvas().api.setActive();
    },
    exitCompact() {
      if (!desktop) return false;
      const saved = desktop;
      const cameraChange = compactCameraIntent;
      replay(saved);
      desktop = null;
      const changed = pendingShows.size > 0 || cameraChange !== undefined;
      if (changed)
        stable(() => {
          for (const id of pendingShows) show(id);
        });
      pendingShows.clear();
      if (cameraChange !== undefined) {
        stable(() => (cameraChange === "shown" ? show("camera-view") : hide("camera-view")));
      }
      compactCameraIntent = undefined;
      compactPluginOpen = false;
      syncPluginPanels();
      return changed;
    },
    resizeCompact() {
      const active = getGroup("compact-overlay")?.activePanel?.id;
      if (desktop && active && active !== "canvas") compactShow(active as SidePanelId);
    },
    isCompact: () => desktop !== null,
    isVisible: (id) =>
      id === "camera-view" && cameraPresentation === "floating"
        ? cameraIntent === "shown"
        : panel(id).group.id !== "parking" && panel(id).group.api.isVisible,
  };
}
