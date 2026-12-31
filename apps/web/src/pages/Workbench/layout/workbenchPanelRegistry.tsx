import { createContext, type ReactNode } from "react";
import {
  isDetachedPluginPanelId,
  type CameraPresentation,
  type PanelId,
  type WorkspaceContext,
  type WorkspacePanelId,
  type WorkspacePluginHostState,
} from "./workbenchLayoutSnapshot";
import type {
  CameraDisplayState,
  WorkspaceSide,
  WorkspaceSideState,
} from "./workbenchLayoutExecutor";
import type { ThreeDWorkspacePresetId } from "./workbenchLayoutPresets";

export type WorkbenchPanelSlots = Record<PanelId, ReactNode>;
export const WorkbenchPanelVisibleContext = createContext(true);
export interface WorkbenchWorkspaceCommands {
  show(id: PanelId): void;
  hide(id: WorkspacePanelId): void;
  toggle(id: PanelId): void;
  toggleSide(side: WorkspaceSide): void;
  setCameraPresentation(mode: CameraPresentation): void;
  applyThreeDPreset(preset: ThreeDWorkspacePresetId): void;
  detachPluginPanel?(panelKey: string, mode: "split" | "float"): void;
  redockPluginPanel?(panelKey: string): void;
  focusPluginPanel?(panelKey: string): boolean;
  setPluginHostState(state: WorkspacePluginHostState): void;
}
export interface WorkbenchWorkspaceState {
  sides: Record<WorkspaceSide, WorkspaceSideState>;
  taskQueueVisible: boolean;
  inspectorVisible: boolean;
  aiTaskVisible: boolean;
  videoTrackerVisible: boolean;
  videoTrackerContentVisible: boolean;
  pluginPanelVisible: boolean;
  pluginLayout?: {
    userId?: string;
    context: WorkspaceContext;
    compact: boolean;
    detachedPanelKeys: string[];
    pluginHost?: WorkspacePluginHostState;
  };
  triViewVisible: boolean;
  cameraViewVisible: boolean;
  cameraPresentation: CameraPresentation;
  cameraDisplayState: CameraDisplayState;
  canvasMaximized: boolean;
  taskQueueWidth: number;
  inspectorWidth: number;
  rightDockInset?: number;
  disabled: boolean;
}

const PANEL_SCOPE = { modes: ["annotate", "review"], stages: ["image", "video", "3d"] } as const;
const SIDE_CAPABILITIES = { dock: true, tab: true, float: true, hide: true } as const;

export const WORKBENCH_PANEL_REGISTRY = {
  canvas: {
    ...PANEL_SCOPE,
    capabilities: { dock: true, tab: false, float: false, hide: false },
    id: "canvas",
    title: "画布",
    renderer: "always",
    defaultPosition: "center",
    minWidth: 480,
    minHeight: 320,
    width: 800,
    height: 600,
    closable: false,
  },
  "task-queue": {
    ...PANEL_SCOPE,
    capabilities: SIDE_CAPABILITIES,
    id: "task-queue",
    title: "任务队列",
    renderer: "onlyWhenVisible",
    defaultPosition: "left",
    minWidth: 180,
    minHeight: 120,
    width: 220,
    height: 360,
    closable: false,
  },
  "class-palette": {
    ...PANEL_SCOPE,
    capabilities: SIDE_CAPABILITIES,
    id: "class-palette",
    title: "类别面板",
    renderer: "onlyWhenVisible",
    defaultPosition: "left",
    minWidth: 180,
    minHeight: 120,
    width: 220,
    height: 240,
    closable: false,
  },
  inspector: {
    ...PANEL_SCOPE,
    capabilities: SIDE_CAPABILITIES,
    id: "inspector",
    title: "标注详情",
    renderer: "always",
    defaultPosition: "right",
    minWidth: 220,
    minHeight: 160,
    width: 260,
    height: 360,
    closable: false,
  },
  discussion: {
    ...PANEL_SCOPE,
    capabilities: SIDE_CAPABILITIES,
    id: "discussion",
    title: "讨论",
    renderer: "always",
    defaultPosition: "below",
    minWidth: 220,
    minHeight: 160,
    width: 260,
    height: 240,
    closable: false,
  },
  history: {
    ...PANEL_SCOPE,
    capabilities: SIDE_CAPABILITIES,
    id: "history",
    title: "历史",
    renderer: "onlyWhenVisible",
    defaultPosition: "below",
    minWidth: 220,
    minHeight: 160,
    width: 260,
    height: 240,
    closable: false,
  },
  "ai-task": {
    modes: ["annotate"],
    stages: ["image", "video"],
    capabilities: SIDE_CAPABILITIES,
    id: "ai-task",
    title: "单图 AI",
    renderer: "always",
    defaultPosition: "right",
    minWidth: 320,
    minHeight: 320,
    width: 360,
    height: 520,
    closable: false,
  },
  "video-tracker": {
    modes: ["annotate"],
    stages: ["video"],
    capabilities: SIDE_CAPABILITIES,
    id: "video-tracker",
    title: "视频追踪",
    renderer: "always",
    defaultPosition: "right",
    minWidth: 320,
    minHeight: 320,
    width: 360,
    height: 520,
    closable: false,
  },
  "video-chapters": {
    modes: ["annotate", "review"],
    stages: ["video"],
    capabilities: SIDE_CAPABILITIES,
    id: "video-chapters",
    title: "章节",
    renderer: "onlyWhenVisible",
    defaultPosition: "right",
    minWidth: 220,
    minHeight: 160,
    width: 260,
    height: 360,
    closable: false,
  },
  "track-workbench": {
    modes: ["annotate", "review"],
    stages: ["image", "video", "3d"],
    capabilities: SIDE_CAPABILITIES,
    id: "track-workbench",
    title: "轨迹操作",
    renderer: "onlyWhenVisible",
    defaultPosition: "right",
    minWidth: 300,
    minHeight: 240,
    width: 340,
    height: 480,
    closable: false,
  },
  "plugin-panel": {
    modes: ["annotate", "review"],
    stages: ["image", "video"],
    capabilities: SIDE_CAPABILITIES,
    id: "plugin-panel",
    title: "插件面板",
    renderer: "onlyWhenVisible",
    defaultPosition: "right",
    minWidth: 300,
    minHeight: 240,
    width: 360,
    height: 480,
    closable: false,
  },
  "tri-view": {
    modes: ["annotate", "review"],
    stages: ["3d"],
    capabilities: SIDE_CAPABILITIES,
    id: "tri-view",
    title: "三视图精修",
    renderer: "always",
    defaultPosition: "right",
    minWidth: 220,
    minHeight: 320,
    width: 240,
    height: 600,
    closable: false,
  },
  "camera-view": {
    modes: ["annotate", "review"],
    stages: ["3d"],
    capabilities: { ...SIDE_CAPABILITIES, float: false },
    id: "camera-view",
    title: "相机视图",
    renderer: "always",
    defaultPosition: "right",
    minWidth: 220,
    minHeight: 160,
    width: 240,
    height: 600,
    closable: false,
  },
} as const satisfies Record<
  PanelId,
  {
    id: PanelId;
    title: string;
    renderer: "always" | "onlyWhenVisible";
    defaultPosition: string;
    minWidth: number;
    minHeight: number;
    width: number;
    height: number;
    closable: false;
    modes: readonly string[];
    stages: readonly string[];
    capabilities: { dock: boolean; tab: boolean; float: boolean; hide: boolean };
  }
>;

export const PERIPHERAL_PANELS = [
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
] as const;

export const defaultDockWidth = (width: number): number => Math.round(width * 0.15);

export const toolPanelDockWidth = (width: number): number =>
  Math.min(360, Math.max(280, Math.round(width * 0.2)));

export const workbenchAiScopeLabel = (isVideoTask: boolean): "单图" | "单帧" =>
  isVideoTask ? "单帧" : "单图";

export function workbenchPanelTitle(id: WorkspacePanelId, context: WorkspaceContext): string {
  if (isDetachedPluginPanelId(id)) return WORKBENCH_PANEL_REGISTRY["plugin-panel"].title;
  return id === "ai-task"
    ? `${workbenchAiScopeLabel(context.endsWith(":video"))} AI`
    : WORKBENCH_PANEL_REGISTRY[id].title;
}

export function panelMinimumWidth(id: WorkspacePanelId, workspaceWidth: number): number {
  const specId: PanelId = isDetachedPluginPanelId(id) ? "plugin-panel" : id;
  const minimum = WORKBENCH_PANEL_REGISTRY[specId].minWidth;
  return specId === "canvas" ? minimum : Math.min(minimum, defaultDockWidth(workspaceWidth));
}

export function panelSupportsContext(id: PanelId, context: WorkspaceContext): boolean {
  const [mode, stage] = context.split(":");
  const panel = WORKBENCH_PANEL_REGISTRY[id];
  return (
    panel.modes.some((value) => value === mode) && panel.stages.some((value) => value === stage)
  );
}
