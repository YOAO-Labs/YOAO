import { useCallback, useEffect, useRef, useState } from "react";

export interface UseVirtualInfiniteListOptions {
  itemCount: number;
  estimateSize?: number;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError?: boolean;
  fetchNextPage: () => unknown;
  resetKey?: string | number;
  scrollElementRef?: React.RefObject<HTMLElement | null>;
  enabled?: boolean;
}

export function useVirtualInfiniteList({
  itemCount,
  estimateSize = 56,
  hasNextPage,
  isFetchingNextPage,
  isFetchNextPageError = false,
  fetchNextPage,
  resetKey,
  scrollElementRef,
  enabled = true,
}: UseVirtualInfiniteListOptions) {
  const inFlightRef = useRef(false);
  const [sentinelNode, setSentinelNode] = useState<HTMLDivElement | null>(null);
  const prevResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (!isFetchingNextPage) {
      inFlightRef.current = false;
    }
  }, [isFetchingNextPage, itemCount]);

  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    inFlightRef.current = false;
    const scroller = scrollElementRef?.current;
    if (scroller) scroller.scrollTop = 0;
  }, [resetKey, scrollElementRef]);

  const triggerNextPage = useCallback(() => {
    if (!enabled || !hasNextPage || isFetchingNextPage || isFetchNextPageError) return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    void Promise.resolve(fetchNextPage()).finally(() => {
      inFlightRef.current = false;
    });
  }, [enabled, fetchNextPage, hasNextPage, isFetchNextPageError, isFetchingNextPage]);

  const handleVisibleRange = useCallback(
    (lastVisibleIndex: number, viewportHeight: number) => {
      if (itemCount === 0 || !hasNextPage) return;
      const safeEstimate = Math.max(16, estimateSize);
      const effectiveHeight = viewportHeight > 0 ? viewportHeight : 480;
      const prefetchAhead = Math.max(10, Math.ceil(effectiveHeight / safeEstimate) * 1.5);
      if (lastVisibleIndex >= itemCount - 1 - prefetchAhead) {
        triggerNextPage();
      }
    },
    [estimateSize, hasNextPage, itemCount, triggerNextPage],
  );

  const attachSentinel = useCallback((node: HTMLDivElement | null) => {
    setSentinelNode(node);
  }, []);

  useEffect(() => {
    const node = sentinelNode;
    if (!node || !enabled || !hasNextPage || isFetchingNextPage || isFetchNextPageError) return;
    if (typeof IntersectionObserver === "undefined") return;

    const root = scrollElementRef?.current ?? null;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          triggerNextPage();
        }
      },
      { root, rootMargin: "240px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [
    enabled,
    hasNextPage,
    isFetchNextPageError,
    isFetchingNextPage,
    itemCount,
    scrollElementRef,
    sentinelNode,
    triggerNextPage,
  ]);

  return {
    sentinelRef: attachSentinel,
    handleVisibleRange,
    triggerNextPage,
  };
}
