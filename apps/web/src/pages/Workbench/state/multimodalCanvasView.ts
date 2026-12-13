export type MultimodalActiveSurface = "3d" | "camera-2d";

export type MultimodalCanvasView =
  | { mode: "3d" }
  | { mode: "camera-2d"; role: string }
  | { mode: "split"; role: string; activeSurface: MultimodalActiveSurface; splitRatio: number };

export const SPLIT_RATIO_MIN = 0.28;
export const SPLIT_RATIO_MAX = 0.72;
export const SPLIT_RATIO_DEFAULT = 0.48;
export const SPLIT_MIN_VIEWPORT_WIDTH_PX = 1280;
export const SPLIT_MIN_CANVAS_WIDTH_PX = 520;

const SPLIT_RATIO_SESSION_KEY = "yoao:multimodal:splitRatio";

export function getMultimodalActiveSurface(view: MultimodalCanvasView): MultimodalActiveSurface {
  if (view.mode === "3d") return "3d";
  if (view.mode === "camera-2d") return "camera-2d";
  return view.activeSurface;
}

export function getMultimodalCameraRole(view: MultimodalCanvasView): string | null {
  return view.mode === "3d" ? null : view.role;
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_RATIO_DEFAULT;
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio));
}

export function canEnableSplitView(viewportWidth: number, canvasWidth?: number | null): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth < SPLIT_MIN_VIEWPORT_WIDTH_PX) {
    return false;
  }
  if (
    canvasWidth != null &&
    Number.isFinite(canvasWidth) &&
    canvasWidth > 0 &&
    canvasWidth < SPLIT_MIN_CANVAS_WIDTH_PX
  ) {
    return false;
  }
  return true;
}

export function getSplitDisabledReason(
  viewportWidth: number,
  canvasWidth?: number | null,
): string | null {
  if (!Number.isFinite(viewportWidth) || viewportWidth < SPLIT_MIN_VIEWPORT_WIDTH_PX) {
    return `需要视口宽度 ≥ ${SPLIT_MIN_VIEWPORT_WIDTH_PX}px 以启用并排分屏`;
  }
  if (
    canvasWidth != null &&
    Number.isFinite(canvasWidth) &&
    canvasWidth > 0 &&
    canvasWidth < SPLIT_MIN_CANVAS_WIDTH_PX
  ) {
    return "当前画布过窄，请收起侧栏或加宽画布后启用并排分屏";
  }
  return null;
}

export function collapseSplitViewToSingleTab(view: MultimodalCanvasView): MultimodalCanvasView {
  if (view.mode !== "split") return view;
  if (view.activeSurface === "camera-2d") {
    return { mode: "camera-2d", role: view.role };
  }
  return { mode: "3d" };
}

export function toggleSplitView(
  current: MultimodalCanvasView,
  fallbackRole: string | null,
  rememberedRatio: number,
  canSplit: boolean,
): MultimodalCanvasView {
  if (current.mode === "split") {
    return collapseSplitViewToSingleTab(current);
  }
  if (!canSplit) return current;
  const role = current.mode === "camera-2d" ? current.role : fallbackRole;
  if (!role) return current;
  const activeSurface: MultimodalActiveSurface = current.mode === "camera-2d" ? "camera-2d" : "3d";
  return {
    mode: "split",
    role,
    activeSurface,
    splitRatio: clampSplitRatio(rememberedRatio),
  };
}

export function enterSplitView(
  current: MultimodalCanvasView,
  role: string,
  rememberedRatio: number,
  canSplit: boolean,
): MultimodalCanvasView {
  if (!canSplit || !role) return current;
  const splitRatio =
    current.mode === "split"
      ? clampSplitRatio(current.splitRatio)
      : clampSplitRatio(rememberedRatio);
  if (
    current.mode === "split" &&
    current.role === role &&
    current.activeSurface === "camera-2d" &&
    Math.abs(current.splitRatio - splitRatio) < 1e-6
  ) {
    return current;
  }
  return {
    mode: "split",
    role,
    activeSurface: "camera-2d",
    splitRatio,
  };
}

export function selectCameraTabInView(
  current: MultimodalCanvasView,
  role: string,
): MultimodalCanvasView {
  if (!role) return current;
  if (current.mode === "split") {
    if (current.role === role && current.activeSurface === "camera-2d") return current;
    return { ...current, role, activeSurface: "camera-2d" };
  }
  if (current.mode === "camera-2d" && current.role === role) return current;
  return { mode: "camera-2d", role };
}

export function switchSplitActiveSurface(
  current: MultimodalCanvasView,
  surface?: MultimodalActiveSurface,
): MultimodalCanvasView {
  if (current.mode !== "split") return current;
  const nextSurface: MultimodalActiveSurface =
    surface ?? (current.activeSurface === "3d" ? "camera-2d" : "3d");
  if (current.activeSurface === nextSurface) return current;
  return { ...current, activeSurface: nextSurface };
}

export function updateSplitRatio(
  current: MultimodalCanvasView,
  ratio: number,
): MultimodalCanvasView {
  if (current.mode !== "split") return current;
  const clamped = clampSplitRatio(ratio);
  if (Math.abs(current.splitRatio - clamped) < 1e-6) return current;
  return { ...current, splitRatio: clamped };
}

export function isSameMultimodalCanvasView(
  a: MultimodalCanvasView,
  b: MultimodalCanvasView,
): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === "3d") return true;
  if (a.mode === "camera-2d" && b.mode === "camera-2d") return a.role === b.role;
  if (a.mode === "split" && b.mode === "split") {
    return (
      a.role === b.role &&
      a.activeSurface === b.activeSurface &&
      Math.abs(a.splitRatio - b.splitRatio) < 1e-6
    );
  }
  return false;
}

export function readSessionSplitRatio(): number {
  if (typeof window === "undefined") return SPLIT_RATIO_DEFAULT;
  try {
    const raw = window.sessionStorage.getItem(SPLIT_RATIO_SESSION_KEY);
    if (raw == null || raw === "") return SPLIT_RATIO_DEFAULT;
    return clampSplitRatio(Number(raw));
  } catch {
    return SPLIT_RATIO_DEFAULT;
  }
}

export function writeSessionSplitRatio(ratio: number): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(SPLIT_RATIO_SESSION_KEY, String(clampSplitRatio(ratio)));
  } catch {
    return;
  }
}

export interface CanvasViewFrameContext {
  taskId: string | null;
  sceneId: string | null;
}

export type CanvasViewFrameTransition =
  | { kind: "keep" }
  | { kind: "reset-context"; nextView: { mode: "3d" } }
  | {
      kind: "fallback-missing-camera";
      nextView: { mode: "3d" };
      missingRole: string;
      message: string;
    };

export function resolveCanvasViewForLoadedFrame(params: {
  canvasView: MultimodalCanvasView;
  previousContext: CanvasViewFrameContext | null;
  currentTaskId: string;
  currentSceneId: string | null;
  availableCameraRoles: readonly string[];
}): CanvasViewFrameTransition {
  const { canvasView, previousContext, currentTaskId, currentSceneId, availableCameraRoles } =
    params;
  if (canvasView.mode === "3d") {
    return { kind: "keep" };
  }
  if (previousContext && previousContext.taskId !== currentTaskId) {
    const sameScene =
      previousContext.sceneId !== null && previousContext.sceneId === currentSceneId;
    if (!sameScene) {
      return { kind: "reset-context", nextView: { mode: "3d" } };
    }
  }
  const role = canvasView.role;
  if (!availableCameraRoles.includes(role)) {
    return {
      kind: "fallback-missing-camera",
      nextView: { mode: "3d" },
      missingRole: role,
      message: `当前帧缺少「${role}」相机，已切回 3D 点云视角`,
    };
  }
  return { kind: "keep" };
}
