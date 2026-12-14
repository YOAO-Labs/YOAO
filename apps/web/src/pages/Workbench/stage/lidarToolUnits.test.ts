import { describe, expect, it } from "vitest";
import { lidarToolScopes } from "./lidarToolUnits";

const both = { enabled: true };
const frameOnly = { enabled: true, video_modes: { box: true, track: false } };
const trackOnly = { enabled: true, video_modes: { box: false, track: true } };

describe("LiDAR creation scopes", () => {
  it.each([
    { sceneMode: false, sceneId: "one-frame-scene" },
    { sceneMode: true, sceneId: null },
  ])("requires project and task scene context: %o", ({ sceneMode, sceneId }) => {
    const scopes = lidarToolScopes(
      { lidar_box_3d: trackOnly, bbox: trackOnly },
      sceneMode,
      sceneId,
      "track",
      "track",
    );
    expect(scopes).toEqual({
      threeD: "frame",
      camera: "frame",
      cameraUnits: new Set(["bbox"]),
      canSwitchThreeD: false,
      canSwitchCamera: false,
    });
  });

  it("keeps existing scene projects' 3D and camera selections independent", () => {
    const scopes = lidarToolScopes({ lidar_box_3d: both, bbox: both }, true, "s", "track", "frame");
    expect(scopes).toMatchObject({
      threeD: "track",
      camera: "frame",
      canSwitchThreeD: true,
      canSwitchCamera: true,
    });
  });

  it("shows only the camera tools enabled for the selected scope", () => {
    const bindings = {
      lidar_box_3d: frameOnly,
      bbox: trackOnly,
      region: frameOnly,
      rotated_bbox: both,
      polyline: both,
      keypoint: { enabled: false },
    };
    const track = lidarToolScopes(bindings, true, "s", "track", "track");
    expect(track.threeD).toBe("frame");
    expect(track.canSwitchThreeD).toBe(false);
    expect(track.cameraUnits).toEqual(new Set(["bbox", "rotated_bbox"]));
    expect(lidarToolScopes(bindings, true, "s", "frame", "frame").cameraUnits).toEqual(
      new Set(["region", "rotated_bbox", "polyline"]),
    );
  });

  it("forces track-only tools without exposing an empty frame mode", () => {
    const scopes = lidarToolScopes(
      { lidar_box_3d: trackOnly, keypoint: trackOnly },
      true,
      "s",
      "frame",
      "frame",
    );
    expect(scopes).toMatchObject({
      threeD: "track",
      camera: "track",
      canSwitchThreeD: false,
      canSwitchCamera: false,
    });
  });

  it("does not offer tracking for point masks or an unconfigured camera", () => {
    const scopes = lidarToolScopes({ point_mask_3d: both }, true, "s", "track", "track");
    expect(scopes.threeD).toBe("frame");
    expect(scopes.camera).toBe("frame");
    expect(scopes.canSwitchThreeD || scopes.canSwitchCamera).toBe(false);
  });
});
