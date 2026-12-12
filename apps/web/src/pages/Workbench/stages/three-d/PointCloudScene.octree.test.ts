import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { useAuthStore } from "@/stores/authStore";
import { encodePackedOctreeNodeV1 } from "../../engine-gpu/octreeCullCompute";
import type { AapPointCloudLodManifestV1 } from "../../engine-gpu/octreeCullCompute";
import { PointCloudScene } from "./PointCloudScene";
import type { PointCloudRendererSurface } from "./rendering/pointCloudRenderer";
import { usePointCloudScene } from "./usePointCloudScene";

vi.mock("./rendering/pointCloudRenderer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rendering/pointCloudRenderer")>();
  return {
    ...actual,
    createPointCloudRenderer: async (): Promise<PointCloudRendererSurface> => ({
      renderer: {
        domElement: document.createElement("canvas"),
        autoClear: false,
        setPixelRatio: vi.fn(),
        setSize: vi.fn(),
        setClearColor: vi.fn(),
        setScissorTest: vi.fn(),
        setScissor: vi.fn(),
        setViewport: vi.fn(),
        clearDepth: vi.fn(),
        clear: vi.fn(),
        compileAsync: vi.fn(async () => undefined),
        render: vi.fn(),
        dispose: vi.fn(),
      },
      status: {
        requestedMode: "webgl2-fallback",
        actualBackend: "webgl2-fallback",
        initMs: 1,
        fallbackReason: null,
      },
    }),
  };
});

function octreeFixture(id: string, x: number) {
  const bounds: [number, number, number, number, number, number] = [x, 0, 0, x, 0, 0];
  const bytes = encodePackedOctreeNodeV1({ bounds, positions: new Float32Array([x, 0, 0]) });
  const manifest: AapPointCloudLodManifestV1 = {
    schema_version: "aap-pointcloud-lod/v1",
    generation: 1,
    source_fingerprint: id,
    total_points: 10,
    axis_convention: "iso_8855",
    bounds: { min: [x, 0, 0], max: [x, 0, 0] },
    attributes: ["xyz"],
    node_format: "aap-pcnode-packed-v1",
    chunk_file: { content_id: id, sha256: id, size_bytes: bytes.byteLength, url: `/${id}.bin` },
    nodes: [
      {
        id: "r",
        parent: null,
        depth: 0,
        point_count: 1,
        spacing: 1,
        bounds,
        byte_offset: 0,
        byte_length: bytes.byteLength,
      },
    ],
  };
  return { manifest, bytes };
}

afterEach(() => {
  vi.restoreAllMocks();
  useAuthStore.getState().logout();
});

it("does not commit an older LOD manifest that arrives after the next frame", async () => {
  const oldFrame = octreeFixture("old-octree", 1);
  const nextFrame = octreeFixture("next-octree", 2);
  let finishOldManifest!: (response: Response) => void;
  const oldManifest = new Promise<Response>((resolve) => {
    finishOldManifest = resolve;
  });
  const oldFetch = vi.fn<typeof fetch>().mockReturnValue(oldManifest);
  const nextFetch = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(nextFrame.bytes, {
      status: 206,
      headers: {
        "Content-Range": `bytes 0-${nextFrame.bytes.length - 1}/${nextFrame.bytes.length}`,
      },
    }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const scene = await PointCloudScene.create(document.createElement("div"));
  try {
    const pending = scene.loadOctreeLodManifest("/old-octree.json", { fetchImpl: oldFetch });
    await scene.loadOctreeLodManifest(nextFrame.manifest, { fetchImpl: nextFetch });
    finishOldManifest(Response.json(oldFrame.manifest));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(Array.from(scene.getPointPositions() ?? [])).toEqual([2, 0, 0]);
    expect(oldFetch).toHaveBeenCalledTimes(1);
    expect(scene.getPointMaskSourceGeneration()).toBeNull();
    expect(scene.selectPointMaskInScreenRect(0, 0, 800, 600)).toBeNull();
    await expect(scene.selectPointMaskInScreenDiscAsync(400, 300, 100)).resolves.toBeNull();
  } finally {
    scene.dispose();
  }
});

it.each([true, false])(
  "publishes canonical readiness with LOD availability %s",
  async (available) => {
    const viewport = document.createElement("div");
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const scene = await PointCloudScene.create(viewport);
    vi.spyOn(PointCloudScene, "create").mockResolvedValue(scene);
    useAuthStore.getState().setAuth("token", {
      id: "task-reader",
      name: "Test",
      email: "test@example.net",
      role: "annotator",
      group_name: null,
      status: "active",
      created_at: "",
    });
    const pointCloudUrl = "https://original.invalid/frame.pcd";
    const pointCloudLodUrl = "/api/v1/tasks/task-a/point-cloud/lod";
    const { manifest, bytes } = octreeFixture("active-octree", 3);
    const chunkUrl = `${pointCloudLodUrl}/chunks/${"a".repeat(64)}`;
    const fetchLod = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (!available) return new Response(null, { status: 404 });
      if (url === `${location.origin}${pointCloudLodUrl}`) {
        return Response.json({
          ...manifest,
          chunk_file: { ...manifest.chunk_file, url: chunkUrl },
        });
      }
      if (url === `${location.origin}${chunkUrl}`) {
        return new Response(bytes, {
          status: 206,
          headers: { "Content-Range": `bytes 0-${bytes.length - 1}/${bytes.length}` },
        });
      }
      throw new Error("Unexpected asset request");
    });
    const fallback = { totalPoints: 5, renderedPoints: 5, decimated: false, decimateStride: 1 };
    const loadPcd = vi.spyOn(scene, "loadPcd").mockResolvedValue(fallback);
    const testSceneRef: { current: PointCloudScene | null } = { current: null };
    const { result, unmount } = renderHook(() =>
      usePointCloudScene({
        viewportRef: { current: viewport },
        sceneRef: testSceneRef,
        pcdDecimate: 100,
        rendererMode: "webgl2-fallback",
        pointSize: 2,
        showGrid: false,
        showAxisGizmo: false,
        cameraDamping: 0,
        persistCameraView: false,
        pointCloudUrl,
        pointCloudTaskId: "task-a",
        pointCloudLodUrl,
        continuityKey: "scene",
        axisConvention: "iso_8855",
        boxes: [],
        selectedId: null,
        selectedPsrEditable: false,
        pointcloudCamera: null,
        onWorkbenchLayoutChange: vi.fn(),
        onViewModeChange: vi.fn(),
        onTransformCommit: vi.fn(),
        onTransformPreview: vi.fn(),
      }),
    );
    try {
      await waitFor(() => expect(result.current.loadedPointCloudUrl).toBe(pointCloudUrl));
      expect(fetchLod).toHaveBeenCalledWith(
        `${location.origin}${pointCloudLodUrl}`,
        expect.any(Object),
      );
      expect(result.current).toMatchObject({
        stats: available ? { totalPoints: 10, renderedPoints: 1 } : fallback,
        isLoading: false,
        loadError: null,
      });
      if (available) {
        expect(loadPcd).not.toHaveBeenCalled();
        expect(Array.from(scene.getPointPositions() ?? [])).toEqual([3, 0, 0]);
      } else {
        expect(loadPcd).toHaveBeenCalledWith(pointCloudUrl, "iso_8855", expect.any(Object));
      }
    } finally {
      unmount();
    }
  },
);
