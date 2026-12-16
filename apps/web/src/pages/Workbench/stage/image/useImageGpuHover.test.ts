import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useImageGpuHover } from "./useImageGpuHover";

function fixture() {
  vi.useFakeTimers();
  const container = { current: document.createElement("div") };
  const controller = {
    prepareHover: vi.fn(async (_signal: AbortSignal) => {}),
    probeHoverAtClient: vi.fn(async (): Promise<string | null> => "new"),
  };
  const view = renderHook(
    ({ enabled, tx, image }) =>
      useImageGpuHover(
        enabled ? controller : null,
        container,
        image,
        { scale: 1, tx, ty: 0 },
        { w: 800, h: 600 },
      ),
    { initialProps: { enabled: true, tx: 0, image: "a" } },
  );
  return { ...view, ...controller };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("waits for a settled viewport and skips inactive, hidden and unmounted stages", () => {
  const { rerender, unmount, prepareHover } = fixture();
  for (let tx = 1; tx <= 40; tx++) {
    vi.advanceTimersByTime(16);
    rerender({ enabled: true, tx, image: "a" });
  }
  expect(prepareHover).not.toHaveBeenCalled();
  vi.advanceTimersByTime(150);
  expect(prepareHover).toHaveBeenCalledOnce();
  const signal = prepareHover.mock.calls[0][0];
  expect(signal.aborted).toBe(false);
  rerender({ enabled: true, tx: 41, image: "a" });
  expect(signal.aborted).toBe(true);
  rerender({ enabled: false, tx: 41, image: "a" });
  vi.advanceTimersByTime(150);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  rerender({ enabled: true, tx: 41, image: "a" });
  vi.advanceTimersByTime(150);
  hidden.mockRestore();
  rerender({ enabled: true, tx: 41, image: "b" });
  unmount();
  vi.advanceTimersByTime(150);
  expect(prepareHover).toHaveBeenCalledOnce();
});

it("probes the last pointer per frame and discards late hits after motion, leave or image change", async () => {
  const { result, probeHoverAtClient, rerender } = fixture();
  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(17);
    });
  const hold = () => {
    let resolve!: (id: string) => void;
    probeHoverAtClient.mockImplementationOnce(
      () =>
        new Promise<string>((done) => {
          resolve = done;
        }),
    );
    result.current.probeHover(3, 4);
    return () => act(async () => resolve("old"));
  };
  const previous = hold();
  result.current.probeHover(7, 9);
  await tick();
  expect(probeHoverAtClient).toHaveBeenCalledOnce();
  expect(probeHoverAtClient).toHaveBeenCalledWith(7, 9, expect.anything());
  result.current.probeHover(10, 9);
  await tick();
  await previous();
  expect(result.current.hoveredGpuId).toBe("new");
  const leave = hold();
  await tick();
  act(() => result.current.clearHover());
  await leave();
  expect(result.current.hoveredGpuId).toBeNull();
  const beforeSwitch = hold();
  await tick();
  rerender({ enabled: true, tx: 0, image: "b" });
  await beforeSwitch();
  expect(result.current.hoveredGpuId).toBeNull();
  result.current.probeHover(1, 2);
  rerender({ enabled: true, tx: 3, image: "b" });
  await tick();
  expect(probeHoverAtClient).toHaveBeenCalledTimes(4);
});
