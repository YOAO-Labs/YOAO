type ImageModule = typeof import("./image/ImageWorkbench");
type VideoModule = typeof import("./video/VideoWorkbench");
type VideoStageModule = typeof import("../stage/VideoKonvaStage");
type ThreeDModule = typeof import("./three-d/ThreeDWorkbench");

let loadedImageWorkbench: ImageModule["ImageWorkbench"] | undefined;
let loadedVideoWorkbench: VideoModule["VideoWorkbench"] | undefined;
let loadedVideoKonvaStage: VideoStageModule["VideoKonvaStage"] | undefined;
let loadedThreeDWorkbench: ThreeDModule["default"] | undefined;

export function getLoadedImageWorkbench() {
  return loadedImageWorkbench;
}

export function getLoadedVideoWorkbench() {
  return loadedVideoWorkbench;
}

export function getLoadedVideoKonvaStage() {
  return loadedVideoKonvaStage;
}

export function getLoadedThreeDWorkbench() {
  return loadedThreeDWorkbench;
}

export const stageModules = {
  image: () =>
    import("./image/ImageWorkbench").then(({ ImageWorkbench }) => {
      loadedImageWorkbench = ImageWorkbench;
      return { default: ImageWorkbench };
    }),
  videoWorkbench: () =>
    import("./video/VideoWorkbench").then(({ VideoWorkbench }) => {
      loadedVideoWorkbench = VideoWorkbench;
      return { default: VideoWorkbench };
    }),
  video: () =>
    import("../stage/VideoKonvaStage").then(({ VideoKonvaStage }) => {
      loadedVideoKonvaStage = VideoKonvaStage;
      return { default: VideoKonvaStage };
    }),
  "3d": () =>
    import("./three-d/ThreeDWorkbench").then((mod) => {
      loadedThreeDWorkbench = mod.default;
      return mod;
    }),
};

export function preloadStageKind(kind: "image" | "video" | "3d"): void {
  if (kind === "video") {
    void stageModules.videoWorkbench().catch(() => undefined);
    void stageModules.video().catch(() => undefined);
  } else {
    void stageModules[kind]().catch(() => undefined);
  }
}

const STAGE_KIND_STORAGE_PREFIX = "yoao:workbench-stage-kind:";

export function readCachedProjectStageKind(
  projectId: string | undefined,
): "image" | "video" | "3d" | null {
  if (!projectId) return null;
  try {
    const value = sessionStorage.getItem(`${STAGE_KIND_STORAGE_PREFIX}${projectId}`);
    if (value === "image" || value === "video" || value === "3d") return value;
  } catch {
    return null;
  }
  return null;
}

export function writeCachedProjectStageKind(
  projectId: string,
  kind: "image" | "video" | "3d",
): void {
  try {
    sessionStorage.setItem(`${STAGE_KIND_STORAGE_PREFIX}${projectId}`, kind);
  } catch {
    return;
  }
}
