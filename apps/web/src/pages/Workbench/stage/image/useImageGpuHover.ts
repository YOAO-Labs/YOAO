import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { GpuStagePickController } from "../../engine-gpu/unifiedGpuExperiment";
import type { Viewport } from "../../state/useViewportTransform";

interface HoverProbe {
  clientX: number;
  clientY: number;
  rafId: number | null;
}

export function useImageGpuHover(
  controller: Pick<GpuStagePickController, "prepareHover" | "probeHoverAtClient"> | null,
  container: RefObject<HTMLDivElement | null>,
  imageIdentity: string,
  vp: Viewport,
  size: { w: number; h: number },
) {
  const [hoveredGpuId, setHoveredGpuId] = useState<string | null>(null);
  const pending = useRef<HoverProbe | null>(null);

  const cancel = useCallback(() => {
    const probe = pending.current;
    pending.current = null;
    if (probe && probe.rafId !== null) window.cancelAnimationFrame(probe.rafId);
  }, []);

  useLayoutEffect(() => {
    setHoveredGpuId(null);
    if (!controller) return;
    let preparation: AbortController | undefined;
    const timer = window.setTimeout(() => {
      if (document.hidden) return;
      preparation = new AbortController();
      void controller.prepareHover(preparation.signal).catch((error) => {
        if (!preparation?.signal.aborted) console.warn("GPU hover map preparation failed", error);
      });
    }, 100);
    return () => {
      window.clearTimeout(timer);
      preparation?.abort();
      cancel();
    };
  }, [controller, imageIdentity, vp.scale, vp.tx, vp.ty, size.w, size.h, cancel]);

  function probeHover(clientX: number, clientY: number) {
    if (!controller) return;
    const current = pending.current;
    if (current && current.rafId !== null) {
      current.clientX = clientX;
      current.clientY = clientY;
      return;
    }
    const probe: HoverProbe = { clientX, clientY, rafId: null };
    pending.current = probe;
    probe.rafId = window.requestAnimationFrame(() => {
      probe.rafId = null;
      const rect = container.current?.getBoundingClientRect();
      if (!rect) return;
      void controller.probeHoverAtClient(probe.clientX, probe.clientY, rect).then(
        (id) => {
          if (pending.current === probe) setHoveredGpuId(id);
        },
        (error) => {
          if (pending.current === probe) {
            setHoveredGpuId(null);
            console.warn("GPU hover probe failed", error);
          }
        },
      );
    });
  }

  function clearHover() {
    cancel();
    setHoveredGpuId(null);
  }

  return { hoveredGpuId, probeHover, clearHover };
}
