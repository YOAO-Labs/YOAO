import {
  Orientation,
  type DockviewApi,
  type DockviewGroupPanel,
  type IDockviewPanel,
  type SerializedDockview,
} from "dockview-react";
import type { PointCloudCameraOut } from "@/types";
import {
  SPLIT_RATIO_DEFAULT,
  clampSplitRatio,
  isSameMultimodalCanvasView,
  type MultimodalActiveSurface,
  type MultimodalCanvasView,
} from "../../state/useWorkbenchState";
import { cycleCameraRole } from "./multimodalAnnotations";

export const CANVAS_DOCK_3D_PANEL_ID = "3d";
export const CANVAS_DOCK_CAMERA_PREFIX = "camera:";
export const CANVAS_DOCK_COMPONENT_3D = "canvas-3d";
export const CANVAS_DOCK_COMPONENT_CAMERA = "canvas-camera";
export const CANVAS_DOCK_STORAGE_KEY = "yoao.multimodal.canvasDockLayout.v1";
export const CANVAS_DOCK_3D_TITLE = "3D 点云";

export type CanvasDockPanelDescriptor = { kind: "3d" } | { kind: "camera"; role: string };

export interface CanvasDockGroupSnapshot {
  readonly id: string;
  readonly activePanelId: string | null;
  readonly panelIds: readonly string[];
  readonly isActive: boolean;
  readonly isVisible: boolean;
  readonly isMaximized: boolean;
  readonly width: number;
}

export interface CanvasDockSnapshot {
  readonly groups: readonly CanvasDockGroupSnapshot[];
  readonly activeGroupId: string | null;
  readonly activePanelId: string | null;
  readonly hasMaximizedGroup: boolean;
  readonly totalWidth: number;
}

export interface MultimodalCanvasDockState {
  readonly canvasView: MultimodalCanvasView;
  readonly isThreeDVisible: boolean;
  readonly activeSurface: MultimodalActiveSurface;
  readonly activeCameraRole: string | null;
  readonly visibleCameraRoles: ReadonlySet<string>;
  readonly groupCount: number;
}

export const DEFAULT_MULTIMODAL_DOCK_STATE: MultimodalCanvasDockState = {
  canvasView: { mode: "3d" },
  isThreeDVisible: true,
  activeSurface: "3d",
  activeCameraRole: null,
  visibleCameraRoles: new Set<string>(),
  groupCount: 1,
};

export function cameraPanelId(role: string): string {
  return `${CANVAS_DOCK_CAMERA_PREFIX}${role}`;
}

export function parseCanvasDockPanelId(
  id: string | null | undefined,
): CanvasDockPanelDescriptor | null {
  if (!id) return null;
  if (id === CANVAS_DOCK_3D_PANEL_ID) return { kind: "3d" };
  if (id.startsWith(CANVAS_DOCK_CAMERA_PREFIX) && id.length > CANVAS_DOCK_CAMERA_PREFIX.length) {
    return { kind: "camera", role: id.slice(CANVAS_DOCK_CAMERA_PREFIX.length) };
  }
  return null;
}

export function isCameraPanelId(id: string | null | undefined): boolean {
  return parseCanvasDockPanelId(id)?.kind === "camera";
}

export function snapshotCanvasDockApi(api: DockviewApi): CanvasDockSnapshot {
  const groups: CanvasDockGroupSnapshot[] = api.groups.map((group) => ({
    id: group.id,
    activePanelId: group.activePanel?.id ?? null,
    panelIds: group.panels.map((panel) => panel.id),
    isActive: group.api.isActive,
    isVisible: group.api.isVisible,
    isMaximized: group.api.isMaximized(),
    width: group.api.width,
  }));
  return {
    groups,
    activeGroupId: api.activeGroup?.id ?? null,
    activePanelId: api.activePanel?.id ?? null,
    hasMaximizedGroup: api.hasMaximizedGroup(),
    totalWidth: api.width,
  };
}

export function deriveCanvasDockState(snapshot: CanvasDockSnapshot): MultimodalCanvasDockState {
  const visibleGroups = snapshot.hasMaximizedGroup
    ? snapshot.groups.filter((group) => group.isMaximized)
    : snapshot.groups.filter((group) => group.isVisible);
  const effectiveVisible = visibleGroups.length > 0 ? visibleGroups : snapshot.groups.slice(0, 1);

  const visibleCameraList: string[] = [];
  let isThreeDVisible = false;
  let threeDGroupWidth = 0;

  for (const group of effectiveVisible) {
    const parsed = parseCanvasDockPanelId(group.activePanelId);
    if (!parsed) continue;
    if (parsed.kind === "3d") {
      isThreeDVisible = true;
      threeDGroupWidth = group.width;
    } else {
      visibleCameraList.push(parsed.role);
    }
  }

  const visibleCameraRoles = new Set<string>(visibleCameraList);
  const activeGroup =
    effectiveVisible.find((group) => group.id === snapshot.activeGroupId) ??
    effectiveVisible.find((group) => group.isActive) ??
    effectiveVisible[0];
  const resolvedActivePanelId = snapshot.activePanelId ?? activeGroup?.activePanelId ?? null;
  const parsedActive = parseCanvasDockPanelId(resolvedActivePanelId);

  const activeSurface: MultimodalActiveSurface =
    parsedActive?.kind === "camera" ? "camera-2d" : "3d";
  const focusedCameraRole = parsedActive?.kind === "camera" ? parsedActive.role : null;
  const activeCameraRole = focusedCameraRole ?? visibleCameraList[0] ?? null;

  let canvasView: MultimodalCanvasView;
  if (effectiveVisible.length > 1 && activeCameraRole !== null) {
    const ratio =
      isThreeDVisible && snapshot.totalWidth > 0 && threeDGroupWidth > 0
        ? clampSplitRatio(threeDGroupWidth / snapshot.totalWidth)
        : SPLIT_RATIO_DEFAULT;
    canvasView = {
      mode: "split",
      role: activeCameraRole,
      activeSurface,
      splitRatio: ratio,
    };
  } else if (activeSurface === "camera-2d" && activeCameraRole !== null) {
    canvasView = { mode: "camera-2d", role: activeCameraRole };
  } else {
    canvasView = { mode: "3d" };
  }

  return {
    canvasView,
    isThreeDVisible,
    activeSurface,
    activeCameraRole,
    visibleCameraRoles,
    groupCount: snapshot.groups.length,
  };
}

export function isSameCanvasDockState(
  a: MultimodalCanvasDockState,
  b: MultimodalCanvasDockState,
): boolean {
  if (
    a.isThreeDVisible !== b.isThreeDVisible ||
    a.activeSurface !== b.activeSurface ||
    a.activeCameraRole !== b.activeCameraRole ||
    a.groupCount !== b.groupCount ||
    a.visibleCameraRoles.size !== b.visibleCameraRoles.size ||
    !isSameMultimodalCanvasView(a.canvasView, b.canvasView)
  ) {
    return false;
  }
  for (const role of a.visibleCameraRoles) {
    if (!b.visibleCameraRoles.has(role)) return false;
  }
  return true;
}

interface StoredCanvasDockEnvelope {
  readonly contextKey: string;
  readonly layout: SerializedDockview;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface LeafGroupData {
  id: string;
  views: string[];
  activeView?: string;
}

type SanitizedGridNode =
  | { type: "leaf"; data: LeafGroupData; size?: number; visible?: boolean }
  | { type: "branch"; data: SanitizedGridNode[]; size?: number; visible?: boolean };

function sanitizeLeafNode(
  raw: Record<string, unknown>,
  allowedPanelIds: ReadonlySet<string>,
  seenPanelIds: Set<string>,
): Extract<SanitizedGridNode, { type: "leaf" }> | null {
  const data = raw.data;
  if (!isRecord(data) || typeof data.id !== "string" || !data.id || !Array.isArray(data.views)) {
    return null;
  }
  const views: string[] = [];
  for (const viewId of data.views) {
    if (typeof viewId === "string" && allowedPanelIds.has(viewId) && !seenPanelIds.has(viewId)) {
      seenPanelIds.add(viewId);
      views.push(viewId);
    }
  }
  if (views.length === 0) return null;
  const activeView =
    typeof data.activeView === "string" && views.includes(data.activeView)
      ? data.activeView
      : views[0];
  return {
    type: "leaf",
    data: { id: data.id, views, activeView },
    size: typeof raw.size === "number" && Number.isFinite(raw.size) ? raw.size : undefined,
    visible: typeof raw.visible === "boolean" ? raw.visible : undefined,
  };
}

function sanitizeBranchChildren(
  rawChildren: readonly unknown[],
  allowedPanelIds: ReadonlySet<string>,
  seenPanelIds: Set<string>,
): SanitizedGridNode[] {
  const result: SanitizedGridNode[] = [];
  for (const entry of rawChildren) {
    if (!isRecord(entry)) continue;
    if (entry.type === "leaf") {
      const leaf = sanitizeLeafNode(entry, allowedPanelIds, seenPanelIds);
      if (leaf) result.push(leaf);
    } else if (entry.type === "branch" && Array.isArray(entry.data)) {
      const nested = sanitizeBranchChildren(entry.data, allowedPanelIds, seenPanelIds);
      if (nested.length === 0) continue;
      if (nested.length === 1) {
        const only = nested[0];
        if (only.type === "branch") {
          result.push(...only.data);
        } else {
          result.push({
            ...only,
            size:
              typeof entry.size === "number" && Number.isFinite(entry.size)
                ? entry.size
                : only.size,
          });
        }
      } else {
        result.push({
          type: "branch",
          data: nested,
          size:
            typeof entry.size === "number" && Number.isFinite(entry.size) ? entry.size : undefined,
          visible: typeof entry.visible === "boolean" ? entry.visible : undefined,
        });
      }
    }
  }
  return result;
}

function collectLeafGroups(node: SanitizedGridNode, out: LeafGroupData[] = []): LeafGroupData[] {
  if (node.type === "leaf") {
    out.push(node.data);
    return out;
  }
  for (const child of node.data) {
    collectLeafGroups(child, out);
  }
  return out;
}

export function sanitizeSerializedCanvasDockLayout(
  raw: unknown,
  orderedCameras: readonly PointCloudCameraOut[],
  canSplit: boolean,
): SerializedDockview | null {
  if (!isRecord(raw) || !isRecord(raw.grid) || !isRecord(raw.panels)) {
    return null;
  }
  const grid = raw.grid;
  if (
    !isRecord(grid.root) ||
    grid.root.type !== "branch" ||
    !Array.isArray(grid.root.data) ||
    typeof grid.width !== "number" ||
    !Number.isFinite(grid.width) ||
    typeof grid.height !== "number" ||
    !Number.isFinite(grid.height) ||
    (grid.orientation !== Orientation.HORIZONTAL && grid.orientation !== Orientation.VERTICAL)
  ) {
    return null;
  }

  const cameraByRole = new Map(orderedCameras.map((cam) => [cam.role, cam]));
  const allowedPanelIds = new Set<string>([CANVAS_DOCK_3D_PANEL_ID]);
  for (const role of cameraByRole.keys()) {
    allowedPanelIds.add(cameraPanelId(role));
  }

  const seenPanelIds = new Set<string>();
  let orientation: Orientation =
    grid.orientation === Orientation.HORIZONTAL ? Orientation.HORIZONTAL : Orientation.VERTICAL;
  let rootChildren = sanitizeBranchChildren(grid.root.data, allowedPanelIds, seenPanelIds);
  if (rootChildren.length === 1 && rootChildren[0].type === "branch") {
    rootChildren = rootChildren[0].data;
    orientation =
      orientation === Orientation.HORIZONTAL ? Orientation.VERTICAL : Orientation.HORIZONTAL;
  }

  if (rootChildren.length === 0 || !seenPanelIds.has(CANVAS_DOCK_3D_PANEL_ID)) {
    return null;
  }

  let root: SanitizedGridNode = {
    type: "branch",
    data: rootChildren,
    size:
      typeof grid.root.size === "number" && Number.isFinite(grid.root.size)
        ? grid.root.size
        : undefined,
  };

  let leaves = collectLeafGroups(root);
  let activeGroup =
    typeof raw.activeGroup === "string" && leaves.some((leaf) => leaf.id === raw.activeGroup)
      ? raw.activeGroup
      : leaves[0].id;

  if (!canSplit && leaves.length > 1) {
    const activeLeaf = leaves.find((leaf) => leaf.id === activeGroup) ?? leaves[0];
    const activePanelId = activeLeaf.activeView ?? CANVAS_DOCK_3D_PANEL_ID;
    const mergedViews: string[] = [CANVAS_DOCK_3D_PANEL_ID];
    for (const camera of orderedCameras) {
      const id = cameraPanelId(camera.role);
      if (seenPanelIds.has(id)) mergedViews.push(id);
    }
    const primaryId = leaves[0].id;
    root = {
      type: "branch",
      data: [
        {
          type: "leaf",
          data: {
            id: primaryId,
            views: mergedViews,
            activeView: mergedViews.includes(activePanelId)
              ? activePanelId
              : CANVAS_DOCK_3D_PANEL_ID,
          },
          size: grid.width > 0 ? grid.width : undefined,
        },
      ],
      size: grid.height > 0 ? grid.height : undefined,
    };
    leaves = collectLeafGroups(root);
    activeGroup = primaryId;
  }

  const panels: SerializedDockview["panels"] = {};
  for (const panelId of seenPanelIds) {
    const parsed = parseCanvasDockPanelId(panelId);
    if (!parsed) continue;
    if (parsed.kind === "3d") {
      panels[panelId] = {
        id: CANVAS_DOCK_3D_PANEL_ID,
        contentComponent: CANVAS_DOCK_COMPONENT_3D,
        title: CANVAS_DOCK_3D_TITLE,
      };
    } else {
      const camera = cameraByRole.get(parsed.role);
      if (!camera) continue;
      panels[panelId] = {
        id: panelId,
        contentComponent: CANVAS_DOCK_COMPONENT_CAMERA,
        title: camera.name || camera.role,
        params: { role: camera.role },
      };
    }
  }

  return {
    grid: {
      root: root as SerializedDockview["grid"]["root"],
      width: grid.width,
      height: grid.height,
      orientation,
    },
    panels,
    activeGroup,
  };
}

export function readCanvasDockLayout(
  contextKey: string,
  orderedCameras: readonly PointCloudCameraOut[],
  canSplit: boolean,
  storage?: Pick<Storage, "getItem">,
): SerializedDockview | null {
  const store = storage ?? (typeof window !== "undefined" ? window.sessionStorage : undefined);
  if (!store) return null;
  try {
    const rawText = store.getItem(CANVAS_DOCK_STORAGE_KEY);
    if (!rawText) return null;
    const parsed: unknown = JSON.parse(rawText);
    if (!isRecord(parsed) || parsed.contextKey !== contextKey) {
      return null;
    }
    return sanitizeSerializedCanvasDockLayout(parsed.layout, orderedCameras, canSplit);
  } catch {
    return null;
  }
}

export function writeCanvasDockLayout(
  contextKey: string,
  layout: SerializedDockview,
  storage?: Pick<Storage, "setItem">,
): void {
  const store = storage ?? (typeof window !== "undefined" ? window.sessionStorage : undefined);
  if (!store) return;
  try {
    const payload: StoredCanvasDockEnvelope = { contextKey, layout };
    store.setItem(CANVAS_DOCK_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    return;
  }
}

export function ensureThreeDPanel(api: DockviewApi): IDockviewPanel {
  const existing = api.getPanel(CANVAS_DOCK_3D_PANEL_ID);
  if (existing) {
    if (existing.api.renderer !== "always") {
      existing.api.setRenderer("always");
    }
    return existing;
  }
  return api.addPanel({
    id: CANVAS_DOCK_3D_PANEL_ID,
    component: CANVAS_DOCK_COMPONENT_3D,
    title: CANVAS_DOCK_3D_TITLE,
    renderer: "always",
  });
}

export function buildDefaultCanvasDockLayout(
  api: DockviewApi,
  orderedCameras: readonly PointCloudCameraOut[],
): void {
  if (api.hasMaximizedGroup()) {
    api.exitMaximizedGroup();
  }
  const threeD = ensureThreeDPanel(api);
  const targetGroup = threeD.group;
  for (const panel of [...api.panels]) {
    if (panel.id !== CANVAS_DOCK_3D_PANEL_ID) {
      api.removePanel(panel);
    }
  }
  for (const camera of orderedCameras) {
    api.addPanel({
      id: cameraPanelId(camera.role),
      component: CANVAS_DOCK_COMPONENT_CAMERA,
      title: camera.name || camera.role,
      renderer: "onlyWhenVisible",
      inactive: true,
      params: { role: camera.role },
      position: { referenceGroup: targetGroup, direction: "within" },
    });
  }
  threeD.api.setActive();
}

export function activateThreeDInDock(api: DockviewApi): void {
  const threeD = ensureThreeDPanel(api);
  if (api.hasMaximizedGroup() && !threeD.group.api.isMaximized()) {
    api.exitMaximizedGroup();
  }
  threeD.api.setActive();
}

export function collapseToSingleGroupInDock(
  api: DockviewApi,
  orderedCameras: readonly PointCloudCameraOut[],
): void {
  if (api.hasMaximizedGroup()) {
    api.exitMaximizedGroup();
  }
  if (api.groups.length <= 1) return;
  const activeId = api.activePanel?.id ?? CANVAS_DOCK_3D_PANEL_ID;
  const threeD = ensureThreeDPanel(api);
  const targetGroup = threeD.group;

  const orderIndex = new Map<string, number>();
  orderedCameras.forEach((cam, idx) => orderIndex.set(cameraPanelId(cam.role), idx));

  const cameraPanels = api.panels
    .filter((panel) => panel.id !== CANVAS_DOCK_3D_PANEL_ID)
    .sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999));

  for (const panel of cameraPanels) {
    if (panel.group.id !== targetGroup.id) {
      panel.api.moveTo({
        group: targetGroup,
        position: "center",
        skipSetActive: true,
      });
    }
  }
  const nextActive = api.getPanel(activeId) ?? threeD;
  nextActive.api.setActive();
}

export function toggleSplitInDock(
  api: DockviewApi,
  orderedCameras: readonly PointCloudCameraOut[],
  fallbackRole: string | null,
  canSplit: boolean,
): boolean {
  if (api.groups.length > 1) {
    collapseToSingleGroupInDock(api, orderedCameras);
    return true;
  }
  if (!canSplit) return false;

  const activeParsed = parseCanvasDockPanelId(api.activePanel?.id);
  const targetRole =
    activeParsed?.kind === "camera"
      ? activeParsed.role
      : fallbackRole && orderedCameras.some((cam) => cam.role === fallbackRole)
        ? fallbackRole
        : (orderedCameras[0]?.role ?? null);
  if (!targetRole) return false;

  const targetCamera = orderedCameras.find((cam) => cam.role === targetRole);
  if (!targetCamera) return false;

  const wasThreeDActive = api.activePanel?.id === CANVAS_DOCK_3D_PANEL_ID;
  const threeD = ensureThreeDPanel(api);
  const threeDGroup = threeD.group;

  const orderIndex = new Map<string, number>();
  orderedCameras.forEach((cam, idx) => orderIndex.set(cameraPanelId(cam.role), idx));

  const openCameraPanels = api.panels
    .filter((panel) => panel.id !== CANVAS_DOCK_3D_PANEL_ID)
    .sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999));

  const targetId = cameraPanelId(targetCamera.role);
  let targetPanel = api.getPanel(targetId);

  if (targetPanel) {
    targetPanel.api.moveTo({ group: threeDGroup, position: "right" });
  } else {
    targetPanel = api.addPanel({
      id: targetId,
      component: CANVAS_DOCK_COMPONENT_CAMERA,
      title: targetCamera.name || targetCamera.role,
      renderer: "onlyWhenVisible",
      params: { role: targetCamera.role },
      position: { referenceGroup: threeDGroup, direction: "right" },
    });
  }

  const cameraGroup = targetPanel.group;
  let insertionIndex = 0;
  for (const panel of openCameraPanels) {
    if (panel.id === targetPanel.id) {
      insertionIndex += 1;
      continue;
    }
    panel.api.moveTo({
      group: cameraGroup,
      position: "center",
      index: insertionIndex,
      skipSetActive: true,
    });
    insertionIndex += 1;
  }

  targetPanel.api.setActive();
  if (wasThreeDActive) {
    threeD.api.setActive();
  }
  return true;
}

export function openCameraInDock(
  api: DockviewApi,
  camera: PointCloudCameraOut,
  orderedCameras: readonly PointCloudCameraOut[],
  options?: {
    split?: "right" | "below" | false;
    targetGroup?: DockviewGroupPanel;
    canSplit?: boolean;
  },
): void {
  const id = cameraPanelId(camera.role);
  const splitDir = options?.split && options.canSplit !== false ? options.split : false;
  const existing = api.getPanel(id);

  if (splitDir) {
    if (api.hasMaximizedGroup()) {
      api.exitMaximizedGroup();
    }
    const movePos = splitDir === "right" ? "right" : "bottom";
    if (options?.targetGroup) {
      const refGroup = options.targetGroup;
      if (existing) {
        if (existing.group.id === refGroup.id && refGroup.panels.length === 1) {
          existing.api.setActive();
          return;
        }
        existing.api.moveTo({ group: refGroup, position: movePos });
        existing.api.setActive();
        return;
      }
      api.addPanel({
        id,
        component: CANVAS_DOCK_COMPONENT_CAMERA,
        title: camera.name || camera.role,
        renderer: "onlyWhenVisible",
        params: { role: camera.role },
        position: { referenceGroup: refGroup, direction: splitDir },
      });
      api.getPanel(id)?.api.setActive();
      return;
    }

    const threeD = ensureThreeDPanel(api);
    if (api.groups.length === 1) {
      const orderIndex = new Map<string, number>();
      orderedCameras.forEach((cam, idx) => orderIndex.set(cameraPanelId(cam.role), idx));
      const openCameraPanels = api.panels
        .filter((panel) => panel.id !== CANVAS_DOCK_3D_PANEL_ID)
        .sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999));

      let targetPanel = existing;
      if (targetPanel) {
        targetPanel.api.moveTo({ group: threeD.group, position: movePos });
      } else {
        targetPanel = api.addPanel({
          id,
          component: CANVAS_DOCK_COMPONENT_CAMERA,
          title: camera.name || camera.role,
          renderer: "onlyWhenVisible",
          params: { role: camera.role },
          position: { referenceGroup: threeD.group, direction: splitDir },
        });
      }
      const cameraGroup = targetPanel.group;
      let insertionIndex = 0;
      for (const panel of openCameraPanels) {
        if (panel.id === targetPanel.id) {
          insertionIndex += 1;
          continue;
        }
        panel.api.moveTo({
          group: cameraGroup,
          position: "center",
          index: insertionIndex,
          skipSetActive: true,
        });
        insertionIndex += 1;
      }
      targetPanel.api.setActive();
      return;
    }

    const nonThreeDGroup = api.groups.find((group) => group.id !== threeD.group.id);
    if (existing) {
      if (existing.group.id !== threeD.group.id) {
        existing.api.setActive();
        return;
      }
      if (nonThreeDGroup) {
        existing.api.moveTo({ group: nonThreeDGroup, position: "center" });
      } else {
        existing.api.moveTo({ group: threeD.group, position: movePos });
      }
      existing.api.setActive();
      return;
    }
    if (nonThreeDGroup) {
      api.addPanel({
        id,
        component: CANVAS_DOCK_COMPONENT_CAMERA,
        title: camera.name || camera.role,
        renderer: "onlyWhenVisible",
        params: { role: camera.role },
        position: { referenceGroup: nonThreeDGroup, direction: "within" },
      });
    } else {
      api.addPanel({
        id,
        component: CANVAS_DOCK_COMPONENT_CAMERA,
        title: camera.name || camera.role,
        renderer: "onlyWhenVisible",
        params: { role: camera.role },
        position: { referenceGroup: threeD.group, direction: splitDir },
      });
    }
    api.getPanel(id)?.api.setActive();
    return;
  }

  if (existing) {
    if (api.hasMaximizedGroup() && !existing.group.api.isMaximized()) {
      api.exitMaximizedGroup();
    }
    existing.api.setActive();
    return;
  }

  const threeD = ensureThreeDPanel(api);
  const destinationGroup =
    options?.targetGroup ??
    (api.groups.length > 1
      ? (api.groups.find((group) => group.id !== threeD.group.id) ??
        api.activeGroup ??
        threeD.group)
      : (api.activeGroup ?? threeD.group));

  if (api.hasMaximizedGroup() && !destinationGroup.api.isMaximized()) {
    api.exitMaximizedGroup();
  }

  api.addPanel({
    id,
    component: CANVAS_DOCK_COMPONENT_CAMERA,
    title: camera.name || camera.role,
    renderer: "onlyWhenVisible",
    params: { role: camera.role },
    position: { referenceGroup: destinationGroup, direction: "within" },
  });
  api.getPanel(id)?.api.setActive();
}

export function splitGroupInDock(
  api: DockviewApi,
  group: DockviewGroupPanel,
  direction: "right" | "below",
  orderedCameras: readonly PointCloudCameraOut[],
  canSplit: boolean,
): boolean {
  if (!canSplit) return false;
  if (api.hasMaximizedGroup()) {
    api.exitMaximizedGroup();
  }
  const movePos = direction === "right" ? "right" : "bottom";
  if (group.panels.length > 1) {
    const activePanel = group.activePanel ?? group.panels[group.panels.length - 1];
    activePanel.api.moveTo({ group, position: movePos });
    activePanel.api.setActive();
    return true;
  }
  const closedCamera = orderedCameras.find((cam) => !api.getPanel(cameraPanelId(cam.role)));
  if (!closedCamera) return false;
  api.addPanel({
    id: cameraPanelId(closedCamera.role),
    component: CANVAS_DOCK_COMPONENT_CAMERA,
    title: closedCamera.name || closedCamera.role,
    renderer: "onlyWhenVisible",
    params: { role: closedCamera.role },
    position: { referenceGroup: group, direction },
  });
  api.getPanel(cameraPanelId(closedCamera.role))?.api.setActive();
  return true;
}

export function cycleActiveGroupInDock(api: DockviewApi): boolean {
  if (api.hasMaximizedGroup()) return false;
  const visibleGroups = api.groups.filter((group) => group.api.isVisible && group.activePanel);
  if (visibleGroups.length <= 1) return false;
  const activeIndex = visibleGroups.findIndex((group) => group.id === api.activeGroup?.id);
  const nextGroup = visibleGroups[(activeIndex + 1 + visibleGroups.length) % visibleGroups.length];
  nextGroup.activePanel?.api.setActive();
  return true;
}

export function cycleCameraInDock(
  api: DockviewApi,
  orderedCameras: readonly PointCloudCameraOut[],
  dir: 1 | -1,
): string | null {
  if (orderedCameras.length === 0) return null;
  const state = deriveCanvasDockState(snapshotCanvasDockApi(api));
  const nextRole = cycleCameraRole(orderedCameras, state.activeCameraRole, dir);
  if (!nextRole) return null;
  const nextCamera = orderedCameras.find((cam) => cam.role === nextRole);
  if (!nextCamera) return null;
  openCameraInDock(api, nextCamera, orderedCameras, { split: false });
  return nextRole;
}

export interface CameraReconcileResult {
  readonly removedRoles: readonly string[];
  readonly fallbackMissingRole: string | null;
}

export function reconcileCamerasInDock(
  api: DockviewApi,
  orderedCameras: readonly PointCloudCameraOut[],
  userClosedRoles: ReadonlySet<string>,
): CameraReconcileResult {
  const availableByRole = new Map(orderedCameras.map((cam) => [cam.role, cam]));
  const previousActiveParsed = parseCanvasDockPanelId(api.activePanel?.id);
  const removedRoles: string[] = [];

  for (const panel of [...api.panels]) {
    const parsed = parseCanvasDockPanelId(panel.id);
    if (!parsed || parsed.kind !== "camera") continue;
    const matched = availableByRole.get(parsed.role);
    if (!matched) {
      removedRoles.push(parsed.role);
      api.removePanel(panel);
    } else {
      const nextTitle = matched.name || matched.role;
      if (panel.title !== nextTitle) {
        panel.api.setTitle(nextTitle);
      }
    }
  }

  const threeD = ensureThreeDPanel(api);
  const targetGroup =
    api.groups.length > 1
      ? (api.groups.find((group) => group.id !== threeD.group.id) ?? threeD.group)
      : threeD.group;

  for (const camera of orderedCameras) {
    const id = cameraPanelId(camera.role);
    if (!api.getPanel(id) && !userClosedRoles.has(camera.role)) {
      api.addPanel({
        id,
        component: CANVAS_DOCK_COMPONENT_CAMERA,
        title: camera.name || camera.role,
        renderer: "onlyWhenVisible",
        inactive: true,
        params: { role: camera.role },
        position: { referenceGroup: targetGroup, direction: "within" },
      });
    }
  }

  let fallbackMissingRole: string | null = null;
  if (previousActiveParsed?.kind === "camera" && !availableByRole.has(previousActiveParsed.role)) {
    fallbackMissingRole = previousActiveParsed.role;
    activateThreeDInDock(api);
  }

  return { removedRoles, fallbackMissingRole };
}
