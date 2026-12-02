export const stageModules = {
  image: () =>
    import("./image/ImageWorkbench").then(({ ImageWorkbench }) => ({ default: ImageWorkbench })),
  video: () =>
    import("../stage/VideoKonvaStage").then(({ VideoKonvaStage }) => ({
      default: VideoKonvaStage,
    })),
  "3d": () => import("./three-d/ThreeDWorkbench"),
};
