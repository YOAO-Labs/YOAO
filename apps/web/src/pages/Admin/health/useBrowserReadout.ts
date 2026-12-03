import { useEffect, useRef, useState } from "react";
import type { TabMetrics } from "@/stores/tabMetrics";

const SAMPLE_MS = 1_000;
const WINDOW_MS = 60_000;
type Reading = number | "unsupported" | null;

interface BrowserReadout {
  fps: Reading;
  heapMiB: Reading;
  longTasks: Reading;
  apiP95Ms: number | null;
  reconnects: number;
}

function heapMiB(): Reading {
  const memory = "memory" in performance ? performance.memory : null;
  if (
    typeof memory !== "object" ||
    memory === null ||
    !("usedJSHeapSize" in memory) ||
    typeof memory.usedJSHeapSize !== "number"
  ) {
    return "unsupported";
  }
  return Math.round(memory.usedJSHeapSize / (1024 * 1024));
}

function observeLongTasks(record: (entries: PerformanceEntry[]) => void) {
  if (
    typeof PerformanceObserver === "undefined" ||
    !PerformanceObserver.supportedEntryTypes?.includes("longtask")
  ) {
    return null;
  }
  const observer = new PerformanceObserver((list) => record(list.getEntries()));
  try {
    observer.observe({ entryTypes: ["longtask"] });
    return observer;
  } catch {
    observer.disconnect();
    return null;
  }
}

export function useBrowserReadout(scope: TabMetrics, running: boolean, onSample: () => void) {
  const [readout, setReadout] = useState<BrowserReadout>(() => ({
    fps: null,
    heapMiB: null,
    longTasks: null,
    apiP95Ms: scope.apiP95Ms(),
    reconnects: scope.reconnects,
  }));
  const taskTimes = useRef<number[]>([]);

  useEffect(() => {
    if (!running) return;
    const startedAt = performance.now();
    let lastTick = startedAt;
    let frames = 0;
    let raf: number | null = null;
    function frame() {
      frames++;
      raf = requestAnimationFrame(frame);
    }
    if (typeof requestAnimationFrame === "function") raf = requestAnimationFrame(frame);

    const times = taskTimes.current;
    const record = (entries: PerformanceEntry[]) => {
      for (const entry of entries) {
        if (entry.startTime >= startedAt) times.push(entry.startTime);
      }
    };
    const observer = observeLongTasks(record);
    const timer = window.setInterval(() => {
      const now = performance.now();
      if (observer) record(observer.takeRecords());
      let expired = 0;
      while (expired < times.length && times[expired] <= now - WINDOW_MS) expired++;
      if (expired) times.splice(0, expired);
      setReadout({
        fps: raf === null ? "unsupported" : Math.round((frames * 1000) / (now - lastTick)),
        heapMiB: heapMiB(),
        longTasks: observer ? times.length : "unsupported",
        apiP95Ms: scope.apiP95Ms(),
        reconnects: scope.reconnects,
      });
      frames = 0;
      lastTick = now;
      onSample();
    }, SAMPLE_MS);
    return () => {
      window.clearInterval(timer);
      if (raf !== null) cancelAnimationFrame(raf);
      observer?.disconnect();
    };
  }, [scope, running, onSample]);
  return readout;
}
