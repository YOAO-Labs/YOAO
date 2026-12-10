import { describe, expect, it } from "vitest";
import { syncStableSceneTrackNumbers } from "./sceneTrackNumbers";

describe("syncStableSceneTrackNumbers", () => {
  it("assigns deterministic scene-wide numbers ordered by first frame and preserves them across frames", () => {
    const registry = new Map<string, number>();
    const sceneTracks = [
      { track_id: "trk-late", spans: [{ start_frame: 5, end_frame: 9 }] },
      { track_id: "trk-early-b", spans: [{ start_frame: 0, end_frame: 4 }] },
      { track_id: "trk-early-a", spans: [{ start_frame: 0, end_frame: 8 }] },
    ];

    const frame0 = syncStableSceneTrackNumbers(registry, sceneTracks, [
      "trk-early-b",
      "trk-early-a",
    ]);
    expect(frame0.get("trk-early-a")).toBe(1);
    expect(frame0.get("trk-early-b")).toBe(2);
    expect(frame0.get("trk-late")).toBe(3);

    const frame6 = syncStableSceneTrackNumbers(registry, sceneTracks, ["trk-late"]);
    expect(frame6.get("trk-late")).toBe(3);

    const frame7 = syncStableSceneTrackNumbers(registry, sceneTracks, ["trk-late", "trk-new"]);
    expect(frame7.get("trk-late")).toBe(3);
    expect(frame7.get("trk-new")).toBe(4);
  });

  it("keeps monotonic numbers even without scene track metadata when tracks exit frames", () => {
    const registry = new Map<string, number>();
    syncStableSceneTrackNumbers(registry, null, ["trk-a", "trk-b"]);
    expect(registry.get("trk-a")).toBe(1);
    expect(registry.get("trk-b")).toBe(2);

    syncStableSceneTrackNumbers(registry, null, ["trk-b"]);
    expect(registry.get("trk-b")).toBe(2);
  });
});
