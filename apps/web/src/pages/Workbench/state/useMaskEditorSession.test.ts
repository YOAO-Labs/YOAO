import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useMaskEditorSession } from "./useMaskEditorSession";

function renderVideoEditor() {
  return renderHook(
    ({ frameIndex, suspended }) =>
      useMaskEditorSession({
        width: 8,
        height: 8,
        sessionKey: {
          taskId: "clip",
          frameIndex,
          toolKey: "video:mask-track",
          selectionKey: "track",
          annotationVersion: 1,
        },
        suspended,
      }),
    { initialProps: { frameIndex: 59, suspended: false } },
  );
}

it("keeps a mask draft when playback returns to the same frame", () => {
  const { result, rerender } = renderVideoEditor();
  act(() =>
    result.current.materializeFromRle({ encoding: "coco_rle", size: [8, 8], counts: [0, 1, 63] }),
  );
  expect(result.current.phase).toBe("dirty");
  rerender({ frameIndex: 60, suspended: true });
  expect(result.current.phase).toBe("idle");
  rerender({ frameIndex: 59, suspended: false });
  expect(result.current.phase).toBe("dirty");
  expect(result.current.buffer?.countSet()).toBe(1);
});

it("opens only the paused mask frame and rejects the previous frame's late pixels", () => {
  const { result, rerender } = renderVideoEditor();
  const first = result.current;
  rerender({ frameIndex: 60, suspended: true });
  rerender({ frameIndex: 120, suspended: true });
  expect(result.current.acceptedSessionId).toBe(first.acceptedSessionId);
  rerender({ frameIndex: 120, suspended: false });
  expect(result.current.phase).toBe("loading");
  act(() => result.current.loadBlank(result.current.generation));
  act(() =>
    first.loadRle(first.generation, { encoding: "coco_rle", size: [8, 8], counts: [0, 64] }),
  );
  expect(result.current.phase).toBe("ready");
  expect(result.current.buffer?.countSet()).toBe(0);
});
