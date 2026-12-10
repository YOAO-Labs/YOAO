import { beforeEach, describe, expect, it } from "vitest";
import { OpfsCacheEngine, computeOpfsQuotaBytes, createMemoryOpfsBackend } from "./opfsCacheEngine";
import {
  clearOpfsBinaryCache,
  deleteOpfsBinary,
  getOpfsBinaryCacheStats,
  readOpfsBinary,
  resetOpfsBinaryCacheForTests,
  writeOpfsBinary,
} from "./opfsBinaryCache";

describe("OpfsCacheEngine", () => {
  it("clamps storage quota to 20% within [64 MiB, 2 GiB]", () => {
    const mib = 1024 * 1024;
    expect(computeOpfsQuotaBytes(100 * mib)).toBe(64 * mib);
    expect(computeOpfsQuotaBytes(2000 * mib)).toBe(400 * mib);
    expect(computeOpfsQuotaBytes(50 * 1024 * mib)).toBe(2 * 1024 * mib);
    expect(computeOpfsQuotaBytes(null)).toBe(256 * mib);
  });

  it("evicts least-recently-used entries across namespaces when exceeding budget", () => {
    let clock = 100;
    const backend = createMemoryOpfsBackend();
    const engine = new OpfsCacheEngine(backend, 10, "memory", () => ++clock);

    expect(engine.put("image-tiles-v1", "tile-a", new Uint8Array([1, 2, 3, 4]))).toBe(true);
    expect(engine.put("video-chunks-v1", "chunk-b", new Uint8Array([5, 6, 7, 8]))).toBe(true);

    expect(Array.from(engine.get("image-tiles-v1", "tile-a") ?? [])).toEqual([1, 2, 3, 4]);

    expect(engine.put("pcd-decoded-v1", "pcd-c", new Uint8Array([9, 10, 11, 12]))).toBe(true);

    expect(engine.get("video-chunks-v1", "chunk-b")).toBeNull();
    expect(Array.from(engine.get("image-tiles-v1", "tile-a") ?? [])).toEqual([1, 2, 3, 4]);
    expect(Array.from(engine.get("pcd-decoded-v1", "pcd-c") ?? [])).toEqual([9, 10, 11, 12]);
    expect(engine.stats().evictions).toBe(1);
    expect(engine.stats().totalBytes).toBe(8);
  });

  it("isolates namespaces on clear and persists index metadata cleanly", () => {
    const backend = createMemoryOpfsBackend();
    const engine = new OpfsCacheEngine(backend, 1024, "opfs");
    engine.put("image-tiles-v1", "k1", new Uint8Array([1, 2]));
    engine.put("video-chunks-v1", "k1", new Uint8Array([3, 4]));

    engine.clear("image-tiles-v1");
    expect(engine.get("image-tiles-v1", "k1")).toBeNull();
    expect(Array.from(engine.get("video-chunks-v1", "k1") ?? [])).toEqual([3, 4]);

    const reloaded = new OpfsCacheEngine(backend, 1024, "opfs");
    expect(Array.from(reloaded.get("video-chunks-v1", "k1") ?? [])).toEqual([3, 4]);
  });
});

describe("opfsBinaryCache fallback", () => {
  beforeEach(() => {
    resetOpfsBinaryCacheForTests();
  });

  it("falls back transparently to memory LRU when OPFS/Worker is unavailable", async () => {
    const payload = new Uint8Array([11, 22, 33, 44]);
    expect(await writeOpfsBinary("image-tiles-v1", "digest-1", payload)).toBe(true);
    const hit = await readOpfsBinary("image-tiles-v1", "digest-1");
    expect(Array.from(hit ?? [])).toEqual([11, 22, 33, 44]);

    const stats = await getOpfsBinaryCacheStats();
    expect(stats.backend).toBe("memory");
    expect(stats.entryCount).toBe(1);
    expect(stats.hits).toBe(1);

    expect(await deleteOpfsBinary("image-tiles-v1", "digest-1")).toBe(true);
    expect(await readOpfsBinary("image-tiles-v1", "digest-1")).toBeNull();

    await writeOpfsBinary("video-chunks-v1", "chunk-1", payload);
    await clearOpfsBinaryCache();
    expect(await readOpfsBinary("video-chunks-v1", "chunk-1")).toBeNull();
  });
});
