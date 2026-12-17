import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueueText } from "./QueueRow";

describe("QueueText", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const originalCreateRange = document.createRange;

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    document.createRange = originalCreateRange;
  });

  it("renders a pointer-events-none aria-hidden overlay when middle-truncating long text", () => {
    let callback: ResizeObserverCallback | null = null;
    class ImmediateResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callback = cb;
      }
      observe() {
        callback?.([], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = ImmediateResizeObserver as unknown as typeof ResizeObserver;

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute("title")) {
        return {
          width: 80,
          height: 18,
          top: 0,
          left: 0,
          right: 80,
          bottom: 18,
          x: 0,
          y: 0,
          toJSON() {},
        };
      }
      if (this.textContent === "…") {
        return {
          width: 10,
          height: 18,
          top: 0,
          left: 0,
          right: 10,
          bottom: 18,
          x: 0,
          y: 0,
          toJSON() {},
        };
      }
      return {
        width: 180,
        height: 18,
        top: 0,
        left: 0,
        right: 180,
        bottom: 18,
        x: 0,
        y: 0,
        toJSON() {},
      };
    });

    document.createRange = (() => {
      let start = 0;
      let end = 0;
      return {
        setStart(_node: Node, offset: number) {
          start = offset;
        },
        setEnd(_node: Node, offset: number) {
          end = offset;
        },
        getBoundingClientRect() {
          const width = Math.max(0, end - start) * 8;
          return {
            width,
            height: 18,
            top: 0,
            left: 0,
            right: width,
            bottom: 18,
            x: 0,
            y: 0,
            toJSON() {},
          };
        },
      };
    }) as unknown as typeof document.createRange;

    const { container } = render(<QueueText text="e2e-lidar-b479a3-1.pcd" />);
    const source = screen.getByText("e2e-lidar-b479a3-1.pcd");
    expect(source).toHaveClass("opacity-0");
    expect(source).toHaveClass("min-w-0");
    expect(source).toHaveClass("overflow-hidden");
    expect(source).not.toHaveClass("shrink-0");
    const overlay = container.querySelector('span[aria-hidden="true"].absolute.inset-x-0.top-0');
    expect(overlay).not.toBeNull();
    expect(overlay).toHaveClass("pointer-events-none");
  });
});
