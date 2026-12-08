import { useCallback, useMemo, type RefObject } from "react";
import { useToastStore } from "@/components/ui/Toast";
import { mlBackendsApi } from "@/api/ml-backends";
import type { ProjectResponse } from "@/api/projects";
import { useMLBackends } from "@/hooks/useMLBackends";
import { useTriggerPreannotation } from "@/hooks/usePreannotation";
import { useProjectPipelines } from "@/hooks/useProjectPipelines";
import { usePreannotateConfig } from "@/pages/AIPreAnnotate/components/usePreannotateConfig";
import type { MLBackendResponse } from "@/types";
import type { VideoMaskCorrectionModel } from "../../stage/VideoMaskCorrectionDialog";
import { visibleTrackerModelOptions } from "../../stage/VideoTrackerPropagateDialog";
import type { VideoStageControls } from "../../stage/videoStageControls";
import { useBackendRouting } from "../useBackendRouting";
import { useBatchBackendSelection } from "../useBatchBackendSelection";
import { useInteractiveBackendPref } from "../useInteractiveBackendPref";
import type { useWorkbenchAiRequest } from "../useWorkbenchAiRequest";
import {
  buildPipelineRunPayload,
  missingBackendIdsForStages,
  selectProjectPipelineStages,
} from "../useWorkbenchShellModel.helpers";
import {
  resolveWorkbenchAiAvailability,
  resolveWorkbenchAiRunUnavailableReason,
} from "../workbenchAiAvailability";

export interface UseWorkbenchAiRoutingParams {
  projectId: string | undefined;
  currentProject: ProjectResponse | undefined;
}

export function useWorkbenchAiRouting({ projectId, currentProject }: UseWorkbenchAiRoutingParams) {
  const pushToast = useToastStore((state) => state.push);
  const projectPipelinesQ = useProjectPipelines(
    { scope: "private", project_id: projectId },
    { enabled: !!projectId },
  );

  const backendsQ = useMLBackends(projectId);
  const backends = useMemo(() => (backendsQ.data ?? []) as MLBackendResponse[], [backendsQ.data]);
  const { batchBackendId, selectBatchBackend, selectedBackend } = useBatchBackendSelection({
    projectId,
    projectDefaultBackendId: currentProject?.ml_backend_id,
    backends,
  });

  const aiModel =
    selectedBackend?.name ?? (currentProject?.ml_backend_id ? "已接入模型" : "未接入模型");
  const interactiveBackendPref = useInteractiveBackendPref(projectId);
  const routing = useBackendRouting({
    projectId,
    backends,
    defaultBackendId: currentProject?.ml_backend_id ?? null,
    savedInteractiveBackendId: interactiveBackendPref.savedBackendId ?? null,
    onSaveInteractiveBackend: interactiveBackendPref.save,
  });
  const trackerModelProviders = useMemo(() => {
    const providers: Record<string, string[]> = {};
    for (const backend of backends) {
      const entry = routing.capIndex[backend.id];
      if (backend.state !== "connected" || !entry?.reachable) continue;
      for (const tracker of entry.trackers) {
        (providers[tracker] ??= []).push(backend.name);
      }
      if (
        entry.trackers.includes("sam3_video") &&
        entry.trackers.includes("sam3_video_interactive")
      ) {
        (providers.sam3_video_combo ??= []).push(backend.name);
      }
    }
    return providers;
  }, [backends, routing.capIndex]);
  const allSupportedTrackers = useMemo(
    () => Object.keys(trackerModelProviders),
    [trackerModelProviders],
  );
  const { aiUnavailableReason, trackerUnavailableReason } = resolveWorkbenchAiAvailability({
    backends,
    capIndex: routing.capIndex,
    backendsLoading: backendsQ.isLoading,
    backendsError: backendsQ.isError,
    capabilitiesLoading: routing.isLoading,
    hasTrackers: visibleTrackerModelOptions(true, false, allSupportedTrackers).length > 0,
  });
  const notifyAiUnavailable = useCallback(
    (reason: string) => pushToast({ msg: "AI 暂不可用", sub: reason, kind: "warning" }),
    [pushToast],
  );

  const correctionModels = useMemo<VideoMaskCorrectionModel[]>(() => {
    const models = new Map<string, VideoMaskCorrectionModel>();
    for (const backend of backends) {
      const entry = routing.capIndex[backend.id];
      if (backend.state !== "connected" || !entry?.reachable) continue;
      for (const model of entry.videoModels) {
        const nativeMask =
          model.prompts.has("correction_frame") &&
          model.inputs.has("video") &&
          model.inputs.has("mask_prompt") &&
          model.outputs.has("mask");
        const bboxFallback =
          model.inputs.has("video") && model.inputs.has("bbox_prompt") && model.outputs.has("mask");
        if ((!nativeMask && !bboxFallback) || !model.maxWindowFrames) continue;
        for (const modelKey of model.trackers) {
          const candidate: VideoMaskCorrectionModel = {
            backendId: backend.id,
            modelKey,
            modelId: model.id,
            nativeMask,
            textRequired: model.textDrivenTrackers.has(modelKey),
            maxWindowFrames: model.maxWindowFrames,
          };
          const current = models.get(modelKey);
          if (!current || (!current.nativeMask && candidate.nativeMask)) {
            models.set(modelKey, candidate);
          }
        }
      }
    }
    return [...models.values()];
  }, [backends, routing.capIndex]);

  const allTextDrivenTrackers = useMemo(() => {
    const set = new Set<string>();
    for (const backend of backends) {
      const entry = routing.capIndex[backend.id];
      if (backend.state !== "connected" || !entry?.reachable) continue;
      for (const tracker of entry.textDrivenTrackers) set.add(tracker);
    }
    if (trackerModelProviders.sam3_video_combo) set.add("sam3_video_combo");
    return [...set];
  }, [backends, routing.capIndex, trackerModelProviders]);

  const projectPipeline = useMemo(
    () => selectProjectPipelineStages(projectPipelinesQ.data, currentProject?.preannotate_pipeline),
    [projectPipelinesQ.data, currentProject?.preannotate_pipeline],
  );
  const hasProjectPipeline = (projectPipeline?.length ?? 0) > 0;
  const projectPipelineStageCount = projectPipeline?.length ?? 0;
  const availableBackendIds = useMemo(
    () =>
      new Set(
        backends
          .filter((b) => b.state === "connected" && routing.capIndex[b.id]?.reachable)
          .map((b) => b.id),
      ),
    [backends, routing.capIndex],
  );
  const pipelineMissingBackends = useMemo(
    () => missingBackendIdsForStages(projectPipeline, availableBackendIds),
    [projectPipeline, availableBackendIds],
  );
  const projectPipelineRunnable = hasProjectPipeline && pipelineMissingBackends.length === 0;

  return {
    backends,
    batchBackendId,
    selectBatchBackend,
    selectedBackend,
    aiModel,
    routing,
    trackerModelProviders,
    allSupportedTrackers,
    aiUnavailableReason,
    trackerUnavailableReason,
    notifyAiUnavailable,
    correctionModels,
    allTextDrivenTrackers,
    projectPipeline,
    hasProjectPipeline,
    projectPipelineStageCount,
    availableBackendIds,
    pipelineMissingBackends,
    projectPipelineRunnable,
  };
}

export interface UseWorkbenchAiExecutionParams {
  projectId: string | undefined;
  taskId: string | undefined;
  taskDisplayId: string | undefined;
  isVideoTask: boolean;
  videoFrameIndex: number;
  videoControlsRef: RefObject<VideoStageControls | null>;
  batchBackendId: string | null;
  aiModel: string;
  backends: MLBackendResponse[];
  capIndex: ReturnType<typeof useBackendRouting>["capIndex"];
  aiUnavailableReason: string | undefined;
  notifyAiUnavailable: (reason: string) => void;
  aiRequest: ReturnType<typeof useWorkbenchAiRequest>;
  projectPipeline: ReturnType<typeof selectProjectPipelineStages>;
  availableBackendIds: Set<string>;
  pipelineMissingBackends: string[];
}

export function useWorkbenchAiExecution({
  projectId,
  taskId,
  taskDisplayId,
  isVideoTask,
  videoFrameIndex,
  videoControlsRef,
  batchBackendId,
  aiModel,
  backends,
  capIndex,
  aiUnavailableReason,
  notifyAiUnavailable,
  aiRequest,
  projectPipeline,
  availableBackendIds,
  pipelineMissingBackends,
}: UseWorkbenchAiExecutionParams) {
  const pushToast = useToastStore((state) => state.push);
  const triggerPreannotation = useTriggerPreannotation(projectId);
  const preCfg = usePreannotateConfig({
    executionScope: "workbench",
    projectId: projectId ?? "",
    backendId: batchBackendId,
    executionUnit: "frame",
  });
  const aiRunUnavailableReason = resolveWorkbenchAiRunUnavailableReason({
    backendId: isVideoTask ? batchBackendId : preCfg.backendId,
    backends,
    capIndex,
    unavailableReason: aiUnavailableReason,
  });

  const handleRunAi = useCallback(() => {
    if (!projectId || !taskId) return;
    if (aiRunUnavailableReason) {
      notifyAiUnavailable(aiRunUnavailableReason);
      return;
    }
    const mlBackendId = preCfg.backendId;
    if (!mlBackendId) {
      pushToast({
        msg: "AI 暂不可用",
        sub: "项目尚未绑定 ML 推理后端,请到「项目设置 → AI 配置」注册并选择",
        kind: "error",
      });
      return;
    }
    const args = preCfg.buildArgs("overwrite");
    if (!args) return;
    if (!preCfg.configReady) {
      pushToast({
        msg: "AI 暂不可用",
        sub: preCfg.isGeometricBackend
          ? "请在 AI 面板选择模型任务"
          : "请在 AI 面板填写文本提示，或为类别配置英文别名",
        kind: "error",
      });
      return;
    }
    const payload = structuredClone({
      ...args,
      task_ids: [taskId],
      execution_scope: "workbench" as const,
    });
    aiRequest.start({
      summary: {
        projectId,
        taskId,
        taskLabel: taskDisplayId,
        frameIndex: null,
        backendName: aiModel,
        modelName:
          preCfg.selectableModels.find((model) => model.id === args.model_id)?.display_name ??
          args.model_id ??
          aiModel,
        input: { ...payload },
      },
      cancellable: false,
      execute: async ({ idempotencyKey }) => {
        const response = await triggerPreannotation.mutateAsync({
          payload,
          idempotencyKey,
        });
        return { kind: "queued", celeryTaskId: response.job_id };
      },
    });
  }, [
    projectId,
    aiModel,
    taskDisplayId,
    taskId,
    triggerPreannotation,
    pushToast,
    preCfg,
    aiRequest,
    aiRunUnavailableReason,
    notifyAiUnavailable,
  ]);

  const handleRunAiPipeline = useCallback(() => {
    if (!projectId || !taskId) return;
    if (pipelineMissingBackends.length > 0) {
      pushToast({
        msg: "项目编排引用的后端不可用",
        sub: `请检查编排引用的 ${pipelineMissingBackends.length} 个后端是否已启用、连接且能力可达`,
        kind: "warning",
      });
      return;
    }
    const configured = buildPipelineRunPayload(projectPipeline, taskId, availableBackendIds);
    if (!configured) return;
    const payload = structuredClone(configured);
    aiRequest.start({
      summary: {
        projectId,
        taskId,
        taskLabel: taskDisplayId,
        frameIndex: null,
        backendName: "项目编排",
        modelName: `${payload.pipeline_stages?.length ?? 0} 阶段`,
        input: { ...payload },
      },
      cancellable: false,
      execute: async ({ idempotencyKey }) => {
        const response = await triggerPreannotation.mutateAsync({
          payload,
          idempotencyKey,
        });
        return { kind: "queued", celeryTaskId: response.job_id };
      },
    });
  }, [
    projectId,
    projectPipeline,
    taskDisplayId,
    taskId,
    triggerPreannotation,
    pushToast,
    aiRequest,
    availableBackendIds,
    pipelineMissingBackends,
  ]);

  const handleRunVideoFrameAi = useCallback(() => {
    if (!projectId || !taskId) return;
    if (aiRunUnavailableReason) {
      notifyAiUnavailable(aiRunUnavailableReason);
      return;
    }
    const mlBackendId = batchBackendId;
    if (!mlBackendId) {
      pushToast({
        msg: "AI 暂不可用",
        sub: "项目尚未绑定 ML 推理后端,请到「项目设置 → AI 配置」注册并选择",
        kind: "error",
      });
      return;
    }
    const args = preCfg.buildArgs("overwrite");
    if (!args) return;
    if (!preCfg.configReady) {
      pushToast({
        msg: "AI 暂不可用",
        sub: preCfg.isGeometricBackend
          ? "请在 AI 面板选择模型任务"
          : "请在 AI 面板填写文本提示，或为类别配置英文别名",
        kind: "error",
      });
      return;
    }
    const config = structuredClone(args) as unknown as Record<string, unknown>;
    let capturedFrame: Blob | null = null;
    aiRequest.start({
      summary: {
        projectId,
        taskId,
        taskLabel: taskDisplayId,
        frameIndex: videoFrameIndex,
        backendName: aiModel,
        modelName:
          preCfg.selectableModels.find((model) => model.id === args.model_id)?.display_name ??
          args.model_id ??
          aiModel,
        input: config,
      },
      cancellable: true,
      execute: async ({ signal, isCurrent }) => {
        capturedFrame ??= (await videoControlsRef.current?.captureCurrentFrameJpeg()) ?? null;
        if (!isCurrent() || signal.aborted) throw new DOMException("请求已取消", "AbortError");
        if (!capturedFrame) throw new Error("当前帧尚未就绪，请等待画面加载完成后重试");
        await mlBackendsApi.predictFrame(
          projectId,
          mlBackendId,
          {
            blob: capturedFrame,
            taskId,
            frameIndex: videoFrameIndex,
            config,
          },
          signal,
        );
        return { kind: "completed" };
      },
    });
  }, [
    projectId,
    batchBackendId,
    preCfg,
    aiModel,
    aiRunUnavailableReason,
    notifyAiUnavailable,
    taskDisplayId,
    taskId,
    videoFrameIndex,
    videoControlsRef,
    aiRequest,
    pushToast,
  ]);

  return {
    preCfg,
    aiRunUnavailableReason,
    handleRunAi,
    handleRunAiPipeline,
    handleRunVideoFrameAi,
  };
}
