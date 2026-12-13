import type { StageKind } from "../stages/types";

export type ViewportDisplaySurface = StageKind | "camera-subview" | "camera-2d";

export type ViewportDisplayGroup = "annotation" | "overlay" | "media" | "navigation";

export type ViewportDisplayControlId =
  | "fillOpacity"
  | "strokeWidth"
  | "objectColorMode"
  | "labelOverlay"
  | "focusSelection"
  | "mediaEnhance"
  | "pixelSampling"
  | "gridOverlay"
  | "videoTrajectory"
  | "pointSize"
  | "pointColor"
  | "zSliceGround"
  | "aoiBox"
  | "cuboidHelpers"
  | "neighborOverlay"
  | "threeDGridAxis"
  | "followObject"
  | "cameraPanels"
  | "minimap"
  | "cameraDepthHint"
  | "cameraMoveToPose"
  | "cameraEnlarge"
  | "camera3DProjection"
  | "cameraPointDensity"
  | "cameraSeed3D"
  | "cameraAlign3D"
  | "cameraCalibration";

export interface ViewportDisplayControlSpec {
  readonly id: ViewportDisplayControlId;
  readonly label: string;
  readonly group: ViewportDisplayGroup;
  readonly surfaces: readonly ViewportDisplaySurface[];
  readonly defaultPinned: Readonly<Partial<Record<ViewportDisplaySurface, boolean>>>;
  readonly priority: number;
}

export const VIEWPORT_DISPLAY_GROUP_META: Readonly<
  Record<ViewportDisplayGroup, { label: string; order: number }>
> = {
  annotation: { label: "标注样式", order: 0 },
  overlay: { label: "对象浮标", order: 1 },
  media: { label: "画面与点云", order: 2 },
  navigation: { label: "视图与导航", order: 3 },
};

export const VIEWPORT_DISPLAY_CONTROLS: readonly ViewportDisplayControlSpec[] = [
  {
    id: "fillOpacity",
    label: "填充透明度",
    group: "annotation",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: true, video: true, "camera-2d": true },
    priority: 85,
  },
  {
    id: "strokeWidth",
    label: "边框线宽",
    group: "annotation",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: true, video: false, "camera-2d": false },
    priority: 70,
  },
  {
    id: "objectColorMode",
    label: "对象着色",
    group: "annotation",
    surfaces: ["image", "video", "3d", "camera-2d"],
    defaultPinned: { image: true, video: true, "3d": true, "camera-2d": true },
    priority: 82,
  },
  {
    id: "cameraSeed3D",
    label: "3D 种框 (S)",
    group: "annotation",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": true },
    priority: 94,
  },
  {
    id: "pointSize",
    label: "点云点大小",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 95,
  },
  {
    id: "pointColor",
    label: "点云着色",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 92,
  },
  {
    id: "zSliceGround",
    label: "高程与去地面",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 89,
  },
  {
    id: "aoiBox",
    label: "工作区裁剪 (AOI)",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 74,
  },
  {
    id: "labelOverlay",
    label: "标签与浮标",
    group: "overlay",
    surfaces: ["image", "video", "3d", "camera-2d"],
    defaultPinned: { image: true, video: true, "3d": true, "camera-2d": true },
    priority: 88,
  },
  {
    id: "camera3DProjection",
    label: "3D 投影",
    group: "overlay",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": true },
    priority: 98,
  },
  {
    id: "cameraPointDensity",
    label: "投影点云",
    group: "overlay",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": true },
    priority: 96,
  },
  {
    id: "cuboidHelpers",
    label: "框体辅助与裁切",
    group: "overlay",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 86,
  },
  {
    id: "neighborOverlay",
    label: "邻帧参考",
    group: "overlay",
    surfaces: ["image", "3d"],
    defaultPinned: { image: false, "3d": true },
    priority: 76,
  },
  {
    id: "videoTrajectory",
    label: "参考预测与轨迹",
    group: "overlay",
    surfaces: ["video"],
    defaultPinned: { video: true },
    priority: 80,
  },
  {
    id: "mediaEnhance",
    label: "画面滤镜",
    group: "media",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: true, video: false, "camera-2d": true },
    priority: 74,
  },
  {
    id: "pixelSampling",
    label: "像素平滑",
    group: "media",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: true, video: false, "camera-2d": false },
    priority: 66,
  },
  {
    id: "gridOverlay",
    label: "参考网格",
    group: "media",
    surfaces: ["image", "camera-2d"],
    defaultPinned: { image: false, "camera-2d": false },
    priority: 52,
  },
  {
    id: "threeDGridAxis",
    label: "网格与坐标轴",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": false },
    priority: 62,
  },
  {
    id: "focusSelection",
    label: "选中自动聚焦",
    group: "navigation",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: false, video: true, "camera-2d": false },
    priority: 64,
  },
  {
    id: "cameraAlign3D",
    label: "对齐 3D 视角",
    group: "navigation",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": true },
    priority: 90,
  },
  {
    id: "cameraCalibration",
    label: "标定参数",
    group: "navigation",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": true },
    priority: 87,
  },
  {
    id: "followObject",
    label: "锁定与跟随对象",
    group: "navigation",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 82,
  },
  {
    id: "cameraPanels",
    label: "多相机视图",
    group: "navigation",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 90,
  },
  {
    id: "minimap",
    label: "缩略导航图",
    group: "navigation",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: false, video: false, "camera-2d": false },
    priority: 58,
  },
  {
    id: "cameraDepthHint",
    label: "深度提示",
    group: "overlay",
    surfaces: ["camera-subview"],
    defaultPinned: { "camera-subview": true },
    priority: 80,
  },
  {
    id: "cameraMoveToPose",
    label: "对齐相机视角",
    group: "navigation",
    surfaces: ["camera-subview"],
    defaultPinned: { "camera-subview": true },
    priority: 90,
  },
  {
    id: "cameraEnlarge",
    label: "放大相机",
    group: "navigation",
    surfaces: ["camera-subview"],
    defaultPinned: { "camera-subview": true },
    priority: 100,
  },
];

export const VIEWPORT_DISPLAY_PIN_VERSION = 7;

export interface ViewportDisplayPinMigration {
  readonly version: number;
  readonly surface: ViewportDisplaySurface;
  readonly addDefaultPins: readonly ViewportDisplayControlId[];
}

export const VIEWPORT_DISPLAY_PIN_MIGRATIONS: readonly ViewportDisplayPinMigration[] = [
  { version: 2, surface: "3d", addDefaultPins: ["cuboidHelpers"] },
  { version: 3, surface: "3d", addDefaultPins: ["zSliceGround"] },
  { version: 4, surface: "3d", addDefaultPins: ["followObject"] },
  { version: 5, surface: "3d", addDefaultPins: ["aoiBox"] },
  { version: 6, surface: "image", addDefaultPins: ["objectColorMode"] },
  { version: 6, surface: "video", addDefaultPins: ["objectColorMode"] },
  { version: 7, surface: "3d", addDefaultPins: ["objectColorMode"] },
];

export type ViewportDisplayPinMap = Partial<Record<ViewportDisplayControlId, boolean>>;

export interface StoredViewportDisplayPins {
  version: number;
  surfaces: Partial<Record<ViewportDisplaySurface, ViewportDisplayPinMap>>;
}

const STORAGE_PREFIX = "aap.workbench.viewportDisplayPins.v1:";

export function controlsForSurface(
  surface: ViewportDisplaySurface,
): readonly ViewportDisplayControlSpec[] {
  return VIEWPORT_DISPLAY_CONTROLS.filter((spec) => spec.surfaces.includes(surface));
}

export function defaultPinsForSurface(surface: ViewportDisplaySurface): ViewportDisplayPinMap {
  const result: ViewportDisplayPinMap = {};
  for (const spec of controlsForSurface(surface)) {
    result[spec.id] = spec.defaultPinned[surface] === true;
  }
  return result;
}

export function resolveViewportDisplayPins(
  stored: unknown,
  surface: ViewportDisplaySurface,
  migrations: readonly ViewportDisplayPinMigration[] = VIEWPORT_DISPLAY_PIN_MIGRATIONS,
): ViewportDisplayPinMap {
  const defaults = defaultPinsForSurface(surface);
  if (!stored || typeof stored !== "object") return defaults;
  const record = stored as {
    version?: unknown;
    surfaces?: unknown;
  };
  const storedVersion =
    typeof record.version === "number" && Number.isFinite(record.version) ? record.version : 0;
  const surfaceMap =
    record.surfaces && typeof record.surfaces === "object"
      ? (record.surfaces as Record<string, unknown>)[surface]
      : null;
  if (!surfaceMap || typeof surfaceMap !== "object") return defaults;

  const rawPins = surfaceMap as Record<string, unknown>;
  const resolved: ViewportDisplayPinMap = {};
  for (const spec of controlsForSurface(surface)) {
    const val = rawPins[spec.id];
    resolved[spec.id] = typeof val === "boolean" ? val : defaults[spec.id] === true;
  }

  for (const migration of migrations) {
    if (migration.surface !== surface || migration.version <= storedVersion) continue;
    for (const id of migration.addDefaultPins) {
      if (typeof rawPins[id] !== "boolean") {
        resolved[id] = true;
      }
    }
  }
  return resolved;
}

function pinStorageKey(userId: string | null | undefined): string {
  return `${STORAGE_PREFIX}${userId?.trim() || "anon"}`;
}

function readStoredBlob(
  userId: string | null | undefined,
  storage: Storage | null = typeof window !== "undefined" ? window.localStorage : null,
): StoredViewportDisplayPins | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(pinStorageKey(userId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Partial<StoredViewportDisplayPins>;
    if (
      typeof candidate.version !== "number" ||
      !candidate.surfaces ||
      typeof candidate.surfaces !== "object"
    ) {
      return null;
    }
    return {
      version: candidate.version,
      surfaces: candidate.surfaces,
    };
  } catch {
    return null;
  }
}

export function loadViewportDisplayPins(
  userId: string | null | undefined,
  surface: ViewportDisplaySurface,
  storage?: Storage | null,
): ViewportDisplayPinMap {
  return resolveViewportDisplayPins(readStoredBlob(userId, storage), surface);
}

export function saveViewportDisplayPins(
  userId: string | null | undefined,
  surface: ViewportDisplaySurface,
  pins: ViewportDisplayPinMap,
  storage: Storage | null = typeof window !== "undefined" ? window.localStorage : null,
): void {
  if (!storage) return;
  try {
    const existing = readStoredBlob(userId, storage);
    const next: StoredViewportDisplayPins = {
      version: VIEWPORT_DISPLAY_PIN_VERSION,
      surfaces: {
        ...(existing?.surfaces ?? {}),
        [surface]: pins,
      },
    };
    storage.setItem(pinStorageKey(userId), JSON.stringify(next));
  } catch {
    return;
  }
}

export function selectVisibleControlIds(
  controls: readonly ViewportDisplayControlSpec[],
  pins: ViewportDisplayPinMap,
  maxSlots: number,
): ViewportDisplayControlId[] {
  const pinned = controls.filter((spec) => pins[spec.id] === true);
  if (maxSlots <= 0) return [];
  if (pinned.length <= maxSlots) return pinned.map((spec) => spec.id);

  const kept = new Set(
    [...pinned]
      .sort((a, b) => b.priority - a.priority)
      .slice(0, maxSlots)
      .map((spec) => spec.id),
  );
  return pinned.filter((spec) => kept.has(spec.id)).map((spec) => spec.id);
}
