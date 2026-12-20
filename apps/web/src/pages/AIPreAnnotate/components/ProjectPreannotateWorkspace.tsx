import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { asyncJobsApi } from "@/api/asyncJobs";
import type { PredictTestRequest } from "@/api/ml-backends";
import type { ProjectPipeline } from "@/api/projectPipelines";
import { PredictionImportWizard } from "@/components/predictions/PredictionImportWizard";
import { PredictionPurgeModal } from "@/components/predictions/PredictionPurgeModal";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { SelectionCheckbox } from "@/components/ui/SelectionBar";
import { useToastStore } from "@/components/ui/Toast";
import { useAsyncJob } from "@/hooks/useAsyncJob";
import { useBatches } from "@/hooks/useBatches";
import { useBatchEventsSocket } from "@/hooks/useBatchEventsSocket";
import { useMLBackends } from "@/hooks/useMLBackends";
import {
  usePreannotationProgress,
  useTriggerPreannotation,
  type PipelineSource,
  type PipelineStagePayload,
  type PipelineStageStat,
  type PredictMode,
  type TextOutputMode,
  type TriggerPreannotationPayload,
} from "@/hooks/usePreannotation";
import { projectPipelinesQueryKey, useProjectPipelines } from "@/hooks/useProjectPipelines";
import { useProject } from "@/hooks/useProjects";
import { useAuthStore } from "@/stores/authStore";
import { batchPreannotationEligible } from "@/utils/batchPreannotation";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { PipelineTopologySummary } from "../pipelines/PipelineTopologySummary";
import { ProjectPipelineListSection } from "../pipelines/ProjectPipelineListSection";
import {
  canEditPipeline,
  countMissingProjectBackends,
  filterProjectCompatiblePipelines,
} from "../pipelines/pipelinePresentation";
import {
  SOURCE_SID,
  detectStagesKeyConflicts,
  hydrateGraphFromStages,
  serializePipelineStagesTopologically,
} from "../utils/pipelineGraph";
import { PreannotateConfigForm } from "./PreannotateConfigForm";
import { computeClassMappingSummary } from "./PreannotateClassMappingSummary";
import { PreannotateLivePreviewCard } from "./PreannotateLivePreviewCard";
import {
  EMPTY_PREANNOTATE_SCOPE,
  PreannotateScopePicker,
  buildScopedDispatchPlan,
  hasAnyScopeSelection,
  summarizeScopeSelection,
  type EligibleBatchItem,
  type PreannotateScopeState,
} from "./PreannotateScopePicker";
import { ProjectFailuresImportTab } from "./ProjectFailuresImportTab";
import { ProjectJobsHistoryTab } from "./ProjectJobsHistoryTab";
import { usePreannotateConfig, type PreannotateArgs } from "./usePreannotateConfig";

export type PreannotateWorkspaceTab = "run" | "pipeline" | "jobs" | "failures";

type RunPlanMode = "saved_pipeline" | "single_model";
type ConcurrencyMode = "serial" | "parallel";

const VALID_TABS = new Set<PreannotateWorkspaceTab>(["run", "pipeline", "jobs", "failures"]);

const SECTION_LABELS: Record<PreannotateWorkspaceTab, string> = {
  run: "执行预标",
  pipeline: "流水线编排",
  jobs: "队列与历史",
  failures: "失败与导入",
};

const PREDICT_MODES: readonly PredictMode[] = ["skip_predicted", "overwrite", "append"];
const PREDICT_MODE_LABELS: Record<PredictMode, string> = {
  skip_predicted: "跳过已有预测",
  overwrite: "覆盖已有预测",
  append: "追加新预测",
};

const OUTPUT_MODE_LABELS: Record<TextOutputMode, string> = {
  box: "□ 框",
  mask: "○ 掩膜",
  both: "⊕ 全部",
};

function parseWorkspaceTab(params: URLSearchParams): PreannotateWorkspaceTab {
  const raw = params.get("tab");
  if (raw && VALID_TABS.has(raw as PreannotateWorkspaceTab)) {
    return raw as PreannotateWorkspaceTab;
  }
  if (params.get("failed") === "1") return "failures";
  return "run";
}

function argsToSourceStage(
  args: PreannotateArgs,
  source: PipelineSource,
): Omit<PipelineStagePayload, "stage" | "parent_stage"> {
  return {
    ml_backend_id: args.ml_backend_id,
    source,
    ...(args.model_id ? { model_id: args.model_id } : {}),
    ...(args.task ? { task: args.task } : {}),
    ...(args.prompt ? { prompt_type: "text" as const } : {}),
    ...(args.model_variants && Object.keys(args.model_variants).length > 0
      ? { model_variants: args.model_variants }
      : {}),
    ...(args.params ? { params: args.params } : {}),
    ...(args.class_filter && args.class_filter.length > 0
      ? { class_filter: args.class_filter }
      : {}),
  };
}

function normalizeSavedStagesForDispatch(
  stages: readonly PipelineStagePayload[],
  fallbackSource: PipelineSource,
  overrideVideoSource?: PipelineSource,
): PipelineStagePayload[] | null {
  const hydrated = hydrateGraphFromStages(stages);
  if (!hydrated.sourceSeed) return null;
  const serialized = serializePipelineStagesTopologically({
    stagesGraph: hydrated.graph,
    sourceStage: {
      ...hydrated.sourceSeed,
      source: overrideVideoSource ?? hydrated.sourceSeed.source ?? fallbackSource,
    },
    downstreamBySid: hydrated.downstreamSeeds,
  });
  return serialized?.stages ?? null;
}

export interface ProjectPreannotateWorkspaceProps {
  projectId: string;
  section?: string;
  initialCatalogModelId?: string | null;
  initialBackendId?: string | null;
  initialPipelineModalMode?: "create" | "edit";
  initialPipelineModalId?: string;
  initialPipelineFromId?: string | null;
  initialPipelineFromDefault?: boolean;
  onExitPipelineModalRoute?: () => void;
  showBackToOverview?: boolean;
  standalone?: boolean;
  summary?: {
    project_name: string;
    project_display_id?: string | null;
    data_type?: string | null;
    ml_backend_id?: string | null;
    ml_backend_name?: string | null;
    ml_backend_state?: string | null;
    ml_backend_max_concurrency?: number | null;
  };
}

export function ProjectPreannotateWorkspace({
  projectId,
  section,
  initialCatalogModelId,
  initialBackendId,
  initialPipelineModalMode,
  initialPipelineModalId,
  initialPipelineFromId,
  initialPipelineFromDefault,
  onExitPipelineModalRoute,
  showBackToOverview = false,
  standalone = false,
  summary,
}: ProjectPreannotateWorkspaceProps) {
  const pushToast = useToastStore((s) => s.push);
  const me = useAuthStore((s) => s.user);
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();

  const runPipelineSelectId = useId();
  const savedPromptInputId = useId();

  const activeTab: PreannotateWorkspaceTab =
    section && VALID_TABS.has(section as PreannotateWorkspaceTab)
      ? (section as PreannotateWorkspaceTab)
      : parseWorkspaceTab(searchParams);
  const focusBatchId = searchParams.get("batch_id") ?? searchParams.get("batch");

  const setTab = useCallback(
    (next: PreannotateWorkspaceTab, extra?: { batchId?: string | null }) => {
      const params = new URLSearchParams(searchParams);
      params.delete("tab");
      params.delete("failed");
      params.delete("batch");
      if (extra && "batchId" in extra) {
        if (extra.batchId) params.set("batch_id", extra.batchId);
        else params.delete("batch_id");
      } else if (next !== "failures") {
        params.delete("batch_id");
      }
      const qs = params.toString();
      navigate(
        `/projects/${encodeURIComponent(projectId)}/preannotate/${next}${qs ? `?${qs}` : ""}`,
      );
    },
    [navigate, projectId, searchParams],
  );

  useBatchEventsSocket(projectId);

  const projectQ = useProject(projectId);
  const project = projectQ.data as unknown as
    | {
        name?: string;
        display_id?: string | null;
        type_key?: string;
        data_type?: string | null;
        scene_mode?: boolean;
        ml_backend_id?: string | null;
        classes_config?: Record<string, { alias?: string | null }>;
        attribute_schema?: { fields?: Array<{ key: string; label?: string }> };
        preannotate_pipeline?: PipelineStagePayload[] | null;
        video_sampling?: {
          mode?: string;
          target_fps?: number | null;
          frame_step?: number | null;
        } | null;
      }
    | undefined;

  const projectPipelinesQ = useProjectPipelines(undefined, { enabled: !!projectId });
  const projectPipelines = useMemo(() => projectPipelinesQ.data ?? [], [projectPipelinesQ.data]);

  const rawDataType = summary?.data_type ?? project?.data_type ?? "image";
  const isLidar =
    rawDataType === "lidar" ||
    rawDataType === "point_cloud" ||
    rawDataType === "pointcloud" ||
    project?.type_key === "lidar";
  const isVideo = rawDataType === "video" || project?.type_key === "video-track";
  const sceneMode = Boolean(project?.scene_mode);
  const dataType = isLidar ? "lidar" : isVideo ? "video" : "image";

  const [executionUnit, setExecutionUnit] = useState<"video" | "frame">("video");

  const defaultProjectPipeline = useMemo(
    () =>
      projectPipelines.find(
        (p) => p.scope === "private" && p.project_id === projectId && p.is_default,
      ) ?? null,
    [projectPipelines, projectId],
  );

  const availablePipelines = useMemo<ProjectPipeline[]>(
    () => filterProjectCompatiblePipelines(projectPipelines, projectId, isVideo),
    [projectPipelines, projectId, isVideo],
  );

  const [selectedRunPipelineId, setSelectedRunPipelineId] = useState("");
  const selectedRunPipeline =
    availablePipelines.find((p) => p.id === selectedRunPipelineId) ??
    defaultProjectPipeline ??
    availablePipelines[0] ??
    null;

  const activeSavedStages = selectedRunPipeline?.stages ?? project?.preannotate_pipeline ?? null;
  const activeSavedStageCount = activeSavedStages?.length ?? 0;
  const activeSavedPipelineName =
    selectedRunPipeline?.name ?? (activeSavedStageCount > 0 ? "项目默认编排" : null);
  const savedRootStage = useMemo(
    () => activeSavedStages?.find((s) => s.parent_stage == null) ?? activeSavedStages?.[0] ?? null,
    [activeSavedStages],
  );

  const backendsQ = useMLBackends(projectId);
  const backends = useMemo(
    () => (backendsQ.data ?? []) as unknown as Array<{ id: string; name: string }>,
    [backendsQ.data],
  );
  const enabledBackendIds = useMemo(() => new Set(backends.map((b) => b.id)), [backends]);
  const backendNameById = useMemo(() => new Map(backends.map((b) => [b.id, b.name])), [backends]);

  const trialBackendParam = searchParams.get("trial_backend")?.trim() || null;
  const [storedTrialBackendId, setStoredTrialBackendId] = useState<string | null>(() => {
    if (initialBackendId || trialBackendParam) return null;
    if (typeof sessionStorage === "undefined") return null;
    try {
      return sessionStorage.getItem(`yoao:preannotate-trial-backend:${projectId}`) || null;
    } catch {
      return null;
    }
  });
  const [trialOverrideDismissed, setTrialOverrideDismissed] = useState(false);

  useEffect(() => {
    setTrialOverrideDismissed(false);
    if (initialBackendId || trialBackendParam) {
      setStoredTrialBackendId(null);
      return;
    }
    if (typeof sessionStorage === "undefined") {
      setStoredTrialBackendId(null);
      return;
    }
    try {
      setStoredTrialBackendId(
        sessionStorage.getItem(`yoao:preannotate-trial-backend:${projectId}`) || null,
      );
    } catch {
      setStoredTrialBackendId(null);
    }
  }, [projectId, initialBackendId, trialBackendParam]);

  const trialBackendId = trialOverrideDismissed
    ? null
    : (initialBackendId ?? trialBackendParam ?? storedTrialBackendId);

  const [selectedBackendId, setSelectedBackendId] = useState<string | null>(trialBackendId);
  const firstBackendId = backends[0]?.id ?? null;

  useEffect(() => {
    if (backendsQ.isLoading || (!backendsQ.isFetched && backends.length === 0)) {
      if (trialBackendId) {
        setSelectedBackendId(trialBackendId);
      }
      return;
    }
    if (trialBackendId) {
      if (backends.some((b) => b.id === trialBackendId)) {
        setSelectedBackendId(trialBackendId);
        if (typeof sessionStorage !== "undefined") {
          try {
            sessionStorage.removeItem(`yoao:preannotate-trial-backend:${projectId}`);
          } catch {
            void 0;
          }
        }
      } else {
        setSelectedBackendId(null);
      }
      return;
    }
    setSelectedBackendId((prev) => {
      if (prev && backends.some((b) => b.id === prev)) return prev;
      if (
        project?.ml_backend_id &&
        (backends.length === 0 || backends.some((b) => b.id === project.ml_backend_id))
      ) {
        return project.ml_backend_id;
      }
      return firstBackendId;
    });
  }, [
    projectId,
    project?.ml_backend_id,
    firstBackendId,
    backends,
    backendsQ.isLoading,
    backendsQ.isFetched,
    trialBackendId,
  ]);
  const trialBackendMissing = Boolean(
    trialBackendId &&
    !backendsQ.isLoading &&
    backendsQ.isFetched &&
    !backends.some((b) => b.id === trialBackendId),
  );
  const handleSelectBackend = useCallback(
    (nextId: string | null) => {
      if (trialBackendId && nextId !== trialBackendId) {
        setTrialOverrideDismissed(true);
        setStoredTrialBackendId(null);
        if (typeof sessionStorage !== "undefined") {
          try {
            sessionStorage.removeItem(`yoao:preannotate-trial-backend:${projectId}`);
          } catch {
            void 0;
          }
        }
      }
      setSelectedBackendId(nextId);
    },
    [projectId, trialBackendId],
  );
  const selectedBackend = backends.find((b) => b.id === selectedBackendId) ?? null;

  const savedPipelineMissingBackendCount = useMemo(() => {
    if (!activeSavedStages?.length || backends.length === 0) return 0;
    return countMissingProjectBackends(activeSavedStages, enabledBackendIds);
  }, [activeSavedStages, backends.length, enabledBackendIds]);

  const cfg = usePreannotateConfig({
    projectId,
    backendId: selectedBackend?.id ?? null,
    executionUnit: isVideo ? executionUnit : undefined,
    skipBackendDiscovery: activeTab !== "run",
  });

  const catalogParam = initialCatalogModelId ?? searchParams.get("catalog_model");
  const appliedCatalogRef = useRef("");
  useEffect(() => {
    const key = `${projectId}:${catalogParam ?? ""}`;
    if (catalogParam && cfg.catalogQ?.isSuccess && appliedCatalogRef.current !== key) {
      cfg.setCatalogModel(catalogParam);
      appliedCatalogRef.current = key;
    }
  }, [projectId, catalogParam, cfg]);

  const [scope, setScope] = useState<PreannotateScopeState>(EMPTY_PREANNOTATE_SCOPE);
  const [pendingCountsByBatchId, setPendingCountsByBatchId] = useState<Record<string, number>>({});
  const [runPlanMode, setRunPlanMode] = useState<RunPlanMode>("single_model");
  const [predictMode, setPredictMode] = useState<PredictMode>("skip_predicted");
  const [concurrency, setConcurrency] = useState<ConcurrencyMode>("serial");
  const [keyConflictLastWins, setKeyConflictLastWins] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [lastJobId, setLastJobId] = useState<string | null>(null);
  const [lastRunWarnings, setLastRunWarnings] = useState<string[]>([]);
  const [pendingRunSourceSeed, setPendingRunSourceSeed] = useState<PipelineStagePayload | null>(
    null,
  );
  const syncedRunRootKeyRef = useRef("");

  useEffect(() => {
    setScope(EMPTY_PREANNOTATE_SCOPE);
    setPendingCountsByBatchId({});
    setSelectedRunPipelineId("");
    setLastJobId(null);
    setLastRunWarnings([]);
    setKeyConflictLastWins(false);
    setPendingRunSourceSeed(null);
    syncedRunRootKeyRef.current = "";
  }, [projectId]);

  const openPipelineForRun = (pipeline: ProjectPipeline | null) => {
    if (pipeline && !projectPipelines.includes(pipeline)) {
      queryClient.setQueryData<ProjectPipeline[]>(projectPipelinesQueryKey(), (rows = []) => [
        pipeline,
        ...rows
          .filter((p) => p.id !== pipeline.id)
          .map((p) =>
            pipeline.is_default && p.project_id === projectId && p.is_default
              ? { ...p, is_default: false }
              : p,
          ),
      ]);
    }
    const unit = pipeline?.stages[0]?.source?.execution_unit;
    if (isVideo && (unit === "frame" || unit === "video")) setExecutionUnit(unit);
    setSelectedRunPipelineId(pipeline?.id ?? "");
    setRunPlanMode("saved_pipeline");
    setTab("run");
  };

  const hasSavedPipeline = activeSavedStageCount > 0 && !(isVideo && activeSavedStageCount > 1);

  useEffect(() => {
    if (catalogParam || trialBackendId) {
      setRunPlanMode("single_model");
      return;
    }
    if (hasSavedPipeline) {
      setRunPlanMode("saved_pipeline");
    } else {
      setRunPlanMode("single_model");
    }
  }, [hasSavedPipeline, catalogParam, trialBackendId]);

  useEffect(() => {
    if (
      activeTab !== "run" ||
      runPlanMode !== "saved_pipeline" ||
      !savedRootStage ||
      backends.length === 0
    ) {
      return;
    }
    const key = `${projectId}:${selectedRunPipeline?.id ?? "legacy"}:${savedRootStage.ml_backend_id}:${savedRootStage.model_id ?? ""}:${savedRootStage.task ?? ""}`;
    if (syncedRunRootKeyRef.current === key) return;
    syncedRunRootKeyRef.current = key;
    if (savedRootStage.ml_backend_id && enabledBackendIds.has(savedRootStage.ml_backend_id)) {
      setSelectedBackendId(savedRootStage.ml_backend_id);
    }
    setPendingRunSourceSeed(savedRootStage);
  }, [
    activeTab,
    runPlanMode,
    savedRootStage,
    backends.length,
    projectId,
    selectedRunPipeline?.id,
    enabledBackendIds,
  ]);

  useEffect(() => {
    if (!pendingRunSourceSeed) return;
    if (
      pendingRunSourceSeed.ml_backend_id &&
      selectedBackendId === pendingRunSourceSeed.ml_backend_id &&
      !cfg.capabilitiesQ.isLoading
    ) {
      cfg.applyStageSeed(pendingRunSourceSeed);
      setPendingRunSourceSeed(null);
    }
  }, [pendingRunSourceSeed, selectedBackendId, cfg]);

  const activeJobQ = useAsyncJob(lastJobId, true);
  const { progress: liveProgress } = usePreannotationProgress(projectId);

  const cancelActiveJobMut = useMutation({
    mutationFn: (jobId: string) => asyncJobsApi.cancel(jobId),
    onSuccess: () => {
      pushToast({ msg: "已请求取消当前预标作业", kind: "success" });
      void queryClient.invalidateQueries({ queryKey: ["project-preannotate-jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
    },
    onError: (err) =>
      pushToast({ msg: "取消作业失败", sub: (err as Error).message, kind: "error" }),
  });

  const terminalStageStats =
    (activeJobQ.data?.result?.pipeline_stages as PipelineStageStat[] | undefined) ?? null;
  const liveStageStats = liveProgress?.pipeline_stages ?? null;
  const stageStats = liveStageStats ?? terminalStageStats;

  const batchesQ = useBatches(projectId, "active,draft");
  const batches = useMemo(
    () =>
      ((batchesQ.data ?? []) as unknown as EligibleBatchItem[]).filter(batchPreannotationEligible),
    [batchesQ.data],
  );

  const sourceMeta = useMemo<PipelineSource>(
    () => ({
      kind: "dataset",
      data_type: dataType,
      ...(isVideo
        ? { execution_unit: executionUnit }
        : sceneMode
          ? { execution_unit: "scene" }
          : {}),
    }),
    [dataType, isVideo, executionUnit, sceneMode],
  );

  const trigger = useTriggerPreannotation(projectId);
  const scopeSelected = hasAnyScopeSelection(scope);
  const scopeSummary = useMemo(
    () => summarizeScopeSelection(scope, batches, pendingCountsByBatchId),
    [scope, batches, pendingCountsByBatchId],
  );

  const savedConflictInfo = useMemo(
    () => detectStagesKeyConflicts(activeSavedStages ?? []),
    [activeSavedStages],
  );
  const savedHasKeyConflict = savedConflictInfo.conflictFinals.size > 0;
  const savedRootNeedsPrompt =
    savedRootStage?.prompt_type === "text" ||
    (savedRootStage != null &&
      savedRootStage.ml_backend_id === cfg.backendId &&
      cfg.isTextPath &&
      !cfg.isDocMode &&
      !cfg.isGeometricBackend);

  const videoOverrideSource: PipelineSource | undefined = isVideo
    ? { kind: "dataset", data_type: "video", execution_unit: executionUnit }
    : undefined;

  const savedPlanReady =
    hasSavedPipeline &&
    savedPipelineMissingBackendCount === 0 &&
    (!savedHasKeyConflict || keyConflictLastWins) &&
    (!savedRootNeedsPrompt || Boolean(cfg.prompt.trim())) &&
    normalizeSavedStagesForDispatch(activeSavedStages ?? [], sourceMeta, videoOverrideSource) !=
      null;

  const singleModelReady = cfg.configReady && !cfg.sourceBatchableWarning;
  const activePlanReady = runPlanMode === "saved_pipeline" ? savedPlanReady : singleModelReady;
  const showActiveConflictToggle = runPlanMode === "saved_pipeline" && savedHasKeyConflict;
  const canRun = !isLidar && scopeSelected && activePlanReady && !submitting;

  const classMappingSummary = useMemo(
    () =>
      computeClassMappingSummary({
        modelClasses: cfg.geometricModel?.classes,
        selectedClassIdx: cfg.selectedClassIdx,
        catalogOutputClasses: cfg.selectedCatalogEntry?.output_classes,
        projectClassesConfig: project?.classes_config,
      }),
    [
      cfg.geometricModel?.classes,
      cfg.selectedClassIdx,
      cfg.selectedCatalogEntry?.output_classes,
      project?.classes_config,
    ],
  );

  const confidenceParamKey = useMemo(() => {
    const props = cfg.paramsSchema?.properties;
    if (!props) return null;
    for (const [key, raw] of Object.entries(props)) {
      if (
        raw &&
        typeof raw === "object" &&
        (raw as { "x-platform-role"?: string })["x-platform-role"] === "confidence"
      ) {
        return key;
      }
    }
    for (const fallback of ["confidence", "score_threshold", "box_threshold"]) {
      if (fallback in props) return fallback;
    }
    return null;
  }, [cfg.paramsSchema]);

  const liveConfidenceThreshold = useMemo(() => {
    if (runPlanMode === "saved_pipeline") return null;
    if (confidenceParamKey) {
      const val = cfg.paramsValue[confidenceParamKey];
      if (typeof val === "number" && Number.isFinite(val)) return val;
    }
    return null;
  }, [runPlanMode, confidenceParamKey, cfg.paramsValue]);

  const previewBackendId = useMemo(() => {
    if (runPlanMode === "saved_pipeline" && savedRootStage?.ml_backend_id) {
      return savedRootStage.ml_backend_id;
    }
    return cfg.backendId ?? selectedBackendId ?? null;
  }, [runPlanMode, savedRootStage?.ml_backend_id, cfg.backendId, selectedBackendId]);

  const nonConfidenceConfigSignature = useMemo(() => {
    if (runPlanMode === "saved_pipeline") {
      return JSON.stringify({
        mode: "saved_pipeline",
        pipelineId: selectedRunPipeline?.id ?? null,
        prompt: cfg.prompt.trim(),
        outputMode: cfg.outputMode,
        executionUnit,
      });
    }
    const nonConfidenceParams: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cfg.paramsValue)) {
      if (k !== confidenceParamKey) nonConfidenceParams[k] = v;
    }
    return JSON.stringify({
      mode: "single_model",
      backendId: cfg.backendId,
      modelId: cfg.selectedModelId,
      catalogId: cfg.selectedCatalogId,
      params: nonConfidenceParams,
      classes: Array.from(cfg.selectedClassIdx).sort((a, b) => a - b),
      prompt: cfg.prompt.trim(),
      outputMode: cfg.outputMode,
      executionUnit,
    });
  }, [
    runPlanMode,
    selectedRunPipeline?.id,
    cfg.prompt,
    cfg.outputMode,
    executionUnit,
    cfg.paramsValue,
    confidenceParamKey,
    cfg.backendId,
    cfg.selectedModelId,
    cfg.selectedCatalogId,
    cfg.selectedClassIdx,
  ]);

  const buildPredictTestPayload = useCallback(
    (options: { frameIndex?: number }): PredictTestRequest | null => {
      if (runPlanMode === "saved_pipeline" && savedRootStage) {
        const effectiveOutputMode = cfg.panelShape.forcedOutputMode ?? cfg.outputMode;
        return {
          ...(savedRootStage.model_id ? { model_id: savedRootStage.model_id } : {}),
          ...(savedRootStage.task ? { task: savedRootStage.task } : {}),
          ...(savedRootStage.model_variants
            ? { model_variants: savedRootStage.model_variants }
            : {}),
          ...(savedRootStage.params ? { params: savedRootStage.params } : {}),
          ...(savedRootStage.class_filter ? { class_filter: savedRootStage.class_filter } : {}),
          ...(savedRootNeedsPrompt && cfg.prompt.trim()
            ? {
                prompt: cfg.prompt.trim(),
                prompt_type: "text",
                output_mode: savedRootStage.task === "detect" ? "box" : effectiveOutputMode,
              }
            : {}),
          ...(options.frameIndex !== undefined ? { frame_index: options.frameIndex } : {}),
        };
      }

      const baseArgs = cfg.buildArgs(predictMode);
      if (!baseArgs) return null;
      return {
        ...(baseArgs.model_id ? { model_id: baseArgs.model_id } : {}),
        ...(baseArgs.task ? { task: baseArgs.task } : {}),
        ...(baseArgs.model_variants ? { model_variants: baseArgs.model_variants } : {}),
        ...(baseArgs.params ? { params: baseArgs.params } : {}),
        ...(baseArgs.prompt ? { prompt: baseArgs.prompt, prompt_type: "text" } : {}),
        ...(baseArgs.output_mode ? { output_mode: baseArgs.output_mode } : {}),
        ...(baseArgs.class_filter ? { class_filter: baseArgs.class_filter } : {}),
        ...(options.frameIndex !== undefined ? { frame_index: options.frameIndex } : {}),
      };
    },
    [runPlanMode, savedRootStage, cfg, savedRootNeedsPrompt, predictMode],
  );

  const buildBaseDispatchPayload = (): Omit<
    TriggerPreannotationPayload,
    "batch_id" | "task_ids"
  > | null => {
    if (runPlanMode === "saved_pipeline" && activeSavedStages && activeSavedStages.length > 0) {
      const stages = normalizeSavedStagesForDispatch(
        activeSavedStages,
        sourceMeta,
        videoOverrideSource,
      );
      if (!stages || stages.length === 0) return null;
      const root = stages[0];
      const effectiveOutputMode = cfg.panelShape.forcedOutputMode ?? cfg.outputMode;
      return {
        ml_backend_id: root.ml_backend_id,
        ...(root.model_id ? { model_id: root.model_id } : {}),
        ...(root.task ? { task: root.task } : {}),
        ...(root.model_variants ? { model_variants: root.model_variants } : {}),
        ...(root.params ? { params: root.params } : {}),
        ...(root.class_filter ? { class_filter: root.class_filter } : {}),
        ...(savedRootNeedsPrompt
          ? {
              prompt: cfg.prompt.trim(),
              output_mode: root.task === "detect" ? ("box" as const) : effectiveOutputMode,
            }
          : {}),
        predict_mode: predictMode,
        pipeline_stages: stages,
        on_key_conflict: keyConflictLastWins ? "last_wins" : "reject",
      };
    }

    const baseArgs = cfg.buildArgs(predictMode);
    if (!baseArgs) return null;

    if (isVideo) {
      const singleVideoStage = serializePipelineStagesTopologically({
        stagesGraph: [
          { sid: "root", parentSid: null },
          { sid: SOURCE_SID, parentSid: "root" },
        ],
        sourceStage: argsToSourceStage(baseArgs, {
          kind: "dataset",
          data_type: "video",
          execution_unit: executionUnit,
        }),
        downstreamBySid: {},
      });
      return {
        ...baseArgs,
        ...(singleVideoStage ? { pipeline_stages: singleVideoStage.stages } : {}),
      };
    }

    return baseArgs;
  };

  const onRun = async () => {
    const basePayload = buildBaseDispatchPayload();
    if (!basePayload || !scopeSelected) return;

    const batchLabels: Record<string, string> = {};
    for (const b of batches) batchLabels[b.id] = `${b.name} (${b.display_id})`;
    const planSlices = buildScopedDispatchPlan(scope, basePayload, batchLabels);
    if (planSlices.length === 0) return;

    setSubmitting(true);
    setLastRunWarnings([]);
    try {
      let okCount = 0;
      let failCount = 0;
      const errors: string[] = [];
      const firedJobIds: string[] = [];
      const warningsSet = new Set<string>();

      const fireSlice = async (slice: (typeof planSlices)[number]) => {
        try {
          const resp = await trigger.mutateAsync({
            payload: slice.payload,
            idempotencyKey: slice.idempotencyKey,
          });
          if (resp?.job_id) firedJobIds.push(resp.job_id);
          for (const w of resp?.warnings ?? []) warningsSet.add(w);
          okCount += 1;
        } catch (err) {
          failCount += 1;
          errors.push(`${slice.label}: ${(err as Error).message}`);
        }
      };

      if (concurrency === "serial" || planSlices.length === 1) {
        for (const slice of planSlices) {
          await fireSlice(slice);
        }
      } else {
        await Promise.all(planSlices.map(fireSlice));
      }

      const collectedWarnings = Array.from(warningsSet);
      if (collectedWarnings.length > 0) setLastRunWarnings(collectedWarnings);

      pushToast({
        msg: okCount > 0 ? "预标作业已提交入队" : "预标提交失败",
        sub:
          failCount > 0
            ? `${okCount} 个子请求已受理 · ${failCount} 个失败（${errors[0] ?? ""}）`
            : `共受理 ${okCount} 个队列请求`,
        kind: failCount > 0 ? "warning" : "success",
      });

      if (okCount > 0) {
        setScope(EMPTY_PREANNOTATE_SCOPE);
        if (firedJobIds.length > 0) {
          setLastJobId(firedJobIds[firedJobIds.length - 1]);
        }
        void queryClient.invalidateQueries({ queryKey: ["project-preannotate-jobs"] });
        void queryClient.invalidateQueries({ queryKey: ["async-jobs"] });
        void queryClient.invalidateQueries({ queryKey: ["admin", "preannotate-queue"] });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const headerName = summary?.project_name ?? project?.name ?? `项目 ${projectId.slice(0, 8)}`;
  const displayId = summary?.project_display_id ?? project?.display_id ?? null;
  const modalityLabel = isLidar
    ? "3D 点云 / 多模态"
    : isVideo
      ? "视频序列"
      : sceneMode
        ? "2D 连续帧场景"
        : "静态图像";
  const returnTo = currentWorkbenchReturnTo(location);

  const activeRunningJobId =
    activeJobQ.data &&
    (activeJobQ.data.status === "pending" || activeJobQ.data.status === "running")
      ? activeJobQ.data.id
      : null;

  const progressPct =
    liveProgress && liveProgress.total > 0
      ? Math.min(100, Math.round((liveProgress.current / liveProgress.total) * 100))
      : (activeJobQ.data?.progress_pct ?? 0);

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <div className="flex min-w-0 flex-col gap-1">
          {showBackToOverview && (
            <div>
              <Link
                to="/ai-pre"
                className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <Icon name="arrowLeft" size={12} className="rtl:rotate-180" />
                返回全局预标注项目列表
              </Link>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {standalone ? (
              <h1 className="text-heading font-semibold text-foreground">{headerName}</h1>
            ) : (
              <h2 className="text-heading font-semibold text-foreground">{headerName}</h2>
            )}
            {displayId && (
              <bdi className="font-mono text-sm text-muted-foreground">({displayId})</bdi>
            )}
            <Badge variant="outline">{SECTION_LABELS[activeTab]}</Badge>
            <Badge variant="outline">{modalityLabel}</Badge>
            {!isLidar &&
              (selectedBackend ? (
                <Badge variant="ai">{selectedBackend.name}</Badge>
              ) : (
                <Badge variant="warning">未绑定模型服务</Badge>
              ))}
            {summary?.ml_backend_max_concurrency != null && !isLidar && (
              <span className="text-xs text-muted-foreground tabular-nums">
                最大并发 {summary.ml_backend_max_concurrency}
              </span>
            )}
          </div>
        </div>

        {activeTab !== "pipeline" && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => navigate(buildWorkbenchUrl(projectId, { returnTo }))}
            >
              <Icon name="sparkles" size={14} />
              去工作台试跑
            </Button>
            <Button type="button" size="sm" variant="default" onClick={() => setImportOpen(true)}>
              <Icon name="upload" size={14} />
              导入外部预测
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setPurgeOpen(true)}>
              <Icon name="trash" size={14} />
              清理预测
            </Button>
          </div>
        )}
      </header>

      {(liveProgress != null || activeRunningJobId != null || lastRunWarnings.length > 0) && (
        <section
          aria-label="实时预标运行进度"
          className="flex flex-col gap-2 border-b border-border pb-4"
        >
          {(liveProgress != null || activeRunningJobId != null) && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs">
                <Badge
                  variant={
                    liveProgress?.status === "error" || activeJobQ.data?.status === "failed"
                      ? "danger"
                      : liveProgress?.status === "completed" ||
                          activeJobQ.data?.status === "completed"
                        ? "success"
                        : "ai"
                  }
                  dot={
                    liveProgress?.status === "running" ||
                    activeJobQ.data?.status === "running" ||
                    activeJobQ.data?.status === "pending"
                  }
                >
                  {liveProgress?.status === "error" || activeJobQ.data?.status === "failed"
                    ? "执行异常"
                    : liveProgress?.status === "completed" ||
                        activeJobQ.data?.status === "completed"
                      ? "最近一次运行完成"
                      : "正在批量推理"}
                </Badge>
                {liveProgress && liveProgress.total > 0 && (
                  <span className="font-medium text-foreground tabular-nums">
                    已完成 {liveProgress.current} / {liveProgress.total} 题（{progressPct}%）
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {activeRunningJobId && (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={cancelActiveJobMut.isPending}
                    onClick={() => cancelActiveJobMut.mutate(activeRunningJobId)}
                  >
                    取消当前作业
                  </Button>
                )}
                <Button type="button" size="xs" variant="ghost" onClick={() => setTab("jobs")}>
                  查看队列详情
                </Button>
              </div>
            </div>
          )}

          {(liveProgress != null || activeRunningJobId != null) && (
            <ProgressBar value={progressPct} />
          )}

          {stageStats && stageStats.length > 0 && (
            <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground tabular-nums">
              {stageStats.map((st) => (
                <span key={st.stage}>
                  阶段 #{st.stage + 1}：
                  {st.stage === 0
                    ? `检出 ${st.detected ?? 0}`
                    : `命中 ${st.ok ?? 0}/${st.targeted ?? 0}${st.failed ? `（失败 ${st.failed}）` : ""}`}
                </span>
              ))}
            </div>
          )}

          {liveProgress?.error && (
            <div className="text-xs text-status-danger">
              <CopyableError message={liveProgress.error} />
            </div>
          )}

          {lastRunWarnings.length > 0 && (
            <div
              role="status"
              className="flex flex-col gap-1 rounded-md bg-status-caution-soft p-(--sc-pad-box) text-xs text-status-caution"
            >
              <div className="flex items-center justify-between">
                <span className="font-medium">预标入队提示（{lastRunWarnings.length}）</span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setLastRunWarnings([])}
                >
                  收起
                </Button>
              </div>
              <ul className="list-disc ps-4">
                {lastRunWarnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {activeTab === "run" && (
        <div className="flex flex-col gap-6">
          {isLidar ? (
            <section
              aria-label="点云项目外部预测接入引导"
              className="flex flex-col gap-3 border-s-2 border-border ps-4"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">3D 点云与多相机融合</Badge>
                <h2 className="text-sm font-semibold text-foreground">
                  通过外部预测文件接入 3D 框与多模态预标注
                </h2>
              </div>
              <p className="max-w-2xl text-sm text-muted-foreground">
                当前平台在线模型服务尚不包含 3D 点云推理任务，但完整支持离线算法产出的 YOAO 原生 3D
                框（<bdi className="font-mono">box_3d</bdi>）及关联多相机 2D 预测 JSON
                导入、已就绪批次审阅分派与按来源清理。
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => setImportOpen(true)}
                >
                  <Icon name="upload" size={14} />
                  导入 3D / 多模态预测 JSON
                </Button>
                <Button type="button" size="sm" variant="default" onClick={() => setTab("jobs")}>
                  查看导入作业与就绪批次
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setPurgeOpen(true)}>
                  按来源清理预测
                </Button>
              </div>
            </section>
          ) : (
            <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1.55fr)_minmax(340px,420px)]">
              <div className="flex min-w-0 flex-col gap-6">
                {isVideo && (
                  <section
                    aria-label="视频预标执行模式"
                    className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4"
                  >
                    <div className="flex flex-col gap-0.5">
                      <span className="text-sm font-semibold text-foreground">视频执行模式</span>
                      <span className="text-xs text-muted-foreground">
                        {executionUnit === "video"
                          ? "整段序列多目标追踪：调用追踪模型产出跨帧连续轨迹。"
                          : "逐帧独立图像检测：按项目视频抽帧策略逐帧调用 2D 检测模型产出单帧矩形框。"}
                        <Link
                          to={`/projects/${projectId}/settings/video-sampling`}
                          className="ms-1.5 text-foreground underline underline-offset-2"
                        >
                          抽帧设置
                        </Link>
                      </span>
                    </div>
                    <SegmentedControl
                      aria-label="视频执行模式切换"
                      value={executionUnit}
                      onValueChange={(v) => {
                        const next = (v as "video" | "frame") || "video";
                        setExecutionUnit(next);
                        if (
                          runPlanMode === "saved_pipeline" &&
                          savedRootStage &&
                          (savedRootStage.task === "tracker") !== (next === "video")
                        ) {
                          setRunPlanMode("single_model");
                        }
                      }}
                    >
                      <SegmentedControlItem value="video">整段序列追踪</SegmentedControlItem>
                      <SegmentedControlItem value="frame">逐帧图像检测</SegmentedControlItem>
                    </SegmentedControl>
                  </section>
                )}

                <PreannotateScopePicker
                  projectId={projectId}
                  batches={batches}
                  batchesLoading={batchesQ.isLoading}
                  sceneMode={sceneMode}
                  scope={scope}
                  onScopeChange={setScope}
                  onPendingCountsResolved={setPendingCountsByBatchId}
                />

                <section
                  aria-label="推理方案与模型配置"
                  className="flex flex-col gap-4 border-t border-border pt-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-semibold text-foreground">2. 选择推理方案</h2>
                      {hasSavedPipeline && (
                        <Badge variant="ai">
                          {selectedRunPipeline &&
                          defaultProjectPipeline &&
                          selectedRunPipeline.id !== defaultProjectPipeline.id
                            ? `已选编排：${activeSavedPipelineName}`
                            : `默认编排：${activeSavedPipelineName}`}
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {hasSavedPipeline && (
                        <SegmentedControl
                          aria-label="推理方案模式"
                          value={runPlanMode}
                          onValueChange={(v) =>
                            setRunPlanMode((v as RunPlanMode) || "single_model")
                          }
                        >
                          <SegmentedControlItem value="saved_pipeline">
                            套用项目编排 ({activeSavedStageCount} 阶段)
                          </SegmentedControlItem>
                          <SegmentedControlItem value="single_model">
                            单模型直跑
                          </SegmentedControlItem>
                        </SegmentedControl>
                      )}

                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setTab("pipeline")}
                      >
                        <Icon name="slidersHorizontal" size={14} />
                        {hasSavedPipeline ? "管理流水线编排" : "新建或管理编排"}
                      </Button>
                    </div>
                  </div>

                  {runPlanMode === "saved_pipeline" &&
                  activeSavedStages &&
                  activeSavedStages.length > 0 ? (
                    <div className="flex flex-col gap-3 border-s-2 border-border ps-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          {availablePipelines.length > 1 ? (
                            <div className="flex items-center gap-2">
                              <label
                                htmlFor={runPipelineSelectId}
                                className="text-xs font-medium text-muted-foreground"
                              >
                                选用编排
                              </label>
                              <NativeSelect
                                id={runPipelineSelectId}
                                size="sm"
                                wrapperClassName="min-w-48"
                                value={selectedRunPipeline?.id ?? ""}
                                onChange={(e) => setSelectedRunPipelineId(e.target.value)}
                              >
                                {availablePipelines.map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {p.name}
                                    {p.id === defaultProjectPipeline?.id ? "（项目默认）" : ""}
                                  </option>
                                ))}
                              </NativeSelect>
                            </div>
                          ) : (
                            <span className="font-medium text-foreground">
                              {activeSavedPipelineName}（共 {activeSavedStages.length} 个阶段）
                            </span>
                          )}

                          {savedPipelineMissingBackendCount > 0 ? (
                            <Badge variant="danger">
                              缺少 {savedPipelineMissingBackendCount} 个模型服务授权
                            </Badge>
                          ) : (
                            <Badge variant="success">阶段服务就绪</Badge>
                          )}
                        </div>

                        {selectedRunPipeline && canEditPipeline(selectedRunPipeline, me) && (
                          <Button
                            type="button"
                            size="xs"
                            variant="default"
                            onClick={() =>
                              navigate(
                                `/projects/${encodeURIComponent(projectId)}/preannotate/pipeline/${encodeURIComponent(selectedRunPipeline.id)}/edit`,
                              )
                            }
                          >
                            编辑此编排
                          </Button>
                        )}
                      </div>

                      <PipelineTopologySummary
                        stages={activeSavedStages}
                        variant="compact"
                        backendNameById={backendNameById}
                        enabledBackendIds={enabledBackendIds}
                      />

                      {savedRootNeedsPrompt && (
                        <div className="grid grid-cols-1 items-end gap-3 pt-1 lg:grid-cols-2">
                          <div className="flex flex-col gap-1">
                            <label
                              htmlFor={savedPromptInputId}
                              className="text-xs font-medium text-foreground"
                            >
                              源阶段提示词
                            </label>
                            <input
                              id={savedPromptInputId}
                              type="text"
                              value={cfg.prompt}
                              onChange={(e) => cfg.setPrompt(e.target.value)}
                              placeholder="例如 car, person, plate"
                              className="h-(--sc-ctrl-h-sm) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
                            />
                          </div>
                          {savedRootStage?.task !== "detect" &&
                            cfg.textOutputOptions.length > 1 && (
                              <div className="flex flex-col gap-1">
                                <span className="text-xs font-medium text-foreground">
                                  源阶段输出形态
                                </span>
                                <SegmentedControl
                                  aria-label="编排源阶段输出形态"
                                  value={cfg.outputMode}
                                  onValueChange={(next) =>
                                    cfg.setOutputMode((next as TextOutputMode) || "mask")
                                  }
                                >
                                  {cfg.textOutputOptions.map((mode) => (
                                    <SegmentedControlItem key={mode} value={mode}>
                                      {OUTPUT_MODE_LABELS[mode]}
                                    </SegmentedControlItem>
                                  ))}
                                </SegmentedControl>
                              </div>
                            )}
                        </div>
                      )}

                      {savedPipelineMissingBackendCount > 0 && (
                        <p role="alert" className="text-xs text-status-danger">
                          该编排引用了当前项目未启用的模型服务，请前往项目设置启用对应服务，或在「流水线编排」中替换为可用服务。
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-4">
                      {trialBackendMissing && (
                        <p
                          role="alert"
                          className="rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
                        >
                          指定试用的推理后端当前未在项目中启用或已被移除，不会自动回退到其他默认服务；请重新选择可用后端后再执行试跑。
                        </p>
                      )}
                      <PreannotateConfigForm
                        cfg={cfg}
                        backends={backends}
                        selectedBackendId={selectedBackendId}
                        onSelectBackend={handleSelectBackend}
                        projectMlBackendId={project?.ml_backend_id}
                        layout="workspace"
                        classMatchByIndex={classMappingSummary?.byModelIndex}
                      />
                    </div>
                  )}
                </section>

                <section
                  aria-label="运行策略与写入模式"
                  className="flex flex-col gap-4 border-t border-border pt-5"
                >
                  <h2 className="text-sm font-semibold text-foreground">3. 写入策略</h2>

                  <div className="flex flex-wrap items-end gap-6">
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-muted-foreground">
                        已有预测处理
                      </span>
                      <SegmentedControl
                        aria-label="已有预测处理模式"
                        value={predictMode}
                        onValueChange={(next) =>
                          setPredictMode((next as PredictMode) || "skip_predicted")
                        }
                      >
                        {PREDICT_MODES.map((m) => (
                          <SegmentedControlItem key={m} value={m}>
                            {PREDICT_MODE_LABELS[m]}
                          </SegmentedControlItem>
                        ))}
                      </SegmentedControl>
                    </div>

                    {scopeSummary.requestSliceCount > 1 && (
                      <div className="flex flex-col gap-1.5">
                        <span className="text-xs font-medium text-muted-foreground">
                          多请求入队方式
                        </span>
                        <SegmentedControl
                          aria-label="多请求入队并发方式"
                          value={concurrency}
                          onValueChange={(next) =>
                            setConcurrency((next as ConcurrencyMode) || "serial")
                          }
                        >
                          <SegmentedControlItem value="serial">串行入队</SegmentedControlItem>
                          <SegmentedControlItem value="parallel">并行入队</SegmentedControlItem>
                        </SegmentedControl>
                      </div>
                    )}

                    {showActiveConflictToggle && (
                      <label className="inline-flex h-(--sc-ctrl-h-sm) cursor-pointer items-center gap-2 text-xs text-status-caution">
                        <SelectionCheckbox
                          checked={keyConflictLastWins}
                          onChange={() => setKeyConflictLastWins((v) => !v)}
                          aria-label="多阶段同名属性键允许末位覆盖"
                        />
                        <span>
                          同名属性键（{Array.from(savedConflictInfo.displayFinals).join("、")}
                          ）按末位阶段覆盖
                        </span>
                      </label>
                    )}
                  </div>
                </section>
              </div>

              <PreannotateLivePreviewCard
                projectId={projectId}
                backendId={previewBackendId}
                scope={scope}
                scopeSelected={scopeSelected}
                scopeSummary={scopeSummary}
                isVideo={isVideo}
                executionUnit={executionUnit}
                isMultiStageSavedPipeline={
                  runPlanMode === "saved_pipeline" &&
                  Boolean(activeSavedStages && activeSavedStages.length > 1)
                }
                predictModeLabel={PREDICT_MODE_LABELS[predictMode]}
                maxConcurrency={summary?.ml_backend_max_concurrency ?? null}
                projectClassesConfig={project?.classes_config}
                classMappingSummary={classMappingSummary}
                liveConfidenceThreshold={liveConfidenceThreshold}
                nonConfidenceConfigSignature={nonConfidenceConfigSignature}
                buildPredictTestPayload={buildPredictTestPayload}
                canRun={canRun}
                submitting={submitting}
                onRun={() => void onRun()}
              />
            </div>
          )}
        </div>
      )}

      {activeTab === "pipeline" && (
        <ProjectPipelineListSection
          projectInfo={{
            projectId,
            projectName: headerName,
            dataType,
            isVideo,
            sceneMode,
            mlBackendId: project?.ml_backend_id ?? null,
            projectClasses: Object.keys(project?.classes_config ?? {}),
            projectAttributeKeys: (project?.attribute_schema?.fields ?? []).map((f) => f.key),
            legacyPipelineStages: project?.preannotate_pipeline ?? null,
            videoSampling: project?.video_sampling ?? null,
            backends,
            enabledBackendIds,
            backendNameById,
            defaultPipelineId: defaultProjectPipeline?.id ?? null,
          }}
          isLidar={isLidar}
          pipelines={availablePipelines}
          pipelinesLoading={projectPipelinesQ.isLoading}
          pipelinesError={projectPipelinesQ.isError}
          onRetryPipelines={() => void projectPipelinesQ.refetch()}
          defaultProjectPipeline={defaultProjectPipeline}
          initialModalMode={initialPipelineModalMode}
          initialModalPipelineId={initialPipelineModalId}
          initialFromId={initialPipelineFromId}
          initialFromProjectDefault={initialPipelineFromDefault}
          onExitModalRoute={onExitPipelineModalRoute}
          onOpenRunTab={openPipelineForRun}
          onOpenImportWizard={() => setImportOpen(true)}
        />
      )}

      {activeTab === "jobs" && (
        <ProjectJobsHistoryTab
          projectId={projectId}
          dataType={dataType}
          onOpenFailuresTab={(batchId) => setTab("failures", { batchId: batchId ?? null })}
          onOpenRunTab={() => setTab("run")}
        />
      )}

      {activeTab === "failures" && (
        <ProjectFailuresImportTab
          projectId={projectId}
          dataType={dataType}
          focusBatchId={focusBatchId}
          onClearFocusBatch={() => setTab("failures", { batchId: null })}
          onOpenImportWizard={() => setImportOpen(true)}
        />
      )}

      <PredictionImportWizard
        open={importOpen}
        onClose={() => setImportOpen(false)}
        projectId={projectId}
        onComplete={() => {
          void queryClient.invalidateQueries({ queryKey: ["project-preannotate-jobs"] });
          void queryClient.invalidateQueries({ queryKey: ["project-import-jobs"] });
          void queryClient.invalidateQueries({ queryKey: ["admin", "preannotate-queue"] });
          void queryClient.invalidateQueries({ queryKey: ["preannotate-scope-tasks"] });
        }}
      />

      <PredictionPurgeModal
        open={purgeOpen}
        projectId={projectId}
        onClose={() => setPurgeOpen(false)}
        onComplete={() => {
          void queryClient.invalidateQueries({ queryKey: ["admin", "preannotate-queue"] });
          void queryClient.invalidateQueries({ queryKey: ["preannotate-scope-tasks"] });
        }}
      />
    </div>
  );
}
