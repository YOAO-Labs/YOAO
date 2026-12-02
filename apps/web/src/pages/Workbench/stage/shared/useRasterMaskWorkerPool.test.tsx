import { StrictMode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RasterMaskWorkerPool } from "./rasterMaskWorkerPool";
import { useRasterMaskWorkerPool } from "./useRasterMaskWorkerPool";
import { useRasterResourceCoordinator } from "./useRasterResourceCoordinator";

describe("useRasterMaskWorkerPool", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("StrictMode 下标注与审核共用的任务资源可以挂载并在退出后释放", async () => {
    vi.stubGlobal("Worker", class {});
    const view = renderHook(
      () => {
        const resources = useRasterResourceCoordinator({ taskId: "task-1" });
        return useRasterMaskWorkerPool("task-1", resources);
      },
      { wrapper: StrictMode },
    );

    await act(async () => Promise.resolve());
    const pool = view.result.current!;
    expect(pool.getSnapshot().disposed).toBe(false);

    view.unmount();
    await act(async () => Promise.resolve());
    expect(pool.getSnapshot().disposed).toBe(true);
  });

  it("切换任务后只销毁旧池，保留新池", async () => {
    vi.stubGlobal("Worker", class {});
    const dispose = vi.spyOn(RasterMaskWorkerPool.prototype, "dispose");
    const view = renderHook(({ taskId }) => useRasterMaskWorkerPool(taskId), {
      initialProps: { taskId: "task-1" },
    });
    const first = view.result.current;

    view.rerender({ taskId: "task-2" });
    const second = view.result.current;
    await act(async () => Promise.resolve());

    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(dispose).toHaveBeenCalledTimes(1);

    view.unmount();
    await act(async () => Promise.resolve());
    expect(dispose).toHaveBeenCalledTimes(2);
  });
});
