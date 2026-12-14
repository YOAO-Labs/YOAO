import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { cameraTrackIconId, StaticToolIcon } from "@/components/ui/WorkbenchToolIcon";
import {
  getToolUnitGroup,
  supportsSceneTrack,
  type ProjectDataType,
  type ToolUnitId,
} from "@/constants/toolUnits";
import type { ToolBinding } from "@/api/projects";

type Modes = Required<NonNullable<ToolBinding["video_modes"]>>;
type ModeOption = "both" | "box" | "track";

export function ToolAnnotationModes({
  dataType,
  sceneMode,
  unit,
  modes,
  disabled,
  onChange,
}: {
  dataType: ProjectDataType;
  sceneMode: boolean;
  unit: ToolUnitId;
  modes?: ToolBinding["video_modes"];
  disabled: boolean;
  onChange: (modes: Modes) => void;
}) {
  if (dataType === "lidar" && supportsSceneTrack(unit)) {
    if (!sceneMode) {
      return (
        <span className="text-xs text-muted-foreground">仅单帧。轨迹标注需要 Scene 模式。</span>
      );
    }
  } else if (dataType !== "video" || !["bbox", "region", "polyline"].includes(unit)) {
    return null;
  }

  const group = getToolUnitGroup(unit);
  const frameIcon = dataType === "lidar" ? group?.icon : undefined;
  const trackIcon =
    frameIcon === "3d-box" ? "3d-box-track" : frameIcon && cameraTrackIconId(frameIcon);
  const value = modes?.track === false ? "box" : modes?.box === false ? "track" : "both";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground">标注方式</span>
      <SegmentedControl<ModeOption>
        aria-label={`${group?.label ?? unit}标注方式`}
        size="sm"
        disabled={disabled}
        value={value}
        onValueChange={(next) => {
          if (next) onChange({ box: next !== "track", track: next !== "box" });
        }}
      >
        <SegmentedControlItem value="both" disabled={disabled}>
          单帧与轨迹
        </SegmentedControlItem>
        <SegmentedControlItem value="box" disabled={disabled}>
          {frameIcon && <StaticToolIcon id={frameIcon} />}
          仅单帧
        </SegmentedControlItem>
        <SegmentedControlItem value="track" disabled={disabled}>
          {trackIcon && (
            <StaticToolIcon id={trackIcon} group={unit === "lidar_box_3d" ? "threed" : "track"} />
          )}
          仅轨迹
        </SegmentedControlItem>
      </SegmentedControl>
    </div>
  );
}
