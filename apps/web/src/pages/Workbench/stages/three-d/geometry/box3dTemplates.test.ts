import { describe, expect, it } from "vitest";

import {
  matchSemanticBox3DSize,
  readProjectClassSizeOverrides,
  resolveClassBox3DSize,
  writeProjectClassSizeOverride,
} from "./box3dTemplates";

describe("box3dTemplates", () => {
  it("resolves semantic presets for common LiDAR classes and falls back to project default", () => {
    const projectDefault: [number, number, number] = [4.0, 1.8, 1.6];
    expect(matchSemanticBox3DSize("pedestrian")).toEqual([0.7, 0.7, 1.7]);
    expect(matchSemanticBox3DSize("person")).toEqual([0.7, 0.7, 1.7]);
    expect(resolveClassBox3DSize("bus", projectDefault)).toEqual([11.0, 2.6, 3.3]);
    expect(resolveClassBox3DSize("custom_unknown_label", projectDefault)).toEqual(projectDefault);
  });

  it("prioritizes explicit per-project class overrides over semantic presets", () => {
    const projectId = "test-project-box3d-templates";
    const projectDefault: [number, number, number] = [4.0, 1.8, 1.6];
    const saved = writeProjectClassSizeOverride(projectId, "car", [4.9, 2.1, 1.75]);
    expect(readProjectClassSizeOverrides(projectId)).toEqual({ car: [4.9, 2.1, 1.75] });
    expect(resolveClassBox3DSize("car", projectDefault, saved)).toEqual([4.9, 2.1, 1.75]);
    const cleared = writeProjectClassSizeOverride(projectId, "car", null);
    expect(cleared).toEqual({});
  });
});
