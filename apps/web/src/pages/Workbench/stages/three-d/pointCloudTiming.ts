import { parseContentAddressedQuery } from "@/utils/verifiedAssetCache";

export const POINT_CLOUD_TIMING_EVENT = "pointcloud:render-timing";
export const POINT_CLOUD_FRAME_DISPLAYED_EVENT = "pointcloud:frame-displayed";

export type PointCloudTimingPhase =
  | "pcd-frame-ready"
  | "camera-bitmaps-ready"
  | "camera-depth-ready"
  | "camera-textures-ready"
  | "geometry-ready"
  | "camera-color-ready";

export interface PointCloudTimingDetail {
  phase: PointCloudTimingPhase;
  pointCloudUrl: string;
  at: number;
  durationMs?: number;
  cacheHit?: boolean;
}

export interface DisplayedCameraTelemetry {
  role: string;
  contentId: string | null;
  frameIndex: number | null;
  ready: boolean;
}

export interface PointCloudFrameDisplayedDetail {
  at: number;
  reason: "geometry" | "camera";
  taskId: string | null;
  frameIndex: number | null;
  pointCloudContentId: string | null;
  pointCloudUrl: string | null;
  cameras: DisplayedCameraTelemetry[];
}

export function extractOriginalContentId(
  url?: string | null,
  identity?: { content_id?: string | null } | null,
): string | null {
  if (identity?.content_id) return identity.content_id;
  if (!url) return null;
  return parseContentAddressedQuery(url)?.contentId ?? null;
}

export function readVisibleDisplayedCameras(): DisplayedCameraTelemetry[] {
  if (typeof document === "undefined") return [];
  const nodes = document.querySelectorAll<HTMLElement>("[data-camera-panel-role]");
  const cameras: DisplayedCameraTelemetry[] = [];
  for (const node of nodes) {
    if (node.dataset.cameraVisible !== "true") continue;
    if (node.getClientRects().length === 0) continue;
    const role = node.dataset.cameraPanelRole;
    if (!role) continue;
    const rawFrame = node.dataset.cameraFrameIndex;
    const parsedFrame = rawFrame !== undefined && rawFrame !== "" ? Number(rawFrame) : null;
    cameras.push({
      role,
      contentId: node.dataset.cameraContentId || null,
      frameIndex: parsedFrame !== null && Number.isFinite(parsedFrame) ? parsedFrame : null,
      ready: node.dataset.cameraReady === "true",
    });
  }
  return cameras;
}

export function emitPointCloudFrameDisplayed(
  detail: Omit<PointCloudFrameDisplayedDetail, "at" | "cameras"> & {
    at?: number;
    cameras?: DisplayedCameraTelemetry[];
  },
) {
  if (typeof window === "undefined") return;
  const payload: PointCloudFrameDisplayedDetail = {
    ...detail,
    at: detail.at ?? performance.now(),
    cameras: detail.cameras ?? readVisibleDisplayedCameras(),
  };
  window.dispatchEvent(
    new CustomEvent<PointCloudFrameDisplayedDetail>(POINT_CLOUD_FRAME_DISPLAYED_EVENT, {
      detail: payload,
    }),
  );
}

function emitPointCloudTiming(detail: PointCloudTimingDetail) {
  if (typeof window === "undefined") return;
  performance.mark(`pointcloud:${detail.phase}`, { detail });
  window.dispatchEvent(
    new CustomEvent<PointCloudTimingDetail>(POINT_CLOUD_TIMING_EVENT, { detail }),
  );
}

export function markPointCloudStage(
  phase: Exclude<PointCloudTimingPhase, "geometry-ready" | "camera-color-ready">,
  pointCloudUrl: string,
  startedAt: number,
  cacheHit?: boolean,
) {
  if (typeof window === "undefined") return;
  const at = performance.now();
  emitPointCloudTiming({
    phase,
    pointCloudUrl,
    at,
    durationMs: at - startedAt,
    cacheHit,
  });
}

export function markPointCloudPaint(
  phase: PointCloudTimingPhase,
  pointCloudUrl: string,
  shouldCommit: () => boolean = () => true,
  onPainted?: (at: number) => void,
) {
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      if (!shouldCommit()) return;
      const at = performance.now();
      const detail: PointCloudTimingDetail = {
        phase,
        pointCloudUrl,
        at,
      };
      emitPointCloudTiming(detail);
      onPainted?.(at);
    });
  });
}
