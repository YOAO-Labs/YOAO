import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import type { PredictTestNormalizedItem } from "@/api/ml-backends";
import { tasksApi } from "@/api/tasks";
import { Icon } from "@/components/ui/Icon";
import { useElementStyle } from "@/components/ui/useElementStyle";
import {
  useWorkbenchImageSource,
  workbenchImagePreviewUrl,
} from "@/pages/Workbench/stage/useWorkbenchImageSource";
import type { TaskResponse } from "@/types";
import {
  resolvePreviewClassMatch,
  type ClassMatchKind,
  type ProjectClassesConfigMap,
} from "./PreannotateClassMappingSummary";

interface OverlayRect {
  kind: "bbox";
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  score: number | null;
  matchKind: ClassMatchKind;
}

interface OverlayPolygon {
  kind: "polygon" | "polyline";
  points: Array<[number, number]>;
  label: string;
  score: number | null;
  matchKind: ClassMatchKind;
  anchorX: number;
  anchorY: number;
}

type ParsedOverlayShape = OverlayRect | OverlayPolygon;

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parsePoints(raw: unknown): Array<[number, number]> {
  if (!Array.isArray(raw)) return [];
  const out: Array<[number, number]> = [];
  for (const pt of raw) {
    if (Array.isArray(pt) && pt.length >= 2) {
      const x = asFiniteNumber(pt[0]);
      const y = asFiniteNumber(pt[1]);
      if (x != null && y != null) out.push([x, y]);
    }
  }
  return out;
}

function parseOverlayShapes(
  items: readonly PredictTestNormalizedItem[],
  projectClassesConfig: ProjectClassesConfigMap | undefined,
): { shapes: ParsedOverlayShape[]; maskCount: number } {
  const shapes: ParsedOverlayShape[] = [];
  let maskCount = 0;

  for (const item of items) {
    const geom = item.geometry;
    if (!geom || typeof geom !== "object") continue;
    const geomType = typeof geom.type === "string" ? geom.type : "";
    const match = resolvePreviewClassMatch(item.class_name, projectClassesConfig);
    const score = typeof item.confidence === "number" ? item.confidence : null;

    if (geomType === "raster_mask") {
      maskCount += 1;
      const bbox = Array.isArray(geom.bbox) ? geom.bbox : null;
      if (bbox && bbox.length >= 4) {
        const x = asFiniteNumber(bbox[0]);
        const y = asFiniteNumber(bbox[1]);
        const w = asFiniteNumber(bbox[2]);
        const h = asFiniteNumber(bbox[3]);
        if (x != null && y != null && w != null && h != null) {
          shapes.push({
            kind: "bbox",
            x,
            y,
            w,
            h,
            label: match.displayLabel,
            score,
            matchKind: match.kind,
          });
        }
      }
      continue;
    }

    if (geomType === "bbox") {
      const x = asFiniteNumber(geom.x);
      const y = asFiniteNumber(geom.y);
      const w = asFiniteNumber(geom.w);
      const h = asFiniteNumber(geom.h);
      if (x != null && y != null && w != null && h != null) {
        shapes.push({
          kind: "bbox",
          x,
          y,
          w,
          h,
          label: match.displayLabel,
          score,
          matchKind: match.kind,
        });
      }
      continue;
    }

    if (geomType === "rotated_bbox") {
      const cx = asFiniteNumber(geom.cx);
      const cy = asFiniteNumber(geom.cy);
      const w = asFiniteNumber(geom.w);
      const h = asFiniteNumber(geom.h);
      if (cx != null && cy != null && w != null && h != null) {
        shapes.push({
          kind: "bbox",
          x: cx - w / 2,
          y: cy - h / 2,
          w,
          h,
          label: match.displayLabel,
          score,
          matchKind: match.kind,
        });
      }
      continue;
    }

    if (geomType === "polygon" || geomType === "polyline") {
      const points = parsePoints(geom.points);
      if (points.length >= 2) {
        let minX = points[0][0];
        let minY = points[0][1];
        for (const [px, py] of points) {
          if (px < minX) minX = px;
          if (py < minY) minY = py;
        }
        shapes.push({
          kind: geomType,
          points,
          label: match.displayLabel,
          score,
          matchKind: match.kind,
          anchorX: minX,
          anchorY: minY,
        });
      }
      continue;
    }

    if (
      geomType === "video_track_bbox" &&
      Array.isArray(geom.keyframes) &&
      geom.keyframes.length > 0
    ) {
      const first = geom.keyframes[0] as Record<string, unknown> | undefined;
      const x = asFiniteNumber(first?.x);
      const y = asFiniteNumber(first?.y);
      const w = asFiniteNumber(first?.w);
      const h = asFiniteNumber(first?.h);
      if (x != null && y != null && w != null && h != null) {
        shapes.push({
          kind: "bbox",
          x,
          y,
          w,
          h,
          label: match.displayLabel,
          score,
          matchKind: match.kind,
        });
      }
    }
  }

  return { shapes, maskCount };
}

interface Props {
  sampleTask: TaskResponse | null;
  loading: boolean;
  error: string | null;
  isVideo: boolean;
  frameIndex?: number;
  visibleItems: readonly PredictTestNormalizedItem[];
  projectClassesConfig: ProjectClassesConfigMap | undefined;
}

export function PreannotateSampleOverlay({
  sampleTask,
  loading,
  error,
  isVideo,
  frameIndex = 0,
  visibleItems,
  projectClassesConfig,
}: Props) {
  const imageSource = useWorkbenchImageSource(
    !isVideo && sampleTask ? sampleTask : undefined,
    undefined,
    !isVideo && sampleTask ? sampleTask.id : null,
  );

  const videoFrameQ = useQuery({
    queryKey: ["preannotate-video-preview-frame", sampleTask?.id ?? "", frameIndex],
    queryFn: ({ signal }) =>
      tasksApi.getVideoFrame(
        sampleTask!.id,
        frameIndex,
        { format: "jpeg", width: 1024 },
        { signal },
      ),
    enabled: Boolean(isVideo && sampleTask?.id),
    refetchInterval: (query) => (query.state.data?.status === "pending" ? 2000 : false),
    staleTime: 60_000,
  });

  const mediaUrl = isVideo
    ? videoFrameQ.data?.status === "ready"
      ? (videoFrameQ.data.url ?? null)
      : null
    : workbenchImagePreviewUrl(imageSource.source);

  const mediaPending = isVideo
    ? videoFrameQ.isLoading || videoFrameQ.data?.status === "pending"
    : Boolean(imageSource.contentPending);

  const { shapes, maskCount } = useMemo(
    () => parseOverlayShapes(visibleItems, projectClassesConfig),
    [visibleItems, projectClassesConfig],
  );

  if (loading) {
    return (
      <div className="flex aspect-video w-full items-center justify-center rounded-md border border-border bg-muted text-xs text-muted-foreground">
        正在抽取预览样本…
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex aspect-video w-full flex-col items-center justify-center gap-1 rounded-md border border-border bg-muted px-(--sc-pad-box-x) text-center text-xs text-status-danger">
        <Icon name="warning" size={16} />
        <span>{error}</span>
      </div>
    );
  }

  if (!sampleTask) {
    return (
      <div className="flex aspect-video w-full flex-col items-center justify-center gap-1.5 rounded-md border border-dashed border-border bg-muted/50 px-(--sc-pad-box-x) text-center text-xs text-muted-foreground">
        <Icon name="image" size={18} />
        <span>勾选左侧任意批次或指定任务后，可在此实时试跑单张样本。</span>
      </div>
    );
  }

  return (
    <div
      data-testid="preannotate-sample-overlay"
      className="relative aspect-video w-full overflow-hidden rounded-md border border-border bg-muted"
    >
      {mediaUrl ? (
        <img
          src={mediaUrl}
          alt={sampleTask.file_name}
          className="h-full w-full object-fill select-none"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
          {mediaPending ? "正在准备样本画面…" : "样本预览暂不可用"}
        </div>
      )}

      {shapes.length > 0 && (
        <svg
          aria-label={`试跑检出叠加（${shapes.length} 项）`}
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 h-full w-full"
        >
          {shapes.map((shape, idx) => {
            const stroke =
              shape.matchKind === "unmatched" ? "var(--sc-status-caution)" : "var(--sc-primary)";
            const dash = shape.matchKind === "unmatched" ? "0.015 0.01" : undefined;
            if (shape.kind === "bbox") {
              return (
                <rect
                  key={idx}
                  x={shape.x}
                  y={shape.y}
                  width={shape.w}
                  height={shape.h}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={0.005}
                  strokeDasharray={dash}
                />
              );
            }
            const pointsAttr = shape.points.map(([x, y]) => `${x},${y}`).join(" ");
            return shape.kind === "polygon" ? (
              <polygon
                key={idx}
                points={pointsAttr}
                fill="none"
                stroke={stroke}
                strokeWidth={0.005}
                strokeDasharray={dash}
              />
            ) : (
              <polyline
                key={idx}
                points={pointsAttr}
                fill="none"
                stroke={stroke}
                strokeWidth={0.005}
                strokeDasharray={dash}
              />
            );
          })}
        </svg>
      )}

      {shapes.length > 0 && (
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          {shapes.slice(0, 24).map((shape, idx) => (
            <OverlayLabelChip key={idx} shape={shape} />
          ))}
        </div>
      )}

      {maskCount > 0 && (
        <span className="pointer-events-none absolute right-2 bottom-2 rounded-full border border-border bg-popover/90 px-2 py-0.5 text-xs leading-none text-foreground tabular-nums">
          含 {maskCount} 个分割掩膜
        </span>
      )}
    </div>
  );
}

function OverlayLabelChip({ shape }: { shape: ParsedOverlayShape }) {
  const leftPct = Math.min(
    88,
    Math.max(0, (shape.kind === "bbox" ? shape.x : shape.anchorX) * 100),
  );
  const topPct = Math.min(88, Math.max(0, (shape.kind === "bbox" ? shape.y : shape.anchorY) * 100));
  const ref = useElementStyle<HTMLSpanElement>({ left: `${leftPct}%`, top: `${topPct}%` });
  return (
    <span
      ref={ref}
      className={
        shape.matchKind === "unmatched"
          ? "absolute rounded-xs bg-status-caution-soft px-1 py-0.5 text-xs leading-none font-medium text-status-caution tabular-nums"
          : "absolute rounded-xs bg-popover/90 px-1 py-0.5 text-xs leading-none font-medium text-foreground tabular-nums"
      }
    >
      {shape.label}
      {shape.score != null ? ` ${shape.score.toFixed(2)}` : ""}
    </span>
  );
}
