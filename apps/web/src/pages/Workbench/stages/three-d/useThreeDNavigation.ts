import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import type { AnnotationPayload, AnnotationUpdatePayload } from "@/api/tasks";
import type { AnnotationResponse } from "@/types";
import type { CuboidFitMode } from "../../engine-gpu/cuboidFitCompute";
import { listenForWorkbenchFocusLoss } from "../../state/useWorkbenchFocusLoss";
import { isWorkbenchInteractionBlocked } from "../../state/workbenchInteractionGuards";
import {
  createAoiBoxAroundSelection,
  createInitialAoiBox,
  type AoiBoxState,
} from "./geometry/aoiBox";
import type { LidarAxisConvention } from "./geometry/axisConvention";
import type { Psr } from "./geometry/triview";
import {
  computeBoxNudge,
  resolveNumpadStandardView,
  type FlyKeyState,
} from "./geometry/viewNavigation";
import type { PointCloudScene, SceneBox } from "./PointCloudScene";
import type { PointCloudRendererStatus } from "./rendering/pointCloudRenderer";
import {
  boxGeometryFromPsr,
  geometryConvention,
  psrToForm,
  type PsrField,
} from "./ThreeDWorkbench.helpers";

export interface UseThreeDNavigationParams {
  sceneRef: MutableRefObject<PointCloudScene | null>;
  rendererStatus: PointCloudRendererStatus | null;
  stats: unknown;
  taskId: string | null;
  effectiveTaskId: string | null;
  axisConvention: LidarAxisConvention;
  annotations?: AnnotationResponse[];
  boxes: SceneBox[];
  selectedId: string | null;
  selectedBox: SceneBox | null;
  selectedAnn: AnnotationResponse | null;
  selectedPsrEditable: boolean;
  fitBox: Record<CuboidFitMode, () => void>;
  selectedTrackId: string | null;
  playbackTrackId: string | null;
  setDraftPsr: Dispatch<
    SetStateAction<{ id: string; psr: Psr; source: "gizmo" | "triview" } | null>
  >;
  setForm: Dispatch<SetStateAction<Record<PsrField, string> | null>>;
  updateAnnotationWithHistory: (
    annotationId: string,
    before: AnnotationUpdatePayload,
    after: AnnotationUpdatePayload,
  ) => void;
  onToggleTriView?: () => void;
  keyboardEnabled?: boolean;
}

export function useThreeDNavigation({
  sceneRef,
  rendererStatus,
  stats,
  taskId,
  effectiveTaskId,
  axisConvention,
  annotations,
  boxes,
  selectedId,
  selectedBox,
  selectedAnn,
  selectedPsrEditable,
  fitBox,
  selectedTrackId,
  playbackTrackId,
  setDraftPsr,
  setForm,
  updateAnnotationWithHistory,
  onToggleTriView,
  keyboardEnabled = true,
}: UseThreeDNavigationParams) {
  const [allowPitchRollGizmo, setAllowPitchRollGizmo] = useState(false);
  const [lockCameraOnObject, setLockCameraOnObject] = useState(false);
  const [followObject, setFollowObject] = useState(false);
  const [playObjectLoop, setPlayObjectLoop] = useState(false);
  const [aoiBox, setAoiBox] = useState<AoiBoxState | null>(null);

  useEffect(() => {
    sceneRef.current?.setAoiBox(aoiBox);
  }, [aoiBox, rendererStatus, sceneRef, stats]);

  const handleToggleAoi = useCallback(() => {
    setAoiBox((prev) => {
      if (prev?.active) return { ...prev, active: false };
      if (selectedBox) return createAoiBoxAroundSelection(selectedBox);
      const target = sceneRef.current?.getViewState().target ?? [0, 0, 0];
      return createInitialAoiBox(target);
    });
  }, [sceneRef, selectedBox]);

  const handleChangeAoi = useCallback((patch: Partial<AoiBoxState>) => {
    setAoiBox((prev) => (prev ? { ...prev, ...patch } : prev));
  }, []);

  const handleCenterAoiOnSelection = useCallback(() => {
    if (!selectedBox) return;
    setAoiBox((prev) =>
      prev
        ? { ...prev, active: true, center: [...selectedBox.center] }
        : createAoiBoxAroundSelection(selectedBox),
    );
  }, [selectedBox]);

  const handleResetAoi = useCallback(() => {
    const target = selectedBox?.center ?? sceneRef.current?.getViewState().target ?? [0, 0, 0];
    setAoiBox(createInitialAoiBox(target));
  }, [sceneRef, selectedBox?.center]);

  useEffect(() => {
    if (!keyboardEnabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || isWorkbenchInteractionBlocked(e)) return;
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key !== "a" && key !== "v") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (key === "a") {
        e.preventDefault();
        handleToggleAoi();
      } else if (key === "v" && onToggleTriView) {
        e.preventDefault();
        onToggleTriView();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleToggleAoi, keyboardEnabled, onToggleTriView]);

  useEffect(() => {
    sceneRef.current?.setAllowPitchRollGizmo(allowPitchRollGizmo);
  }, [allowPitchRollGizmo, rendererStatus, sceneRef]);

  const lockedBoxId = selectedBox?.id;
  const lockedCenterX = selectedBox?.center[0];
  const lockedCenterY = selectedBox?.center[1];
  const lockedCenterZ = selectedBox?.center[2];

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    if (
      lockCameraOnObject &&
      lockedBoxId !== undefined &&
      lockedCenterX !== undefined &&
      lockedCenterY !== undefined &&
      lockedCenterZ !== undefined
    ) {
      scene.setLockedOrbitTarget([lockedCenterX, lockedCenterY, lockedCenterZ]);
    } else {
      scene.setLockedOrbitTarget(null);
    }
  }, [
    lockCameraOnObject,
    rendererStatus,
    sceneRef,
    lockedBoxId,
    lockedCenterX,
    lockedCenterY,
    lockedCenterZ,
  ]);

  const nudgeSessionRef = useRef<{
    id: string;
    beforeGeometry: AnnotationPayload["geometry"] | null;
    psr: Psr;
    timer: number | null;
  } | null>(null);

  const flushPendingNudge = useCallback(() => {
    const session = nudgeSessionRef.current;
    if (!session) return;
    if (session.timer !== null) window.clearTimeout(session.timer);
    nudgeSessionRef.current = null;
    setDraftPsr(null);
    const geometry = boxGeometryFromPsr(
      session.psr,
      geometryConvention(selectedAnn?.geometry, axisConvention),
    );
    updateAnnotationWithHistory(
      session.id,
      session.beforeGeometry ? { geometry: session.beforeGeometry } : {},
      { geometry },
    );
  }, [axisConvention, selectedAnn?.geometry, setDraftPsr, updateAnnotationWithHistory]);

  useEffect(() => {
    return () => flushPendingNudge();
  }, [flushPendingNudge, selectedId, taskId]);

  useEffect(() => {
    if (!keyboardEnabled || !selectedId || !selectedBox || !selectedPsrEditable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || isWorkbenchInteractionBlocked(e)) return;
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const basePsr: Psr =
        nudgeSessionRef.current && nudgeSessionRef.current.id === selectedId
          ? nudgeSessionRef.current.psr
          : {
              center: [...selectedBox.center],
              size: [...selectedBox.size],
              rotation: [...selectedBox.rotation],
            };
      const nextPsr = computeBoxNudge(basePsr, e.key, e.shiftKey);
      if (!nextPsr) return;
      e.preventDefault();
      e.stopPropagation();
      const existing = nudgeSessionRef.current;
      if (existing && existing.id !== selectedId) {
        flushPendingNudge();
      }
      const prevSession = nudgeSessionRef.current;
      if (prevSession?.timer != null) window.clearTimeout(prevSession.timer);
      const beforeGeometry =
        prevSession?.beforeGeometry ??
        (selectedAnn?.geometry?.type === "box_3d" ? selectedAnn.geometry : null);
      const timer = window.setTimeout(() => {
        flushPendingNudge();
      }, 350);
      nudgeSessionRef.current = { id: selectedId, beforeGeometry, psr: nextPsr, timer };
      setDraftPsr({ id: selectedId, psr: nextPsr, source: "gizmo" });
      setForm(psrToForm(nextPsr));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    flushPendingNudge,
    keyboardEnabled,
    selectedAnn?.geometry,
    selectedBox,
    selectedId,
    selectedPsrEditable,
    setDraftPsr,
    setForm,
  ]);

  const activeFit = selectedBox && selectedPsrEditable ? fitBox : null;
  const activeFitRef = useRef(activeFit);
  activeFitRef.current = activeFit;

  useEffect(() => {
    if (!keyboardEnabled) return;
    const keys: FlyKeyState = {
      forward: false,
      backward: false,
      left: false,
      right: false,
      up: false,
      down: false,
      boost: false,
    };
    let rafId: number | null = null;
    let lastTs = 0;

    const hasActiveFlyKey = () =>
      keys.forward || keys.backward || keys.left || keys.right || keys.up || keys.down;

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTs = 0;
    };

    const tick = (ts: number) => {
      rafId = null;
      if (!hasActiveFlyKey()) {
        lastTs = 0;
        return;
      }
      const dt = lastTs > 0 ? Math.min(0.05, (ts - lastTs) / 1000) : 1 / 60;
      lastTs = ts;
      sceneRef.current?.flyStep(keys, dt);
      rafId = window.requestAnimationFrame(tick);
    };

    const ensureLoop = () => {
      if (rafId === null && hasActiveFlyKey()) {
        lastTs = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const resetKeys = () => {
      keys.forward = false;
      keys.backward = false;
      keys.left = false;
      keys.right = false;
      keys.up = false;
      keys.down = false;
      keys.boost = false;
      stopLoop();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || isWorkbenchInteractionBlocked(e)) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;

      const numpadView = resolveNumpadStandardView(e.code, e.ctrlKey || e.metaKey);
      if (numpadView) {
        e.preventDefault();
        sceneRef.current?.setStandardView(numpadView);
        return;
      }

      if (e.ctrlKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if (k === "z") {
        const fit = activeFitRef.current;
        if (!fit || e.repeat) return;
        e.preventDefault();
        if (e.shiftKey) fit.size();
        else if (e.altKey) fit.bottom();
        else fit.size_and_bottom();
        return;
      }
      if (e.altKey || e.repeat) return;
      keys.boost = e.shiftKey;
      if (k === "w") keys.forward = true;
      else if (k === "s") keys.backward = true;
      else if (k === "a") keys.left = true;
      else if (k === "d") keys.right = true;
      else if (k === "e") keys.up = true;
      else if (k === "q") keys.down = true;
      else return;
      ensureLoop();
    };

    const onKeyUp = (e: KeyboardEvent) => {
      keys.boost = e.shiftKey;
      const k = e.key.toLowerCase();
      if (k === "w") keys.forward = false;
      else if (k === "s") keys.backward = false;
      else if (k === "a") keys.left = false;
      else if (k === "d") keys.right = false;
      else if (k === "e") keys.up = false;
      else if (k === "q") keys.down = false;
      if (!hasActiveFlyKey()) stopLoop();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    const removeFocusListener = listenForWorkbenchFocusLoss(resetKeys);
    return () => {
      resetKeys();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      removeFocusListener();
    };
  }, [keyboardEnabled, sceneRef, taskId]);

  const lastFollowedTargetRef = useRef<{
    trackKey: string;
    taskId: string | null;
    center: [number, number, number];
  } | null>(null);

  useEffect(() => {
    if (!followObject && !playObjectLoop) {
      lastFollowedTargetRef.current = null;
      return;
    }
    const activeTrackKey = playbackTrackId ?? selectedTrackId;
    const targetBox =
      (activeTrackKey != null
        ? boxes.find((b) => {
            const ann = annotations?.find((a) => a.id === b.id);
            return ann?.track_id === activeTrackKey;
          })
        : null) ?? selectedBox;
    if (!targetBox) return;
    const trackKey = activeTrackKey ?? targetBox.id;
    const prev = lastFollowedTargetRef.current;
    const scene = sceneRef.current;
    if (scene && prev && prev.trackKey === trackKey && prev.taskId !== effectiveTaskId) {
      scene.translateCameraAndTarget(
        targetBox.center[0] - prev.center[0],
        targetBox.center[1] - prev.center[1],
        targetBox.center[2] - prev.center[2],
      );
    } else if (scene && (!prev || prev.trackKey !== trackKey)) {
      scene.setOrbitPivot(targetBox.center);
    }
    lastFollowedTargetRef.current = {
      trackKey,
      taskId: effectiveTaskId,
      center: [...targetBox.center],
    };
  }, [
    annotations,
    boxes,
    effectiveTaskId,
    followObject,
    playObjectLoop,
    playbackTrackId,
    sceneRef,
    selectedBox,
    selectedTrackId,
  ]);

  return {
    allowPitchRollGizmo,
    setAllowPitchRollGizmo,
    lockCameraOnObject,
    setLockCameraOnObject,
    followObject,
    setFollowObject,
    playObjectLoop,
    setPlayObjectLoop,
    aoiBox,
    handleToggleAoi,
    handleChangeAoi,
    handleCenterAoiOnSelection,
    handleResetAoi,
  };
}
