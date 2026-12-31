import type { TrackerOption } from "@yoao/api-types";

export const nativeTrackerOption: TrackerOption = {
  model_key: "sam2_video",
  model_id: "grounded-sam2-tracker",
  label: "Grounded-SAM2 Tracker",
  description: "从点或框开始追踪。",
  text_required: false,
  discovery_only: false,
  seed_modes: ["point", "box"],
  outputs: ["mask"],
  max_window_frames: 16,
  correction: "mask",
  correction_label: "Grounded-SAM2",
  correction_priority: 10,
  variant_title: null,
  variants: [],
  default_variant: null,
};
