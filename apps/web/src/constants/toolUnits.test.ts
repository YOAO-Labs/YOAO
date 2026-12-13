import { describe, expect, it } from "vitest";
import {
  CAMERA_2D_VECTOR_TOOL_UNIT_IDS,
  THREE_D_TOOL_UNIT_IDS,
  TOOL_UNIT_GROUPS,
  defaultEnabledUnits,
  orderedToolUnitsForDataType,
  toolUnitDisplayLabel,
} from "./toolUnits";

describe("TOOL_UNIT_GROUPS multimodal lidar support", () => {
  it("exposes all 5 2D vector tool units alongside 3D units on lidar projects", () => {
    const lidarUnits = TOOL_UNIT_GROUPS.filter((group) => group.dataTypes.includes("lidar")).map(
      (group) => group.id,
    );
    for (const unitId of [...THREE_D_TOOL_UNIT_IDS, ...CAMERA_2D_VECTOR_TOOL_UNIT_IDS]) {
      expect(lidarUnits).toContain(unitId);
    }
  });

  it("keeps defaultEnabledUnits('lidar') strictly backward-compatible with 3D-only defaults", () => {
    expect(defaultEnabledUnits("lidar")).toEqual(["lidar_box_3d", "point_mask_3d"]);
  });

  it("orders 3D tool units ahead of optional 2D camera vector units for lidar projects", () => {
    const orderedIds = orderedToolUnitsForDataType("lidar").map((group) => group.id);
    expect(orderedIds.slice(0, 2)).toEqual(["lidar_box_3d", "point_mask_3d"]);
    expect(new Set(orderedIds.slice(2))).toEqual(new Set(CAMERA_2D_VECTOR_TOOL_UNIT_IDS));
  });

  it("displays region as polygon-only label on lidar projects", () => {
    expect(toolUnitDisplayLabel("region", "区域 (polygon + mask)", "lidar")).toBe(
      "多边形 (polygon)",
    );
    expect(toolUnitDisplayLabel("region", "区域 (polygon + mask)", "image")).toBe(
      "区域 (polygon + mask)",
    );
  });
});
