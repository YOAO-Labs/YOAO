import { createContext, useContext } from "react";
import type { ClientRectSnapshot } from "../stages/three-d/PointCloudTriViewPass";
import type { CameraDisplayState } from "./workbenchLayoutExecutor";
import type { WorkbenchWorkspaceCommands } from "./workbenchPanelRegistry";

export type ThreeDPanelId = "tri-view" | "camera-view";
export interface ThreeDLayoutActions {
  resetCameras(): void;
}

export const Workbench3DLayoutContext = createContext<{
  renderSurface: HTMLDivElement | null;
  targets: Record<ThreeDPanelId, HTMLDivElement | null>;
  setTarget(id: ThreeDPanelId, element: HTMLDivElement | null): void;
  panelVisible: Record<ThreeDPanelId, boolean>;
  setPanelVisible(id: ThreeDPanelId, visible: boolean): void;
  layoutKey: number;
  getVisibleRegions(element: HTMLElement): readonly ClientRectSnapshot[];
  cameraPresentation: "floating" | "docked";
  cameraDisplayState: CameraDisplayState;
  cameraVisible: boolean;
  disabled: boolean;
  commands: WorkbenchWorkspaceCommands;
  registerActions(actions: ThreeDLayoutActions | null): void;
} | null>(null);

export const SHARED_3D_OVERLAY_ATTR = "data-workbench-shared-3d";

const shared3dOverlayHostCounts = new WeakMap<HTMLElement, number>();

export function acquireShared3dOverlayHost(target: HTMLElement): () => void {
  let released = false;
  shared3dOverlayHostCounts.set(target, (shared3dOverlayHostCounts.get(target) ?? 0) + 1);
  target.setAttribute(SHARED_3D_OVERLAY_ATTR, "true");
  return () => {
    if (released) return;
    released = true;
    const next = Math.max(0, (shared3dOverlayHostCounts.get(target) ?? 1) - 1);
    if (next === 0) {
      shared3dOverlayHostCounts.delete(target);
      target.removeAttribute(SHARED_3D_OVERLAY_ATTR);
    } else {
      shared3dOverlayHostCounts.set(target, next);
    }
  };
}

export const useWorkbench3DLayout = () => useContext(Workbench3DLayoutContext);
