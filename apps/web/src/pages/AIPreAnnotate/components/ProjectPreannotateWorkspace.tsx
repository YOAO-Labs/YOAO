import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Tabs, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";

import { asyncJobsApi } from "@/api/asyncJobs";
import type { ProjectPipeline, ProjectPipelineScope } from "@/api/projectPipelines";
import { PredictionImportWizard } from "@/components/predictions/PredictionImportWizard";
import { PredictionPurgeModal } from "@/components/predictions/PredictionPurgeModal";
import { TabsList } from "@/components/shadcn/ui/tabs";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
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
import {
  useApplyProjectPipeline,
  useCreateProjectPipeline,
  useDeleteProjectPipeline,
  useProjectPipelines,
  useUpdateProjectPipeline,
} from "@/hooks/useProjectPipelines";
import { useProject, useUpdateProject } from "@/hooks/useProjects";
import { batchPreannotationEligible } from "@/utils/batchPreannotation";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { usePipelineComposer } from "../hooks/usePipelineComposer";
import {
  SOURCE_SID,
  classFilterText,
  computeTopologicalOrder,
  detailOf,
  detectStagesKeyConflicts,
  hydrateGraphFromStages,
  producesGeometry,
  roiText,
  roleOf,
  serializePipelineStagesTopologically,
  sourceNodeShape,
  stageWarning,
  variantText,
} from "../utils/pipelineGraph";
import { PipelineRibbonComposer, type RibbonStageNode } from "./PipelineRibbonComposer";
import { PreannotateConfigForm } from "./PreannotateConfigForm";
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

type RunPlanMode = "saved_pipeline" | "composer_draft" | "single_model";
type ConcurrencyMode = "serial" | "parallel";

const VALID_TABS = new Set<PreannotateWorkspaceTab>(["run", "pipeline", "jobs", "failures"]);

const PREDICT_MODES: readonly PredictMode[] = ["skip_predicted", "overwrite", "append"];
const PREDICT_MODE_LABELS: Record<PredictMode, string> = {
  skip_predicted: "跳过已有预测",
  overwrite: "覆盖已有预测",
  append: "追加新预测",
};

const PIPELINE_SCOPE_LABELS: Record<ProjectPipelineScope, string> = {
  private: "项目私有",
  organization: "组织共享",
  public: "全局公共",
};

function parseWorkspaceTab(params: URLSearchParams): PreannotateWorkspaceTab {
  const raw = params.get("tab");
  if (raw && VALID_TABS.has(raw as PreannotateWorkspaceTab)) {
    return raw as PreannotateWorkspaceTab;
  }
  if (params.get("failed") === "1") return "failures";
  return "run";
}

function describePipelineError(error: unknown): string {
  const detailRaw = (error as { detailRaw?: unknown })?.detailRaw;
  if (
    detailRaw &&
    typeof detailRaw === "object" &&
    "unenabled_backends" in detailRaw &&
    Array.isArray((detailRaw as { unenabled_backends?: unknown }).unenabled_backends)
  ) {
    const ids = (detailRaw as { unenabled_backends: string[] }).unenabled_backends;
    return `包含未在当前项目启用的模型服务: ${ids.join("、")}`;
  }
  return (error as Error)?.message ?? "操作失败";
}

const OUTPUT_MODE_LABELS: Record<TextOutputMode, string> = {
  box: "□ 框",
  mask: "○ 掩膜",
  both: "⊕ 全部",
};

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

function resolveStageRunState(
  stageIndex: number,
  stagesRunning: boolean,
  stageStatByIndex: ReadonlyMap<number, PipelineStageStat>,
): "pending" | "running" | "done" {
  if (stagesRunning) return "running";
  if (stageStatByIndex.has(stageIndex)) return "done";
  return "pending";
}

export interface ProjectPreannotateWorkspaceProps {
  projectId: string;
  initialCatalogModelId?: string | null;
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
  initialCatalogModelId,
  showBackToOverview = false,
  standalone = false,
  summary,
}: ProjectPreannotateWorkspaceProps) {
  const pushToast = useToastStore((s) => s.push);
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const pipelineSelectId = useId();
  const pipelineSelectHintId = useId();
  const pipelineNameInputId = useId();
  const pipelineScopeSelectId = useId();
  const savedPromptInputId = useId();

  const activeTab = parseWorkspaceTab(searchParams);
  const focusBatchId = searchParams.get("batch_id");

  const setTab = useCallback(
    (next: PreannotateWorkspaceTab, extra?: { batchId?: string | null }) => {
      setSearchParams(
        (cur) => {
          const params = new URLSearchParams(cur);
          params.set("tab", next);
          params.delete("failed");
          if (extra && "batchId" in extra) {
            if (extra.batchId) params.set("batch_id", extra.batchId);
            else params.delete("batch_id");
          } else if (next !== "failures") {
            params.delete("batch_id");
          }
          return params;
        },
        { replace: false },
      );
    },
    [setSearchParams],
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

  const updateProject = useUpdateProject(projectId);
  const createProjectPipeline = useCreateProjectPipeline();
  const updateProjectPipeline = useUpdateProjectPipeline();
  const applyProjectPipeline = useApplyProjectPipeline(projectId);
  const deleteProjectPipeline = useDeleteProjectPipeline();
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
  const savedPipeline = defaultProjectPipeline?.stages ?? project?.preannotate_pipeline ?? null;
  const savedStageCount = savedPipeline?.length ?? 0;
  const savedPipelineName =
    defaultProjectPipeline?.name ?? (savedStageCount > 0 ? "项目默认编排" : null);

  const availablePipelines = useMemo(
    () =>
      projectPipelines.filter((p) => {
        if ((p.stages?.length ?? 0) === 0) return false;
        if (p.scope === "private" && p.project_id && p.project_id !== projectId) return false;
        const root = p.stages.find((s) => s.parent_stage == null) ?? p.stages[0];
        const isVideoStage = root?.source?.data_type === "video" || root?.task === "tracker";
        if (isVideo) {
          return p.stages.length === 1;
        }
        return !isVideoStage;
      }),
    [projectPipelines, projectId, isVideo],
  );

  const [selectedLibraryId, setSelectedLibraryId] = useState("");
  const [editingPipelineId, setEditingPipelineId] = useState<string | null>(null);
  const [pipelineName, setPipelineName] = useState("");
  const [pipelineScope, setPipelineScope] = useState<ProjectPipelineScope>("private");
  const [hydrationEpoch, setHydrationEpoch] = useState(0);
  const [loadedSeedsBySid, setLoadedSeedsBySid] = useState<Record<string, PipelineStagePayload>>(
    {},
  );
  const [pendingSourceSeed, setPendingSourceSeed] = useState<PipelineStagePayload | null>(null);
  const [pendingCountsByBatchId, setPendingCountsByBatchId] = useState<Record<string, number>>({});

  useEffect(() => {
    if (availablePipelines.length === 0) {
      if (selectedLibraryId) setSelectedLibraryId("");
      return;
    }
    if (!selectedLibraryId || !availablePipelines.some((p) => p.id === selectedLibraryId)) {
      setSelectedLibraryId((defaultProjectPipeline ?? availablePipelines[0]).id);
    }
  }, [availablePipelines, selectedLibraryId, defaultProjectPipeline]);

  const backendsQ = useMLBackends(projectId);
  const backends = useMemo(
    () => (backendsQ.data ?? []) as unknown as Array<{ id: string; name: string }>,
    [backendsQ.data],
  );
  const [selectedBackendId, setSelectedBackendId] = useState<string | null>(null);
  const firstBackendId = backends[0]?.id ?? null;
  useEffect(() => {
    setSelectedBackendId((prev) => {
      if (prev && backends.some((b) => b.id === prev)) return prev;
      return project?.ml_backend_id ?? firstBackendId;
    });
  }, [projectId, project?.ml_backend_id, firstBackendId, backends]);
  const selectedBackend = backends.find((b) => b.id === selectedBackendId) ?? null;

  const savedPipelineMissingBackendCount = useMemo(() => {
    if (!savedPipeline?.length || backends.length === 0) return 0;
    const known = new Set(backends.map((b) => b.id));
    const missing = new Set<string>();
    for (const s of savedPipeline) {
      if (s.ml_backend_id && !known.has(s.ml_backend_id)) missing.add(s.ml_backend_id);
    }
    return missing.size;
  }, [savedPipeline, backends]);

  const cfg = usePreannotateConfig({
    projectId,
    backendId: selectedBackendId,
    executionUnit: isVideo ? executionUnit : undefined,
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

  const hasCompatibleDownstream = cfg.catalogQ?.data
    ? cfg.catalogQ.data.items.some(
        (entry) =>
          entry.operations.pipeline?.allowed &&
          !entry.capabilities.is_interactive &&
          entry.capabilities.composition !== "composite" &&
          ((entry.capabilities.supported_inputs ?? []).includes("crop") ||
            (entry.capabilities.supported_inputs ?? []).includes("bbox_prompt")),
      )
    : backends.length >= 1;

  const {
    stagesGraph,
    selectedSid,
    setSelectedSid,
    onStageChange,
    onStageCaps,
    payloadBySid,
    allDownstreamReady,
    addStage,
    removeStage,
    onReparent,
    canReparentConn,
    canAddChildAt,
    conflictInfo,
    hasKeyConflict,
    hydrate: hydrateComposer,
    reset: resetComposer,
    stageCapsRef,
  } = usePipelineComposer({
    availableBackendCount: Math.max(2, backends.length),
    hasCompatibleDownstream: !isVideo && hasCompatibleDownstream,
    onWarn: (msg, sub) => pushToast({ msg, sub, kind: "warning" }),
    onCascadeDelete: (n) => pushToast({ msg: "已移除阶段", sub: `同步移除了 ${n} 个下游子阶段` }),
  });

  const loadStagesIntoComposer = useCallback(
    (
      stages: readonly PipelineStagePayload[],
      meta?: { id?: string | null; name?: string; scope?: ProjectPipelineScope },
    ) => {
      const sanitizedStages = isVideo ? stages.slice(0, 1) : stages;
      const hydrated = hydrateComposer(sanitizedStages);
      setHydrationEpoch((n) => n + 1);
      setLoadedSeedsBySid(hydrated.downstreamSeeds);
      setEditingPipelineId(meta?.id ?? null);
      if (meta?.name != null) setPipelineName(meta.name);
      if (meta?.scope) setPipelineScope(meta.scope);
      if (hydrated.sourceSeed) {
        if (hydrated.sourceSeed.ml_backend_id) {
          setSelectedBackendId(hydrated.sourceSeed.ml_backend_id);
        }
        if (
          hydrated.sourceSeed.source?.execution_unit === "frame" ||
          hydrated.sourceSeed.source?.execution_unit === "video"
        ) {
          setExecutionUnit(hydrated.sourceSeed.source.execution_unit);
        }
        setPendingSourceSeed(hydrated.sourceSeed);
      }
    },
    [hydrateComposer, isVideo],
  );

  useEffect(() => {
    const activeTask = cfg.selectedCatalogEntry?.task ?? cfg.activeCapabilityModel?.task;
    if (!cfg.backendId || !activeTask) {
      onStageChange(SOURCE_SID, null);
      return;
    }
    onStageChange(SOURCE_SID, {
      stage: 0,
      ml_backend_id: cfg.backendId,
      model_id: cfg.selectedModelId ?? undefined,
      task: activeTask,
    });
  }, [
    cfg.backendId,
    cfg.selectedModelId,
    cfg.selectedCatalogEntry?.task,
    cfg.activeCapabilityModel?.task,
    onStageChange,
  ]);

  useEffect(() => {
    if (!pendingSourceSeed) return;
    if (
      pendingSourceSeed.ml_backend_id &&
      selectedBackendId === pendingSourceSeed.ml_backend_id &&
      !cfg.capabilitiesQ.isLoading
    ) {
      cfg.applyStageSeed(pendingSourceSeed);
      setPendingSourceSeed(null);
    }
  }, [pendingSourceSeed, selectedBackendId, cfg]);

  const autoHydratedProjectRef = useRef<string>("");
  useEffect(() => {
    if (isLidar) return;
    if (autoHydratedProjectRef.current === projectId) return;
    if (projectPipelinesQ.isLoading || projectQ.isLoading) return;
    autoHydratedProjectRef.current = projectId;
    if (savedPipeline && savedPipeline.length > 0 && !catalogParam) {
      loadStagesIntoComposer(savedPipeline, {
        id: defaultProjectPipeline?.id ?? null,
        name: savedPipelineName ?? "",
        scope: defaultProjectPipeline?.scope ?? "private",
      });
    }
  }, [
    isLidar,
    projectId,
    projectPipelinesQ.isLoading,
    projectQ.isLoading,
    savedPipeline,
    savedPipelineName,
    defaultProjectPipeline,
    catalogParam,
    loadStagesIntoComposer,
  ]);

  const [scope, setScope] = useState<PreannotateScopeState>(EMPTY_PREANNOTATE_SCOPE);
  const [runPlanMode, setRunPlanMode] = useState<RunPlanMode>("single_model");
  const [predictMode, setPredictMode] = useState<PredictMode>("skip_predicted");
  const [concurrency, setConcurrency] = useState<ConcurrencyMode>("serial");
  const [keyConflictLastWins, setKeyConflictLastWins] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [lastJobId, setLastJobId] = useState<string | null>(null);
  const [lastRunWarnings, setLastRunWarnings] = useState<string[]>([]);

  useEffect(() => {
    setScope(EMPTY_PREANNOTATE_SCOPE);
    setPendingCountsByBatchId({});
    resetComposer();
    setHydrationEpoch((n) => n + 1);
    setLoadedSeedsBySid({});
    setPendingSourceSeed(null);
    setEditingPipelineId(null);
    setPipelineName("");
    setLastJobId(null);
    setLastRunWarnings([]);
    setKeyConflictLastWins(false);
    autoHydratedProjectRef.current = "";
  }, [projectId, resetComposer]);

  const hasDownstreamCards = stagesGraph.some((e) => e.parentSid != null && e.sid !== SOURCE_SID);
  const hasSavedPipeline = savedStageCount > 0 && !(isVideo && savedStageCount > 1);

  useEffect(() => {
    if (catalogParam) {
      setRunPlanMode("single_model");
      return;
    }
    if (hasSavedPipeline) {
      setRunPlanMode((prev) =>
        prev === "composer_draft" && hasDownstreamCards ? prev : "saved_pipeline",
      );
    } else if (hasDownstreamCards) {
      setRunPlanMode("composer_draft");
    } else {
      setRunPlanMode("single_model");
    }
  }, [hasSavedPipeline, hasDownstreamCards, catalogParam]);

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
  const stagesRunning = activeJobQ.data?.status === "running" || liveProgress?.status === "running";
  const stageStats = liveStageStats ?? terminalStageStats;
  const stageStatByIndex = useMemo(() => {
    const m = new Map<number, PipelineStageStat>();
    for (const s of stageStats ?? []) m.set(s.stage, s);
    return m;
  }, [stageStats]);

  const batchesQ = useBatches(projectId, "active,draft");
  const batches = useMemo(
    () =>
      ((batchesQ.data ?? []) as unknown as EligibleBatchItem[]).filter(batchPreannotationEligible),
    [batchesQ.data],
  );

  const projectClasses = useMemo(
    () => Object.keys(project?.classes_config ?? {}),
    [project?.classes_config],
  );
  const projectAttributeKeys = useMemo(
    () => (project?.attribute_schema?.fields ?? []).map((f) => f.key),
    [project?.attribute_schema],
  );
  const sourceEffectiveClasses = useMemo<string[]>(() => {
    const all = cfg.geometricModel?.classes ?? [];
    if (all.length === 0) return [];
    const sel = cfg.selectedClassIdx;
    const picked = sel.size > 0 ? all.filter((c) => sel.has(c.index)) : all;
    return [
      ...new Set(picked.map((c) => cfg.selectedCatalogEntry?.output_classes?.[c.index] ?? c.name)),
    ];
  }, [cfg.geometricModel, cfg.selectedClassIdx, cfg.selectedCatalogEntry]);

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

  const { stageNumberBySid } = useMemo(() => computeTopologicalOrder(stagesGraph), [stagesGraph]);

  const ribbonNodes = useMemo<RibbonStageNode[]>(() => {
    const nameOf = (id?: string | null) =>
      id ? (backends.find((b) => b.id === id)?.name ?? undefined) : undefined;
    const srcShape = sourceNodeShape(sourceMeta, cfg.activeCapabilityModel ?? cfg.primaryModel);
    const sourceDetected = stageStatByIndex.get(0)?.detected;
    return stagesGraph.map<RibbonStageNode>((e) => {
      if (e.parentSid == null) {
        return {
          sid: e.sid,
          parentSid: null,
          stageNumber: null,
          role: { label: "数据源", variant: "accent", icon: "box" },
          detail: srcShape.sourceTypeLabel,
          runState: "done",
          producesGeometry: true,
          canAddChild: false,
          conflict: false,
          ready: true,
          sourceTypeLabel: srcShape.sourceTypeLabel,
          executionUnitLabel: srcShape.executionUnitLabel,
          warning: null,
        };
      }
      if (e.sid === SOURCE_SID) {
        const modelName =
          cfg.selectedCatalogEntry?.name ??
          cfg.activeCapabilityModel?.display_name ??
          cfg.activeCapabilityModel?.id ??
          srcShape.productLabel;
        return {
          sid: e.sid,
          parentSid: e.parentSid,
          stageNumber: 0,
          role: srcShape.role,
          detail: modelName,
          runState: resolveStageRunState(0, stagesRunning, stageStatByIndex),
          ok: sourceDetected ?? undefined,
          producesGeometry: true,
          canAddChild: !isVideo && canAddChildAt(e.sid),
          conflict: false,
          ready: cfg.configReady,
          backendName: nameOf(cfg.backendId) ?? selectedBackend?.name,
          modelId: cfg.activeCapabilityModel?.id,
          taskType: cfg.activeCapabilityModel?.task,
          warning: cfg.sourceBatchableWarning ?? cfg.classifyOnlyWarning ?? cfg.noTrackerWarning,
        };
      }
      const p = payloadBySid[e.sid] ?? null;
      const stageNum = stageNumberBySid[e.sid] ?? 1;
      const stat = stageStatByIndex.get(stageNum);
      return {
        sid: e.sid,
        parentSid: e.parentSid,
        stageNumber: stageNum,
        role: roleOf(p),
        detail: detailOf(p),
        runState: resolveStageRunState(stageNum, stagesRunning, stageStatByIndex),
        targeted: stat?.targeted,
        ok: stat?.ok,
        producesGeometry: producesGeometry(p),
        canAddChild: !isVideo && canAddChildAt(e.sid),
        conflict: (conflictInfo.perCard[e.sid]?.size ?? 0) > 0,
        ready: p != null,
        backendName: nameOf(p?.ml_backend_id),
        warning: stageWarning(p, stageCapsRef.current[e.sid]),
        classFilter: classFilterText(p),
        modelId: p?.model_id,
        taskType: p?.task,
        roiInfo: roiText(p),
        variantInfo: variantText(p),
        isIntermediate: p?.write?.target === "intermediate",
        dropsBoxOnFailure: p?.on_failure === "drop_box",
      };
    });
  }, [
    stagesGraph,
    payloadBySid,
    stageNumberBySid,
    stageCapsRef,
    canAddChildAt,
    stageStatByIndex,
    stagesRunning,
    selectedBackend?.name,
    conflictInfo,
    cfg,
    sourceMeta,
    backends,
    isVideo,
  ]);

  const buildComposerStages = useCallback(
    (baseArgs: PreannotateArgs): PipelineStagePayload[] | null => {
      const serialized = serializePipelineStagesTopologically({
        stagesGraph,
        sourceStage: argsToSourceStage(baseArgs, sourceMeta),
        downstreamBySid: payloadBySid,
      });
      return serialized?.stages ?? null;
    },
    [stagesGraph, sourceMeta, payloadBySid],
  );

  const onSaveComposerPipeline = async (mode: "create" | "update") => {
    const name = pipelineName.trim();
    if (!name) {
      pushToast({ msg: "请输入流水线编排名称", kind: "warning" });
      return;
    }
    const baseArgs = cfg.buildArgs(predictMode);
    if (!baseArgs) {
      pushToast({ msg: "源阶段尚未配置就绪", sub: "请先选择模型或填写提示词", kind: "warning" });
      return;
    }
    if (hasDownstreamCards && !allDownstreamReady) {
      pushToast({ msg: "下游阶段尚未配置就绪", sub: "请检查待配置阶段", kind: "warning" });
      return;
    }
    if (hasKeyConflict) {
      pushToast({
        msg: "存在同名属性键冲突",
        sub: `冲突键: ${Array.from(conflictInfo.displayFinals).join("、")}，请为对应阶段补充属性键前缀`,
        kind: "warning",
      });
      return;
    }
    const stages = buildComposerStages(baseArgs);
    if (!stages) {
      pushToast({ msg: "序列化编排失败", sub: "请检查各阶段配置", kind: "warning" });
      return;
    }

    try {
      if (mode === "update" && editingPipelineId) {
        const updated = await updateProjectPipeline.mutateAsync({
          id: editingPipelineId,
          payload: {
            name,
            scope: pipelineScope,
            stages,
          },
        });
        pushToast({
          msg: "已更新流水线编排",
          sub: `${updated.name} · ${updated.stages.length} 阶段`,
          kind: "success",
        });
        return;
      }

      const created = await createProjectPipeline.mutateAsync({
        name,
        scope: pipelineScope,
        project_id: pipelineScope === "private" ? projectId : null,
        organization_id: null,
        stages,
        is_default: pipelineScope === "private",
      });
      if (pipelineScope !== "private") {
        await applyProjectPipeline.mutateAsync({
          pipelineId: created.id,
          setDefault: true,
        });
      }
      setEditingPipelineId(created.id);
      setSelectedLibraryId(created.id);
      pushToast({
        msg: "已保存并设为项目默认编排",
        sub: `${created.name} · ${stages.length} 阶段`,
        kind: "success",
      });
    } catch (e) {
      pushToast({
        msg: mode === "update" ? "更新编排失败" : "保存编排失败",
        sub: describePipelineError(e),
        kind: "warning",
      });
    }
  };

  const selectedLibraryPipeline = useMemo<ProjectPipeline | null>(
    () => availablePipelines.find((p) => p.id === selectedLibraryId) ?? null,
    [availablePipelines, selectedLibraryId],
  );

  const onLoadSelectedPipeline = () => {
    if (!selectedLibraryPipeline) return;
    loadStagesIntoComposer(selectedLibraryPipeline.stages, {
      id: selectedLibraryPipeline.id,
      name: selectedLibraryPipeline.name,
      scope: selectedLibraryPipeline.scope,
    });
    pushToast({
      msg: "已加载编排至工作台",
      sub: `${selectedLibraryPipeline.name} · ${selectedLibraryPipeline.stages.length} 阶段`,
      kind: "success",
    });
  };

  const onApplySelectedAsDefault = () => {
    if (!selectedLibraryPipeline) return;
    applyProjectPipeline.mutate(
      { pipelineId: selectedLibraryPipeline.id, setDefault: true },
      {
        onSuccess: (applied) => {
          loadStagesIntoComposer(applied.stages, {
            id: applied.id,
            name: applied.name,
            scope: applied.scope,
          });
          pushToast({
            msg: "已设为当前项目默认编排",
            sub: `${applied.name} · ${applied.stages.length} 阶段`,
            kind: "success",
          });
        },
        onError: (e) =>
          pushToast({
            msg: "套用编排失败",
            sub: describePipelineError(e),
            kind: "warning",
          }),
      },
    );
  };

  const onClearDefaultPipeline = () => {
    if (defaultProjectPipeline) {
      deleteProjectPipeline.mutate(defaultProjectPipeline.id, {
        onSuccess: () => pushToast({ msg: "已清除项目默认编排", kind: "success" }),
        onError: (e) =>
          pushToast({ msg: "清除默认编排失败", sub: (e as Error).message, kind: "warning" }),
      });
      return;
    }
    updateProject.mutate(
      { preannotate_pipeline: null },
      {
        onSuccess: () => pushToast({ msg: "已清除旧版项目编排", kind: "success" }),
        onError: (e) =>
          pushToast({ msg: "清除编排失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  const trigger = useTriggerPreannotation(projectId);
  const scopeSelected = hasAnyScopeSelection(scope);
  const scopeSummary = useMemo(
    () => summarizeScopeSelection(scope, batches, pendingCountsByBatchId),
    [scope, batches, pendingCountsByBatchId],
  );

  const savedConflictInfo = useMemo(
    () => detectStagesKeyConflicts(savedPipeline ?? []),
    [savedPipeline],
  );
  const savedHasKeyConflict = savedConflictInfo.conflictFinals.size > 0;
  const savedRootStage = useMemo(
    () => savedPipeline?.find((s) => s.parent_stage == null) ?? savedPipeline?.[0] ?? null,
    [savedPipeline],
  );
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
    normalizeSavedStagesForDispatch(savedPipeline ?? [], sourceMeta, videoOverrideSource) != null;

  const composerPlanReady =
    cfg.configReady &&
    !cfg.sourceBatchableWarning &&
    (!hasDownstreamCards || allDownstreamReady) &&
    (!hasKeyConflict || keyConflictLastWins);

  const singleModelReady = cfg.configReady && !cfg.sourceBatchableWarning;

  const activePlanReady =
    runPlanMode === "saved_pipeline"
      ? savedPlanReady
      : runPlanMode === "composer_draft"
        ? composerPlanReady
        : singleModelReady;

  const activeConflictFinals =
    runPlanMode === "saved_pipeline" ? savedConflictInfo.displayFinals : conflictInfo.displayFinals;
  const showActiveConflictToggle =
    (runPlanMode === "saved_pipeline" && savedHasKeyConflict) ||
    (runPlanMode === "composer_draft" && hasKeyConflict);

  const canRun = !isLidar && scopeSelected && activePlanReady && !submitting;

  const buildBaseDispatchPayload = (): Omit<
    TriggerPreannotationPayload,
    "batch_id" | "task_ids"
  > | null => {
    if (runPlanMode === "saved_pipeline" && savedPipeline && savedPipeline.length > 0) {
      const stages = normalizeSavedStagesForDispatch(
        savedPipeline,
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

    if (runPlanMode === "composer_draft" && hasDownstreamCards) {
      const stages = buildComposerStages(baseArgs);
      if (!stages) return null;
      return {
        ...baseArgs,
        pipeline_stages: stages,
        on_key_conflict: keyConflictLastWins ? "last_wins" : "reject",
      };
    }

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
                <Icon name="arrowLeft" size={12} />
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
              <span className="font-mono text-sm text-muted-foreground">({displayId})</span>
            )}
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

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => navigate(buildWorkbenchUrl(projectId, { returnTo }))}
          >
            <Icon name="sparkles" size={12} />
            去工作台试跑
          </Button>
          <Button type="button" size="sm" variant="default" onClick={() => setImportOpen(true)}>
            <Icon name="upload" size={12} />
            导入外部预测
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setPurgeOpen(true)}>
            <Icon name="trash" size={12} />
            清理预测
          </Button>
        </div>
      </header>

      {(liveProgress != null || activeRunningJobId != null || lastRunWarnings.length > 0) && (
        <section
          aria-label="实时预标运行进度"
          className="flex flex-col gap-2 rounded-lg border border-border bg-muted/25 p-(--sc-pad-box)"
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
              <ul className="list-disc pl-4">
                {lastRunWarnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      <Tabs
        value={activeTab}
        activation="manual"
        onValueChange={(next) => {
          if (next && VALID_TABS.has(next as PreannotateWorkspaceTab)) {
            setTab(next as PreannotateWorkspaceTab);
          }
        }}
        className="flex flex-col gap-5"
      >
        <TabsList aria-label="项目 AI 预标注工作区">
          <TabsTab value="run">执行预标</TabsTab>
          <TabsTab value="pipeline">
            流水线编排{savedStageCount > 1 ? ` (${savedStageCount})` : ""}
          </TabsTab>
          <TabsTab value="jobs">队列与历史</TabsTab>
          <TabsTab value="failures">失败与导入</TabsTab>
        </TabsList>

        <TabsPanel value="run" className="flex flex-col gap-6">
          {isLidar ? (
            <section
              aria-label="点云项目外部预测接入引导"
              className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-(--sc-pad-panel)"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">3D 点云与多相机融合</Badge>
                <h2 className="text-sm font-semibold text-foreground">
                  通过外部预测文件接入 3D 框与多模态预标注
                </h2>
              </div>
              <p className="text-sm text-muted-foreground">
                当前平台在线模型服务尚不包含 3D 点云推理任务，但完整支持离线算法产出的 YOAO 原生 3D
                框（<span className="font-mono">box_3d</span>）及关联多相机 2D 预测 JSON
                导入、已就绪批次审阅分派与按来源清理。
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => setImportOpen(true)}
                >
                  <Icon name="upload" size={12} />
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
            <>
              {isVideo && (
                <section
                  aria-label="视频预标执行模式"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-(--sc-pad-box)"
                >
                  <div className="flex flex-col gap-0.5">
                    <span className="text-sm font-semibold text-foreground">视频执行模式</span>
                    <span className="text-xs text-muted-foreground">
                      {executionUnit === "video"
                        ? "整段序列多目标追踪：调用追踪模型（tracker）产出跨帧连续轨迹（video_track_bbox）。"
                        : "逐帧独立图像检测：按项目视频抽帧策略逐帧调用 2D 检测模型产出单帧矩形框（video_bbox）。"}
                      <Link
                        to={`/projects/${projectId}/settings/video-sampling`}
                        className="ml-1.5 text-foreground underline underline-offset-2"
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
                    <SegmentedControlItem value="video" className="h-(--sc-ctrl-h-sm)">
                      整段序列追踪
                    </SegmentedControlItem>
                    <SegmentedControlItem value="frame" className="h-(--sc-ctrl-h-sm)">
                      逐帧图像检测
                    </SegmentedControlItem>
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
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">2. 选择推理方案</h2>
                    {hasSavedPipeline && <Badge variant="ai">默认编排：{savedPipelineName}</Badge>}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {(hasSavedPipeline || hasDownstreamCards) && (
                      <SegmentedControl
                        aria-label="推理方案模式"
                        value={runPlanMode}
                        onValueChange={(v) => setRunPlanMode((v as RunPlanMode) || "single_model")}
                      >
                        {hasSavedPipeline && (
                          <SegmentedControlItem
                            value="saved_pipeline"
                            className="h-(--sc-ctrl-h-sm)"
                          >
                            套用项目编排 ({savedStageCount} 阶段)
                          </SegmentedControlItem>
                        )}
                        {hasDownstreamCards && (
                          <SegmentedControlItem
                            value="composer_draft"
                            className="h-(--sc-ctrl-h-sm)"
                          >
                            运行编排草稿 ({ribbonNodes.length - 1} 阶段)
                          </SegmentedControlItem>
                        )}
                        <SegmentedControlItem value="single_model" className="h-(--sc-ctrl-h-sm)">
                          单模型直跑
                        </SegmentedControlItem>
                      </SegmentedControl>
                    )}

                    {!isVideo && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setTab("pipeline")}
                      >
                        <Icon name="slidersHorizontal" size={12} />
                        {hasSavedPipeline ? "编辑多阶段编排" : "配置多阶段编排"}
                      </Button>
                    )}
                  </div>
                </div>

                {runPlanMode === "saved_pipeline" && savedPipeline && savedPipeline.length > 0 ? (
                  <div className="flex flex-col gap-3 border-l-2 border-border pl-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-medium text-foreground">
                          {savedPipelineName}（共 {savedPipeline.length} 个阶段）
                        </span>
                        {savedPipelineMissingBackendCount > 0 ? (
                          <Badge variant="danger">
                            缺少 {savedPipelineMissingBackendCount} 个模型服务授权
                          </Badge>
                        ) : (
                          <Badge variant="success">阶段服务就绪</Badge>
                        )}
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        onClick={() => setTab("pipeline")}
                      >
                        打开编排工作台
                      </Button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {savedPipeline.map((st, idx) => {
                        const bkName =
                          backends.find((b) => b.id === st.ml_backend_id)?.name ??
                          st.ml_backend_id.slice(0, 8);
                        const stRole =
                          st.parent_stage == null
                            ? {
                                label: st.task === "tracker" ? "追踪" : "源检测",
                                variant: "accent" as const,
                              }
                            : roleOf(st);
                        return (
                          <div key={st.stage} className="flex items-center gap-2">
                            {idx > 0 && (
                              <span className="text-muted-foreground" aria-hidden="true">
                                <Icon name="chevRight" size={12} />
                              </span>
                            )}
                            <div className="flex items-center gap-1.5 rounded border border-border bg-background px-2.5 py-1.5">
                              <span className="font-mono font-semibold">#{idx + 1}</span>
                              <Badge variant={stRole.variant}>{stRole.label}</Badge>
                              <span className="text-foreground">
                                {bkName}
                                {st.model_id ? ` · ${st.model_id}` : ""}
                              </span>
                              {st.on_failure === "drop_box" && (
                                <Badge variant="warning">失败丢框</Badge>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {savedRootNeedsPrompt && (
                      <div className="grid grid-cols-1 gap-3 pt-1 lg:grid-cols-2 items-end">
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
                            className="h-(--sc-ctrl-h-sm) w-full rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
                          />
                        </div>
                        {savedRootStage?.task !== "detect" && cfg.textOutputOptions.length > 1 && (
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
                                <SegmentedControlItem
                                  key={mode}
                                  value={mode}
                                  className="h-(--sc-ctrl-h-sm)"
                                >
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
                        该默认编排引用了当前项目未启用的模型服务，请前往项目设置启用对应服务，或在「流水线编排」中替换为可用服务。
                      </p>
                    )}
                  </div>
                ) : runPlanMode === "composer_draft" && hasDownstreamCards ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-(--sc-pad-box) text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">
                        当前编排工作台草稿（共 {ribbonNodes.length - 1} 个推理阶段）
                      </span>
                      <Badge variant={composerPlanReady ? "success" : "warning"}>
                        {composerPlanReady ? "草稿可运行" : "存在未就绪阶段或键冲突"}
                      </Badge>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      onClick={() => setTab("pipeline")}
                    >
                      返回编排页检查或保存
                    </Button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 items-start">
                    <PreannotateConfigForm
                      cfg={cfg}
                      backends={backends}
                      selectedBackendId={selectedBackendId}
                      onSelectBackend={setSelectedBackendId}
                      projectMlBackendId={project?.ml_backend_id}
                    />
                  </div>
                )}
              </section>

              <section
                aria-label="运行策略与提交确认"
                className="flex flex-col gap-4 border-t border-border pt-5"
              >
                <h2 className="text-sm font-semibold text-foreground">3. 写入策略与执行确认</h2>

                <div className="flex flex-wrap items-end gap-6">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">已有预测处理</span>
                    <SegmentedControl
                      aria-label="已有预测处理模式"
                      value={predictMode}
                      onValueChange={(next) =>
                        setPredictMode((next as PredictMode) || "skip_predicted")
                      }
                    >
                      {PREDICT_MODES.map((m) => (
                        <SegmentedControlItem key={m} value={m} className="h-(--sc-ctrl-h-sm)">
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
                        <SegmentedControlItem value="serial" className="h-(--sc-ctrl-h-sm)">
                          串行入队
                        </SegmentedControlItem>
                        <SegmentedControlItem value="parallel" className="h-(--sc-ctrl-h-sm)">
                          并行入队
                        </SegmentedControlItem>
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
                        同名属性键（{Array.from(activeConflictFinals).join("、")}
                        ）按末位阶段覆盖
                      </span>
                    </label>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 p-(--sc-pad-box)">
                  <div className="flex flex-col gap-0.5 text-xs">
                    {scopeSelected ? (
                      <>
                        <span className="font-medium text-foreground tabular-nums">
                          待执行范围：
                          {scopeSummary.wholeBatchCount > 0
                            ? `${scopeSummary.wholeBatchCount} 个整批`
                            : ""}
                          {scopeSummary.wholeBatchCount > 0 && scopeSummary.explicitTaskCount > 0
                            ? " + "
                            : ""}
                          {scopeSummary.explicitTaskCount > 0
                            ? `${scopeSummary.explicitTaskCount} 道指定待处理题`
                            : ""}
                          （预计约 {scopeSummary.estimatedTotalTasks} 题，分{" "}
                          {scopeSummary.requestSliceCount} 次请求幂等入队）
                        </span>
                        <span className="text-muted-foreground">
                          策略：{PREDICT_MODE_LABELS[predictMode]} · 不会修改任何人工已采纳标注
                          {summary?.ml_backend_max_concurrency != null
                            ? ` · 服务端并发上限 ${summary.ml_backend_max_concurrency}`
                            : ""}
                        </span>
                      </>
                    ) : (
                      <span className="text-muted-foreground">
                        请先在上方勾选至少 1 个批次，或点击「挑选任务」选择指定待处理题目。
                      </span>
                    )}
                  </div>

                  <Button
                    type="button"
                    variant="primary"
                    disabled={!canRun}
                    onClick={() => void onRun()}
                  >
                    <Icon name="sparkles" size={14} />
                    {submitting
                      ? "正在提交预标作业…"
                      : scopeSelected
                        ? `开始预标注（${scopeSummary.requestSliceCount} 项入队）`
                        : "开始预标注"}
                  </Button>
                </div>
              </section>
            </>
          )}
        </TabsPanel>

        <TabsPanel value="pipeline" className="flex flex-col gap-4">
          {isLidar ? (
            <div className="rounded-lg border border-border bg-muted/20 p-(--sc-pad-panel) text-sm text-muted-foreground">
              3D 点云与多模态项目当前通过离线预测 JSON 导入接入预标注，无需配置 2D 在线裁剪流水线。
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-3 border-b border-border pb-4">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor={pipelineSelectId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        加载已有编排模板
                      </label>
                      <select
                        id={pipelineSelectId}
                        aria-describedby={
                          selectedLibraryPipeline ? pipelineSelectHintId : undefined
                        }
                        value={selectedLibraryId}
                        onChange={(e) => setSelectedLibraryId(e.target.value)}
                        disabled={availablePipelines.length === 0}
                        className="h-(--sc-ctrl-h-sm) min-w-56 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground"
                      >
                        {availablePipelines.length === 0 ? (
                          <option value="" disabled hidden>
                            暂无已保存编排
                          </option>
                        ) : (
                          availablePipelines.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))
                        )}
                      </select>
                      {selectedLibraryPipeline && (
                        <span
                          id={pipelineSelectHintId}
                          className="text-xs text-muted-foreground tabular-nums"
                        >
                          {PIPELINE_SCOPE_LABELS[selectedLibraryPipeline.scope]} ·{" "}
                          {selectedLibraryPipeline.stages.length} 阶段
                          {selectedLibraryPipeline.id === defaultProjectPipeline?.id
                            ? " · 当前项目默认"
                            : ""}
                        </span>
                      )}
                    </div>

                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      disabled={!selectedLibraryPipeline}
                      onClick={onLoadSelectedPipeline}
                    >
                      加载到工作台
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      disabled={!selectedLibraryPipeline || applyProjectPipeline.isPending}
                      onClick={onApplySelectedAsDefault}
                    >
                      设为项目默认
                    </Button>
                    {savedStageCount > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={deleteProjectPipeline.isPending || updateProject.isPending}
                        onClick={onClearDefaultPipeline}
                      >
                        清除默认
                      </Button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-end gap-2">
                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor={pipelineNameInputId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        编排名称
                      </label>
                      <input
                        id={pipelineNameInputId}
                        type="text"
                        value={pipelineName}
                        onChange={(e) => setPipelineName(e.target.value)}
                        placeholder="例如 车辆检测 → 车牌识别"
                        className="h-(--sc-ctrl-h-sm) w-48 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
                      />
                    </div>

                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor={pipelineScopeSelectId}
                        className="text-xs font-medium text-muted-foreground"
                      >
                        可见范围
                      </label>
                      <select
                        id={pipelineScopeSelectId}
                        value={pipelineScope}
                        onChange={(e) => setPipelineScope(e.target.value as ProjectPipelineScope)}
                        className="h-(--sc-ctrl-h-sm) rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground"
                      >
                        <option value="private">项目私有</option>
                        <option value="public">全局公共</option>
                      </select>
                    </div>

                    {editingPipelineId && (
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={
                          !cfg.configReady ||
                          hasKeyConflict ||
                          (hasDownstreamCards && !allDownstreamReady) ||
                          updateProjectPipeline.isPending
                        }
                        onClick={() => void onSaveComposerPipeline("update")}
                      >
                        <Icon name="save" size={12} />
                        覆盖更新
                      </Button>
                    )}

                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      disabled={
                        !cfg.configReady ||
                        hasKeyConflict ||
                        (hasDownstreamCards && !allDownstreamReady) ||
                        createProjectPipeline.isPending ||
                        applyProjectPipeline.isPending
                      }
                      onClick={() => void onSaveComposerPipeline("create")}
                    >
                      <Icon name="save" size={12} />
                      {editingPipelineId ? "另存为默认" : "保存并设为默认"}
                    </Button>

                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        resetComposer();
                        setHydrationEpoch((n) => n + 1);
                        setLoadedSeedsBySid({});
                        setEditingPipelineId(null);
                        setPipelineName("");
                      }}
                    >
                      重置空白
                    </Button>
                  </div>
                </div>

                {hasKeyConflict && (
                  <div
                    role="status"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-status-caution-soft px-(--sc-pad-box-x) py-1.5 text-xs text-status-caution"
                  >
                    <span>
                      检测到多个下游阶段写入同名属性键（
                      {Array.from(conflictInfo.displayFinals).join("、")}
                      ）。保存模板前请为对应阶段补充「属性键前缀」；若仅临时试跑草稿，可在执行页勾选「末位覆盖」。
                    </span>
                  </div>
                )}
              </div>

              <PipelineRibbonComposer
                projectId={projectId}
                dataType={dataType}
                sceneMode={sceneMode}
                executionUnit={executionUnit}
                onExecutionUnitChange={setExecutionUnit}
                videoSampling={project?.video_sampling}
                singleStageLockedReason={
                  isVideo
                    ? "视频项目（整段追踪与逐帧检测）当前固定单阶段运行，暂不支持挂载下游裁剪阶段"
                    : null
                }
                cfg={cfg}
                backends={backends}
                selectedBackendId={selectedBackendId}
                onSelectBackend={setSelectedBackendId}
                projectMlBackendId={project?.ml_backend_id}
                projectClasses={projectClasses}
                projectAttributeKeys={projectAttributeKeys}
                sourceEffectiveClasses={sourceEffectiveClasses}
                stagesGraph={stagesGraph}
                selectedSid={selectedSid}
                onSelectSid={setSelectedSid}
                nodes={ribbonNodes}
                stageStatByIndex={stageStatByIndex}
                stagesRunning={stagesRunning}
                hydrationEpoch={hydrationEpoch}
                loadedSeedsBySid={loadedSeedsBySid}
                conflictPerCard={conflictInfo.perCard}
                stageCapsBySid={stageCapsRef.current}
                onAddChild={addStage}
                onRemoveStage={removeStage}
                onReparentStage={onReparent}
                canReparentConn={canReparentConn}
                onStageChange={onStageChange}
                onStageCaps={onStageCaps}
              />
            </>
          )}
        </TabsPanel>

        <TabsPanel value="jobs">
          <ProjectJobsHistoryTab
            projectId={projectId}
            dataType={dataType}
            onOpenFailuresTab={(batchId) => setTab("failures", { batchId: batchId ?? null })}
          />
        </TabsPanel>

        <TabsPanel value="failures">
          <ProjectFailuresImportTab
            projectId={projectId}
            dataType={dataType}
            focusBatchId={focusBatchId}
            onClearFocusBatch={() => setTab("failures", { batchId: null })}
            onOpenImportWizard={() => setImportOpen(true)}
          />
        </TabsPanel>
      </Tabs>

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
