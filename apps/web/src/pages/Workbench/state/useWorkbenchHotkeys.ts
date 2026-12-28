import type { ShortcutMatchMode } from "@/api/auth";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PolygonDraftHandle } from "../stage/tools";
import { isWorkbenchInteractionBlocked } from "./workbenchInteractionGuards";

import {
  dispatchKey,
  hotkeyIgnoreToken,
  isMaskContextHotkey,
  isMaskHotkeyBlocked,
  isSamCandidateHotkeyBlocked,
  type HotkeyStage,
} from "./hotkeys";
import {
  createCommandEventMatcher,
  eventMatchesBinding,
  type EffectiveCommandState,
} from "./hotkeyBindings";
import type { ResolvedInteractivePresetHotkey } from "./interactivePresets";
import { nextInCategory, nextCategory } from "../stage/frameObjectCycle";
import { aiBoxOnFrame } from "../stage/aiBoxFrames";
import type { UseMaskEditorReturn } from "./useMaskEditor";
import { canEditMask } from "./canEditMask";
import { useWorkbenchFocusLoss } from "./useWorkbenchFocusLoss";
import type { useBboxNudges } from "./useBboxNudges";
import type { useWorkbenchState, VideoTool } from "./useWorkbenchState";
import type { useAnnotationHistory } from "./useAnnotationHistory";
import type { AnnotationResponse } from "@/types";
import type { AiBox } from "./transforms";
import type { VideoStageControls } from "../stage/videoStageControls";

interface ToastInput {
  msg: string;
  sub?: string;
  kind?: "success" | "warning" | "error" | "";
}

interface ProjectAttributeSchemaLite {
  attribute_schema?: {
    fields?: {
      key: string;
      type: string;
      hotkey?: string | null;
      applies_to?: unknown;
      options?: { value: string; label: string }[] | null;
    }[];
  } | null;
}

interface ClipboardLike {
  hasClipboard: boolean;
  copySelection: () => number;
  paste: () => Promise<string[]>;
  duplicateSelection: () => Promise<string[]>;
}

export interface UseWorkbenchHotkeysArgs {
  s: ReturnType<typeof useWorkbenchState>;
  history: ReturnType<typeof useAnnotationHistory>;
  classes: string[];
  currentProject: ProjectAttributeSchemaLite | null | undefined;
  annotationsRef: { current: AnnotationResponse[] };
  batchChanging: boolean;
  classPickerActive?: boolean;
  setBatchChanging: React.Dispatch<React.SetStateAction<boolean>>;
  cancelPendingDrawing?: () => void;
  showHotkeys: boolean;

  navigateTask: (dir: "next" | "prev") => void;
  smartNext: (mode: "open" | "uncertain") => void;
  setFitTick: React.Dispatch<React.SetStateAction<number>>;
  onCrossFramePropagate?: (dir: "next" | "prev") => void;
  onCrossFramePropagateBatch?: (dir: "next" | "prev") => void;
  onOpenSceneTrackOps?: () => void;

  recordRecentClass: (cls: string) => void;
  handleDeleteBox: (id: string) => void;
  handleBatchDelete: () => void;
  handlePatchShapeFlag?: (
    id: string,
    flag: "z_order" | "is_locked" | "is_hidden",
    value: number | boolean,
  ) => void;
  handleStartChangeClass: (id: string) => void;
  handleStartBatchChangeClass: () => void;
  handleSubmitTask: () => void;
  handleAcceptPrediction: (b: AiBox) => void;
  handleRejectPrediction?: (b: AiBox) => void;
  handleUpdateAttributes: (id: string, attrs: Record<string, unknown>) => void;
  handleVideoSetSelectedClass?: (className: string) => boolean;

  aiBoxes: AiBox[];

  setShowHotkeys: React.Dispatch<React.SetStateAction<boolean>>;

  clipboard: ClipboardLike;

  pushToast: (toast: ToastInput) => void;

  nudges: Pick<ReturnType<typeof useBboxNudges>, "apply" | "flush">;

  polygonDraftPoints: [number, number][];
  polygonDraft?: PolygonDraftHandle;
  setPolygonDraftPoints: React.Dispatch<React.SetStateAction<[number, number][]>>;
  submitPolygon: (points: [number, number][]) => void;
  submitPolyline: (points: [number, number][]) => void;
  cancelManualDrawing?: () => boolean;

  taskId: string | undefined;

  disabled?: boolean;
  ignoredKeys?: Set<string>;
  videoMode?: boolean;
  sceneMode?: boolean;
  isPersonal?: boolean;
  hasSelectedSceneTrack?: boolean;
  onToggleScenePlayback?: () => void;
  stage?: HotkeyStage;
  multimodalSurface?: "3d" | "camera-2d";
  onMultimodalView3D?: () => void;
  onMultimodalCycleCamera?: (dir: -1 | 1) => void;
  onMultimodalToggleSplit?: () => void;
  onMultimodalSwitchSplitSurface?: () => void;
  requestVideoTool?: (tool: VideoTool) => void;
  samplingActive?: boolean;
  videoControlsRef?: React.RefObject<VideoStageControls | null>;
  isPromptSupported?: (type: string) => boolean;
  aiInteractiveEnabled?: boolean;
  maskToolDisabledReason?: string;
  maskEditor?: UseMaskEditorReturn;
  onMaskPrimaryAction?: () => void;
  onMaskSecondaryAction?: () => void;
  maskTaskReadOnly?: boolean;
  maskPixelReadOnly?: boolean;
  maskInteractionFrozen?: boolean;
  shortcutMode?: ShortcutMatchMode;
  shortcutsEffective?: Map<string, EffectiveCommandState>;
  presetHotkeys?: readonly ResolvedInteractivePresetHotkey[];
  onSelectPreset?: (backendId: string, modeId: string) => void;
}

export interface UseWorkbenchHotkeysReturn {
  spacePan: boolean;
  markSpacePanDrag: () => void;
}

export function isWorkbenchInputFocused(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (
    el instanceof HTMLInputElement &&
    el.type === "range" &&
    el.classList.contains("video-timeline-range")
  ) {
    return false;
  }
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT" ||
    el.isContentEditable ||
    Boolean(
      el.closest(
        '[data-workbench-layout-control], [data-playback-dock], [data-filter-combobox], [role="tab"]:not([data-multimodal-canvas-tab]), [role="menu"], [role="menuitem"], [role="combobox"], [role="listbox"]',
      ),
    )
  );
}

const AI_TOOL_HOTKEY_IDS = new Set(["smart-point", "smart-box", "magic-box", "exemplar"]);

export function useWorkbenchHotkeys(args: UseWorkbenchHotkeysArgs): UseWorkbenchHotkeysReturn {
  const {
    s,
    history,
    classes,
    currentProject,
    annotationsRef,
    batchChanging,
    classPickerActive = false,
    setBatchChanging,
    cancelPendingDrawing,
    showHotkeys,
    navigateTask,
    smartNext,
    setFitTick,
    onCrossFramePropagate,
    onCrossFramePropagateBatch,
    onOpenSceneTrackOps,
    recordRecentClass,
    handleDeleteBox,
    handleBatchDelete,
    handlePatchShapeFlag,
    handleStartChangeClass,
    handleStartBatchChangeClass,
    handleSubmitTask,
    handleAcceptPrediction,
    handleRejectPrediction,
    handleUpdateAttributes,
    handleVideoSetSelectedClass,
    aiBoxes,
    setShowHotkeys,
    clipboard,
    pushToast,
    nudges,
    polygonDraftPoints,
    polygonDraft,
    setPolygonDraftPoints,
    submitPolygon,
    submitPolyline,
    cancelManualDrawing,

    taskId,
    disabled = false,
    ignoredKeys,
    videoMode = false,
    sceneMode = false,
    isPersonal = false,
    hasSelectedSceneTrack = false,
    onToggleScenePlayback,
    stage = videoMode ? "video" : "image",
    multimodalSurface,
    onMultimodalView3D,
    onMultimodalCycleCamera,
    onMultimodalToggleSplit,
    onMultimodalSwitchSplitSurface,
    requestVideoTool,
    samplingActive = false,
    videoControlsRef,
    isPromptSupported,
    aiInteractiveEnabled,
    maskToolDisabledReason,
    maskEditor,
    onMaskPrimaryAction,
    onMaskSecondaryAction,
    maskTaskReadOnly = false,
    maskPixelReadOnly = false,
    maskInteractionFrozen = false,
    shortcutMode,
    shortcutsEffective,
    presetHotkeys,
    onSelectPreset,
  } = args;

  const [spacePan, setSpacePan] = useState(false);
  const videoSpaceDownRef = useRef(false);
  const videoSpaceDraggedRef = useRef(false);
  const heldArrows = useRef(new Set<string>());
  const reportedConflictsRef = useRef(new Set<string>());

  const reportBindingConflict = useCallback(
    (e: KeyboardEvent) => {
      const token = `${e.ctrlKey || e.metaKey ? "Mod+" : ""}${e.altKey ? "Alt+" : ""}${
        e.shiftKey ? "Shift+" : ""
      }${e.key}`;
      if (reportedConflictsRef.current.has(token)) return;
      reportedConflictsRef.current.add(token);
      pushToast({
        msg: `快捷键 ${token} 存在重复绑定，本次未执行`,
        sub: "可在快捷键面板中检查并修正冲突的组合。",
        kind: "warning",
      });
    },
    [pushToast],
  );

  const markSpacePanDrag = useCallback(() => {
    if (videoSpaceDownRef.current) videoSpaceDraggedRef.current = true;
  }, []);

  const resetHeldKeys = useWorkbenchFocusLoss(() => {
    setSpacePan(false);
    videoSpaceDownRef.current = false;
    videoSpaceDraggedRef.current = false;
    if (heldArrows.current.size) {
      heldArrows.current.clear();
      void nudges.flush();
    }
  });
  useLayoutEffect(resetHeldKeys, [
    resetHeldKeys,
    disabled,
    taskId,
    stage,
    videoMode,
    sceneMode,
    s.tool,
    s.videoTool,
  ]);

  useEffect(() => {
    if (disabled || stage === "threed") return;
    if (s.tool !== "polygon" && s.tool !== "polyline") return;
    const isPolyline = s.tool === "polyline";
    const minPts = isPolyline ? 2 : 3;
    const onKey = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        isWorkbenchInteractionBlocked(e)
      )
        return;
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)
      )
        return;
      if (polygonDraft?.beforeInput?.current?.(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (e.key === "Enter" || e.key === "Backspace")
        polygonDraft?.autoPoints?.beforeKey.current?.();
      const points = polygonDraft?.autoPoints?.getPoints() ?? polygonDraftPoints;
      if (points.length === 0) return;
      if (e.key === "Enter" && points.length >= minPts) {
        e.preventDefault();
        e.stopPropagation();
        if (isPolyline) submitPolyline(points);
        else submitPolygon(points);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setPolygonDraftPoints([]);
        return;
      }
      if (e.key === "Backspace") {
        e.preventDefault();
        e.stopPropagation();
        setPolygonDraftPoints((p) => p.slice(0, -1));
        return;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    disabled,
    stage,
    s.tool,
    polygonDraft,
    polygonDraftPoints,
    submitPolygon,
    submitPolyline,
    setPolygonDraftPoints,
  ]);

  useEffect(() => {
    if (disabled) return;
    if (s.tool !== "mask") return;
    if (!maskEditor) return;
    const onKey = (e: KeyboardEvent) => {
      if (isMaskHotkeyBlocked(e)) return;
      if (maskInteractionFrozen) return;
      if (s.pendingDrawing || s.editingClass || classPickerActive) return;
      const sel = s.selectedId ? annotationsRef.current.find((a) => a.id === s.selectedId) : null;
      const maskEditable = canEditMask({
        taskReadOnly: !!maskTaskReadOnly || !!maskPixelReadOnly,
        annotationLocked: !!sel?.is_locked,
        trackLocked: false,
        segmentLocked: false,
        editorPhase:
          maskEditor.phase ?? (maskEditor.dirty ? "dirty" : maskEditor.active ? "ready" : "idle"),
      });
      const command = e.ctrlKey || e.metaKey;
      if (command && (e.key.toLowerCase() === "z" || e.key.toLowerCase() === "y")) {
        const isRedo = e.key.toLowerCase() === "y" || e.shiftKey;
        const canHandle = isRedo ? maskEditor.canRedo : maskEditor.canUndo;
        if (!maskEditable || canHandle) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!maskEditable) return;
          if (isRedo) maskEditor.redo();
          else maskEditor.undo();
          return;
        }
      }
      if (e.key === "b" || e.key === "B") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!maskEditable) return;
        maskEditor.setMode("brush");
        return;
      }
      if (e.key === "e" || e.key === "E") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!maskEditable) return;
        maskEditor.setMode("erase");
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onMaskPrimaryAction?.();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onMaskSecondaryAction?.();
        return;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    disabled,
    stage,
    s.tool,
    s.pendingDrawing,
    s.editingClass,
    s.selectedId,
    maskEditor,
    onMaskPrimaryAction,
    onMaskSecondaryAction,
    maskInteractionFrozen,
    classPickerActive,
    maskTaskReadOnly,
    maskPixelReadOnly,
    annotationsRef,
  ]);

  useEffect(() => {
    if (disabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isWorkbenchInteractionBlocked(e)) return;
      const activeTool = videoMode ? s.videoTool : s.tool;
      if (
        ["smart-point", "smart-box", "smart-scribble", "text-prompt", "exemplar"].includes(
          activeTool ?? "",
        ) &&
        ["Enter", "Escape", "Tab", "r", "R"].includes(e.key) &&
        isSamCandidateHotkeyBlocked(e)
      )
        return;
      const maskToolActive = videoMode
        ? s.videoTool === "mask" || s.videoTool === "mask-track"
        : s.tool === "mask";
      if (
        maskToolActive &&
        isMaskContextHotkey(e) &&
        (maskInteractionFrozen || isMaskHotkeyBlocked(e))
      )
        return;
      const modifiedToken = hotkeyIgnoreToken(e);
      if (ignoredKeys?.has(e.key) || (modifiedToken && ignoredKeys?.has(modifiedToken))) return;
      const attributeHotkey = (digit: string) => {
        const active = document.activeElement;
        if (!(active instanceof Element && active.closest("[data-attribute-shortcut-region]"))) {
          return null;
        }
        const sel = s.selectedId;
        if (!sel) return null;
        const ann = annotationsRef.current.find((a) => a.id === sel);
        if (!ann) return null;
        const fields = currentProject?.attribute_schema?.fields ?? [];
        for (const f of fields) {
          if (f.hotkey !== digit) continue;
          if (f.type !== "boolean" && f.type !== "select") continue;
          const applies = f.applies_to;
          if (Array.isArray(applies) && !applies.includes(ann.class_name)) continue;
          const cur = (ann.attributes ?? {})[f.key];
          if (f.type === "boolean") {
            return { key: f.key, type: "boolean" as const, currentValue: cur };
          }
          const opts = (f.options ?? []).map((o) => o.value);
          return { key: f.key, type: "select" as const, options: opts, currentValue: cur };
        }
        return null;
      };

      const matcher = shortcutsEffective
        ? createCommandEventMatcher(e, shortcutsEffective, stage, shortcutMode)
        : null;

      const action = dispatchKey(e, {
        isInputFocused: isWorkbenchInputFocused(e.target),
        hasSelection: !!s.selectedId || s.selectedIds.length > 0,
        pendingActive: !!s.pendingDrawing || !!s.editingClass || batchChanging || classPickerActive,
        attributeHotkey,
        videoMode,
        sceneMode,
        isPersonal,
        hasSelectedSceneTrack,
        stage,
        multimodalSurface,
        matchCommand: matcher?.match,
        commandBindingConflict: matcher?.conflict ?? false,
        onCommandBindingConflict: () => reportBindingConflict(e),
        selectedPrediction:
          aiBoxes.find(
            (box) =>
              box.id === s.selectedId && (!videoMode || aiBoxOnFrame(box, s.videoFrameIndex)),
          ) ?? null,
        samplingActive,
        hasSelectedVideoTrack:
          videoMode &&
          !!s.selectedId &&
          annotationsRef.current.some(
            (ann) =>
              ann.id === s.selectedId &&
              (ann.geometry.type === "video_track_bbox" ||
                ann.geometry.type === "video_track_mask"),
          ),
      });
      if (!action) {
        if (
          presetHotkeys &&
          presetHotkeys.length > 0 &&
          onSelectPreset &&
          !matcher?.conflict &&
          stage !== "threed" &&
          !e.repeat &&
          aiInteractiveEnabled !== false &&
          !isWorkbenchInputFocused(e.target) &&
          !(!!s.pendingDrawing || !!s.editingClass || batchChanging || classPickerActive)
        ) {
          const matchedPreset = presetHotkeys.find((entry) =>
            eventMatchesBinding(e, entry.binding, shortcutMode),
          );
          if (matchedPreset) {
            e.preventDefault();
            onSelectPreset(matchedPreset.backendId, matchedPreset.modeId);
          }
        }
        return;
      }

      switch (action.type) {
        case "undo":
          e.preventDefault();
          history.undo();
          return;
        case "redo":
          e.preventDefault();
          history.redo();
          return;
        case "fitReset":
          e.preventDefault();
          setFitTick((n) => n + 1);
          return;
        case "navigateTask":
          e.preventDefault();
          navigateTask(action.dir);
          return;
        case "crossFramePropagate":
          e.preventDefault();
          if (e.repeat) return;
          onCrossFramePropagate?.(action.dir);
          return;
        case "crossFramePropagateBatch":
          e.preventDefault();
          if (e.repeat) return;
          onCrossFramePropagateBatch?.(action.dir);
          return;
        case "sceneTrackMarkAbsent":
          e.preventDefault();
          if (e.repeat) return;
          onOpenSceneTrackOps?.();
          return;

        case "videoTogglePlayback":
          e.preventDefault();
          videoControlsRef?.current?.togglePlayback();
          return;
        case "spacePanOn":
        case "sceneSpaceDown":
        case "videoSpaceDown":
          e.preventDefault();
          if (e.repeat) return;
          videoSpaceDownRef.current = action.type !== "spacePanOn";
          videoSpaceDraggedRef.current = false;
          setSpacePan(true);
          return;
        case "videoJogPlayback":
          e.preventDefault();
          videoControlsRef?.current?.jogPlayback(action.dir);
          return;
        case "videoPausePlayback":
          e.preventDefault();
          videoControlsRef?.current?.pausePlayback();
          return;
        case "videoSeek":
          e.preventDefault();
          videoControlsRef?.current?.seekByFrames(action.delta);
          return;
        case "videoSeekGrid":
          e.preventDefault();
          videoControlsRef?.current?.seekGrid(action.dir);
          return;
        case "videoMicroStep":
          e.preventDefault();
          videoControlsRef?.current?.microStep(action.dir);
          return;
        case "videoSeekKeyframe":
          e.preventDefault();
          videoControlsRef?.current?.seekToKeyframe(action.dir);
          return;
        case "videoToggleBookmark":
          e.preventDefault();
          videoControlsRef?.current?.toggleBookmark();
          return;
        case "videoToggleOutside":
          e.preventDefault();
          videoControlsRef?.current?.toggleSelectedTrackOutside();
          return;
        case "videoToggleOccluded":
          e.preventDefault();
          videoControlsRef?.current?.toggleSelectedTrackOccluded();
          return;
        case "videoToggleHiddenTrack":
          e.preventDefault();
          videoControlsRef?.current?.toggleSelectedTrackHidden();
          return;
        case "videoToggleLockedTrack":
          e.preventDefault();
          videoControlsRef?.current?.toggleSelectedTrackLocked();
          return;
        case "videoPropagateTrack":
          e.preventDefault();
          videoControlsRef?.current?.propagateSelectedTrack();
          return;
        case "videoJumpHistory":
          e.preventDefault();
          videoControlsRef?.current?.jumpHistory(action.dir);
          return;
        case "videoClearLoopRegion":
          e.preventDefault();
          videoControlsRef?.current?.clearLoopRegion();
          return;
        case "videoDeleteSelected":
          e.preventDefault();
          if (!s.selectedId) return;
          if (action.scope === "keyframe") {
            const selected = annotationsRef.current.find((ann) => ann.id === s.selectedId);
            const trackId =
              selected && "track_id" in selected.geometry ? selected.geometry.track_id : null;
            if (selected?.is_locked || (trackId && s.lockedVideoTrackIds.has(trackId))) return;
            if (selected?.geometry.type === "video_track_mask") {
              videoControlsRef?.current?.deleteSelectedTrackKeyframe();
              return;
            }
            if (selected?.geometry.type === "video_track_bbox") {
              const deleted = videoControlsRef?.current?.deleteSelectedTrackKeyframe();
              if (deleted) return;
              return;
            }
          }
          handleDeleteBox(s.selectedId);
          return;
        case "videoCycleInCategory":
          e.preventDefault();
          videoControlsRef?.current?.cycleInCategory(action.dir);
          return;
        case "videoStepCategory":
          e.preventDefault();
          videoControlsRef?.current?.stepCategory(action.dir);
          return;

        case "selectAllUser":
          e.preventDefault();
          if (annotationsRef.current.length > 0) {
            s.replaceSelected(annotationsRef.current.map((a) => a.id));
          }
          return;

        case "copy": {
          e.preventDefault();
          const n = clipboard.copySelection();
          if (n > 0) pushToast({ msg: `已复制 ${n} 个标注`, kind: "success" });
          return;
        }
        case "paste":
          e.preventDefault();
          if (clipboard.hasClipboard) {
            clipboard.paste().then((ids) => {
              if (ids.length > 0)
                pushToast({ msg: `已粘贴 ${ids.length} 个标注`, kind: "success" });
            });
          }
          return;
        case "duplicate":
          e.preventDefault();
          if (s.selectedIds.length > 0) {
            clipboard.duplicateSelection().then((ids) => {
              if (ids.length > 0)
                pushToast({ msg: `已复制 ${ids.length} 个标注`, kind: "success" });
            });
          }
          return;

        case "arrowNudge": {
          const hasUser = s.selectedIds.some((id) =>
            annotationsRef.current.some((a) => a.id === id),
          );
          if (!hasUser) return;
          e.preventDefault();
          if (e.repeat && !heldArrows.current.has(e.key)) return;
          heldArrows.current.add(e.key);
          nudges.apply(action.dx, action.dy);
          return;
        }

        case "showHotkeys":
          e.preventDefault();
          setShowHotkeys(true);
          return;
        case "cancel":
          if (showHotkeys) {
            setShowHotkeys(false);
            return;
          }
          if (batchChanging) {
            setBatchChanging(false);
            return;
          }
          if (s.pendingDrawing) {
            if (cancelPendingDrawing) cancelPendingDrawing();
            else s.setPendingDrawing(null);
            return;
          }
          if (s.editingClass) {
            s.setEditingClass(null);
            return;
          }
          if (!videoMode && cancelManualDrawing?.()) return;
          if (!videoMode && s.continuousCreation) {
            s.setContinuousCreation(null);
            s.setTool("select");
            return;
          }
          if (s.selectedId) {
            s.setSelectedId(null);
            return;
          }
          if (videoMode) (requestVideoTool ?? s.setVideoTool)("select");
          else s.setTool("select");
          return;

        case "thresholdAdjust":
          e.preventDefault();
          s.setConfThreshold(
            Math.max(0, Math.min(1, +(s.confThreshold + action.delta).toFixed(2))),
          );
          return;

        case "toggleShapeFlag": {
          if (!handlePatchShapeFlag) return;
          const id = s.selectedId;
          if (!id) return;
          const ann = annotationsRef.current.find((a) => a.id === id);
          if (!ann) return;
          e.preventDefault();
          const cur = !!(ann as unknown as Record<string, unknown>)[action.flag];
          handlePatchShapeFlag(id, action.flag, !cur);
          return;
        }

        case "bumpZOrder": {
          if (!handlePatchShapeFlag) return;
          const id = s.selectedId;
          if (!id) return;
          const ann = annotationsRef.current.find((a) => a.id === id);
          if (!ann) return;
          e.preventDefault();
          const cur = typeof ann.z_order === "number" ? ann.z_order : 0;
          handlePatchShapeFlag(id, "z_order", cur + action.delta);
          return;
        }

        case "cycleUser": {
          const list = annotationsRef.current;
          if (list.length === 0) return;
          e.preventDefault();
          const idxNow = s.selectedId ? list.findIndex((a) => a.id === s.selectedId) : -1;
          let next: number;
          if (action.loop) {
            next = (idxNow + action.dir + list.length) % list.length;
          } else {
            next = Math.max(0, Math.min(list.length - 1, idxNow < 0 ? 0 : idxNow + action.dir));
          }
          s.setSelectedId(list[next].id);
          return;
        }

        case "imageCycleInCategory": {
          e.preventDefault();
          const cats = {
            ai: aiBoxes.map((b) => b.id),
            user: annotationsRef.current.filter((a) => !a.track_id).map((a) => a.id),
            track: annotationsRef.current.filter((a) => Boolean(a.track_id)).map((a) => a.id),
          };
          const next = nextInCategory(cats, s.selectedId, action.dir);
          if (next) s.setSelectedId(next);
          return;
        }
        case "imageStepCategory": {
          e.preventDefault();
          const cats = {
            ai: aiBoxes.map((b) => b.id),
            user: annotationsRef.current.filter((a) => !a.track_id).map((a) => a.id),
            track: annotationsRef.current.filter((a) => Boolean(a.track_id)).map((a) => a.id),
          };
          const next = nextCategory(cats, s.selectedId, action.dir);
          if (next) s.setSelectedId(next);
          return;
        }

        case "smartNext":
          smartNext(action.mode);
          return;

        case "changeClass": {
          const userIds = s.selectedIds.filter((id) =>
            annotationsRef.current.some((a) => a.id === id),
          );
          if (userIds.length > 1) handleStartBatchChangeClass();
          else if (userIds.length === 1) handleStartChangeClass(userIds[0]);
          return;
        }

        case "setTool": {
          e.preventDefault();
          if (action.tool === "mask" && maskToolDisabledReason) {
            pushToast({ msg: maskToolDisabledReason, kind: "warning" });
            return;
          }
          if (
            aiInteractiveEnabled === false &&
            (action.tool === "ai-cycle" || AI_TOOL_HOTKEY_IDS.has(action.tool))
          ) {
            return;
          }
          if (action.tool === "ai-cycle") {
            const cycle: Array<"smart-point" | "smart-box" | "magic-box" | "exemplar"> = [
              "smart-point",
              "smart-box",
              "magic-box",
              "exemplar",
            ];
            const requiredOf = (t: (typeof cycle)[number]) =>
              (
                ({
                  "smart-point": "point",
                  "smart-box": "interactive_box",
                  "magic-box": "interactive_box",
                  exemplar: "exemplar",
                }) as const
              )[t];
            const isEnabled = (t: (typeof cycle)[number]) =>
              isPromptSupported ? isPromptSupported(requiredOf(t)) : true;
            const curIdx = cycle.indexOf(s.tool as (typeof cycle)[number]);
            if (curIdx < 0) {
              const first = cycle.find(isEnabled);
              if (first) s.setTool(first);
              return;
            }
            for (let k = 1; k <= cycle.length; k++) {
              const nextIdx = (curIdx + k) % cycle.length;
              if (nextIdx === 0 && k === cycle.length) {
                s.setTool("box");
                return;
              }
              const next = cycle[nextIdx];
              if (isEnabled(next)) {
                s.setTool(next);
                return;
              }
            }
            s.setTool("box");
            return;
          }
          s.setTool(action.tool);
          return;
        }

        case "setVideoTool":
          e.preventDefault();
          if (aiInteractiveEnabled === false && AI_TOOL_HOTKEY_IDS.has(action.tool)) {
            return;
          }
          (requestVideoTool ?? s.setVideoTool)(action.tool);
          return;

        case "samPolarity": {
          if (s.tool === "smart-point" || s.tool === "smart-scribble" || s.tool === "exemplar") {
            s.setSamPolarity(action.polarity);
          }
          return;
        }

        case "setClassByDigit":
          if (classes[action.idx]) {
            if (videoMode && handleVideoSetSelectedClass?.(classes[action.idx])) return;
            s.setActiveClass(classes[action.idx]);
            recordRecentClass(classes[action.idx]);
          }
          return;

        case "setAttribute": {
          e.preventDefault();
          if (!s.selectedId) return;
          const ann = annotationsRef.current.find((a) => a.id === s.selectedId);
          if (!ann) return;
          const next = { ...(ann.attributes ?? {}), [action.key]: action.value };
          handleUpdateAttributes(ann.id, next);
          return;
        }

        case "deleteSelected": {
          const userIds = s.selectedIds.filter((id) =>
            annotationsRef.current.some((a) => a.id === id),
          );
          if (userIds.length > 1) handleBatchDelete();
          else if (userIds.length === 1) handleDeleteBox(userIds[0]);
          return;
        }

        case "submit":
          if (isPersonal) return;
          handleSubmitTask();
          return;

        case "multimodalView3D":
          e.preventDefault();
          onMultimodalView3D?.();
          return;
        case "multimodalCycleCamera":
          e.preventDefault();
          onMultimodalCycleCamera?.(action.dir);
          return;
        case "multimodalToggleSplit":
          e.preventDefault();
          onMultimodalToggleSplit?.();
          return;
        case "multimodalSwitchSplitSurface":
          e.preventDefault();
          onMultimodalSwitchSplitSurface?.();
          return;

        case "acceptAi":
        case "rejectAi": {
          e.preventDefault();
          if (e.repeat) return;
          const box = aiBoxes.find(
            (candidate) =>
              candidate.id === s.selectedId &&
              (!videoMode || aiBoxOnFrame(candidate, s.videoFrameIndex)),
          );
          if (!box) return;
          if (action.type === "acceptAi") void handleAcceptPrediction(box);
          else void handleRejectPrediction?.(box);
          return;
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") {
        setSpacePan(false);
        if ((videoMode || sceneMode) && videoSpaceDownRef.current) {
          if (
            !videoSpaceDraggedRef.current &&
            !e.defaultPrevented &&
            !e.isComposing &&
            e.keyCode !== 229 &&
            !isWorkbenchInputFocused(e.target) &&
            !isWorkbenchInteractionBlocked(e)
          ) {
            if (videoMode) {
              videoControlsRef?.current?.togglePlayback();
            } else {
              onToggleScenePlayback?.();
            }
          }
          videoSpaceDownRef.current = false;
          videoSpaceDraggedRef.current = false;
        }
      }
      if (heldArrows.current.delete(e.key) && !heldArrows.current.size) {
        void nudges.flush();
      }
    };

    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    disabled,
    ignoredKeys,
    videoMode,
    sceneMode,
    isPersonal,
    hasSelectedSceneTrack,
    onToggleScenePlayback,
    stage,
    multimodalSurface,
    onMultimodalView3D,
    onMultimodalCycleCamera,
    onMultimodalToggleSplit,
    onMultimodalSwitchSplitSurface,
    requestVideoTool,
    samplingActive,
    videoControlsRef,
    shortcutMode,
    shortcutsEffective,
    presetHotkeys,
    onSelectPreset,
    reportBindingConflict,
    s,
    history,
    classes,
    currentProject,
    annotationsRef,
    batchChanging,
    classPickerActive,
    setBatchChanging,
    cancelPendingDrawing,
    cancelManualDrawing,
    showHotkeys,
    navigateTask,
    smartNext,
    setFitTick,
    onCrossFramePropagate,
    onCrossFramePropagateBatch,
    onOpenSceneTrackOps,
    recordRecentClass,
    handleDeleteBox,
    handleBatchDelete,
    handlePatchShapeFlag,
    handleStartChangeClass,
    handleStartBatchChangeClass,
    handleSubmitTask,
    handleAcceptPrediction,
    handleRejectPrediction,
    handleUpdateAttributes,
    handleVideoSetSelectedClass,
    isPromptSupported,
    aiInteractiveEnabled,
    maskToolDisabledReason,
    maskInteractionFrozen,
    aiBoxes,
    setShowHotkeys,
    clipboard,
    pushToast,
    nudges,
  ]);

  return { spacePan, markSpacePanDrag };
}
