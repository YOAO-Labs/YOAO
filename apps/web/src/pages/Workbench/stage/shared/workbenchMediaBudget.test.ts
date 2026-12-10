import { beforeEach, describe, expect, it } from "vitest";
import { rasterResourceDeviceBudget, resourcePoolForCategory } from "./rasterResourceCoordinator";
import {
  createWorkbenchMediaBudget,
  registerExternalMediaCache,
  resetWorkbenchMediaBudgetForTests,
} from "./workbenchMediaBudget";

const MIB = 1024 * 1024;

describe("workbenchMediaBudget", () => {
  beforeEach(() => {
    resetWorkbenchMediaBudgetForTests();
  });

  it("classifies cross-modal categories into RAM and VRAM pools and reports split bytes", () => {
    expect(resourcePoolForCategory("video-chunk-bytes")).toBe("ram");
    expect(resourcePoolForCategory("video-decoded-bitmap")).toBe("vram");
    expect(resourcePoolForCategory("pointcloud-geometry")).toBe("vram");
    expect(resourcePoolForCategory("pointcloud-neighbor-geometry")).toBe("vram");
    expect(resourcePoolForCategory("pointcloud-camera-texture")).toBe("vram");

    const coordinator = createWorkbenchMediaBudget({
      budget: {
        tier: "standard",
        softBudgetBytes: 8 * MIB,
        hardBudgetBytes: 12 * MIB,
        vramBudgetBytes: 8 * MIB,
        hiddenFreezeMs: 1000,
      },
    });

    const ramRes = coordinator.tryReserve({
      owner: "video-chunks",
      category: "video-chunk-bytes",
      priority: 3,
      bytes: 2 * MIB,
      reconstructible: true,
      pinned: false,
    });
    const vramRes = coordinator.tryReserve({
      owner: "pcd-frames",
      category: "pointcloud-geometry",
      priority: 2,
      bytes: 4 * MIB,
      reconstructible: true,
      pinned: false,
    });
    expect(ramRes?.commit()).toBe(true);
    expect(vramRes?.commit()).toBe(true);

    const snap = coordinator.getSnapshot();
    expect(snap.ramCommittedBytes).toBe(2 * MIB);
    expect(snap.vramCommittedBytes).toBe(4 * MIB);
    expect(snap.vramBudgetBytes).toBe(8 * MIB);
    expect(snap.committedBytes).toBe(6 * MIB);

    coordinator.dispose();
  });

  it("evicts registered external cross-modal caches under hard-budget pressure", () => {
    const coordinator = createWorkbenchMediaBudget({
      budget: {
        ...rasterResourceDeviceBudget(4),
        softBudgetBytes: 6 * MIB,
        hardBudgetBytes: 10 * MIB,
        vramBudgetBytes: 6 * MIB,
      },
    });

    let pcdBytes = 6 * MIB;
    const pcdHandle = registerExternalMediaCache(coordinator, {
      owner: "pointcloud-asset-cache",
      category: "pointcloud-geometry",
      priority: 4,
      evictableBytes: () => pcdBytes,
      evict: (target) => {
        const freed = Math.min(pcdBytes, target);
        pcdBytes -= freed;
        pcdHandle.syncBytes(pcdBytes);
        return freed;
      },
    });
    pcdHandle.syncBytes(pcdBytes);
    expect(coordinator.getSnapshot().vramCommittedBytes).toBe(6 * MIB);

    const videoRes = coordinator.tryReserve({
      owner: "video-decoder",
      category: "video-decoded-bitmap",
      priority: 1,
      bytes: 6 * MIB,
      reconstructible: true,
      pinned: true,
    });
    expect(videoRes).not.toBeNull();
    expect(videoRes?.commit()).toBe(true);
    expect(pcdBytes).toBeLessThanOrEqual(4 * MIB);
    expect(coordinator.getSnapshot().evictedBytes).toBeGreaterThanOrEqual(2 * MIB);

    pcdHandle.dispose();
    coordinator.dispose();
  });
});
