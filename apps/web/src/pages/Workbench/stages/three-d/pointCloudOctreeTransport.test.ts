import { describe, expect, it, vi } from "vitest";

import type {
  AapPointCloudLodManifestV1,
  AapPointCloudLodNodeV1,
} from "../../engine-gpu/octreeCullCompute";
import { useAuthStore } from "@/stores/authStore";
import {
  createTaskPointCloudLodFetcher,
  loadOctreeLodNodeBytes,
  loadOctreeLodNodes,
} from "./pointCloudAssetCache";

function fixture(contentId: string) {
  const node: AapPointCloudLodNodeV1 = {
    id: "root",
    parent: null,
    depth: 0,
    point_count: 1,
    spacing: 0,
    bounds: [0, 0, 0, 1, 1, 1],
    byte_offset: 8,
    byte_length: 8,
  };
  const manifest: AapPointCloudLodManifestV1 = {
    schema_version: "aap-pointcloud-lod/v1",
    generation: 1,
    source_fingerprint: contentId,
    total_points: 1,
    axis_convention: "iso_8855",
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    attributes: ["xyz"],
    node_format: "aap-pcnode-packed-v1",
    chunk_file: { content_id: contentId, sha256: contentId, size_bytes: 16, url: "/chunk" },
    nodes: [node],
  };
  return { manifest, node };
}

function batchFixture(id: string) {
  const { manifest, node } = fixture(id);
  const nodes = Array.from({ length: 20 }, (_, i) => ({
    ...node,
    id: String(i),
    byte_offset: i * 8,
  }));
  return {
    manifest: { ...manifest, nodes, chunk_file: { ...manifest.chunk_file, size_bytes: 160 } },
    nodes,
  };
}

it("bounds active ranges, preserves selection order when reads finish out of order", async () => {
  const { manifest, nodes } = batchFixture("ordered");
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pending = 0,
    peak = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
    const range = (init?.headers as Record<string, string>).Range.slice(6);
    const index = parseInt(range, 10) / 8;
    pending++;
    peak = Math.max(peak, pending);
    if (index === 0) await first;
    else await new Promise((resolve) => setTimeout(resolve, 2));
    pending--;
    return new Response(new Uint8Array(8).fill(index), {
      status: 206,
      headers: { "Content-Range": `bytes ${range}/160` },
    });
  });
  const loaded = loadOctreeLodNodes(manifest, nodes, { fetchImpl });
  await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(20));
  release();
  const slices = await loaded;
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(6);
  expect(slices.map((s) => s.packedBytes[0])).toEqual(nodes.map((n) => Number(n.id)));
});

it("cancels pending ranges and never starts queued nodes after changing views", async () => {
  const { manifest, nodes } = batchFixture("cancel");
  const signals: AbortSignal[] = [];
  const fetchImpl = vi.fn<typeof fetch>(
    (_, init) =>
      new Promise((_, reject) => {
        const signal = init!.signal!;
        signals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const controller = new AbortController();
  const pending = loadOctreeLodNodes(manifest, nodes, { fetchImpl, signal: controller.signal });
  await vi.waitFor(() => expect(signals).toHaveLength(6));
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchImpl).toHaveBeenCalledTimes(6);
  expect(signals.every((s) => s.aborted)).toBe(true);
});

it("authenticates the task's exact LOD routes and rejects foreign chunks and retired sessions", async () => {
  const path = "/api/v1/tasks/task-1/point-cloud/lod";
  const query = "?source_content_id=source&source_sha256=sha";
  const chunk = `${path}/chunks/${"a".repeat(64)}${query}`;
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 206 }));
  useAuthStore.getState().setAuth("test-token", {
    id: "test-id",
    name: "Test",
    email: "test@example.net",
    created_at: "",
    group_name: null,
    role: "annotator",
    status: "active",
  });
  try {
    const fetchLod = createTaskPointCloudLodFetcher(`${path}${query}`, "task-1");
    await fetchLod(chunk, { headers: { Range: "bytes=0-7" } });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(`${location.origin}${chunk}`);
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toEqual({ Authorization: "Bearer test-token", Range: "bytes=0-7" });

    await expect(fetchLod(`https://foreign.invalid${chunk}`, { headers: {} })).rejects.toThrow();
    await expect(fetchLod(chunk.replace("task-1", "task-2"), { headers: {} })).rejects.toThrow();
    useAuthStore.getState().logout();
    await expect(fetchLod(chunk, { headers: {} })).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
    useAuthStore.getState().logout();
  }
});

describe("octree range reads", () => {
  it.each([
    [200, null],
    [206, "bytes 0-7/16"],
    [206, "bytes 8-15/17"],
  ])("rejects HTTP %i with range %s before reading the body", async (status, contentRange) => {
    const { manifest, node } = fixture(`wrong-range-${status}-${contentRange}`);
    const response = new Response(new Uint8Array(status === 200 ? 16 : 8), {
      status,
      headers: contentRange ? { "Content-Range": contentRange } : undefined,
    });
    const readBody = vi.spyOn(response, "arrayBuffer");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    await expect(loadOctreeLodNodeBytes(manifest, node, { fetchImpl })).rejects.toThrow();
    expect(readBody).not.toHaveBeenCalled();
  });

  it("reads the bytes for the exact requested range", async () => {
    const { manifest, node } = fixture("valid-range");
    const bytes = new Uint8Array([9, 4, 7, 3, 2, 1, 0, 6]);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      expect(init?.headers).toEqual({ Range: "bytes=8-15" });
      return new Response(bytes, { status: 206, headers: { "Content-Range": "bytes 8-15/16" } });
    });
    await expect(loadOctreeLodNodeBytes(manifest, node, { fetchImpl })).resolves.toEqual({
      bytes,
      source: "range-http",
    });
  });
});
