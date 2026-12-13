import type { StageKind } from "../stages/types";

export type ViewportDisplaySurface = StageKind | "camera-subview" | "camera-2d";

export type ViewportDisplayGroup = "camera3d" | "annotation" | "media" | "navigation";

export type ViewportDisplayPopoverLayout = "inline" | "section";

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
  readonly iconName: string;
  readonly group: ViewportDisplayGroup;
  readonly surfaces: readonly ViewportDisplaySurface[];
  readonly defaultPinned: Readonly<Partial<Record<ViewportDisplaySurface, boolean>>>;
  readonly priority: number;
  readonly popoverLayout?: ViewportDisplayPopoverLayout;
}

export const VIEWPORT_DISPLAY_GROUP_META: Readonly<
  Record<ViewportDisplayGroup, { label: string; order: number }>
> = {
  camera3d: { label: "3D 联动", order: 0 },
  annotation: { label: "标注", order: 1 },
  media: { label: "画面", order: 2 },
  navigation: { label: "视图", order: 3 },
};

export function getViewportDisplayGroupLabel(
  group: ViewportDisplayGroup,
  surface: ViewportDisplaySurface,
): string {
  if (group === "media" && surface === "3d") return "点云";
  return VIEWPORT_DISPLAY_GROUP_META[group].label;
}

export function getViewportDisplayGroupOrder(
  group: ViewportDisplayGroup,
  surface: ViewportDisplaySurface,
): number {
  if (surface === "3d") {
    if (group === "media") return 0;
    if (group === "annotation") return 1;
    if (group === "navigation") return 2;
  }
  return VIEWPORT_DISPLAY_GROUP_META[group].order;
}

export function getViewportDisplayControlLayout(
  spec: ViewportDisplayControlSpec,
  surface: ViewportDisplaySurface,
): ViewportDisplayPopoverLayout {
  if (spec.id === "neighborOverlay" && surface === "image") return "inline";
  return spec.popoverLayout ?? "inline";
}

export const VIEWPORT_DISPLAY_CONTROLS: readonly ViewportDisplayControlSpec[] = [
  {
    id: "camera3DProjection",
    label: "3D 投影",
    iconName: "Cuboid",
    group: "camera3d",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": true },
    priority: 98,
    popoverLayout: "inline",
  },
  {
    id: "cameraPointDensity",
    label: "投影点云",
    iconName: "Sparkles",
    group: "camera3d",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": true },
    priority: 96,
    popoverLayout: "section",
  },
  {
    id: "cameraSeed3D",
    label: "3D 种框 (S)",
    iconName: "PackagePlus",
    group: "camera3d",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": true },
    priority: 94,
    popoverLayout: "inline",
  },
  {
    id: "cameraAlign3D",
    label: "对齐 3D 视角",
    iconName: "Compass",
    group: "camera3d",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": false },
    priority: 90,
    popoverLayout: "inline",
  },
  {
    id: "cameraCalibration",
    label: "标定参数",
    iconName: "Aperture",
    group: "camera3d",
    surfaces: ["camera-2d"],
    defaultPinned: { "camera-2d": false },
    priority: 87,
    popoverLayout: "inline",
  },
  {
    id: "fillOpacity",
    label: "填充透明度",
    iconName: "Droplets",
    group: "annotation",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: true, video: true, "camera-2d": true },
    priority: 85,
    popoverLayout: "inline",
  },
  {
    id: "strokeWidth",
    label: "边框线宽",
    iconName: "PenLine",
    group: "annotation",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: true, video: false, "camera-2d": false },
    priority: 70,
    popoverLayout: "inline",
  },
  {
    id: "objectColorMode",
    label: "对象着色",
    iconName: "SwatchBook",
    group: "annotation",
    surfaces: ["image", "video", "3d", "camera-2d"],
    defaultPinned: { image: true, video: true, "3d": true, "camera-2d": false },
    priority: 82,
    popoverLayout: "section",
  },
  {
    id: "labelOverlay",
    label: "标签与浮标",
    iconName: "Tag",
    group: "annotation",
    surfaces: ["image", "video", "3d", "camera-2d"],
    defaultPinned: { image: true, video: true, "3d": true, "camera-2d": false },
    priority: 88,
    popoverLayout: "section",
  },
  {
    id: "cuboidHelpers",
    label: "框体辅助与裁切",
    iconName: "Ruler",
    group: "annotation",
    surfaces: ["3d"],
    defaultPinned: { "3d": false },
    priority: 86,
    popoverLayout: "section",
  },
  {
    id: "neighborOverlay",
    label: "邻帧参考",
    iconName: "Layers",
    group: "annotation",
    surfaces: ["image", "3d"],
    defaultPinned: { image: false, "3d": false },
    priority: 76,
    popoverLayout: "section",
  },
  {
    id: "videoTrajectory",
    label: "参考预测与轨迹",
    iconName: "Route",
    group: "annotation",
    surfaces: ["video"],
    defaultPinned: { video: true },
    priority: 80,
    popoverLayout: "section",
  },
  {
    id: "pointSize",
    label: "点云点大小",
    iconName: "CircleDot",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 95,
    popoverLayout: "section",
  },
  {
    id: "pointColor",
    label: "点云着色",
    iconName: "Palette",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 92,
    popoverLayout: "section",
  },
  {
    id: "zSliceGround",
    label: "高程与去地面",
    iconName: "Mountain",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 89,
    popoverLayout: "section",
  },
  {
    id: "aoiBox",
    label: "工作区裁剪 (AOI)",
    iconName: "Crop",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": false },
    priority: 74,
    popoverLayout: "section",
  },
  {
    id: "threeDGridAxis",
    label: "网格与坐标轴",
    iconName: "Axis3d",
    group: "media",
    surfaces: ["3d"],
    defaultPinned: { "3d": false },
    priority: 62,
    popoverLayout: "section",
  },
  {
    id: "mediaEnhance",
    label: "画面滤镜",
    iconName: "Contrast",
    group: "media",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: true, video: false, "camera-2d": true },
    priority: 74,
    popoverLayout: "section",
  },
  {
    id: "pixelSampling",
    label: "像素平滑",
    iconName: "Grid3x3",
    group: "media",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: false, video: false, "camera-2d": false },
    priority: 66,
    popoverLayout: "inline",
  },
  {
    id: "gridOverlay",
    label: "像素网格吸附",
    iconName: "Magnet",
    group: "media",
    surfaces: ["image", "camera-2d"],
    defaultPinned: { image: false, "camera-2d": false },
    priority: 52,
    popoverLayout: "inline",
  },
  {
    id: "focusSelection",
    label: "选中自动聚焦",
    iconName: "LocateFixed",
    group: "navigation",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: false, video: true, "camera-2d": false },
    priority: 64,
    popoverLayout: "section",
  },
  {
    id: "followObject",
    label: "锁定与跟随对象",
    iconName: "Crosshair",
    group: "navigation",
    surfaces: ["3d"],
    defaultPinned: { "3d": false },
    priority: 82,
    popoverLayout: "section",
  },
  {
    id: "cameraPanels",
    label: "多相机视图",
    iconName: "Camera",
    group: "navigation",
    surfaces: ["3d"],
    defaultPinned: { "3d": true },
    priority: 90,
    popoverLayout: "section",
  },
  {
    id: "minimap",
    label: "缩略导航图",
    iconName: "Map",
    group: "navigation",
    surfaces: ["image", "video", "camera-2d"],
    defaultPinned: { image: false, video: false, "camera-2d": false },
    priority: 58,
    popoverLayout: "inline",
  },
  {
    id: "cameraDepthHint",
    label: "深度提示",
    iconName: "Layers",
    group: "annotation",
    surfaces: ["camera-subview"],
    defaultPinned: { "camera-subview": true },
    priority: 80,
    popoverLayout: "inline",
  },
  {
    id: "cameraMoveToPose",
    label: "对齐相机视角",
    iconName: "Compass",
    group: "navigation",
    surfaces: ["camera-subview"],
    defaultPinned: { "camera-subview": true },
    priority: 90,
    popoverLayout: "inline",
  },
  {
    id: "cameraEnlarge",
    label: "放大相机",
    iconName: "Maximize2",
    group: "navigation",
    surfaces: ["camera-subview"],
    defaultPinned: { "camera-subview": true },
    priority: 100,
    popoverLayout: "inline",
  },
];

export const VIEWPORT_DISPLAY_PIN_VERSION = 7;

export interface ViewportDisplayPinMigration {
  readonly version: number;
  readonly surface: ViewportDisplaySurface;
  readonly addDefaultPins: readonly ViewportDisplayControlId[];
}

export const VIEWPORT_DISPLAY_PIN_MIGRATIONS: readonly ViewportDisplayPinMigration[] = [
  { version: 3, surface: "3d", addDefaultPins: ["zSliceGround"] },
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
