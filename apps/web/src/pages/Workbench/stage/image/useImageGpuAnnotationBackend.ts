import { useCallback, useMemo, useState } from "react";
import type { MediaGpuUnderlayProps } from "../../engine-gpu/MediaGpuUnderlay";

type ReportBackend = NonNullable<MediaGpuUnderlayProps["onVectorBackendChange"]>;
type Backend = Parameters<ReportBackend>[0];
const NO_KONVA_ANNOTATIONS: ReadonlySet<string> = new Set();

export function useImageGpuAnnotationBackend({
  enabled,
  selectedId,
  selectedIds,
  draggedId,
  sliceSourceId,
  nudges,
  pending,
}: {
  enabled: boolean;
  selectedId: string | null;
  selectedIds: ReadonlySet<string>;
  draggedId?: string;
  sliceSourceId?: string;
  nudges?: ReadonlyMap<string, unknown>;
  pending?: ReadonlyMap<string, unknown>;
}) {
  const [report, setReport] = useState<{ enabled: boolean; backend: Backend }>({
    enabled,
    backend: "initializing",
  });
  if (report.enabled !== enabled) setReport({ enabled, backend: "initializing" });
  const reportBackend = useCallback<ReportBackend>(
    (backend) => {
      if (!enabled) return;
      setReport((prev) => (prev.enabled && prev.backend !== backend ? { enabled, backend } : prev));
    },
    [enabled],
  );
  const backend = !enabled ? "fallback" : report.enabled ? report.backend : "initializing";
  const singleSelectedId = selectedIds.size === 1 ? selectedId : null;
  const promotedIds = useMemo(() => {
    if (!enabled) return NO_KONVA_ANNOTATIONS;
    if (!singleSelectedId && !draggedId && !sliceSourceId && !nudges?.size && !pending?.size) {
      return NO_KONVA_ANNOTATIONS;
    }
    const ids = new Set<string>();
    if (singleSelectedId) ids.add(singleSelectedId);
    if (draggedId) ids.add(draggedId);
    if (sliceSourceId) ids.add(sliceSourceId);
    if (nudges) for (const id of nudges.keys()) ids.add(id);
    if (pending) for (const id of pending.keys()) ids.add(id);
    return ids;
  }, [draggedId, enabled, nudges, pending, singleSelectedId, sliceSourceId]);
  const konvaAnnotationIds =
    backend === "fallback" ? null : backend === "active" ? promotedIds : NO_KONVA_ANNOTATIONS;
  return { backend, reportBackend, promotedIds, konvaAnnotationIds };
}
