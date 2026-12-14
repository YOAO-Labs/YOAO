import { describe, expect, it } from "vitest";
import type { SensorCalibration } from "@/types";
import type { SceneBox } from "./PointCloudScene";
import {
  pickProjectedBox,
  projectBoxesToCameraPixels,
  projectPointCloudToCameraPixels,
  resolveLiveProjectedWireframes,
} from "./Camera3DProjectionKonvaLayer";
import { createLiveDraftPsrStore } from "./liveDraftPsrStore";

const PINHOLE_CALIBRATION: SensorCalibration = {
  extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  intrinsic: [1000, 0, 640, 0, 1000, 360, 0, 0, 1],
};

function makeSceneBox(overrides: Partial<SceneBox> = {}): SceneBox {
  return {
    id: "box-1",
    center: [0, 0, 10],
    size: [2, 2, 2],
    rotation: [0, 0, 0],
    color: "#38bdf8",
    selected: false,
    label: "Car",
    ...overrides,
  };
}

describe("Camera3DProjectionKonvaLayer coordinate projection", () => {
  it("projects 3D box corners directly into natural image pixel coordinates", () => {
    const wireframes = projectBoxesToCameraPixels(
      [makeSceneBox()],
      PINHOLE_CALIBRATION,
      new Set(["box-1"]),
    );

    expect(wireframes).toHaveLength(1);
    const wf = wireframes[0];
    expect(wf.highlighted).toBe(true);
    expect(wf.edges).toHaveLength(12);
    expect(wf.frontFaceEdges).toHaveLength(4);
    expect(wf.frontFaceDiagonals).toHaveLength(2);

    const allX = wf.edges.flatMap(([x0, , x1]) => [x0, x1]);
    const allY = wf.edges.flatMap(([, y0, , y1]) => [y0, y1]);
    const expectedNearLeft = 640 + (1000 * -1) / 9;
    const expectedNearRight = 640 + (1000 * 1) / 9;
    const expectedNearTop = 360 + (1000 * -1) / 9;
    const expectedNearBottom = 360 + (1000 * 1) / 9;

    expect(Math.min(...allX)).toBeCloseTo(expectedNearLeft, 4);
    expect(Math.max(...allX)).toBeCloseTo(expectedNearRight, 4);
    expect(Math.min(...allY)).toBeCloseTo(expectedNearTop, 4);
    expect(Math.max(...allY)).toBeCloseTo(expectedNearBottom, 4);
    expect(wf.labelAnchor?.x).toBeCloseTo(expectedNearLeft, 4);
    expect(wf.labelAnchor?.y).toBeCloseTo(expectedNearTop, 4);
  });

  it("picks the smallest overlapping projection and ignores empty corners outside its silhouette", () => {
    const wires = projectBoxesToCameraPixels(
      [
        makeSceneBox({ id: "small", size: [1, 1, 1] }),
        makeSceneBox({ id: "large", rotation: [0, 0, Math.PI / 4] }),
      ],
      PINHOLE_CALIBRATION,
      new Set(),
    );
    expect(pickProjectedBox(wires, 640, 360)).toBe("small");
    expect(pickProjectedBox(wires, 740, 360)).toBe("large");
    expect(pickProjectedBox(wires, 770, 490)).toBeNull();
    expect(pickProjectedBox([], 640, 360)).toBeNull();
  });

  it("culls 3D boxes completely behind the camera", () => {
    const wireframes = projectBoxesToCameraPixels(
      [makeSceneBox({ id: "behind", center: [0, 0, -10] })],
      PINHOLE_CALIBRATION,
      new Set(),
    );
    expect(wireframes).toEqual([]);
  });

  it("projects in-frame LiDAR points into natural pixels and culls out-of-frame or behind-camera points", () => {
    const positions = new Float32Array([0, 0, 10, 1, -1, 10, 0, 0, -5, 100, 0, 10]);

    const projected = projectPointCloudToCameraPixels(
      positions,
      PINHOLE_CALIBRATION,
      100,
      1280,
      720,
    );

    expect(projected).toHaveLength(2);
    expect(projected[0].u).toBeCloseTo(640, 4);
    expect(projected[0].v).toBeCloseTo(360, 4);
    expect(projected[0].depth).toBeCloseTo(10, 4);
    expect(projected[1].u).toBeCloseTo(740, 4);
    expect(projected[1].v).toBeCloseTo(260, 4);

    expect(projectPointCloudToCameraPixels(positions, PINHOLE_CALIBRATION, 0, 1280, 720)).toEqual(
      [],
    );
  });

  it("replaces only the dragged box wireframe when resolving live draft PSR and supports entering view", () => {
    const boxA = makeSceneBox({ id: "box-a", center: [0, 0, 10] });
    const boxB = makeSceneBox({ id: "box-b", center: [0, 0, -10] });
    const base = projectBoxesToCameraPixels([boxA, boxB], PINHOLE_CALIBRATION, new Set(["box-a"]));
    expect(base).toHaveLength(1);

    const boxById = new Map([
      [boxA.id, boxA],
      [boxB.id, boxB],
    ]);

    const movedA = resolveLiveProjectedWireframes(
      base,
      { id: "box-a", psr: { center: [2, 0, 10], size: [2, 2, 2], rotation: [0, 0, 0] } },
      boxById,
      PINHOLE_CALIBRATION,
      new Set(["box-a"]),
    );
    expect(movedA).toHaveLength(1);
    expect(movedA[0].labelAnchor!.x).toBeGreaterThan(base[0].labelAnchor!.x + 150);

    const broughtBInView = resolveLiveProjectedWireframes(
      base,
      { id: "box-b", psr: { center: [-1, 0, 10], size: [2, 2, 2], rotation: [0, 0, 0] } },
      boxById,
      PINHOLE_CALIBRATION,
      new Set(["box-b"]),
    );
    expect(broughtBInView.map((w) => w.id)).toEqual(["box-a", "box-b"]);

    const store = createLiveDraftPsrStore();
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    store.set(null);
    expect(notifications).toBe(0);
    store.set({ id: "box-a", psr: { center: [1, 0, 10], size: [2, 2, 2], rotation: [0, 0, 0] } });
    expect(notifications).toBe(1);
    expect(store.get()?.id).toBe("box-a");
    unsubscribe();
    store.set(null);
    expect(notifications).toBe(1);
  });
});
