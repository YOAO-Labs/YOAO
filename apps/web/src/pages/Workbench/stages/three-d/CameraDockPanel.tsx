import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { memo, useEffect, useMemo, useRef } from "react";
import { Columns2, Compass, Contrast, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import type { AnnotationResponse, SensorCalibration } from "@/types";

import CameraProjectionView from "./CameraProjectionView";
import { cameraAnchor, type Anchor } from "./geometry/cameraAnchor";
import type { DisplayedCameraTelemetry } from "./pointCloudTiming";
import { extractOriginalContentId } from "./pointCloudTiming";
import type { SceneBox } from "./PointCloudScene";

export interface CameraDockPanelProps {
  cameras: readonly {
    role: string;
    name: string;
    image_url?: string | null;
    width?: number | null;
    height?: number | null;
    original_identity?: { content_id?: string | null } | null;
    calibration?: SensorCalibration | null;
  }[];
  frameIndex?: number | null;
  playbackActive?: boolean;
  onDisplayedImageChange?: (detail: DisplayedCameraTelemetry) => void;
  boxes: SceneBox[];
  highlightedIds: Set<string>;
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  cameraAnnotationsByRole?: Readonly<Record<string, readonly AnnotationResponse[]>>;
  selectedCameraAnnotationId?: string | null;
  onOpenCamera2D?: (role: string, annotationId?: string) => void;
  bestRole?: string | null;
  getPointPositions?: () => Float32Array;
  showDepth?: boolean;
  pointDensity?: number;
  onCyclePointDensity?: () => void;
  enhanceContrast?: boolean;
  onToggleEnhanceContrast?: () => void;
  onMoveToCameraPose?: (calibration: SensorCalibration) => void;
  onSplitCamera?: (role: string) => void;
  canSplit?: boolean;
  splitDisabledReason?: string | null;
  onEnlarge?: (role: string) => void;
  visible?: boolean;
  loading?: boolean;
  error?: string | null;
  resetKey?: number;
}

const CAMERA_DIRECTIONS: Record<Anchor, string> = {
  "top-left": "左前",
  top: "前方",
  "top-right": "右前",
  left: "左侧",
  right: "右侧",
  "bottom-left": "左后",
  bottom: "后方",
  "bottom-right": "右后",
  overflow: "其他朝向",
};
const CAMERA_ORDER = Object.keys(CAMERA_DIRECTIONS) as Anchor[];
const EMPTY_CAMERA_ANNOTATIONS: readonly AnnotationResponse[] = [];

export const CameraDockPanel = memo(function CameraDockPanel({
  cameras,
  frameIndex = null,
  playbackActive = false,
  onDisplayedImageChange,
  boxes,
  highlightedIds,
  onSelectBox,
  cameraAnnotationsByRole,
  selectedCameraAnnotationId = null,
  onOpenCamera2D,
  bestRole,
  getPointPositions,
  showDepth,
  pointDensity = 0,
  onCyclePointDensity,
  enhanceContrast = false,
  onToggleEnhanceContrast,
  onMoveToCameraPose,
  onSplitCamera,
  canSplit = true,
  splitDisabledReason = null,
  onEnlarge,
  visible = true,
  loading = false,
  error = null,
  resetKey = 0,
}: CameraDockPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const orderedCameras = useMemo(
    () =>
      cameras
        .map((camera) => ({
          camera,
          anchor: cameraAnchor(camera.calibration, camera.role || camera.name),
        }))
        .sort((a, b) => CAMERA_ORDER.indexOf(a.anchor) - CAMERA_ORDER.indexOf(b.anchor)),
    [cameras],
  );

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [resetKey]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background" data-camera-dock-panel>
      <ScrollArea ref={scrollRef} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-2">
        {!cameras.length ? (
          <p className="m-0 px-2 py-6 text-center text-sm text-muted-foreground" role="status">
            {loading ? "加载当前帧相机…" : error || "当前帧没有相机图像"}
          </p>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))] items-start gap-2">
            {orderedCameras.map(({ camera, anchor }) => (
              <section key={camera.role} className="min-w-0" aria-label={camera.name}>
                <div className="flex h-(--sc-ctrl-h-sm) items-center justify-between gap-1">
                  <span className="text-sm text-muted-foreground">{CAMERA_DIRECTIONS[anchor]}</span>
                  <div className="flex items-center gap-0.5">
                    {onMoveToCameraPose && camera.calibration && (
                      <Tooltip name="对齐 3D 主视角到此相机" side="left">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="w-6 px-0"
                          aria-label={`对齐 ${camera.name} 3D 视角`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            onMoveToCameraPose(camera.calibration!);
                          }}
                        >
                          <Compass className="size-3.5" aria-hidden="true" />
                        </Button>
                      </Tooltip>
                    )}
                    {onCyclePointDensity && camera.calibration && (
                      <Tooltip name={`投影点云密度：${pointDensity}%`} side="left">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          aria-pressed={pointDensity > 0}
                          className={
                            pointDensity > 0
                              ? "h-6 bg-selected px-1.5 font-sans text-xs tabular-nums text-foreground"
                              : "w-6 px-0"
                          }
                          aria-label={`切换投影点云密度（当前 ${pointDensity}%）`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            onCyclePointDensity();
                          }}
                        >
                          <Sparkles className="size-3.5" />
                          {pointDensity > 0 && <span>{pointDensity}%</span>}
                        </Button>
                      </Tooltip>
                    )}
                    {onToggleEnhanceContrast && (
                      <Tooltip
                        name={enhanceContrast ? "关闭对比度增强" : "开启对比度增强"}
                        side="left"
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          aria-pressed={enhanceContrast}
                          className={
                            enhanceContrast ? "w-6 bg-selected px-0 text-foreground" : "w-6 px-0"
                          }
                          aria-label={`${camera.name}对比度增强`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            onToggleEnhanceContrast();
                          }}
                        >
                          <Contrast className="size-3.5" />
                        </Button>
                      </Tooltip>
                    )}
                    {onSplitCamera && (
                      <Tooltip
                        name={
                          canSplit
                            ? `与 3D 并排查看 ${camera.name}`
                            : (splitDisabledReason ?? "需要视口宽度 ≥ 1280px 以启用并排分屏")
                        }
                        side="left"
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={!canSplit}
                          data-testid={`camera-split-btn-${camera.role}`}
                          className="w-6 px-0"
                          aria-label={`并排查看 ${camera.name}`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            onSplitCamera(camera.role);
                          }}
                        >
                          <Columns2 className="size-3.5" />
                        </Button>
                      </Tooltip>
                    )}
                    {onEnlarge && (
                      <Tooltip name={`放大${camera.name}`} side="left">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="w-6 px-0"
                          aria-label={`放大${camera.name}`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            onEnlarge(camera.role);
                          }}
                        >
                          <Icon name="zoomIn" size={12} />
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                </div>
                <CameraProjectionView
                  role={camera.role}
                  name={camera.name}
                  imageUrl={camera.image_url}
                  imageWidth={camera.width}
                  imageHeight={camera.height}
                  imageContentId={extractOriginalContentId(
                    camera.image_url,
                    camera.original_identity,
                  )}
                  imageFrameIndex={frameIndex}
                  playbackActive={playbackActive}
                  onDisplayedImageChange={onDisplayedImageChange}
                  calibration={camera.calibration}
                  boxes={boxes}
                  highlightedIds={highlightedIds}
                  onSelectBox={onSelectBox}
                  cameraAnnotations={
                    cameraAnnotationsByRole?.[camera.role] ?? EMPTY_CAMERA_ANNOTATIONS
                  }
                  selectedCameraAnnotationId={selectedCameraAnnotationId}
                  onOpenCamera2D={onOpenCamera2D ?? (onEnlarge ? (r) => onEnlarge(r) : undefined)}
                  bestForSelected={camera.role === bestRole}
                  getPointPositions={getPointPositions}
                  showDepth={showDepth}
                  pointDensity={pointDensity}
                  enhanceContrast={enhanceContrast}
                  fitToPanel
                  visible={visible}
                />
              </section>
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  );
});

export default CameraDockPanel;
