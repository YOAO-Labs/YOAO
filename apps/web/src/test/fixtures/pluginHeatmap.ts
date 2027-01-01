import type { ActivePluginHeatmap } from "@/pages/Workbench/state/useWorkbenchPluginBridge";

export const heatmap: ActivePluginHeatmap = {
  ownerId: "owner",
  ownerPanelKey: "panel",
  resultRef: "result",
  binding: {
    session_id: "session",
    project_id: "project",
    task_id: "task",
    image_version: "v1",
    installation_id: "installation",
    installation_revision: 1,
    panel_id: "panel",
    method: "analyze",
    model_id: "model",
    target: {},
  },
  heatmap: {
    width: 2,
    height: 1,
    encoding: "float_list",
    values: [1000, 1000.00001],
    value_range: [1000, 1000.00001],
    transform: {
      source_width: 400,
      source_height: 200,
      input_width: 400,
      input_height: 200,
      scale_x: 1,
      scale_y: 1,
    },
  },
  stats: { min: 1000, max: 1000.00001, mean: 1000.000005, nonzero_fraction: 1 },
  summary: null,
  display: { visible: true, colormap: "grayscale", opacity: 1 },
};
