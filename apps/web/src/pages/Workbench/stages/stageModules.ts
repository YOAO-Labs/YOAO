type ImageModule = typeof import("./image/ImageWorkbench");
let loadedImageWorkbench: ImageModule["ImageWorkbench"] | undefined;

export function getLoadedImageWorkbench() {
  return loadedImageWorkbench;
}

export const stageModules = {
  image: () =>
    import("./image/ImageWorkbench").then(({ ImageWorkbench }) => {
      loadedImageWorkbench = ImageWorkbench;
      return { default: ImageWorkbench };
    }),
  video: () =>
    import("../stage/VideoKonvaStage").then(({ VideoKonvaStage }) => ({
      default: VideoKonvaStage,
    })),
  "3d": () => import("./three-d/ThreeDWorkbench"),
};
