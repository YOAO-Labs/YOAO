import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import { useToastStore } from "@/components/ui/Toast";
import { mlBackendsApi } from "@/api/ml-backends";
import type { ProjectResponse } from "@/api/projects";
import { useUpdateProject } from "@/hooks/useProjects";
import type { AnnotationResponse } from "@/types";
import type { StageKind } from "../../stages/types";
import { useRasterMaskRecords } from "../../stage/shared/useRasterMaskRecords";
import type { useRasterMaskWorkerPool } from "../../stage/shared/useRasterMaskWorkerPool";
import type { useRasterResourceCoordinator } from "../../stage/shared/useRasterResourceCoordinator";
import { isAIToolId, type ToolId } from "../../stage/tools";
import type { VideoStageControls } from "../../stage/videoStageControls";
import type { VideoSamPrompt } from "../../stage/videoStageTypes";
import { toJsonSchemaObject, type JsonSchemaObject } from "../../components/SchemaForm";
import {
  filterInteractiveParamsSchema,
  mergeInteractiveParamPrefs,
  partitionInteractiveParamsSchema,
  resolveInteractiveParamsValue,
  toInteractiveUiScope,
} from "../interactiveParams";
import { useAiToolModelPref } from "../useAiToolModelPref";
import { useAiToolParamPrefs } from "../useAiToolParamPrefs";
import { INTERACTIVE_PROMPTS, type useBackendRouting } from "../useBackendRouting";
import { useCapabilityValidation } from "../useCapabilityValidation";
import {
  useInteractiveAI,
  type InteractiveTransport,
  type PendingCandidate,
  type TextOutputMode,
} from "../useInteractiveAI";
import type { MaskQcLocalAiCandidate } from "../useMaskQcReview";
import { useMLCapabilities } from "../useMLCapabilities";
import {
  promptOfTool,
  samCandidateDisplayShapes,
  samCandidateGeom,
} from "../useWorkbenchShellModel.helpers";
import type { VideoTool } from "../useWorkbenchState";

export interface UseWorkbenchInteractiveAiParams {
  projectId: string | undefined;
  taskId: string | undefined;
  stageKind: StageKind;
  isVideoTask: boolean;
  currentProject: ProjectResponse | undefined;
  tool: ToolId;
  setTool: (tool: ToolId) => void;
  videoTool: VideoTool;
  videoFrameIndex: number;
  selectedId: string | null;
  selectedIds: string[];
  visibleAnnotationsData: AnnotationResponse[];
  enabledToolUnits: Set<string> | null;
  imageMaskSizeDisabledReason: string | undefined;
  imageMaskPersistenceMode: "native" | "legacy" | "blocked";
  routing: ReturnType<typeof useBackendRouting>;
  videoControlsRef: RefObject<VideoStageControls | null>;
  rasterMaskWorkerPool: ReturnType<typeof useRasterMaskWorkerPool>;
  rasterResources: ReturnType<typeof useRasterResourceCoordinator>;
  maskQcAiCandidateRef: MutableRefObject<MaskQcLocalAiCandidate | null>;
  seedCollecting: boolean;
  collectPoint: (pt: [number, number], polarity: 0 | 1, frameIndex: number) => void;
  collectBox: (bbox: [number, number, number, number], frameIndex: number) => void;
  exemplarOutputMode: TextOutputMode;
}

export function useWorkbenchInteractiveAi({
  projectId,
  taskId,
  stageKind,
  isVideoTask,
  currentProject,
  tool,
  setTool,
  videoTool,
  videoFrameIndex,
  selectedId,
  selectedIds,
  visibleAnnotationsData,
  enabledToolUnits,
  imageMaskSizeDisabledReason,
  imageMaskPersistenceMode,
  routing,
  videoControlsRef,
  rasterMaskWorkerPool,
  rasterResources,
  maskQcAiCandidateRef,
  seedCollecting,
  collectPoint,
  collectBox,
  exemplarOutputMode,
}: UseWorkbenchInteractiveAiParams) {
  const pushToast = useToastStore((state) => state.push);
  const updateProjectMu = useUpdateProject(projectId ?? "");

  const activeAiTool = (isVideoTask ? videoTool : tool) as ToolId;
  const maskToolActive = isVideoTask
    ? videoTool === "mask" || videoTool === "mask-track"
    : tool === "mask";
  const activeInteractivePrompt = promptOfTool(activeAiTool);
  const [singleFrameOutputGeometry, setSingleFrameOutputGeometry] = useState<"polygon" | "mask">(
    "mask",
  );
  const selectedMaskPromptSource = useMemo(() => {
    if (!selectedId || selectedIds.length > 1) return null;
    const annotation = visibleAnnotationsData.find((item) => item.id === selectedId);
    if (!annotation || annotation.is_locked || !Number.isInteger(annotation.version)) return null;
    const supportedGeometry = isVideoTask
      ? (annotation.geometry.type === "video_mask" &&
          annotation.geometry.frame_index === videoFrameIndex) ||
        annotation.geometry.type === "video_track_mask"
      : annotation.geometry.type === "raster_mask";
    if (!supportedGeometry) return null;
    return {
      annotation_id: annotation.id,
      source_version: annotation.version as number,
      class_name: annotation.class_name,
    };
  }, [isVideoTask, selectedId, selectedIds.length, videoFrameIndex, visibleAnnotationsData]);

  const promptInputByFamily: Record<string, string> = {
    point: "point_prompt",
    interactive_box: "bbox_prompt",
    scribble: "scribble_prompt",
  };
  const activePromptInput = activeInteractivePrompt
    ? promptInputByFamily[activeInteractivePrompt]
    : undefined;
  const maskRefinementRequested = selectedMaskPromptSource != null && activePromptInput != null;
  const exactMaskRequirement =
    maskRefinementRequested && activeInteractivePrompt
      ? {
          prompt: activeInteractivePrompt,
          requiredInputs: [activePromptInput, "mask_prompt"],
          output: "mask",
        }
      : null;
  const maskRefinementRouteFor = (
    prompt: "point" | "interactive_box" | "scribble",
    input: string,
  ) =>
    selectedMaskPromptSource == null
      ? null
      : routing.resolveInteractiveRequest({
          prompt,
          requiredInputs: [input, "mask_prompt"],
          output: "mask",
        });
  const maskRefinementRoutes = {
    point: maskRefinementRouteFor("point", "point_prompt"),
    interactive_box: maskRefinementRouteFor("interactive_box", "bbox_prompt"),
    scribble: maskRefinementRouteFor("scribble", "scribble_prompt"),
  };
  const interactiveBackendId = exactMaskRequirement
    ? routing.resolveInteractiveRequest(exactMaskRequirement)
    : routing.resolveInteractive(activeInteractivePrompt ?? "point");

  const modelPref = useAiToolModelPref(interactiveBackendId);
  const { savedParams: savedInteractiveParams, save: saveInteractiveParamPrefs } =
    useAiToolParamPrefs(interactiveBackendId);
  const mlCapabilities = useMLCapabilities(
    projectId ?? null,
    interactiveBackendId,
    modelPref.savedModelId ?? null,
    exactMaskRequirement,
  );
  const interactiveParamsSchema = useMemo(
    () =>
      filterInteractiveParamsSchema(toJsonSchemaObject(mlCapabilities.paramsSchema), {
        omitScoreThreshold: activeAiTool === "exemplar",
      }),
    [activeAiTool, mlCapabilities.paramsSchema],
  );
  const interactiveParamsPartition = useMemo(
    () =>
      partitionInteractiveParamsSchema(
        interactiveParamsSchema,
        toInteractiveUiScope(activeInteractivePrompt),
      ),
    [interactiveParamsSchema, activeInteractivePrompt],
  );
  const interactiveParamsValue = useMemo(
    () => resolveInteractiveParamsValue(interactiveParamsSchema, savedInteractiveParams),
    [interactiveParamsSchema, savedInteractiveParams],
  );
  const handleInteractiveParamsChange = useCallback(
    (next: Record<string, unknown>, editedSchema?: JsonSchemaObject) => {
      if (!interactiveBackendId) return;
      saveInteractiveParamPrefs(
        mergeInteractiveParamPrefs(
          savedInteractiveParams,
          editedSchema ?? interactiveParamsSchema,
          next,
        ),
      );
    },
    [
      interactiveBackendId,
      interactiveParamsSchema,
      saveInteractiveParamPrefs,
      savedInteractiveParams,
    ],
  );
  const interactiveVariantGroups = mlCapabilities.activeModel?.supported_variants;
  const interactiveVariantCombos = mlCapabilities.activeModel?.variant_combinations;
  const interactiveProjectVariantSlice = useMemo<Record<string, string>>(
    () =>
      interactiveBackendId ? (currentProject?.default_variants?.[interactiveBackendId] ?? {}) : {},
    [currentProject?.default_variants, interactiveBackendId],
  );
  const interactiveVariantSlice = useMemo<Record<string, string>>(
    () => ({
      ...(mlCapabilities.activeModel?.default_variants ?? {}),
      ...interactiveProjectVariantSlice,
    }),
    [mlCapabilities.activeModel, interactiveProjectVariantSlice],
  );
  const capabilityError =
    [
      ...routing.capabilityErrors.map((failure) => `${failure.backendName}：${failure.message}`),
      ...(mlCapabilities.error &&
      !routing.capabilityErrors.some((failure) => failure.backendId === interactiveBackendId)
        ? [mlCapabilities.error]
        : []),
    ].join("；") || undefined;
  const retryInteractiveCapabilities = useCallback(() => {
    if (routing.capabilityErrors.length > 0) void routing.retryCapabilities();
    else void mlCapabilities.refetch();
  }, [routing, mlCapabilities]);

  const activeGeometricOutputs =
    mlCapabilities.activeModel?.supported_geometric_outputs ??
    mlCapabilities.capability?.supported_geometric_outputs ??
    [];
  const activeModelSupportsNativeMask = activeGeometricOutputs.includes("mask");
  const nativeMaskOutputDisabledReason =
    imageMaskSizeDisabledReason ??
    (!activeModelSupportsNativeMask
      ? "当前模型未声明原生 Mask 输出能力"
      : !isVideoTask && imageMaskPersistenceMode !== "native"
        ? "当前图片项目尚未开启原生 Raster Mask 编辑"
        : undefined);
  const activeModelSupportsPromptInput =
    activePromptInput != null && mlCapabilities.isInputSupported(activePromptInput);
  const activeModelSupportsMaskPrompt = mlCapabilities.isInputSupported("mask_prompt");
  const maskRefinementDisabledReason =
    nativeMaskOutputDisabledReason ??
    (!activeModelSupportsMaskPrompt
      ? "当前模型未声明使用已有 Mask 像素作为提示的能力"
      : !activeModelSupportsPromptInput
        ? "当前模型未声明该交互提示输入能力"
        : undefined);
  const canRefineSelectedMask =
    selectedMaskPromptSource != null &&
    exactMaskRequirement != null &&
    interactiveBackendId != null &&
    maskRefinementDisabledReason == null;
  const maskRefinementToolDisabledReason = (prompt: keyof typeof maskRefinementRoutes) =>
    nativeMaskOutputDisabledReason ??
    (maskRefinementRoutes[prompt] == null
      ? "没有模型同时支持所选提示、已有 Mask 像素提示和原生 Mask 输出"
      : undefined);
  const effectiveSingleFrameOutputGeometry: "polygon" | "mask" =
    activeAiTool !== "magic-box" &&
    (canRefineSelectedMask || singleFrameOutputGeometry === "mask") &&
    nativeMaskOutputDisabledReason == null
      ? "mask"
      : "polygon";
  const samRequestContextDefaults = useMemo<Record<string, unknown>>(
    () => ({
      ...interactiveParamsValue,
      ...(Object.keys(interactiveVariantSlice).length > 0
        ? { model_variants: interactiveVariantSlice }
        : {}),
      ...(mlCapabilities.activeModelId ? { model_id: mlCapabilities.activeModelId } : {}),
      output_geometry: effectiveSingleFrameOutputGeometry,
      ...(canRefineSelectedMask &&
      (activeAiTool === "smart-point" ||
        activeAiTool === "smart-box" ||
        activeAiTool === "smart-scribble")
        ? {
            mask_prompt_source: {
              annotation_id: selectedMaskPromptSource.annotation_id,
              source_version: selectedMaskPromptSource.source_version,
            },
          }
        : {}),
    }),
    [
      activeAiTool,
      canRefineSelectedMask,
      effectiveSingleFrameOutputGeometry,
      interactiveParamsValue,
      interactiveVariantSlice,
      mlCapabilities.activeModelId,
      selectedMaskPromptSource,
    ],
  );

  const samTransport = useMemo<InteractiveTransport | undefined>(() => {
    if (!isVideoTask) return undefined;
    return async ({ projectId: pid, mlBackendId: bid, taskId: tid, context, signal }) => {
      const blob = await videoControlsRef.current?.captureCurrentFrameJpeg();
      if (!blob) throw new Error("当前帧尚未就绪，请等待画面加载完成后重试");
      return mlBackendsApi.interactiveAnnotateFrame(
        pid,
        bid,
        { blob, taskId: tid, frameIndex: videoFrameIndex, context },
        signal,
      );
    };
  }, [isVideoTask, videoControlsRef, videoFrameIndex]);

  const samSessionScope = [
    isVideoTask ? videoFrameIndex : "image",
    mlCapabilities.activeModelId ?? "default",
    effectiveSingleFrameOutputGeometry,
    canRefineSelectedMask && selectedMaskPromptSource
      ? `${selectedMaskPromptSource.annotation_id}@${selectedMaskPromptSource.source_version}`
      : "no-mask-prompt",
  ].join(":");
  const sam = useInteractiveAI({
    projectId,
    taskId,
    mlBackendId: interactiveBackendId,
    transport: samTransport,
    cacheScope: samSessionScope,
    requestContextDefaults: samRequestContextDefaults,
  });
  const samDisplayCandidates = useMemo(
    () => samCandidateDisplayShapes(sam.candidates),
    [sam.candidates],
  );
  const activeMaskQcAiCandidate = sam.candidates[sam.activeIdx];
  maskQcAiCandidateRef.current =
    activeMaskQcAiCandidate?.type === "mask" && taskId
      ? {
          taskId,
          digest: activeMaskQcAiCandidate.candidateId.replace(/^sha256:/, ""),
          rle: activeMaskQcAiCandidate.rle,
          frameIndex: activeMaskQcAiCandidate.frameIndex,
          refineSource: activeMaskQcAiCandidate.refineSource,
        }
      : null;

  const samMaskCandidateDescriptors = useMemo(
    () =>
      sam.candidates.flatMap((candidate, index) => {
        if (candidate.type !== "mask" || index !== sam.activeIdx) return [];
        return [
          {
            id: candidate.id,
            source: "interactive" as const,
            ref: {
              size: candidate.rle.size,
              sha256: candidate.candidateId.replace(/^sha256:/, ""),
            },
            revision: candidate.promptRevision,
            color: "#a855f7",
            colorRevision: "sam-mask-purple",
            zOrder: index,
            selected: index === sam.activeIdx,
            load: async () => candidate.rle,
          },
        ];
      }),
    [sam.activeIdx, sam.candidates],
  );
  const samMaskScopeKey =
    samMaskCandidateDescriptors.length > 0 && taskId
      ? [
          taskId,
          isVideoTask ? videoFrameIndex : "image",
          samMaskCandidateDescriptors.map((item) => item.revision).join(","),
        ].join(":")
      : null;
  const samMaskCandidates = useRasterMaskRecords({
    scopeKey: samMaskScopeKey,
    descriptors: samMaskCandidateDescriptors,
    maxCacheBytes: 32 * 1024 * 1024,
    maxCachedRecords: 1,
    maxConcurrent: 1,
    workerPool: rasterMaskWorkerPool,
    resourceCoordinator: rasterResources,
    resourceOwner: "mask-render:interactive",
  });
  const samCandidateDisplayGeom = useCallback(
    (candidate: PendingCandidate | undefined) => {
      const direct = samCandidateGeom(candidate);
      if (direct) return direct;
      if (candidate?.type !== "mask") return null;
      return samMaskCandidates.records.find((item) => item.id === candidate.id)?.bounds ?? null;
    },
    [samMaskCandidates.records],
  );
  const selectSamCandidateByIndex = sam.select;
  const selectSamMaskCandidate = useCallback(
    (candidateId: string) => {
      const index = sam.candidates.findIndex((candidate) => candidate.id === candidateId);
      if (index >= 0) selectSamCandidateByIndex(index);
    },
    [sam.candidates, selectSamCandidateByIndex],
  );

  const capabilityWarnings = useCapabilityValidation({
    activeModel: mlCapabilities.activeModel,
    enabledToolUnits,
    toolBindings: currentProject?.tool_bindings,
  });
  const onVideoSamPrompt = useCallback(
    (prompt: VideoSamPrompt) => {
      if (seedCollecting && prompt.mode === "point") {
        collectPoint(prompt.pt, prompt.alt ? 0 : 1, videoFrameIndex);
        return;
      }
      if (seedCollecting && prompt.mode === "bbox") {
        collectBox(prompt.bbox, videoFrameIndex);
        return;
      }
      if (prompt.mode === "point") return sam.runPoint(prompt.pt, prompt.alt ? 0 : 1);
      if (prompt.mode === "exemplar") {
        return sam.runExemplar(prompt.bbox, prompt.alt ? 0 : 1, exemplarOutputMode);
      }
      sam.runBbox(prompt.bbox);
    },
    [collectBox, collectPoint, sam, exemplarOutputMode, seedCollecting, videoFrameIndex],
  );
  const handleInteractiveVariantChange = useCallback(
    (next: Record<string, unknown>) => {
      if (!interactiveBackendId) return;
      const axisKeys = (interactiveVariantGroups ?? [])
        .map((g) => g.key)
        .filter((k): k is string => typeof k === "string");
      if (axisKeys.length === 0) return;
      const slice: Record<string, string> = {};
      for (const k of axisKeys) {
        const v = next[k];
        if (typeof v === "string") slice[k] = v;
      }
      const merged: Record<string, Record<string, string>> = {
        ...(currentProject?.default_variants ?? {}),
        [interactiveBackendId]: slice,
      };
      updateProjectMu.mutate({ default_variants: merged });
    },
    [
      interactiveBackendId,
      interactiveVariantGroups,
      currentProject?.default_variants,
      updateProjectMu,
    ],
  );

  useEffect(() => {
    sam.cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);
  const warmupPointBackendId = routing.resolveInteractive("point");
  useEffect(() => {
    if (stageKind !== "image" || !activeInteractivePrompt) return;
    if (!taskId || !warmupPointBackendId || interactiveBackendId !== warmupPointBackendId) return;
    sam.warmup();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageKind, taskId, warmupPointBackendId, interactiveBackendId, activeInteractivePrompt]);
  const prevToolPromptRef = useRef(promptOfTool(tool));
  useEffect(() => {
    const nextPrompt = promptOfTool(tool);
    const previousPrompt = prevToolPromptRef.current;
    const changed = previousPrompt !== nextPrompt;
    prevToolPromptRef.current = nextPrompt;
    const maskRefinementPrompts = new Set(["point", "interactive_box", "scribble"]);
    const continuesMaskRefinement =
      canRefineSelectedMask &&
      previousPrompt != null &&
      nextPrompt != null &&
      maskRefinementPrompts.has(previousPrompt) &&
      maskRefinementPrompts.has(nextPrompt);
    if (changed && !continuesMaskRefinement) sam.cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool]);
  const routingSig = INTERACTIVE_PROMPTS.map((p) =>
    routing.isPromptSupported(p) ? "1" : "0",
  ).join("");
  useEffect(() => {
    if (routing.isLoading || routing.capabilityErrors.length > 0) return;
    if (!isAIToolId(tool)) return;
    const requiredPrompt = promptOfTool(tool);
    if (requiredPrompt && !routing.isPromptSupported(requiredPrompt)) {
      setTool("select");
      pushToast({
        msg: "当前后端不支持此 AI 工具",
        sub: "已切回选择工具；请到项目设置注册支持该交互的后端",
        kind: "warning",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routingSig, routing.isLoading, routing.capabilityErrors.length, tool]);
  useEffect(() => {
    if (tool !== "smart-scribble" || canRefineSelectedMask || capabilityError) return;
    setTool("select");
    sam.cancel();
    pushToast({
      msg: "智能笔迹已结束",
      sub: "请先选中一个已保存、未锁定的原生 Mask",
      kind: "warning",
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRefineSelectedMask, capabilityError, tool]);
  useEffect(() => {
    if (!isVideoTask) return;
    if (tool !== "box" && tool !== "select") setTool("box");
  }, [isVideoTask, tool, setTool]);

  return {
    activeAiTool,
    maskToolActive,
    activeInteractivePrompt,
    singleFrameOutputGeometry,
    setSingleFrameOutputGeometry,
    selectedMaskPromptSource,
    interactiveBackendId,
    modelPref,
    mlCapabilities,
    capabilityError,
    retryInteractiveCapabilities,
    nativeMaskOutputDisabledReason,
    canRefineSelectedMask,
    maskRefinementToolDisabledReason,
    effectiveSingleFrameOutputGeometry,
    sam,
    samDisplayCandidates,
    samMaskCandidates,
    samCandidateDisplayGeom,
    selectSamMaskCandidate,
    capabilityWarnings,
    interactiveVariantGroups,
    interactiveVariantCombos,
    interactiveProjectVariantSlice,
    interactiveVariantSlice,
    interactiveParamsSchema,
    interactivePrimaryParamsSchema: interactiveParamsPartition.primary,
    interactiveAdvancedParamsSchema: interactiveParamsPartition.advanced,
    interactiveParamsValue,
    handleInteractiveParamsChange,
    onVideoSamPrompt,
    handleInteractiveVariantChange,
  };
}
