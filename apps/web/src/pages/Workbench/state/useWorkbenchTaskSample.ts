import { useEffect, useMemo } from "react";
import { getTabMetrics } from "@/stores/tabMetrics";

export function useWorkbenchTaskSample(
  taskId: string | undefined,
  annotations: readonly unknown[] | undefined,
) {
  const sample = useMemo(() => {
    const owner = getTabMetrics();
    if (!owner || !taskId || !annotations) return null;
    return { owner, taskId, annotationCount: annotations.length };
  }, [taskId, annotations]);

  useEffect(() => {
    if (!sample || sample.owner !== getTabMetrics()) return;
    sample.owner.lastTask = {
      taskId: sample.taskId,
      annotationCount: sample.annotationCount,
      sampledAt: Date.now(),
    };
  }, [sample]);
}
