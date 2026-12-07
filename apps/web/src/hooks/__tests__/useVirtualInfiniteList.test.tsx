import { renderHook, act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useVirtualInfiniteList } from "../useVirtualInfiniteList";

describe("useVirtualInfiniteList", () => {
  it("prefetches once when visible range enters the lookahead window and guards single-flight", () => {
    const fetchNextPage = vi.fn();
    const { result } = renderHook(() =>
      useVirtualInfiniteList({
        itemCount: 30,
        estimateSize: 50,
        hasNextPage: true,
        isFetchingNextPage: false,
        fetchNextPage,
      }),
    );

    act(() => result.current.handleVisibleRange(5, 400));
    expect(fetchNextPage).not.toHaveBeenCalled();

    act(() => {
      result.current.handleVisibleRange(22, 400);
      result.current.handleVisibleRange(23, 400);
    });
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it("suppresses automatic prefetch when isFetchNextPageError is true", () => {
    const fetchNextPage = vi.fn();
    const { result } = renderHook(() =>
      useVirtualInfiniteList({
        itemCount: 20,
        estimateSize: 50,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: true,
        fetchNextPage,
      }),
    );

    act(() => result.current.handleVisibleRange(19, 400));
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it("resets scrollTop to 0 when resetKey changes", () => {
    const scroller = { scrollTop: 320 } as HTMLElement;
    const scrollElementRef = { current: scroller };
    const { rerender } = renderHook(
      ({ resetKey }) =>
        useVirtualInfiniteList({
          itemCount: 20,
          hasNextPage: false,
          isFetchingNextPage: false,
          fetchNextPage: vi.fn(),
          resetKey,
          scrollElementRef,
        }),
      { initialProps: { resetKey: "all" } },
    );

    expect(scroller.scrollTop).toBe(320);
    rerender({ resetKey: "unread" });
    expect(scroller.scrollTop).toBe(0);
  });

  it("uses IntersectionObserver sentinel for short first pages", () => {
    let cb: IntersectionObserverCallback | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          cb = callback;
        }
        observe = observe;
        disconnect = disconnect;
        unobserve = vi.fn();
      },
    );

    try {
      const fetchNextPage = vi.fn();
      const div = document.createElement("div");
      const { result, rerender } = renderHook(
        ({ count }) =>
          useVirtualInfiniteList({
            itemCount: count,
            hasNextPage: true,
            isFetchingNextPage: false,
            fetchNextPage,
          }),
        { initialProps: { count: 4 } },
      );

      act(() => {
        result.current.sentinelRef(div);
      });
      rerender({ count: 5 });

      expect(observe).toHaveBeenCalledWith(div);
      act(() => {
        cb?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      });
      expect(fetchNextPage).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
