import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useImageGpuAnnotationBackend } from "./useImageGpuAnnotationBackend";

it("keeps committed annotations out of Konva during GPU initialization and restores legacy on failure", () => {
  const selectedIds = new Set(["selected"]);
  const { result, rerender } = renderHook(
    ({ enabled }) => useImageGpuAnnotationBackend({ enabled, selectedId: "selected", selectedIds }),
    { initialProps: { enabled: true } },
  );
  expect(result.current.konvaAnnotationIds).toEqual(new Set());

  act(() => result.current.reportBackend("active"));
  expect(result.current.konvaAnnotationIds).toEqual(new Set(["selected"]));

  act(() => result.current.reportBackend("fallback"));
  expect(result.current.konvaAnnotationIds).toBeNull();

  rerender({ enabled: false });
  expect(result.current.konvaAnnotationIds).toBeNull();
  rerender({ enabled: true });
  expect(result.current.konvaAnnotationIds).toEqual(new Set());
  act(() => result.current.reportBackend("fallback"));
  expect(result.current.konvaAnnotationIds).toBeNull();
});

it("promotes live geometry and not the bulk selection into the interactive editor", () => {
  const selectedIds = new Set(Array.from({ length: 25_000 }, (_, index) => `shape-${index}`));
  const { result, rerender } = renderHook(
    ({ selectedIds: selection }) =>
      useImageGpuAnnotationBackend({
        enabled: true,
        selectedId: "shape-0",
        selectedIds: selection,
        draggedId: "shape-1",
        sliceSourceId: "shape-2",
        pending: new Map([["shape-3", {}]]),
        nudges: new Map([["shape-4", {}]]),
      }),
    { initialProps: { selectedIds } },
  );
  act(() => result.current.reportBackend("active"));
  expect(result.current.konvaAnnotationIds).toEqual(
    new Set(["shape-1", "shape-2", "shape-3", "shape-4"]),
  );
  rerender({ selectedIds: new Set(["shape-0"]) });
  expect(result.current.konvaAnnotationIds).toEqual(
    new Set(["shape-0", "shape-1", "shape-2", "shape-3", "shape-4"]),
  );
});
