import type { ToolBindings } from "@/api/projects";
import {
  CAMERA_2D_VECTOR_TOOL_UNIT_IDS,
  supportsSceneTrack,
  type ToolUnitId,
} from "@/constants/toolUnits";
import type { SceneTemporalScope } from "../state/useWorkbenchState";

export interface LidarToolScopes {
  threeD: SceneTemporalScope;
  camera: SceneTemporalScope;
  cameraUnits: Set<string>;
  canSwitchThreeD: boolean;
  canSwitchCamera: boolean;
}

export function lidarUnitMode(
  bindings: ToolBindings | null | undefined,
  unit: ToolUnitId,
  inScene: boolean,
) {
  const binding = bindings?.[unit];
  if (!inScene || !binding?.enabled || !supportsSceneTrack(unit)) return "frame";
  if (binding.video_modes?.track === false) return "frame";
  return binding.video_modes?.box === false ? "track" : "both";
}

export function lidarToolScopes(
  bindings: ToolBindings | null | undefined,
  sceneMode: boolean,
  sceneId: string | null,
  preferredThreeD: SceneTemporalScope,
  preferredCamera: SceneTemporalScope,
): LidarToolScopes {
  const inScene = sceneMode && !!sceneId;
  const box = lidarUnitMode(bindings, "lidar_box_3d", inScene);

  const frame = new Set<string>();
  const track = new Set<string>();
  for (const unit of CAMERA_2D_VECTOR_TOOL_UNIT_IDS) {
    if (!bindings?.[unit]?.enabled) continue;
    const mode = lidarUnitMode(bindings, unit, inScene);
    if (mode !== "track") frame.add(unit);
    if (mode !== "frame") track.add(unit);
  }
  const canSwitchCamera = track.size > 0 && frame.size > 0;
  const camera = !track.size ? "frame" : canSwitchCamera ? preferredCamera : "track";
  return {
    threeD: box === "both" ? preferredThreeD : box,
    camera,
    cameraUnits: camera === "track" ? track : frame,
    canSwitchThreeD: box === "both",
    canSwitchCamera,
  };
}
