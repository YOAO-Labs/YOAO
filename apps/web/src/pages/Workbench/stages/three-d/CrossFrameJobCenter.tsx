import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

const LazyCrossFrameViewTabs = lazy(() => import("./CrossFrameViewTabs"));

import {
  asyncJobsApi,
  type AsyncJob,
  type CrossFrameConflictPolicy,
  type CrossFrameJobCreate,
  type CrossFrameSensorScope,
} from "@/api/asyncJobs";
import { tasksApi, type CrossFrameSensorScopeOptions } from "@/api/tasks";
import type { AnnotationResponse } from "@/types";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { LazyModal as Modal } from "@/components/ui/LazyModal";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { useToastStore } from "@/components/ui/Toast";
import {
  SCENE_TRACK_2D_GEOMETRY_TYPES,
  type MultimodalActiveSurface,
} from "../../state/useWorkbenchState";

import { TrackOperationsPanel, type TrackPanelOperation } from "./TrackOperationsPanel";

export interface SceneCrossFrameCameraOption {
  role: string;
  name: string;
}

export interface SceneCrossFrameWorkbenchProps {
  active?: boolean;
  taskId: string;
  currentFrame: number;
  sceneStartFrame: number;
  sceneEndFrame: number;
  selectedAnnotationIds: string[];
  selectedTrackId: string | null;
  selectedGeometryType?: string | null;
  trackNumbers?: ReadonlyMap<string, number>;
  boxCount: number;
  excludedCount?: number;
  modality?: "3d" | "2d";
  cameras?: readonly SceneCrossFrameCameraOption[];
  activeCameraRole?: string | null;
  activeSurface?: MultimodalActiveSurface;
  cameraAnnotationsByRole?: Readonly<Record<string, readonly AnnotationResponse[]>>;
  selectedAnnotation?: AnnotationResponse | null;
  allSelectedIds?: readonly string[];
  readOnly: boolean;
  initialView?: "propagate" | "track";
  initialTrackOperation?: TrackPanelOperation;
  requestId?: number;
  layout?: "dock" | "modal";
}

interface CrossFrameJobCenterProps extends Omit<
  SceneCrossFrameWorkbenchProps,
  "active" | "layout"
> {
  open: boolean;
  onClose: () => void;
}

type Scope = "selected" | "all";
type Direction = "forward" | "backward";
type CenterView = "propagate" | "track";

const INTERPOLATABLE_GEOMETRY_TYPES = new Set(["box_3d", "bbox", "rotated_bbox", "keypoint"]);

interface ConflictPolicyMetaItem {
  value: CrossFrameConflictPolicy;
  label: string;
  badgeLabel: string | null;
  hint: string;
}

function conflictPolicyMeta(modality: "3d" | "2d"): ReadonlyArray<ConflictPolicyMetaItem> {
  if (modality === "2d") {
    return [
      {
        value: "skip_existing",
        label: "跳过已有同轨迹标注",
        badgeLabel: null,
        hint: "目标帧已有同轨迹标注时保持不变，仅补充缺失帧。",
      },
      {
        value: "overwrite_derived",
        label: "仅覆盖派生标注（保护关键帧）",
        badgeLabel: "仅覆盖派生",
        hint: "原地更新自动传播或插值生成的派生标注，保留人工关键帧、导入样本标注、锁定标注及目标帧属性。",
      },
      {
        value: "overwrite",
        label: "覆盖全部（含关键帧）",
        badgeLabel: "覆盖全部",
        hint: "原地覆盖目标帧未锁定同轨迹标注并降级为派生标注，保留目标帧已有属性。",
      },
    ];
  }
  return [
    {
      value: "skip_existing",
      label: "跳过已有同轨迹框",
      badgeLabel: null,
      hint: "目标帧已有同轨迹 3D 框时保持不变，仅补充缺失帧。",
    },
    {
      value: "overwrite_derived",
      label: "仅覆盖派生框（保护关键帧）",
      badgeLabel: "仅覆盖派生",
      hint: "原地更新自动传播或插值生成的派生 3D 框，保留人工关键帧、导入样本框、锁定框及目标帧属性；已关联的 2D 相机框不会同步更新。",
    },
    {
      value: "overwrite",
      label: "覆盖全部（含关键帧）",
      badgeLabel: "覆盖全部",
      hint: "原地覆盖目标帧未锁定同轨迹 3D 框并降级为派生框，保留目标帧已有属性。",
    },
  ];
}

function isCrossFrameConflictPolicy(value: string): value is CrossFrameConflictPolicy {
  return value === "skip_existing" || value === "overwrite_derived" || value === "overwrite";
}

function isCrossFrameSensorScope(value: string): value is CrossFrameSensorScope {
  return value === "primary" || value === "camera" || value === "all";
}

interface SensorScopeMetaItem {
  value: CrossFrameSensorScope;
  label: string;
  hint: string;
}

const SENSOR_SCOPE_OPTIONS: ReadonlyArray<SensorScopeMetaItem> = [
  {
    value: "primary",
    label: "仅 3D",
    hint: "仅传播当前帧的 3D 立体框，不影响相机 2D 标注。",
  },
  {
    value: "camera",
    label: "仅当前相机 2D",
    hint: "仅传播所选相机的可跨帧 2D 标注（折线不参与跨帧）。",
  },
  {
    value: "all",
    label: "3D + 已固化相机 2D",
    hint: "同时传播当前帧的 3D 立体框与各相机已固化的 2D 标注。",
  },
];

function inferDefaultSensorScope(
  hasMultimodalCameras: boolean,
  activeSurface: MultimodalActiveSurface | undefined,
  selectedAnnotation: Pick<AnnotationResponse, "sensor_role"> | null | undefined,
): CrossFrameSensorScope {
  if (!hasMultimodalCameras) return "primary";
  if (activeSurface === "camera-2d" || Boolean(selectedAnnotation?.sensor_role)) {
    return "camera";
  }
  return "primary";
}

function inferDefaultSensorRole(
  cameras: readonly SceneCrossFrameCameraOption[],
  activeCameraRole: string | null | undefined,
  selectedAnnotation: Pick<AnnotationResponse, "sensor_role"> | null | undefined,
): string {
  const selectedRole = selectedAnnotation?.sensor_role ?? null;
  if (selectedRole && cameras.some((cam) => cam.role === selectedRole)) return selectedRole;
  if (activeCameraRole && cameras.some((cam) => cam.role === activeCameraRole)) {
    return activeCameraRole;
  }
  return cameras[0]?.role ?? "";
}

function sensorScopeBadge(
  job: AsyncJob,
  cameraNameByRole: ReadonlyMap<string, string>,
): string | null {
  const raw = job.payload.sensor_scope;
  if (raw === "camera") {
    const role = typeof job.payload.sensor_role === "string" ? job.payload.sensor_role : null;
    return role ? `${cameraNameByRole.get(role) ?? role} 2D` : "相机 2D";
  }
  if (raw === "all") return "3D + 相机 2D";
  if (raw === "primary") return "仅 3D";
  return null;
}

function conflictPolicyBadge(job: AsyncJob): string | null {
  const raw = job.payload.conflict_policy;
  if (typeof raw !== "string" || !isCrossFrameConflictPolicy(raw)) return null;
  return conflictPolicyMeta("3d").find((item) => item.value === raw)?.badgeLabel ?? null;
}

const STATUS_LABEL: Record<AsyncJob["status"], string> = {
  pending: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "需处理",
  cancelled: "已取消",
};

function numberField(source: Record<string, unknown>, key: string): number {
  return typeof source[key] === "number" ? source[key] : 0;
}

function frameRange(job: AsyncJob): string {
  const start = numberField(job.payload, "start_frame");
  const end = numberField(job.payload, "end_frame");
  return `F${start}–F${end}`;
}

function jobSummary(job: AsyncJob): string {
  const result = job.result;
  if (!result || Object.keys(result).length === 0) return "等待执行";
  const updated = numberField(result, "updated_annotation_count");
  const lockedSkipped = numberField(result, "locked_skipped_count");
  const protectedSkipped =
    numberField(result, "keyframe_skipped_count") + numberField(result, "sample_skipped_count");
  const policy = job.payload.conflict_policy;
  const showUpdated = updated > 0 || policy === "overwrite_derived" || policy === "overwrite";
  return [
    `成功 ${numberField(result, "success_count")}`,
    ...(showUpdated ? [`覆盖 ${updated}`] : []),
    `跳过 ${numberField(result, "skipped_count")}`,
    ...(protectedSkipped > 0 ? [`保护跳过 ${protectedSkipped}`] : []),
    ...(lockedSkipped > 0 ? [`锁定跳过 ${lockedSkipped}`] : []),
    `失败 ${numberField(result, "failed_count")}`,
    `过期 ${numberField(result, "stale_count")}`,
  ].join(" · ");
}

function hasRetryableFrames(job: AsyncJob): boolean {
  return numberField(job.result, "failed_count") > 0 || numberField(job.result, "stale_count") > 0;
}

function terminal(job: AsyncJob): boolean {
  return job.status === "completed" || job.status === "failed" || job.status === "cancelled";
}

const EMPTY_CAMERAS: readonly SceneCrossFrameCameraOption[] = [];

export function SceneCrossFrameWorkbench({
  active = true,
  taskId,
  currentFrame,
  sceneStartFrame,
  sceneEndFrame,
  selectedAnnotationIds,
  selectedTrackId,
  selectedGeometryType = null,
  trackNumbers,
  boxCount,
  excludedCount = 0,
  modality = "3d",
  cameras = EMPTY_CAMERAS,
  activeCameraRole = null,
  activeSurface,
  cameraAnnotationsByRole,
  selectedAnnotation = null,
  allSelectedIds,
  readOnly,
  initialView,
  initialTrackOperation,
  requestId,
  layout = "dock",
}: SceneCrossFrameWorkbenchProps) {
  const queryClient = useQueryClient();
  const pushToast = useToastStore((state) => state.push);
  const hasMultimodalCameras = modality === "3d" && cameras.length > 0;
  const cameraNameByRole = useMemo(() => {
    const map = new Map<string, string>();
    for (const cam of cameras) {
      map.set(cam.role, cam.name || cam.role);
    }
    return map;
  }, [cameras]);
  const [sensorScope, setSensorScope] = useState<CrossFrameSensorScope>(() =>
    inferDefaultSensorScope(hasMultimodalCameras, activeSurface, selectedAnnotation),
  );
  const [sensorRole, setSensorRole] = useState<string>(() =>
    inferDefaultSensorRole(cameras, activeCameraRole, selectedAnnotation),
  );
  const effectivePolicyModality: "3d" | "2d" =
    modality === "2d" || (hasMultimodalCameras && sensorScope === "camera") ? "2d" : "3d";
  const policies = useMemo(
    () => conflictPolicyMeta(effectivePolicyModality),
    [effectivePolicyModality],
  );
  const { effectiveBoxCount, effectiveExcludedCount, effectiveSelectedIds } = useMemo(() => {
    if (!hasMultimodalCameras || sensorScope === "primary") {
      return {
        effectiveBoxCount: boxCount,
        effectiveExcludedCount: excludedCount,
        effectiveSelectedIds: selectedAnnotationIds,
      };
    }
    const candidateSelected = allSelectedIds ?? selectedAnnotationIds;
    if (sensorScope === "camera") {
      const roleAnns = sensorRole ? (cameraAnnotationsByRole?.[sensorRole] ?? []) : [];
      const eligibleCamera = roleAnns.filter((ann) =>
        SCENE_TRACK_2D_GEOMETRY_TYPES.has(ann.geometry?.type ?? ""),
      );
      const eligibleIds = new Set(eligibleCamera.map((ann) => ann.id));
      return {
        effectiveBoxCount: eligibleCamera.length,
        effectiveExcludedCount: roleAnns.length - eligibleCamera.length,
        effectiveSelectedIds: candidateSelected.filter((id) => eligibleIds.has(id)),
      };
    }
    const allCameraAnns = Object.values(cameraAnnotationsByRole ?? {}).flat();
    const eligibleCamera = allCameraAnns.filter((ann) =>
      SCENE_TRACK_2D_GEOMETRY_TYPES.has(ann.geometry?.type ?? ""),
    );
    const eligibleCameraIds = new Set(eligibleCamera.map((ann) => ann.id));
    const primarySelectedIds = new Set(selectedAnnotationIds);
    return {
      effectiveBoxCount: boxCount + eligibleCamera.length,
      effectiveExcludedCount: allCameraAnns.length - eligibleCamera.length,
      effectiveSelectedIds: candidateSelected.filter(
        (id) => primarySelectedIds.has(id) || eligibleCameraIds.has(id),
      ),
    };
  }, [
    allSelectedIds,
    boxCount,
    cameraAnnotationsByRole,
    excludedCount,
    hasMultimodalCameras,
    selectedAnnotationIds,
    sensorRole,
    sensorScope,
  ]);
  const defaultDirection: Direction = currentFrame < sceneEndFrame ? "forward" : "backward";
  const [scope, setScope] = useState<Scope>(effectiveSelectedIds.length > 0 ? "selected" : "all");
  const [view, setView] = useState<CenterView>(initialView ?? "propagate");
  const [direction, setDirection] = useState<Direction>(defaultDirection);
  const [conflictPolicy, setConflictPolicy] = useState<CrossFrameConflictPolicy>("skip_existing");
  const [confirmOverwriteAll, setConfirmOverwriteAll] = useState(false);
  const [targetEnd, setTargetEnd] = useState(() =>
    defaultDirection === "forward"
      ? Math.min(sceneEndFrame, currentFrame + 10)
      : Math.max(sceneStartFrame, currentFrame - 10),
  );
  const [interpTargetFrame, setInterpTargetFrame] = useState(() =>
    Math.min(sceneEndFrame, currentFrame + 5),
  );
  const observedTerminalRef = useRef(new Set<string>());

  useEffect(() => {
    if (!active) return;
    if (initialView) setView(initialView);
  }, [active, initialView, requestId]);

  const selectedAnnotationSensorRole = selectedAnnotation?.sensor_role ?? null;
  const camerasRef = useRef(cameras);
  camerasRef.current = cameras;
  const cameraRolesSignature = cameras.map((cam) => cam.role).join("\u0000");

  useEffect(() => {
    if (!active) return;
    setSensorScope(
      inferDefaultSensorScope(
        hasMultimodalCameras,
        activeSurface,
        selectedAnnotationSensorRole ? { sensor_role: selectedAnnotationSensorRole } : null,
      ),
    );
    setSensorRole(
      inferDefaultSensorRole(
        camerasRef.current,
        activeCameraRole,
        selectedAnnotationSensorRole ? { sensor_role: selectedAnnotationSensorRole } : null,
      ),
    );
  }, [
    active,
    activeCameraRole,
    activeSurface,
    hasMultimodalCameras,
    requestId,
    selectedAnnotationSensorRole,
    taskId,
  ]);

  useEffect(() => {
    if (!hasMultimodalCameras) return;
    const currentCameras = camerasRef.current;
    if (sensorRole && currentCameras.some((cam) => cam.role === sensorRole)) return;
    setSensorRole(
      inferDefaultSensorRole(
        currentCameras,
        activeCameraRole,
        selectedAnnotationSensorRole ? { sensor_role: selectedAnnotationSensorRole } : null,
      ),
    );
  }, [
    activeCameraRole,
    cameraRolesSignature,
    hasMultimodalCameras,
    selectedAnnotationSensorRole,
    sensorRole,
  ]);

  useEffect(() => {
    if (!active) return;
    const nextDirection: Direction = currentFrame < sceneEndFrame ? "forward" : "backward";
    setDirection(nextDirection);
    setTargetEnd(
      nextDirection === "forward"
        ? Math.min(sceneEndFrame, currentFrame + 10)
        : Math.max(sceneStartFrame, currentFrame - 10),
    );
    setInterpTargetFrame(
      nextDirection === "forward"
        ? Math.min(sceneEndFrame, currentFrame + 5)
        : Math.max(sceneStartFrame, currentFrame - 5),
    );
    setConflictPolicy("skip_existing");
    setConfirmOverwriteAll(false);
  }, [active, currentFrame, sceneEndFrame, sceneStartFrame, taskId]);

  useEffect(() => {
    if (!active) return;
    setScope(effectiveSelectedIds.length > 0 ? "selected" : "all");
  }, [active, effectiveSelectedIds.length, sensorRole, sensorScope, taskId]);

  const jobsQuery = useQuery({
    queryKey: ["async-jobs", "point-cloud-cross-frame", taskId],
    queryFn: ({ signal }) => asyncJobsApi.listCrossFrame(taskId, 20, { signal }),
    enabled: active,
    refetchInterval: active ? 1500 : false,
  });
  const jobs = useMemo(() => jobsQuery.data?.items ?? [], [jobsQuery.data?.items]);

  useEffect(() => {
    for (const job of jobs) {
      if (!terminal(job) || observedTerminalRef.current.has(job.id)) continue;
      observedTerminalRef.current.add(job.id);
      queryClient.invalidateQueries({ queryKey: ["annotations"] });
      queryClient.invalidateQueries({ queryKey: ["scene-timeline"] });
    }
  }, [jobs, queryClient]);

  const refreshJobs = () => {
    queryClient.invalidateQueries({
      queryKey: ["async-jobs", "point-cloud-cross-frame"],
    });
  };
  const createMutation = useMutation({
    mutationFn: (body: CrossFrameJobCreate) => asyncJobsApi.createCrossFrame(taskId, body),
    onSuccess: () => {
      refreshJobs();
      pushToast({ msg: "跨帧任务已加入队列", kind: "success" });
    },
    onError: () => pushToast({ msg: "跨帧任务启动失败", kind: "error" }),
  });
  const cancelMutation = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.cancel(jobId),
    onSuccess: refreshJobs,
    onError: () => pushToast({ msg: "取消任务失败", kind: "error" }),
  });
  const retryMutation = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.retryCrossFrame(taskId, jobId),
    onSuccess: () => {
      refreshJobs();
      pushToast({ msg: "失败帧已重新入队", kind: "success" });
    },
    onError: () => pushToast({ msg: "失败帧重试失败", kind: "error" }),
  });
  const interpolateMutation = useMutation({
    mutationFn: async () => {
      if (!selectedTrackId) throw new Error("未选中轨迹");
      const timeline = await tasksApi.getSceneTimeline(
        taskId,
        interpTargetFrame,
        interpTargetFrame,
      );
      const match = timeline.frames?.find(
        (frame) =>
          frame.frame_index === interpTargetFrame && frame.state === "available" && frame.task_id,
      );
      if (!match?.task_id) throw new Error(`第 ${interpTargetFrame} 帧不可访问`);
      const interpSensorOptions: CrossFrameSensorScopeOptions | undefined = hasMultimodalCameras
        ? selectedAnnotation?.sensor_role
          ? { sensor_scope: "camera", sensor_role: selectedAnnotation.sensor_role }
          : sensorScope === "camera" && sensorRole
            ? { sensor_scope: "camera", sensor_role: sensorRole }
            : { sensor_scope: sensorScope }
        : undefined;
      return tasksApi.interpolateRange(taskId, selectedTrackId, match.task_id, interpSensorOptions);
    },
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["annotations"] });
      queryClient.invalidateQueries({ queryKey: ["scene-timeline"] });
      pushToast({
        msg: `区间插值完成：生成 ${res.annotations.length} 帧${res.skipped_frames.length > 0 ? `，跳过 ${res.skipped_frames.length} 帧` : ""}`,
        kind: "success",
      });
    },
    onError: (err) => {
      pushToast({
        msg: err instanceof Error ? err.message : "区间插值失败",
        kind: "error",
      });
    },
  });

  const range = useMemo(() => {
    if (direction === "forward") {
      return { start: currentFrame + 1, end: targetEnd, count: targetEnd - currentFrame };
    }
    return { start: targetEnd, end: currentFrame - 1, count: currentFrame - targetEnd };
  }, [currentFrame, direction, targetEnd]);
  const targetValid =
    range.count >= 1 &&
    range.count <= 100 &&
    range.start >= sceneStartFrame &&
    range.end <= sceneEndFrame;
  const sourceCount = scope === "all" ? effectiveBoxCount : effectiveSelectedIds.length;
  const scopeValid = sourceCount > 0 && sourceCount <= 500;
  const sensorValid = !hasMultimodalCameras || sensorScope !== "camera" || Boolean(sensorRole);
  const requiresOverwriteConfirm = conflictPolicy === "overwrite";
  const canStart =
    !readOnly &&
    targetValid &&
    scopeValid &&
    sensorValid &&
    (!requiresOverwriteConfirm || confirmOverwriteAll) &&
    !createMutation.isPending;
  const activePolicyMeta = policies.find((item) => item.value === conflictPolicy) ?? policies[0];
  const activeSensorScopeMeta =
    SENSOR_SCOPE_OPTIONS.find((item) => item.value === sensorScope) ?? SENSOR_SCOPE_OPTIONS[0];
  const supportsInterpolation =
    !selectedGeometryType || INTERPOLATABLE_GEOMETRY_TYPES.has(selectedGeometryType);
  const isDock = layout === "dock";

  const setNextDirection = (next: Direction) => {
    setDirection(next);
    setTargetEnd(
      next === "forward"
        ? Math.min(sceneEndFrame, currentFrame + 10)
        : Math.max(sceneStartFrame, currentFrame - 10),
    );
  };
  const start = () => {
    if (!canStart) return;
    createMutation.mutate({
      operation: "propagate",
      scope,
      annotation_ids: scope === "selected" ? effectiveSelectedIds : [],
      direction,
      start_frame: range.start,
      end_frame: range.end,
      conflict_policy: conflictPolicy,
      ...(hasMultimodalCameras
        ? {
            sensor_scope: sensorScope,
            ...(sensorScope === "camera" && sensorRole ? { sensor_role: sensorRole } : {}),
          }
        : {}),
    });
  };

  const body = (
    <div data-testid="scene-cross-frame-workbench" className={isDock ? "space-y-4 px-3 py-3" : ""}>
      {active && (
        <Suspense fallback={null}>
          <LazyCrossFrameViewTabs view={view} onChange={setView} />
        </Suspense>
      )}
      {view === "propagate" ? (
        <div
          className={
            isDock ? "space-y-5" : "grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]"
          }
        >
          <section className="space-y-4" aria-label="新建跨帧任务">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                {modality === "2d"
                  ? "传播场景标注"
                  : hasMultimodalCameras && sensorScope === "camera"
                    ? "传播相机 2D 标注"
                    : hasMultimodalCameras && sensorScope === "all"
                      ? "传播 3D 与相机 2D 标注"
                      : "传播 3D 框"}
              </h3>
              <p className="mt-1 text-xs text-muted-foreground">
                从当前 F{currentFrame} 传播；每个目标帧独立提交，取消会保留已完成帧。
              </p>
            </div>

            {hasMultimodalCameras && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label
                    htmlFor="cross-frame-sensor-scope"
                    className="block text-sm text-muted-foreground"
                  >
                    传感器作用域
                  </label>
                  <select
                    id="cross-frame-sensor-scope"
                    data-testid="cross-frame-sensor-scope-select"
                    aria-label="传感器作用域"
                    aria-describedby="cross-frame-sensor-scope-hint"
                    value={sensorScope}
                    disabled={readOnly}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (isCrossFrameSensorScope(next)) {
                        setSensorScope(next);
                      }
                    }}
                    className="h-(--sc-ctrl-h-md) w-full rounded-md border border-border bg-background px-2 text-sm leading-none text-foreground disabled:bg-muted"
                  >
                    {SENSOR_SCOPE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <p
                    id="cross-frame-sensor-scope-hint"
                    className="text-xs leading-relaxed text-muted-foreground"
                  >
                    {activeSensorScopeMeta.hint}
                  </p>
                </div>
                {sensorScope === "camera" && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="cross-frame-sensor-role"
                      className="block text-sm text-muted-foreground"
                    >
                      目标相机
                    </label>
                    <select
                      id="cross-frame-sensor-role"
                      data-testid="cross-frame-sensor-role-select"
                      aria-label="目标相机"
                      aria-describedby="cross-frame-sensor-role-hint"
                      value={sensorRole}
                      disabled={readOnly}
                      onChange={(event) => setSensorRole(event.target.value)}
                      className="h-(--sc-ctrl-h-md) w-full rounded-md border border-border bg-background px-2 text-sm leading-none text-foreground disabled:bg-muted"
                    >
                      {cameras.map((cam) => (
                        <option key={cam.role} value={cam.role}>
                          {cam.name || cam.role}
                        </option>
                      ))}
                    </select>
                    <p
                      id="cross-frame-sensor-role-hint"
                      className="text-xs leading-relaxed text-muted-foreground"
                    >
                      仅传播该相机视角下的 2D 标注；目标帧缺少该相机时自动跳过。
                    </p>
                  </div>
                )}
              </div>
            )}

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">对象范围</legend>
              <label className="flex min-h-(--sc-ctrl-h-md) cursor-pointer items-center justify-between rounded-md border border-border px-(--sc-ctrl-px-md) py-1 text-sm text-foreground">
                <span>已选择对象 ({effectiveSelectedIds.length})</span>
                <input
                  type="radio"
                  name="cross-frame-scope"
                  value="selected"
                  checked={scope === "selected"}
                  disabled={effectiveSelectedIds.length === 0}
                  onChange={() => setScope("selected")}
                />
              </label>
              <label className="flex min-h-(--sc-ctrl-h-md) cursor-pointer items-center justify-between rounded-md border border-border px-(--sc-ctrl-px-md) py-1 text-sm text-foreground">
                <span>
                  {modality === "2d"
                    ? `当前帧可跨帧标注 (${effectiveBoxCount})`
                    : hasMultimodalCameras && sensorScope === "camera"
                      ? `当前相机可跨帧 2D 标注 (${effectiveBoxCount})`
                      : hasMultimodalCameras && sensorScope === "all"
                        ? `当前帧全部 3D 与 2D 标注 (${effectiveBoxCount})`
                        : `当前帧全部框 (${effectiveBoxCount})`}
                </span>
                <input
                  type="radio"
                  name="cross-frame-scope"
                  value="all"
                  checked={scope === "all"}
                  disabled={effectiveBoxCount === 0}
                  onChange={() => setScope("all")}
                />
              </label>
              {effectiveExcludedCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {modality === "2d"
                    ? `另有 ${effectiveExcludedCount} 个折线/栅格掩码标注不参与跨帧传播。`
                    : `另有 ${effectiveExcludedCount} 个折线标注不参与跨帧传播。`}
                </p>
              )}
            </fieldset>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-sm text-muted-foreground">
                方向
                <select
                  aria-label="传播方向"
                  value={direction}
                  onChange={(event) => setNextDirection(event.target.value as Direction)}
                  className="h-(--sc-ctrl-h-md) w-full rounded-md border border-border bg-background px-2 text-sm leading-none text-foreground"
                >
                  <option value="forward" disabled={currentFrame >= sceneEndFrame}>
                    向后
                  </option>
                  <option value="backward" disabled={currentFrame <= sceneStartFrame}>
                    向前
                  </option>
                </select>
              </label>
              <label className="space-y-1 text-sm text-muted-foreground">
                结束帧
                <input
                  aria-label="传播结束帧"
                  type="number"
                  min={sceneStartFrame}
                  max={sceneEndFrame}
                  value={targetEnd}
                  onChange={(event) => setTargetEnd(Number(event.target.value))}
                  className="h-(--sc-ctrl-h-md) w-full rounded-md border border-border bg-background px-2 text-sm leading-none text-foreground"
                />
              </label>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="cross-frame-conflict-policy"
                className="block text-sm text-muted-foreground"
              >
                冲突策略
              </label>
              <select
                id="cross-frame-conflict-policy"
                aria-label="冲突策略"
                aria-describedby="cross-frame-conflict-policy-hint"
                value={conflictPolicy}
                disabled={readOnly}
                onChange={(event) => {
                  const next = event.target.value;
                  if (isCrossFrameConflictPolicy(next)) {
                    setConflictPolicy(next);
                    setConfirmOverwriteAll(false);
                  }
                }}
                className="h-(--sc-ctrl-h-md) w-full rounded-md border border-border bg-background px-2 text-sm leading-none text-foreground disabled:bg-muted"
              >
                {policies.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <p
                id="cross-frame-conflict-policy-hint"
                className="text-xs leading-relaxed text-muted-foreground"
              >
                {activePolicyMeta.hint}
              </p>
              {requiresOverwriteConfirm && (
                <div
                  role="alert"
                  className="space-y-2 rounded-md border border-status-danger/30 bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
                >
                  <p className="leading-relaxed">
                    {effectivePolicyModality === "2d"
                      ? "高风险覆盖：将覆盖人工确认的关键帧与导入样本标注。"
                      : "高风险覆盖：将覆盖人工确认的关键帧与导入样本框，已关联的 2D 相机框不会同步更新。"}
                  </p>
                  <label className="flex cursor-pointer items-start gap-2 text-xs font-medium text-status-danger">
                    <input
                      type="checkbox"
                      checked={confirmOverwriteAll}
                      onChange={(event) => setConfirmOverwriteAll(event.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      {effectivePolicyModality === "2d"
                        ? "我已确认覆盖目标帧中的关键帧与样本标注"
                        : "我已确认覆盖目标帧中的关键帧与样本框"}
                    </span>
                  </label>
                </div>
              )}
            </div>

            <div className="flex min-h-(--sc-ctrl-h-sm) flex-wrap items-center border-y border-border/70 text-xs text-muted-foreground">
              目标 F{range.start}–F{range.end} · {Math.max(0, range.count)} 个逻辑帧
              {!targetValid && <span className="ml-2 text-status-danger">范围必须为 1–100 帧</span>}
            </div>
            {readOnly && (
              <p className="text-sm text-status-caution">当前任务只读，不能启动写任务。</p>
            )}
            {sourceCount > 500 && (
              <p className="text-sm text-status-caution">
                单个任务最多传播 500 个{modality === "2d" ? "标注" : " 3D 框"}，请缩小已选范围。
              </p>
            )}
            <Button variant="primary" size="sm" disabled={!canStart} onClick={start}>
              {createMutation.isPending ? "提交中…" : "启动任务"}
            </Button>

            {selectedTrackId && (
              <div className="space-y-2 border-t border-border pt-4">
                <div className="text-sm font-semibold text-foreground">当前轨迹批量插值</div>
                {supportsInterpolation ? (
                  <>
                    <p className="text-xs text-muted-foreground">
                      在当前帧 F{currentFrame} 与目标关键帧之间自动插值补全中间帧。
                    </p>
                    <div className="flex items-end gap-2">
                      <label className="min-w-0 flex-1 space-y-1 text-xs text-muted-foreground">
                        目标关键帧
                        <input
                          aria-label="插值目标帧"
                          type="number"
                          min={sceneStartFrame}
                          max={sceneEndFrame}
                          value={interpTargetFrame}
                          onChange={(event) => setInterpTargetFrame(Number(event.target.value))}
                          className="h-(--sc-ctrl-h-md) w-full rounded-md border border-border bg-background px-2 text-sm leading-none text-foreground"
                        />
                      </label>
                      <Button
                        size="sm"
                        variant="default"
                        disabled={
                          readOnly ||
                          interpolateMutation.isPending ||
                          !Number.isInteger(interpTargetFrame) ||
                          interpTargetFrame === currentFrame ||
                          interpTargetFrame < sceneStartFrame ||
                          interpTargetFrame > sceneEndFrame
                        }
                        onClick={() => interpolateMutation.mutate()}
                      >
                        {interpolateMutation.isPending ? "插值中…" : "执行插值"}
                      </Button>
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">多边形轨迹暂不支持自动插值。</p>
                )}
              </div>
            )}
          </section>

          <section
            className={
              isDock
                ? "border-t border-border pt-4"
                : "min-h-64 border-t border-border pt-4 lg:border-l lg:border-t-0 lg:pl-5 lg:pt-0"
            }
            aria-label="跨帧任务历史"
          >
            <div className="flex h-(--sc-ctrl-h-sm) items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">当前 Scene 作业</h3>
              <Button size="xs" variant="ghost" onClick={() => void jobsQuery.refetch()}>
                刷新
              </Button>
            </div>
            {jobsQuery.isError ? (
              <p className="text-sm text-status-danger">任务列表加载失败</p>
            ) : jobs.length === 0 ? (
              <p className="border-y border-dashed border-border px-3 py-5 text-center text-sm text-muted-foreground">
                暂无跨帧任务
              </p>
            ) : isDock ? (
              <div className="divide-y divide-border">
                {jobs.map((job) => {
                  const jobActive = job.status === "pending" || job.status === "running";
                  const policyLabel = conflictPolicyBadge(job);
                  const scopeLabel = sensorScopeBadge(job, cameraNameByRole);
                  return (
                    <article key={job.id} className="py-3 first:pt-0 last:pb-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-sans text-sm font-medium tabular-nums text-foreground">
                          {frameRange(job)}
                        </span>
                        <Badge variant={job.status === "failed" ? "warning" : "outline"}>
                          {STATUS_LABEL[job.status]}
                        </Badge>
                        {scopeLabel && (
                          <Badge variant="outline" data-testid="cross-frame-job-sensor-scope">
                            {scopeLabel}
                          </Badge>
                        )}
                        {policyLabel && <Badge variant="outline">{policyLabel}</Badge>}
                        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                          {job.progress_pct}%
                        </span>
                      </div>
                      <div className="mt-2">
                        <ProgressBar value={job.progress_pct} />
                      </div>
                      <p className="mt-2 text-xs text-muted-foreground">{jobSummary(job)}</p>
                      {(jobActive || hasRetryableFrames(job)) && (
                        <div className="mt-2 flex justify-end gap-2">
                          {jobActive && (
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={cancelMutation.isPending}
                              onClick={() => cancelMutation.mutate(job.id)}
                            >
                              取消
                            </Button>
                          )}
                          {!jobActive && hasRetryableFrames(job) && (
                            <Button
                              size="xs"
                              variant="default"
                              disabled={retryMutation.isPending}
                              onClick={() => retryMutation.mutate(job.id)}
                            >
                              重试失败帧
                            </Button>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            ) : (
              <ScrollArea className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
                {jobs.map((job) => {
                  const jobActive = job.status === "pending" || job.status === "running";
                  const policyLabel = conflictPolicyBadge(job);
                  const scopeLabel = sensorScopeBadge(job, cameraNameByRole);
                  return (
                    <article
                      key={job.id}
                      className="rounded-md border border-border bg-background p-3"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-sans text-sm font-medium tabular-nums text-foreground">
                          {frameRange(job)}
                        </span>
                        <Badge variant={job.status === "failed" ? "warning" : "outline"}>
                          {STATUS_LABEL[job.status]}
                        </Badge>
                        {scopeLabel && (
                          <Badge variant="outline" data-testid="cross-frame-job-sensor-scope">
                            {scopeLabel}
                          </Badge>
                        )}
                        {policyLabel && <Badge variant="outline">{policyLabel}</Badge>}
                        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                          {job.progress_pct}%
                        </span>
                      </div>
                      <div className="mt-2">
                        <ProgressBar value={job.progress_pct} />
                      </div>
                      <p className="mt-2 text-xs text-muted-foreground">{jobSummary(job)}</p>
                      {(jobActive || hasRetryableFrames(job)) && (
                        <div className="mt-2 flex justify-end gap-2">
                          {jobActive && (
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={cancelMutation.isPending}
                              onClick={() => cancelMutation.mutate(job.id)}
                            >
                              取消
                            </Button>
                          )}
                          {!jobActive && hasRetryableFrames(job) && (
                            <Button
                              size="xs"
                              variant="default"
                              disabled={retryMutation.isPending}
                              onClick={() => retryMutation.mutate(job.id)}
                            >
                              重试失败帧
                            </Button>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </ScrollArea>
            )}
          </section>
        </div>
      ) : (
        <TrackOperationsPanel
          taskId={taskId}
          currentFrame={currentFrame}
          sceneStartFrame={sceneStartFrame}
          sceneEndFrame={sceneEndFrame}
          selectedTrackId={selectedTrackId}
          selectedAnnotationId={selectedAnnotationIds[0] ?? null}
          trackNumbers={trackNumbers}
          modality={modality}
          readOnly={readOnly}
          initialOperation={initialTrackOperation}
          requestId={requestId}
        />
      )}
    </div>
  );

  if (isDock) {
    return <ScrollArea className="h-full overflow-y-auto bg-card">{body}</ScrollArea>;
  }
  return body;
}

export function CrossFrameJobCenter({ open, onClose, ...rest }: CrossFrameJobCenterProps) {
  return (
    <Modal open={open} onClose={onClose} title="3D 跨帧任务中心" width={720} backdropBlur={false}>
      <SceneCrossFrameWorkbench {...rest} active={open} layout="modal" />
    </Modal>
  );
}
