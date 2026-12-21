import { originalOwnerKey } from "@/api/originals";
import { useOriginalAssetOwner } from "./useOriginalAssetOwner";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import { isWorkbenchInteractionBlocked } from "../../state/workbenchInteractionGuards";
import {
  clearViewportVisibleIds,
  publishViewportVisibleIds,
} from "../../state/viewportFrustumStore";
import { resolveThreeDTransformModeKey } from "./ThreeDWorkbench.helpers";

import type { PointcloudCameraState } from "@/api/auth";
import type { WorkbenchLayoutPatch } from "@/pages/Workbench/state/useWorkbenchConfig";
import type { LidarAxisConvention } from "@/types";

import { getWorkbenchGpuRuntime } from "../../engine-gpu/runtime";
import {
  PointCloudScene,
  type BoxPsr,
  type PointCloudRecoveryDescriptor,
  type PointCloudRecoveryState,
  type PointCloudStats,
  type PointCloudViewState,
  type SceneMeasurementPath,
  type SceneBox,
} from "./PointCloudScene";
import type {
  PointCloudRendererMode,
  PointCloudRendererStatus,
} from "./rendering/pointCloudRenderer";
import type { PointCloudVisibleRegions } from "./PointCloudTriViewPass";
import {
  cancelActivePointCloudFrameLoad,
  createTaskPointCloudLodFetcher,
  getDecodedPointCloudFrameSync,
  loadDecodedPointCloudFrame,
} from "./pointCloudAssetCache";
import type { BinPointLayout, PointCloudFormat } from "./geometry/pointcloudDecoders";
import { markPointCloudPaint, markPointCloudStage } from "./pointCloudTiming";
import { publishPointCloudResourceTrace } from "@/utils/pointCloudNavigationDiagnostics";

interface UsePointCloudSceneParams {
  viewportRef: RefObject<HTMLDivElement | null>;
  renderSurface?: HTMLElement | null;
  layoutKey?: string | number;
  getVisibleRegions?: PointCloudVisibleRegions;
  sceneRef: MutableRefObject<PointCloudScene | null>;
  pcdDecimate: number;
  rendererMode?: PointCloudRendererMode;
  pointSize: number;
  showGrid: boolean;
  showAxisGizmo: boolean;
  cameraDamping: number;
  persistCameraView: boolean;
  playbackActive?: boolean;
  paused?: boolean;
  keyboardEnabled?: boolean;
  pointCloudUrl: string | undefined;
  pointCloudFormat?: PointCloudFormat;
  binLayout?: BinPointLayout | null;
  pointCloudTaskId?: string;
  pointCloudLodUrl?: string | null;
  deferPointCloudDisplay?: boolean;
  continuityKey: string | null;
  axisConvention: LidarAxisConvention;
  boxes: SceneBox[];
  measurementPaths?: SceneMeasurementPath[];
  selectedId: string | null;
  selectedPsrEditable: boolean;
  pointcloudCamera: PointcloudCameraState | null;
  onWorkbenchLayoutChange: (patch: WorkbenchLayoutPatch) => void;
  onViewModeChange: (mode: PointCloudViewState["mode"]) => void;
  onTransformCommit: (id: string, psr: BoxPsr) => void;
  onTransformPreview: (id: string, psr: BoxPsr) => void;
  onGeometryPainted?: (pointCloudUrl: string, at: number) => void;
  onTransformModeChange?: (mode: "translate" | "rotate" | "scale") => void;
}

interface UsePointCloudSceneResult {
  stats: PointCloudStats | null;
  loadError: string | null;
  rendererError: string | null;
  isLoading: boolean;
  loadedPointCloudUrl: string | null;
  rendererStatus: PointCloudRendererStatus | null;
  recoveryState: PointCloudRecoveryState | null;
  retryLoad: () => void;
}

const RUNTIME_VIEW_TRANSFER_TTL_MS = 10_000;
const EMPTY_MEASUREMENT_PATHS: SceneMeasurementPath[] = [];
let pendingRuntimeViewTransfer: {
  continuityKey: string;
  owner: string;
  view: PointCloudViewState;
  expiresAt: number;
} | null = null;

interface PointCloudSourceBinding {
  pointCloudUrl: string;
  pointCloudLodUrl: string | null;
  axisConvention: LidarAxisConvention;
  continuityKey: string;
  owner: string;
}

interface PendingRuntimeRecoveryTransfer extends PointCloudSourceBinding {
  descriptor: PointCloudRecoveryDescriptor;
  reason: string;
  previousView: PointCloudViewState | null;
  expiresAt: number;
}

let pendingRuntimeRecoveryTransfer: PendingRuntimeRecoveryTransfer | null = null;

function doesRecoveryDescriptorMatchSource(
  descriptor: PointCloudRecoveryDescriptor,
  source: {
    pointCloudUrl: string;
    pointCloudLodUrl: string | null;
    axisConvention: LidarAxisConvention;
  },
): boolean {
  if (descriptor.axisConvention !== source.axisConvention) return false;
  if (descriptor.kind === "octree") {
    if (!source.pointCloudLodUrl) return false;
    const manifestMatches = descriptor.manifestUrl === source.pointCloudLodUrl;
    const sourceMatches =
      descriptor.sourceUrl !== null
        ? descriptor.sourceUrl === source.pointCloudUrl
        : descriptor.sourceIdentity === source.pointCloudUrl;
    return manifestMatches && sourceMatches;
  }
  return (
    !source.pointCloudLodUrl &&
    descriptor.url === source.pointCloudUrl &&
    descriptor.sourceIdentity === source.pointCloudUrl
  );
}

function storeRuntimeViewTransfer(continuityKey: string, view: PointCloudViewState, owner: string) {
  if (owner !== originalOwnerKey()) return;
  pendingRuntimeViewTransfer = {
    continuityKey,
    owner,
    view,
    expiresAt: Date.now() + RUNTIME_VIEW_TRANSFER_TTL_MS,
  };
}

function storeRuntimeRecoveryTransfer(
  binding: PointCloudSourceBinding,
  descriptor: PointCloudRecoveryDescriptor,
  reason: string,
  previousView: PointCloudViewState | null,
) {
  if (binding.owner !== originalOwnerKey()) return;
  pendingRuntimeRecoveryTransfer = {
    ...binding,
    descriptor,
    reason,
    previousView,
    expiresAt: Date.now() + RUNTIME_VIEW_TRANSFER_TTL_MS,
  };
}

function takeRuntimeRecoveryTransfer(continuityKey: string | null, owner: string) {
  const pending = pendingRuntimeRecoveryTransfer;
  pendingRuntimeRecoveryTransfer = null;
  if (!pending || continuityKey === null) return null;
  if (
    pending.owner !== owner ||
    pending.continuityKey !== continuityKey ||
    pending.expiresAt < Date.now()
  ) {
    return null;
  }
  return pending;
}

function takeRuntimeViewTransfer(
  continuityKey: string | null,
  owner: string,
): PointCloudViewState | null {
  const pending = pendingRuntimeViewTransfer;
  pendingRuntimeViewTransfer = null;
  if (!pending || continuityKey === null) return null;
  if (
    pending.owner !== owner ||
    pending.continuityKey !== continuityKey ||
    pending.expiresAt < Date.now()
  )
    return null;
  return pending.view;
}

export function usePointCloudScene(params: UsePointCloudSceneParams): UsePointCloudSceneResult {
  const {
    viewportRef,
    renderSurface = null,
    layoutKey,
    getVisibleRegions,
    sceneRef,
    pcdDecimate,
    rendererMode = "webgpu",
    pointSize,
    showGrid,
    showAxisGizmo,
    cameraDamping,
    persistCameraView,
    playbackActive = false,
    paused = false,
    keyboardEnabled = true,
    pointCloudUrl,
    pointCloudFormat,
    binLayout,
    pointCloudTaskId,
    pointCloudLodUrl,
    deferPointCloudDisplay = false,
    continuityKey,
    axisConvention,
    boxes,
    measurementPaths = EMPTY_MEASUREMENT_PATHS,
    selectedId,
    selectedPsrEditable,
    pointcloudCamera,
    onWorkbenchLayoutChange,
    onViewModeChange,
    onTransformCommit,
    onTransformPreview,
    onGeometryPainted,
    onTransformModeChange,
  } = params;

  const originalOwner = useOriginalAssetOwner();
  const [loadState, setLoadState] = useState<{
    stats: PointCloudStats | null;
    loadedPointCloudUrl: string | null;
    isLoading: boolean;
  }>({ stats: null, loadedPointCloudUrl: null, isLoading: false });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rendererError, setRendererError] = useState<string | null>(null);
  const [rendererStatus, setRendererStatus] = useState<PointCloudRendererStatus | null>(null);
  const [recoveryState, setRecoveryState] = useState<PointCloudRecoveryState | null>(null);
  const [rendererReadyVersion, setRendererReadyVersion] = useState(0);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [rendererAttempt, setRendererAttempt] = useState(0);
  const retryLoad = useCallback(() => {
    if (sceneRef.current) setLoadAttempt((value) => value + 1);
    else setRendererAttempt((value) => value + 1);
  }, [sceneRef]);
  const [rendererCircuitReason, setRendererCircuitReason] = useState<string | null>(() => {
    if (rendererMode !== "webgpu") return null;
    const circuit = getWorkbenchGpuRuntime().getCircuitState();
    return circuit.kind === "open" ? null : circuit.reason;
  });
  const deferPointCloudDisplayRef = useRef(deferPointCloudDisplay);
  deferPointCloudDisplayRef.current = deferPointCloudDisplay;

  useEffect(() => {
    if (rendererMode !== "webgpu") {
      setRendererCircuitReason(null);
      return;
    }
    const runtime = getWorkbenchGpuRuntime();
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const syncCircuit = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      const circuit = runtime.getCircuitState();
      if (circuit.kind === "open") {
        setRendererCircuitReason(null);
        return;
      }
      setRendererCircuitReason(circuit.reason);
      if (circuit.kind === "cooldown" && circuit.cooldownRemainingMs > 0) {
        retryTimer = setTimeout(syncCircuit, circuit.cooldownRemainingMs + 10);
      }
    };
    syncCircuit();
    const unsub = runtime.subscribe(syncCircuit);
    return () => {
      unsub();
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
  }, [rendererMode]);

  const persistCameraViewRef = useRef(persistCameraView);
  persistCameraViewRef.current = persistCameraView;
  const playbackActiveRef = useRef(playbackActive);
  playbackActiveRef.current = playbackActive;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const lastSavedCameraViewRef = useRef<PointcloudCameraState | null>(pointcloudCamera);
  const pointcloudCameraRef = useRef(pointcloudCamera);
  pointcloudCameraRef.current = pointcloudCamera;
  const onWorkbenchLayoutChangeRef = useRef(onWorkbenchLayoutChange);
  onWorkbenchLayoutChangeRef.current = onWorkbenchLayoutChange;
  const onViewModeChangeRef = useRef(onViewModeChange);
  onViewModeChangeRef.current = onViewModeChange;
  const onTransformCommitRef = useRef(onTransformCommit);
  onTransformCommitRef.current = onTransformCommit;
  const onTransformPreviewRef = useRef(onTransformPreview);
  onTransformPreviewRef.current = onTransformPreview;
  const onGeometryPaintedRef = useRef(onGeometryPainted);
  onGeometryPaintedRef.current = onGeometryPainted;
  const cameraSaveRafRef = useRef<number | null>(null);
  const frustumPublishRafRef = useRef<number | null>(null);
  const pendingCameraViewRef = useRef<PointCloudViewState | null>(null);
  const suspendCameraSaveRef = useRef(false);
  const loadSequenceRef = useRef(0);
  const loadedContinuityKeyRef = useRef<string | null>(null);
  const loadedOwnerRef = useRef<string | null>(null);
  const loadedSourceRef = useRef<PointCloudSourceBinding | null>(null);
  const activeSourceRef = useRef<{
    pointCloudUrl: string | null;
    pointCloudLodUrl: string | null;
    axisConvention: LidarAxisConvention;
    continuityKey: string | null;
    owner: string;
  }>({
    pointCloudUrl: pointCloudUrl ?? null,
    pointCloudLodUrl: pointCloudLodUrl ?? null,
    axisConvention,
    continuityKey,
    owner: originalOwner,
  });
  activeSourceRef.current = {
    pointCloudUrl: pointCloudUrl ?? null,
    pointCloudLodUrl: pointCloudLodUrl ?? null,
    axisConvention,
    continuityKey,
    owner: originalOwner,
  };
  const renderSurfaceRef = useRef(renderSurface);
  renderSurfaceRef.current = renderSurface;
  const visibleRegionsRef = useRef(getVisibleRegions);
  visibleRegionsRef.current = getVisibleRegions;

  const isSameCameraView = (a: PointcloudCameraState | null, b: PointcloudCameraState) => {
    if (!a || a.mode !== b.mode) return false;
    const eqVec = (u: readonly number[], v: readonly number[]) =>
      u.length === 3 &&
      v.length === 3 &&
      Math.abs(u[0] - v[0]) < 1e-4 &&
      Math.abs(u[1] - v[1]) < 1e-4 &&
      Math.abs(u[2] - v[2]) < 1e-4;
    return eqVec(a.position, b.position) && eqVec(a.target, b.target) && eqVec(a.up, b.up);
  };

  const scheduleFrustumPublish = useCallback(() => {
    if (frustumPublishRafRef.current !== null) return;
    frustumPublishRafRef.current = window.requestAnimationFrame(() => {
      frustumPublishRafRef.current = null;
      const scene = sceneRef.current;
      if (!scene) return;
      publishViewportVisibleIds(scene.getVisibleBoxIds());
    });
  }, [sceneRef]);

  const scheduleCameraViewSave = useCallback(
    (view: PointCloudViewState) => {
      onViewModeChangeRef.current(view.mode);
      scheduleFrustumPublish();
      if (suspendCameraSaveRef.current || originalOwner !== originalOwnerKey()) return;
      const loadedContinuityKey = loadedContinuityKeyRef.current;
      if (loadedContinuityKey !== null)
        storeRuntimeViewTransfer(loadedContinuityKey, view, originalOwner);
      if (!persistCameraViewRef.current || playbackActiveRef.current) return;
      pendingCameraViewRef.current = view;
      if (cameraSaveRafRef.current !== null) return;
      cameraSaveRafRef.current = window.requestAnimationFrame(() => {
        if (originalOwner !== originalOwnerKey()) return;
        cameraSaveRafRef.current = null;
        const next = pendingCameraViewRef.current;
        pendingCameraViewRef.current = null;
        if (!next || !persistCameraViewRef.current || playbackActiveRef.current) return;
        if (isSameCameraView(lastSavedCameraViewRef.current, next)) return;
        lastSavedCameraViewRef.current = next;
        onWorkbenchLayoutChangeRef.current({ pointcloudCamera: next });
      });
    },
    [originalOwner, scheduleFrustumPublish],
  );

  const scheduleCameraViewSaveRef = useRef(scheduleCameraViewSave);
  scheduleCameraViewSaveRef.current = scheduleCameraViewSave;

  useLayoutEffect(() => {
    if (cameraSaveRafRef.current !== null) {
      window.cancelAnimationFrame(cameraSaveRafRef.current);
      cameraSaveRafRef.current = null;
    }
    pendingCameraViewRef.current = null;
    pendingRuntimeRecoveryTransfer = null;
    loadedContinuityKeyRef.current = null;
    loadedOwnerRef.current = null;
    loadedSourceRef.current = null;
    suspendCameraSaveRef.current = true;
    loadSequenceRef.current++;
    sceneRef.current?.retirePointCloud();
    sceneRef.current?.setViewChangeHandler(scheduleCameraViewSave);
    cancelActivePointCloudFrameLoad();
    setLoadError(null);
    setRecoveryState(null);
    setLoadState({ stats: null, loadedPointCloudUrl: null, isLoading: !!pointCloudUrl });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [originalOwner, sceneRef, scheduleCameraViewSave]);
  useEffect(() => {
    const container = viewportRef.current;
    if (!container) return;
    let cancelled = false;
    const initController = new AbortController();
    let scene: PointCloudScene | null = null;
    let ro: ResizeObserver | null = null;
    let unsubRecovery: (() => void) | null = null;
    setRendererStatus(null);
    setRendererError(null);
    setLoadError(null);
    setLoadState({ stats: null, loadedPointCloudUrl: null, isLoading: !!pointCloudUrl });
    const effectiveMode: PointCloudRendererMode = rendererCircuitReason
      ? "webgl2-fallback"
      : rendererMode;
    void PointCloudScene.create(container, {
      signal: initController.signal,
      renderSurface: renderSurfaceRef.current,
      getVisibleRegions: (element) =>
        visibleRegionsRef.current?.(element) ?? [element.getBoundingClientRect()],
      decimateThreshold: pcdDecimate,
      rendererMode: effectiveMode,
      onDeviceLost: (reason) => {
        if (!cancelled && rendererMode === "webgpu") {
          const previousView = scene?.getViewState() ?? null;
          const descriptor = scene?.getRecoveryDescriptor() ?? null;
          scene?.invalidateGpuHandlesForDeviceLoss(reason);
          const loadedSource = loadedSourceRef.current;
          const activeSource = activeSourceRef.current;
          if (
            descriptor &&
            loadedSource &&
            activeSource.pointCloudUrl === loadedSource.pointCloudUrl &&
            activeSource.pointCloudLodUrl === loadedSource.pointCloudLodUrl &&
            activeSource.axisConvention === loadedSource.axisConvention &&
            activeSource.continuityKey === loadedSource.continuityKey &&
            activeSource.owner === loadedSource.owner &&
            doesRecoveryDescriptorMatchSource(descriptor, loadedSource)
          ) {
            storeRuntimeRecoveryTransfer(loadedSource, descriptor, reason, previousView);
          } else {
            pendingRuntimeRecoveryTransfer = null;
          }
          setRecoveryState({ kind: "recovering", reason, previousView });
          const runtime = getWorkbenchGpuRuntime();
          const activeGen = runtime.getActiveGeneration();
          if (activeGen !== null) {
            runtime.reportDeviceLoss(activeGen, reason);
          }
          const circuit = runtime.getCircuitState();
          setRendererCircuitReason(circuit.reason ?? `webgpu-device-lost: ${reason}`);
        }
      },
    })
      .then((created) => {
        if (cancelled) {
          created.dispose();
          return;
        }
        scene = created;
        sceneRef.current = created;
        unsubRecovery = created.subscribeRecoveryState((next) => {
          if (cancelled) return;
          setRecoveryState(next);
          if (next?.kind === "source-unavailable") {
            loadedSourceRef.current = null;
            setLoadState({ stats: null, loadedPointCloudUrl: null, isLoading: false });
            setLoadError(next.reason);
          } else if (next?.kind === "ready") {
            setLoadError(null);
          }
        });
        created.setPointSize(pointSize);
        created.setGridVisible(showGrid);
        created.setAxisGizmoVisible(showAxisGizmo);
        created.setCameraDamping(cameraDamping);
        created.setPaused(pausedRef.current);
        created.setViewChangeHandler(scheduleCameraViewSaveRef.current);
        created.setTransformHandler((id, psr, commit) => {
          if (commit) onTransformCommitRef.current(id, psr);
          else onTransformPreviewRef.current(id, psr);
        });
        ro = new ResizeObserver(() => created.resize());
        ro.observe(container);
        const status = created.getRendererStatus();
        setRendererStatus(
          rendererCircuitReason
            ? { ...status, requestedMode: rendererMode, fallbackReason: rendererCircuitReason }
            : status,
        );
        setRendererReadyVersion((value) => value + 1);
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadState({ stats: null, loadedPointCloudUrl: null, isLoading: false });
        setRendererError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      initController.abort();
      if (cameraSaveRafRef.current !== null) {
        window.cancelAnimationFrame(cameraSaveRafRef.current);
        cameraSaveRafRef.current = null;
      }
      if (frustumPublishRafRef.current !== null) {
        window.cancelAnimationFrame(frustumPublishRafRef.current);
        frustumPublishRafRef.current = null;
      }
      clearViewportVisibleIds();
      const loadedContinuityKey = loadedContinuityKeyRef.current;
      const loadedOwner = loadedOwnerRef.current;
      if (
        scene &&
        loadedContinuityKey !== null &&
        loadedOwner !== null &&
        !suspendCameraSaveRef.current
      ) {
        storeRuntimeViewTransfer(loadedContinuityKey, scene.getViewState(), loadedOwner);
      }
      ro?.disconnect();
      unsubRecovery?.();
      loadedSourceRef.current = null;
      scene?.dispose();
      if (sceneRef.current === scene) sceneRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rendererCircuitReason, rendererMode, rendererAttempt]);

  useLayoutEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    scene.setRenderSurface(renderSurface);
    const observer = new ResizeObserver(() => scene.resize());
    if (renderSurface) observer.observe(renderSurface);
    return () => observer.disconnect();
  }, [renderSurface, rendererReadyVersion, sceneRef]);

  useLayoutEffect(() => {
    sceneRef.current?.resize();
  }, [layoutKey, getVisibleRegions, rendererReadyVersion, sceneRef]);

  useEffect(() => {
    sceneRef.current?.setPointSize(pointSize);
  }, [pointSize, loadState.stats, rendererReadyVersion, sceneRef]);

  useEffect(() => {
    sceneRef.current?.setGridVisible(showGrid);
  }, [showGrid, rendererReadyVersion, sceneRef]);

  useEffect(() => {
    sceneRef.current?.setAxisGizmoVisible(showAxisGizmo);
  }, [showAxisGizmo, rendererReadyVersion, sceneRef]);

  useEffect(() => {
    sceneRef.current?.setCameraDamping(cameraDamping);
  }, [cameraDamping, rendererReadyVersion, sceneRef]);

  useEffect(() => {
    sceneRef.current?.setDecimateThreshold(pcdDecimate);
  }, [pcdDecimate, rendererReadyVersion, sceneRef]);

  useEffect(() => {
    sceneRef.current?.setPaused(paused);
  }, [paused, rendererReadyVersion, sceneRef]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) {
      if (pointCloudUrl && !pointCloudLodUrl) {
        publishPointCloudResourceTrace(pointCloudUrl, {
          type: "waiting-renderer",
          status: "pending",
          pending: true,
        });
        void loadDecodedPointCloudFrame(pointCloudUrl, axisConvention, pcdDecimate, {
          format: pointCloudFormat,
          binLayout,
        }).catch(() => undefined);
      }
      return;
    }
    const loadSequence = ++loadSequenceRef.current;
    setLoadError(null);
    if (!pointCloudUrl) {
      loadedSourceRef.current = null;
      setLoadState({ stats: null, loadedPointCloudUrl: null, isLoading: false });
      scene.clearPointCloud();
      suspendCameraSaveRef.current = false;
      return;
    }
    const sameSceneContinuity =
      continuityKey !== null &&
      loadedContinuityKeyRef.current === continuityKey &&
      loadedOwnerRef.current === originalOwner;
    let runtimeView = sameSceneContinuity
      ? scene.getViewState()
      : takeRuntimeViewTransfer(continuityKey, originalOwner);
    let preserveCurrentSceneView = sameSceneContinuity;
    const controller = new AbortController();
    const shouldCommit = () =>
      !controller.signal.aborted &&
      originalOwner === originalOwnerKey() &&
      loadSequence === loadSequenceRef.current &&
      sceneRef.current === scene;
    const loadOptions = {
      shouldCommit,
      visible: !deferPointCloudDisplayRef.current,
      preserveView: Boolean(runtimeView),
      pointCloudFormat,
      binLayout,
      sourceUrl: pointCloudUrl,
      axisConvention,
      sourceIdentity: pointCloudUrl,
    };

    const recoveryTransfer = takeRuntimeRecoveryTransfer(continuityKey, originalOwner);
    const currentSource = {
      pointCloudUrl,
      pointCloudLodUrl: pointCloudLodUrl ?? null,
      axisConvention,
    };
    const canRestoreFromRecoveryTransfer = Boolean(
      recoveryTransfer &&
      recoveryTransfer.pointCloudUrl === currentSource.pointCloudUrl &&
      recoveryTransfer.pointCloudLodUrl === currentSource.pointCloudLodUrl &&
      recoveryTransfer.axisConvention === currentSource.axisConvention &&
      doesRecoveryDescriptorMatchSource(recoveryTransfer.descriptor, currentSource),
    );

    const cachedFrame =
      !canRestoreFromRecoveryTransfer && !pointCloudLodUrl
        ? getDecodedPointCloudFrameSync(
            pointCloudUrl,
            axisConvention,
            pcdDecimate,
            pointCloudFormat,
            binLayout,
          )
        : null;

    if (cachedFrame) {
      const syncStart = performance.now();
      publishPointCloudResourceTrace(pointCloudUrl, {
        type: "load-start",
        status: "pending",
        pending: true,
      });
      suspendCameraSaveRef.current = true;
      const stats = scene.commitDecodedFrame(cachedFrame, loadOptions);
      markPointCloudStage("pcd-frame-ready", pointCloudUrl, syncStart, true);
      if (runtimeView) {
        if (!preserveCurrentSceneView) scene.applyViewState(runtimeView);
      } else if (persistCameraViewRef.current) {
        scene.applyViewState(pointcloudCameraRef.current);
      }
      loadedContinuityKeyRef.current = continuityKey;
      loadedOwnerRef.current = originalOwner;
      loadedSourceRef.current =
        continuityKey !== null
          ? {
              pointCloudUrl,
              pointCloudLodUrl: pointCloudLodUrl ?? null,
              axisConvention,
              continuityKey,
              owner: originalOwner,
            }
          : null;
      lastSavedCameraViewRef.current = scene.getViewState();
      onViewModeChangeRef.current(scene.getViewState().mode);
      setLoadState({ stats, loadedPointCloudUrl: pointCloudUrl, isLoading: false });
      publishPointCloudResourceTrace(pointCloudUrl, {
        type: "load-committed",
        status: "success",
        pending: false,
      });
      markPointCloudPaint("geometry-ready", pointCloudUrl, shouldCommit, (at) =>
        onGeometryPaintedRef.current?.(pointCloudUrl, at),
      );
      suspendCameraSaveRef.current = false;
      return () => {
        controller.abort();
        if (
          continuityKey !== null &&
          loadedContinuityKeyRef.current === continuityKey &&
          !suspendCameraSaveRef.current
        ) {
          storeRuntimeViewTransfer(continuityKey, scene.getViewState(), originalOwner);
        }
      };
    }

    setLoadState((previous) => ({ ...previous, isLoading: true }));
    publishPointCloudResourceTrace(pointCloudUrl, {
      type: "load-start",
      status: "pending",
      pending: true,
    });
    const loadPcd = () => scene.loadPcd(pointCloudUrl, axisConvention, loadOptions);
    const commit = (stats: PointCloudStats) => {
      if (!shouldCommit()) {
        publishPointCloudResourceTrace(pointCloudUrl, {
          type: "load-stale-result",
          status: controller.signal.aborted ? "cancelled" : "superseded",
          pending: false,
        });
        return;
      }
      if (runtimeView) {
        if (!preserveCurrentSceneView) scene.applyViewState(runtimeView);
      } else if (persistCameraViewRef.current) {
        scene.applyViewState(pointcloudCameraRef.current);
      }
      loadedContinuityKeyRef.current = continuityKey;
      loadedOwnerRef.current = originalOwner;
      loadedSourceRef.current =
        continuityKey !== null
          ? {
              pointCloudUrl,
              pointCloudLodUrl: pointCloudLodUrl ?? null,
              axisConvention,
              continuityKey,
              owner: originalOwner,
            }
          : null;
      lastSavedCameraViewRef.current = scene.getViewState();
      onViewModeChangeRef.current(scene.getViewState().mode);
      setLoadState({ stats, loadedPointCloudUrl: pointCloudUrl, isLoading: false });
      publishPointCloudResourceTrace(pointCloudUrl, {
        type: "load-committed",
        status: "success",
        pending: false,
      });
      markPointCloudPaint("geometry-ready", pointCloudUrl, shouldCommit, (at) =>
        onGeometryPaintedRef.current?.(pointCloudUrl, at),
      );
      suspendCameraSaveRef.current = false;
    };
    const fail = (e: unknown) => {
      if (!shouldCommit()) {
        publishPointCloudResourceTrace(pointCloudUrl, {
          type: "load-rejected-after-cancel",
          status: controller.signal.aborted ? "cancelled" : "superseded",
          pending: false,
        });
        return;
      }
      suspendCameraSaveRef.current = false;
      loadedSourceRef.current = null;
      const message = e instanceof Error ? e.message : String(e);
      scene.markSourceUnavailable(message);
      setLoadState({ stats: null, loadedPointCloudUrl: null, isLoading: false });
      setLoadError(message);
      setRecoveryState({ kind: "source-unavailable", reason: message });
      publishPointCloudResourceTrace(pointCloudUrl, {
        type: "load-error",
        status: e instanceof Error ? e.name : "unknown-error",
        pending: false,
      });
    };
    const load = async () => {
      if (canRestoreFromRecoveryTransfer && recoveryTransfer) {
        const restored = await scene.restoreFromRecoveryDescriptor(recoveryTransfer.descriptor, {
          reason: recoveryTransfer.reason,
          previousView: recoveryTransfer.previousView ?? runtimeView,
          shouldCommit,
          visible: !deferPointCloudDisplayRef.current,
          signal: controller.signal,
        });
        if (!shouldCommit()) {
          throw new DOMException("Point cloud recovery superseded", "AbortError");
        }
        if (restored.state.kind === "ready" && restored.stats) {
          return restored.stats;
        }
        const reason =
          restored.state.kind === "source-unavailable"
            ? restored.state.reason
            : "Point cloud recovery failed";
        throw new Error(reason);
      }
      if (pointCloudLodUrl && pointCloudTaskId) {
        try {
          return await scene.loadOctreeLodManifest(pointCloudLodUrl, {
            ...loadOptions,
            axisConvention,
            signal: controller.signal,
            fetchImpl: createTaskPointCloudLodFetcher(pointCloudLodUrl, pointCloudTaskId),
            onRefined: (stats) => {
              if (shouldCommit()) {
                setLoadState({ stats, loadedPointCloudUrl: pointCloudUrl, isLoading: false });
              }
            },
            onUnavailable: () => {
              if (!shouldCommit()) return;
              runtimeView = scene.getViewState();
              preserveCurrentSceneView = false;
              suspendCameraSaveRef.current = true;
              setLoadState((previous) => ({ ...previous, isLoading: true }));
              void loadPcd().then(commit, fail);
            },
          });
        } catch (error) {
          if (!shouldCommit()) throw error;
        }
      }
      return loadPcd();
    };
    suspendCameraSaveRef.current = true;
    void load().then(commit, fail);
    return () => {
      controller.abort();
      publishPointCloudResourceTrace(pointCloudUrl, {
        type: "load-cancel-requested",
        status: "cancelled",
        pending: true,
      });
      cancelActivePointCloudFrameLoad();
      if (
        continuityKey !== null &&
        loadedContinuityKeyRef.current === continuityKey &&
        !suspendCameraSaveRef.current
      ) {
        storeRuntimeViewTransfer(continuityKey, scene.getViewState(), originalOwner);
      }
    };
  }, [
    originalOwner,
    pointCloudUrl,
    pointCloudFormat,
    binLayout,
    pointCloudLodUrl,
    pointCloudTaskId,
    continuityKey,
    axisConvention,
    pcdDecimate,
    rendererReadyVersion,
    sceneRef,
    loadAttempt,
  ]);

  useEffect(() => {
    sceneRef.current?.setBoxes(boxes);
    scheduleFrustumPublish();
  }, [boxes, rendererReadyVersion, sceneRef, scheduleFrustumPublish]);

  useEffect(() => {
    sceneRef.current?.setMeasurementPaths(measurementPaths);
  }, [measurementPaths, rendererReadyVersion, loadState.loadedPointCloudUrl, sceneRef]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    if (selectedId && selectedPsrEditable) scene.attachTransform(selectedId);
    else scene.detachTransform();
  }, [boxes, selectedId, selectedPsrEditable, rendererReadyVersion, sceneRef]);

  useEffect(() => {
    if (!keyboardEnabled || !selectedId || !selectedPsrEditable) return;
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const mode = resolveThreeDTransformModeKey(e);
      if (mode) {
        sceneRef.current?.setTransformMode(mode);
        onTransformModeChange?.(mode);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keyboardEnabled, selectedId, selectedPsrEditable, sceneRef, onTransformModeChange]);

  return {
    stats: loadState.stats,
    loadError,
    rendererError,
    isLoading: loadState.isLoading,
    loadedPointCloudUrl: loadState.loadedPointCloudUrl,
    rendererStatus,
    recoveryState,
    retryLoad,
  };
}
