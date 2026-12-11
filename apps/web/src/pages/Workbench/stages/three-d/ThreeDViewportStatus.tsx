import { CopyableError } from "@/components/ui/CopyableError";
import { cn } from "@/lib/utils";
import type { PointCloudStats } from "./PointCloudScene";
import type { PointCloudRendererStatus } from "./rendering/pointCloudRenderer";

export function rendererBackendLabel(status: PointCloudRendererStatus | null): string {
  if (!status) return "Renderer 初始化…";
  if (status.actualBackend === "webgpu") return "WebGPU";
  if (status.actualBackend === "webgl2-fallback") return "WebGL2 fallback";
  return "Legacy WebGL2";
}

export interface ThreeDViewportStatusProps {
  taskId: string | null;
  activePointCloudUrl: string | null;
  loadedPointCloudUrl: string | null;
  rendererStatus: PointCloudRendererStatus | null;
  rendererError: string | null;
  stats: PointCloudStats | null;
  colorizing: boolean;
  manifestLoading: boolean;
  pointCloudLoading: boolean;
  boxCount: number;
  pointMaskCount: number;
  measurementCount: number;
  neighborCulledCount: number;
  neighborMovedCount: number;
  selectedSummary?: string | null;
}

const STAT_TEXT =
  "shrink-0 whitespace-nowrap font-sans text-xs leading-none tabular-nums text-muted-foreground";

export function ThreeDViewportStatus({
  taskId,
  activePointCloudUrl,
  loadedPointCloudUrl,
  rendererStatus,
  rendererError,
  stats,
  colorizing,
  manifestLoading,
  pointCloudLoading,
  boxCount,
  pointMaskCount,
  measurementCount,
  neighborCulledCount,
  neighborMovedCount,
  selectedSummary,
}: ThreeDViewportStatusProps) {
  const backendKey = rendererError ? "failed" : (rendererStatus?.actualBackend ?? "initializing");
  const backendChipTone = rendererError
    ? "bg-status-danger-soft text-status-danger"
    : rendererStatus?.actualBackend === "webgpu"
      ? "bg-status-info-alt-soft text-status-info-alt"
      : "bg-muted text-muted-foreground";

  return (
    <div
      data-testid="three-d-viewport-status"
      title={selectedSummary ?? undefined}
      className="flex shrink-0 items-center gap-1.5 text-xs leading-none text-muted-foreground"
    >
      {colorizing && <span className={STAT_TEXT}>相机上色…</span>}
      {manifestLoading && <span className={STAT_TEXT}>加载 manifest…</span>}
      {pointCloudLoading && (
        <span className={STAT_TEXT} data-testid="pointcloud-loading">
          加载点云…
        </span>
      )}
      <span
        data-testid="pointcloud-renderer-backend"
        data-backend={backendKey}
        title={rendererError ?? rendererStatus?.fallbackReason ?? undefined}
        className={cn(
          "inline-flex h-5 shrink-0 items-center rounded-sm px-1.5 font-sans text-xs leading-none font-medium whitespace-nowrap",
          backendChipTone,
        )}
      >
        {rendererError ? "Renderer 不可用" : rendererBackendLabel(rendererStatus)}
      </span>
      {stats && (
        <span
          className={STAT_TEXT}
          data-testid="pointcloud-stats"
          data-loaded-task-id={loadedPointCloudUrl === activePointCloudUrl ? (taskId ?? "") : ""}
        >
          {stats.renderedPoints.toLocaleString()} 点
          {stats.decimated && `(已抽稀自 ${stats.totalPoints.toLocaleString()})`}
        </span>
      )}
      {boxCount > 0 && <span className={STAT_TEXT}>· {boxCount} 框</span>}
      {neighborCulledCount > 0 && (
        <span className={STAT_TEXT}>· 邻帧剔除 {neighborCulledCount.toLocaleString()} 动态点</span>
      )}
      {neighborMovedCount > 0 && (
        <span className={STAT_TEXT}>· 邻帧对齐 {neighborMovedCount.toLocaleString()} 动态点</span>
      )}
      {pointMaskCount > 0 && <span className={STAT_TEXT}>· {pointMaskCount} 分割</span>}
      {measurementCount > 0 && <span className={STAT_TEXT}>· {measurementCount} 条测量</span>}
    </div>
  );
}

export interface ThreeDViewportNoticeProps {
  manifestError: boolean;
  originalError: string | null;
  loadError: string | null;
  rendererError: string | null;
  pointMaskUnsupported: boolean;
}

const NOTICE_CARD =
  "absolute top-[calc(var(--top-toolbar-height)+12px)] left-3 z-local-4 flex flex-wrap items-center gap-2 max-w-[min(560px,calc(100%-24px))] px-2.5 py-1.5 rounded-sm bg-card border border-border text-xs text-muted-foreground";
const ERR_TEXT = "text-xs text-status-danger";

export function ThreeDViewportNotice({
  manifestError,
  originalError,
  loadError,
  rendererError,
  pointMaskUnsupported,
}: ThreeDViewportNoticeProps) {
  const hasErrors =
    manifestError ||
    Boolean(originalError) ||
    Boolean(loadError) ||
    Boolean(rendererError) ||
    pointMaskUnsupported;

  if (!hasErrors) return null;

  return (
    <div className={NOTICE_CARD} role="status">
      {manifestError && <span className={ERR_TEXT}>manifest 加载失败</span>}
      {originalError && <span className={ERR_TEXT}>{originalError}</span>}
      {loadError && (
        <span className={ERR_TEXT}>
          点云加载失败: <CopyableError message={loadError} />
        </span>
      )}
      {rendererError && (
        <span className={ERR_TEXT} data-testid="pointcloud-renderer-error">
          Renderer 初始化失败: <CopyableError message={rendererError} />
        </span>
      )}
      {pointMaskUnsupported && <span className={ERR_TEXT}>当前项目未启用 point_mask_3d 类别</span>}
    </div>
  );
}
