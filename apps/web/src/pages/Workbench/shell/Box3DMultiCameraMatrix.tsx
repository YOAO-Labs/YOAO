import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import type {
  AnnotationResponse,
  Box3DGeometry,
  SensorCalibration,
  SensorVisibility,
} from "@/types";
import {
  computeBboxResidual,
  normalizedBboxFromGeometry,
  projectBoxToNormalizedBbox,
  type BboxResidual,
  type NormalizedBbox2D,
} from "../stages/three-d/geometry/projection";
import type { LiveDraftPsrStore } from "../stages/three-d/liveDraftPsrStore";
import { SENSOR_VISIBILITY_OPTIONS } from "../stages/three-d/multimodalAnnotations";

export interface MultimodalInspectorCamera {
  role: string;
  name: string;
  width?: number | null;
  height?: number | null;
  calibration?: SensorCalibration | null;
}

export interface MultimodalInspectorConfig {
  cameras: readonly MultimodalInspectorCamera[];
  activeCameraRole: string | null;
  allAnnotations: readonly AnnotationResponse[];
  primarySceneTrackIds?: ReadonlySet<string>;
  primaryTrackIds?: ReadonlySet<string>;
  ownerSensorRoleByTrackId?: ReadonlyMap<string, string | null>;
  onOpenCamera2D: (role: string, annotationId?: string | null) => void;
  onAdoptProjection?: (
    box3D: AnnotationResponse,
    cameraRole: string,
    projectedBbox: NormalizedBbox2D,
    existingMember: AnnotationResponse | null,
  ) => void | Promise<void>;
  onConfirmCalibration?: (annotation: AnnotationResponse) => void | Promise<void>;
  onUpdateVisibility?: (
    annotation: AnnotationResponse,
    visibility: SensorVisibility,
  ) => void | Promise<void>;
  liveDraftPsrStore?: LiveDraftPsrStore | null;
}

interface MatrixCameraRow {
  camera: MultimodalInspectorCamera;
  member: AnnotationResponse | null;
  projectedBbox: NormalizedBbox2D | null;
  residual: BboxResidual | null;
}

function findLinkedCameraMember(
  box3D: AnnotationResponse,
  cameraRole: string,
  allAnnotations: readonly AnnotationResponse[],
): AnnotationResponse | null {
  let fallback: AnnotationResponse | null = null;
  for (const ann of allAnnotations) {
    if (ann.is_active === false || ann.sensor_role !== cameraRole) continue;
    const matchesSceneTrack =
      box3D.scene_track_id != null && ann.scene_track_id === box3D.scene_track_id;
    const matchesTrack = box3D.track_id != null && ann.track_id === box3D.track_id;
    if (!matchesSceneTrack && !matchesTrack) continue;
    if (ann.geometry.type === "bbox") return ann;
    if (!fallback) fallback = ann;
  }
  return fallback;
}

export interface Box3DMultiCameraMatrixProps {
  box3D: AnnotationResponse & { geometry: Box3DGeometry };
  multimodal: MultimodalInspectorConfig;
  readOnly?: boolean;
}

export function Box3DMultiCameraMatrix({
  box3D,
  multimodal,
  readOnly = false,
}: Box3DMultiCameraMatrixProps) {
  const [collapsed, setCollapsed] = useState(false);

  const subscribeLiveDraft = useCallback(
    (onStoreChange: () => void) =>
      multimodal.liveDraftPsrStore
        ? multimodal.liveDraftPsrStore.subscribe(onStoreChange)
        : () => {},
    [multimodal.liveDraftPsrStore],
  );
  const getLiveDraftSnapshot = useCallback(() => {
    const draft = multimodal.liveDraftPsrStore?.get() ?? null;
    return draft && draft.id === box3D.id ? draft : null;
  }, [box3D.id, multimodal.liveDraftPsrStore]);
  const liveDraft = useSyncExternalStore(subscribeLiveDraft, getLiveDraftSnapshot, () => null);
  const effectivePsr = liveDraft ? liveDraft.psr : box3D.geometry;

  const rows = useMemo<MatrixCameraRow[]>(() => {
    const out: MatrixCameraRow[] = [];
    for (const camera of multimodal.cameras) {
      const member = findLinkedCameraMember(box3D, camera.role, multimodal.allAnnotations);
      const hasDims =
        typeof camera.width === "number" &&
        camera.width > 1 &&
        typeof camera.height === "number" &&
        camera.height > 1;
      const projectedBbox =
        camera.calibration && hasDims
          ? projectBoxToNormalizedBbox(
              effectivePsr,
              camera.calibration,
              camera.width!,
              camera.height!,
            )
          : null;
      if (!projectedBbox && !member) continue;
      let residual: BboxResidual | null = null;
      if (member && projectedBbox && hasDims) {
        const manualBbox = normalizedBboxFromGeometry(member.geometry);
        if (manualBbox) {
          residual = computeBboxResidual(manualBbox, projectedBbox, camera.width!, camera.height!);
        }
      }
      out.push({ camera, member, projectedBbox, residual });
    }
    return out;
  }, [box3D, effectivePsr, multimodal.allAnnotations, multimodal.cameras]);

  const solidifiedCount = useMemo(() => rows.filter((row) => row.member !== null).length, [rows]);

  return (
    <section
      data-testid="multicamera-2d-member-matrix"
      aria-label="多相机 2D 成员"
      className="flex max-h-[45%] flex-[0_0_auto] flex-col border-t border-border bg-card"
    >
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        className="flex min-h-(--sc-ctrl-h-sm) w-full cursor-pointer appearance-none items-center gap-1.5 border-0 bg-transparent px-3 py-1 text-left text-sm font-semibold text-foreground hover:bg-muted"
      >
        <Icon
          name="chevRight"
          size={13}
          className={cn(
            "shrink-0 text-muted-foreground transition-transform duration-(--sc-duration-disclosure) ease-(--sc-ease-soft) motion-reduce:transition-none",
            !collapsed && "rotate-90",
          )}
        />
        <span>多相机 2D 成员</span>
        <span className="ml-auto font-sans text-xs font-normal tabular-nums text-muted-foreground">
          {solidifiedCount}/{rows.length}
        </span>
      </button>

      {!collapsed && (
        <ScrollArea className="min-h-0 flex-1 overflow-y-auto border-t border-border/60">
          {rows.length === 0 ? (
            <p className="m-0 px-3 py-2 text-xs text-muted-foreground">
              当前 3D 框未投影到任何已标定相机画面
            </p>
          ) : (
            <div className="flex flex-col divide-y divide-border/60">
              {rows.map(({ camera, member, projectedBbox, residual }) => {
                const isStale = member?.calibration_stale === true;
                const memberLocked = Boolean(member?.is_locked);
                const canAdopt = Boolean(
                  projectedBbox &&
                  !readOnly &&
                  !memberLocked &&
                  box3D.scene_track_id &&
                  multimodal.onAdoptProjection,
                );
                const visibilityId = `mc-vis-${box3D.id}-${camera.role}`;
                const visibilityValue: SensorVisibility = member?.sensor_visibility ?? "visible";

                return (
                  <div
                    key={camera.role}
                    data-testid={`multicamera-matrix-row-${camera.role}`}
                    className="flex flex-col gap-1.5 px-3 py-2"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {camera.name}
                      </span>
                      {!camera.calibration && (
                        <Badge className="bg-status-caution-soft text-status-caution">未标定</Badge>
                      )}
                      {member ? (
                        <Badge className="bg-status-positive-soft text-status-positive">
                          已固化
                        </Badge>
                      ) : (
                        <Badge className="bg-muted text-muted-foreground">仅投影</Badge>
                      )}
                      {isStale && (
                        <Badge className="bg-status-caution-soft text-status-caution">
                          标定已变更
                        </Badge>
                      )}
                    </div>

                    {residual && (
                      <div
                        data-testid={`multicamera-residual-${camera.role}`}
                        className="font-sans text-xs tabular-nums text-muted-foreground"
                      >
                        IoU {residual.iou.toFixed(2)} · 最大边差 {Math.round(residual.maxEdgePx)}px
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1">
                      {projectedBbox && (
                        <Button
                          type="button"
                          variant="default"
                          size="xs"
                          disabled={!canAdopt}
                          title={
                            !multimodal.onAdoptProjection
                              ? "请先在项目设置中启用 2D 矩形框工具"
                              : !box3D.scene_track_id
                                ? "该 3D 框尚未绑定场景轨迹"
                                : memberLocked
                                  ? "该 2D 成员已锁定"
                                  : "使用当前 3D 投影框创建或更新 2D 成员"
                          }
                          onClick={() =>
                            void multimodal.onAdoptProjection?.(
                              box3D,
                              camera.role,
                              projectedBbox,
                              member,
                            )
                          }
                        >
                          采用当前投影
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => multimodal.onOpenCamera2D(camera.role, member?.id ?? null)}
                      >
                        在画布精修
                      </Button>
                      {isStale && member && multimodal.onConfirmCalibration && (
                        <Button
                          type="button"
                          variant="default"
                          size="xs"
                          disabled={readOnly || memberLocked}
                          onClick={() => void multimodal.onConfirmCalibration?.(member)}
                        >
                          重新确认标定
                        </Button>
                      )}
                    </div>

                    {member && multimodal.onUpdateVisibility && (
                      <div className="flex flex-col gap-0.5">
                        <label htmlFor={visibilityId} className="text-xs text-muted-foreground">
                          可见性
                        </label>
                        <select
                          id={visibilityId}
                          aria-label={`${camera.name} 可见性`}
                          value={visibilityValue}
                          disabled={readOnly || memberLocked}
                          onChange={(event) =>
                            void multimodal.onUpdateVisibility?.(
                              member,
                              event.target.value as SensorVisibility,
                            )
                          }
                          className="h-(--sc-ctrl-h-xs) w-full rounded-sm border border-border bg-background px-1.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-55"
                        >
                          {SENSOR_VISIBILITY_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </ScrollArea>
      )}
    </section>
  );
}
