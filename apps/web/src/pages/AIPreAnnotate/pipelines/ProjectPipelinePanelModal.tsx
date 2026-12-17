import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ProjectPipeline, ProjectPipelineScope } from "@/api/projectPipelines";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { SelectionCheckbox } from "@/components/ui/SelectionBar";
import { useToastStore } from "@/components/ui/Toast";
import { confirmDialog } from "@/components/ui/decisionDialog";
import type { PipelineSource, PipelineStagePayload } from "@/hooks/usePreannotation";
import {
  useApplyProjectPipeline,
  useCreateProjectPipeline,
  useDeleteProjectPipeline,
  useProjectPipeline,
  useUpdateProjectPipeline,
} from "@/hooks/useProjectPipelines";
import { useAuthStore } from "@/stores/authStore";
import { PipelineRibbonComposer, type RibbonStageNode } from "../components/PipelineRibbonComposer";
import { usePreannotateConfig, type PreannotateArgs } from "../components/usePreannotateConfig";
import { usePipelineComposer } from "../hooks/usePipelineComposer";
import {
  SOURCE_SID,
  classFilterText,
  computeTopologicalOrder,
  detailOf,
  producesGeometry,
  roiText,
  roleOf,
  serializePipelineStagesTopologically,
  sourceNodeShape,
  stageWarning,
  variantText,
} from "../utils/pipelineGraph";
import {
  PipelineEditorFormShell,
  PipelineEditorModalFooter,
  PipelineModalTitle,
  type PipelineEditorOverflowAction,
  type PipelineValidationIssue,
} from "./PipelineEditorFormShell";
import { PipelineModalViewBody, PipelineModalViewFooter } from "./PipelineModalViewBody";
import {
  clearPipelineDraft,
  downstreamStageSig,
  hasPipelineDraft,
  projectCreateDraftKey,
  projectEditDraftKey,
  readPipelineDraft,
  sourceStageSig,
  stableJson,
  writePipelineDraft,
  type PipelineDraftInput,
} from "./pipelineDraftStore";
import {
  PIPELINE_SCOPE_LABELS,
  canCreatePublicPipeline,
  canEditPipeline,
  describePipelineError,
  isProjectOwnedPrivatePipeline,
} from "./pipelinePresentation";

export type ProjectPipelinePanelState =
  | { mode: "view"; pipeline: ProjectPipeline }
  | { mode: "create"; fromId?: string | null; fromProjectDefault?: boolean }
  | { mode: "edit"; pipelineId: string; pipeline?: ProjectPipeline | null; returnToView?: boolean };

export interface ProjectPipelineContextInfo {
  projectId: string;
  projectName: string;
  dataType: "image" | "video" | "lidar";
  isVideo: boolean;
  sceneMode: boolean;
  mlBackendId?: string | null;
  projectClasses: string[];
  projectAttributeKeys: string[];
  legacyPipelineStages?: readonly PipelineStagePayload[] | null;
  videoSampling?: {
    mode?: string;
    target_fps?: number | null;
    frame_step?: number | null;
  } | null;
  backends: Array<{ id: string; name: string }>;
  enabledBackendIds: ReadonlySet<string>;
  backendNameById: ReadonlyMap<string, string>;
  defaultPipelineId: string | null;
}

export interface ProjectPipelinePanelModalProps {
  panel: ProjectPipelinePanelState | null;
  project: ProjectPipelineContextInfo;
  onChangePanel: (next: ProjectPipelinePanelState | null) => void;
  onSetProjectDefault: (pipeline: ProjectPipeline) => void;
  onUnsetProjectDefault: (pipeline: ProjectPipeline) => void;
  settingDefault?: boolean;
  onOpenRunTab: (pipeline: ProjectPipeline) => void;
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

export function ProjectPipelinePanelModal({
  panel,
  project,
  onChangePanel,
  onSetProjectDefault,
  onUnsetProjectDefault,
  settingDefault = false,
  onOpenRunTab,
}: ProjectPipelinePanelModalProps) {
  const me = useAuthStore((s) => s.user);

  if (!panel) {
    return (
      <Modal open={false} onClose={() => onChangePanel(null)} title="" width={780}>
        {null}
      </Modal>
    );
  }

  if (panel.mode === "view") {
    const pipeline = panel.pipeline;
    const editable = canEditPipeline(pipeline, me);
    const isDefault = pipeline.id === project.defaultPipelineId;
    const editDraftExists = hasPipelineDraft(projectEditDraftKey(project.projectId, pipeline.id));

    return (
      <Modal
        open
        onClose={() => onChangePanel(null)}
        width={780}
        title={pipeline.name}
        footer={
          <PipelineModalViewFooter
            pipeline={pipeline}
            mode="project"
            projectId={project.projectId}
            canEdit={editable}
            isProjectDefault={isDefault}
            hasDraft={editDraftExists}
            busy={settingDefault}
            onClose={() => onChangePanel(null)}
            onSwitchToEdit={() =>
              onChangePanel({
                mode: "edit",
                pipelineId: pipeline.id,
                pipeline,
                returnToView: true,
              })
            }
            onDuplicate={() =>
              onChangePanel({
                mode: "create",
                fromId: pipeline.id,
              })
            }
            onSetProjectDefault={() => onSetProjectDefault(pipeline)}
            onUnsetProjectDefault={() => onUnsetProjectDefault(pipeline)}
            onOpenRunTab={() => {
              onChangePanel(null);
              onOpenRunTab(pipeline);
            }}
          />
        }
      >
        <PipelineModalViewBody
          pipeline={pipeline}
          mode="project"
          isProjectDefault={isDefault}
          backendNameById={project.backendNameById}
          enabledBackendIds={project.enabledBackendIds}
        />
      </Modal>
    );
  }

  return (
    <ProjectPipelineEditorModal
      key={
        panel.mode === "edit"
          ? `edit:${project.projectId}:${panel.pipelineId}`
          : `create:${project.projectId}:${panel.fromId ?? (panel.fromProjectDefault ? "legacy" : "blank")}`
      }
      mode={panel.mode}
      pipelineId={panel.mode === "edit" ? panel.pipelineId : undefined}
      initialPipeline={panel.mode === "edit" ? (panel.pipeline ?? null) : null}
      fromId={panel.mode === "create" ? (panel.fromId ?? null) : null}
      fromProjectDefault={panel.mode === "create" ? Boolean(panel.fromProjectDefault) : false}
      returnToView={panel.mode === "edit" ? Boolean(panel.returnToView) : false}
      project={project}
      onChangePanel={onChangePanel}
      onOpenRunTab={onOpenRunTab}
    />
  );
}

function ProjectPipelineEditorModal({
  mode,
  pipelineId,
  initialPipeline,
  fromId,
  fromProjectDefault,
  returnToView,
  project,
  onChangePanel,
  onOpenRunTab,
}: {
  mode: "create" | "edit";
  pipelineId?: string;
  initialPipeline: ProjectPipeline | null;
  fromId: string | null;
  fromProjectDefault: boolean;
  returnToView: boolean;
  project: ProjectPipelineContextInfo;
  onChangePanel: (next: ProjectPipelinePanelState | null) => void;
  onOpenRunTab: (pipeline: ProjectPipeline) => void;
}) {
  const { projectId, projectName, dataType, isVideo, sceneMode, backends } = project;
  const me = useAuthStore((s) => s.user);
  const isSuperAdmin = canCreatePublicPipeline(me);
  const pushToast = useToastStore((s) => s.push);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const draftKey =
    mode === "edit" && pipelineId
      ? projectEditDraftKey(projectId, pipelineId)
      : projectCreateDraftKey(projectId, fromId ?? (fromProjectDefault ? "legacy" : null));

  const targetPipelineId = mode === "edit" ? pipelineId : (fromId ?? undefined);
  const pipelineQ = useProjectPipeline(targetPipelineId, {
    enabled: Boolean(targetPipelineId),
  });
  const serverRecord = pipelineQ.data ?? (mode === "edit" ? initialPipeline : null);

  const createProjectPipeline = useCreateProjectPipeline();
  const updateProjectPipeline = useUpdateProjectPipeline();
  const applyProjectPipeline = useApplyProjectPipeline(projectId);
  const deleteProjectPipeline = useDeleteProjectPipeline();

  const [executionUnit, setExecutionUnit] = useState<"video" | "frame">("video");
  const [pipelineName, setPipelineName] = useState("");
  const [pipelineScope, setPipelineScope] = useState<ProjectPipelineScope>("private");
  const [setAsDefaultOnCreate, setSetAsDefaultOnCreate] = useState(true);
  const [hydrationEpoch, setHydrationEpoch] = useState(0);
  const [loadedSeedsBySid, setLoadedSeedsBySid] = useState<Record<string, PipelineStagePayload>>(
    {},
  );
  const [pendingSourceSeed, setPendingSourceSeed] = useState<PipelineStagePayload | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [restoredDraftAt, setRestoredDraftAt] = useState<number | null>(null);
  const [draftStaleNotice, setDraftStaleNotice] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [validationIssues, setValidationIssues] = useState<PipelineValidationIssue[]>([]);

  const firstBackendId = backends[0]?.id ?? null;
  const [selectedBackendId, setSelectedBackendId] = useState<string | null>(
    () =>
      (project.mlBackendId && backends.some((b) => b.id === project.mlBackendId)
        ? project.mlBackendId
        : firstBackendId) ?? null,
  );
  useEffect(() => {
    setSelectedBackendId((prev) => {
      if (prev && backends.some((b) => b.id === prev)) return prev;
      if (
        project.mlBackendId &&
        (backends.length === 0 || backends.some((b) => b.id === project.mlBackendId))
      ) {
        return project.mlBackendId;
      }
      return firstBackendId;
    });
  }, [projectId, project.mlBackendId, firstBackendId, backends]);

  const selectedBackend = backends.find((b) => b.id === selectedBackendId) ?? null;

  const cfg = usePreannotateConfig({
    projectId,
    backendId: selectedBackendId,
    executionUnit: isVideo ? executionUnit : undefined,
  });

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
    hydrateDraft,
    reset: resetComposer,
    stageCapsRef,
  } = usePipelineComposer({
    availableBackendCount: Math.max(2, backends.length),
    hasCompatibleDownstream: !isVideo && hasCompatibleDownstream,
    onWarn: (msg, sub) => pushToast({ msg, sub, kind: "warning" }),
    onCascadeDelete: (n) => pushToast({ msg: "已移除阶段", sub: `同步移除了 ${n} 个下游子阶段` }),
  });

  const loadedPipeline = mode === "edit" ? serverRecord : null;
  const canEditCurrent =
    mode === "create" ? true : loadedPipeline != null && canEditPipeline(loadedPipeline, me);
  const readOnly = mode === "edit" && loadedPipeline != null && !canEditCurrent;

  const hydratedKeyRef = useRef("");
  const hydratingRef = useRef(false);
  const suppressFlushRef = useRef(false);
  const isDirtyRef = useRef(false);
  const initialStageJsonRef = useRef<Record<string, string>>({});
  const hydratedEmittedSidsRef = useRef<Set<string>>(new Set());
  const sourceCfgBaselineRef = useRef<string | null>(null);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  const applyStagesHydration = useCallback(
    (
      stages: readonly PipelineStagePayload[] | null,
      meta: { name: string; scope: ProjectPipelineScope; dirty: boolean },
    ) => {
      hydratingRef.current = true;
      hydratedEmittedSidsRef.current.clear();
      sourceCfgBaselineRef.current = null;
      setRestoredDraftAt(null);
      setDraftStaleNotice(false);
      setNameError(null);
      setValidationIssues([]);

      if (!stages || stages.length === 0) {
        resetComposer();
        initialStageJsonRef.current = {};
        setHydrationEpoch((n) => n + 1);
        setLoadedSeedsBySid({});
        setPipelineName(meta.name);
        setPipelineScope(meta.scope);
        setSetAsDefaultOnCreate(true);
        setPendingSourceSeed(null);
        setIsDirty(meta.dirty);
        queueMicrotask(() => {
          hydratingRef.current = false;
        });
        return;
      }

      const sanitizedStages = isVideo ? stages.slice(0, 1) : stages;
      const hydrated = hydrateComposer(sanitizedStages);
      const baseline: Record<string, string> = {};
      if (hydrated.sourceSeed) {
        baseline[SOURCE_SID] = sourceStageSig(hydrated.sourceSeed);
      }
      for (const [sid, seed] of Object.entries(hydrated.downstreamSeeds)) {
        baseline[sid] = downstreamStageSig(seed);
      }
      initialStageJsonRef.current = baseline;
      setHydrationEpoch((n) => n + 1);
      setLoadedSeedsBySid(hydrated.downstreamSeeds);
      setPipelineName(meta.name);
      setPipelineScope(meta.scope);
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
      setIsDirty(meta.dirty);
      queueMicrotask(() => {
        hydratingRef.current = false;
      });
    },
    [hydrateComposer, isVideo, resetComposer],
  );

  useEffect(() => {
    if (mode === "edit" && !serverRecord) return;
    if (mode === "create" && fromId && !pipelineQ.data) return;

    const key = `${mode}:${targetPipelineId ?? (fromProjectDefault ? "legacy" : "blank")}:${serverRecord?.updated_at ?? ""}`;
    if (hydratedKeyRef.current === key) return;
    hydratedKeyRef.current = key;

    const savedDraft = readPipelineDraft(draftKey);
    if (savedDraft) {
      hydratingRef.current = true;
      hydratedEmittedSidsRef.current.clear();
      sourceCfgBaselineRef.current = null;
      const nonNullDownstream: Record<string, PipelineStagePayload> = {};
      for (const [sid, p] of Object.entries(savedDraft.downstreamSeeds)) {
        if (p) nonNullDownstream[sid] = p;
      }
      hydrateDraft(
        savedDraft.graph,
        {
          ...savedDraft.downstreamSeeds,
          ...(savedDraft.sourceSeed ? { [SOURCE_SID]: savedDraft.sourceSeed } : {}),
        },
        savedDraft.selectedSid,
      );
      setHydrationEpoch((n) => n + 1);
      setLoadedSeedsBySid(nonNullDownstream);
      setPipelineName(savedDraft.name);
      setPipelineScope(savedDraft.scope);
      if (typeof savedDraft.setAsDefaultOnCreate === "boolean") {
        setSetAsDefaultOnCreate(savedDraft.setAsDefaultOnCreate);
      }
      if (savedDraft.srcExecUnit) setExecutionUnit(savedDraft.srcExecUnit);
      if (savedDraft.selectedBackendId) {
        setSelectedBackendId(savedDraft.selectedBackendId);
      } else if (savedDraft.sourceSeed?.ml_backend_id) {
        setSelectedBackendId(savedDraft.sourceSeed.ml_backend_id);
      }
      if (savedDraft.sourceSeed) setPendingSourceSeed(savedDraft.sourceSeed);
      setRestoredDraftAt(savedDraft.updatedAt);
      setDraftStaleNotice(
        Boolean(
          mode === "edit" &&
          savedDraft.baseUpdatedAt &&
          serverRecord?.updated_at &&
          savedDraft.baseUpdatedAt !== serverRecord.updated_at,
        ),
      );
      setIsDirty(true);
      setNameError(null);
      setValidationIssues([]);
      queueMicrotask(() => {
        hydratingRef.current = false;
      });
      return;
    }

    if (mode === "edit" && serverRecord) {
      applyStagesHydration(serverRecord.stages ?? [], {
        name: serverRecord.name,
        scope: serverRecord.scope,
        dirty: false,
      });
      return;
    }

    if (mode === "create" && fromId && pipelineQ.data) {
      applyStagesHydration(pipelineQ.data.stages ?? [], {
        name: `${pipelineQ.data.name}（副本）`,
        scope: "private",
        dirty: true,
      });
      return;
    }

    if (fromProjectDefault && project.legacyPipelineStages?.length) {
      applyStagesHydration(project.legacyPipelineStages, {
        name: "项目默认编排",
        scope: "private",
        dirty: true,
      });
      return;
    }

    applyStagesHydration(null, { name: "", scope: "private", dirty: false });
  }, [
    mode,
    serverRecord,
    fromId,
    fromProjectDefault,
    pipelineQ.data,
    targetPipelineId,
    draftKey,
    project.legacyPipelineStages,
    hydrateDraft,
    applyStagesHydration,
  ]);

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

  const sourceCfgSig = useMemo(
    () =>
      stableJson({
        backendId: cfg.backendId ?? null,
        modelId: cfg.selectedModelId ?? null,
        catalogId: cfg.selectedCatalogId ?? null,
        params: cfg.paramsValue ?? {},
        prompt: cfg.prompt ?? "",
        classes: Array.from(cfg.selectedClassIdx).sort((a, b) => a - b),
      }),
    [
      cfg.backendId,
      cfg.selectedModelId,
      cfg.selectedCatalogId,
      cfg.paramsValue,
      cfg.prompt,
      cfg.selectedClassIdx,
    ],
  );

  useEffect(() => {
    if (hydratingRef.current || pendingSourceSeed || cfg.capabilitiesQ.isLoading) return;
    if (sourceCfgBaselineRef.current === null) {
      sourceCfgBaselineRef.current = sourceCfgSig;
      return;
    }
    if (sourceCfgBaselineRef.current !== sourceCfgSig) {
      setIsDirty(true);
    }
  }, [sourceCfgSig, pendingSourceSeed, cfg.capabilitiesQ.isLoading]);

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

  const buildDraftInput = useCallback((): PipelineDraftInput => {
    const baseArgs = cfg.buildArgs("skip_predicted");
    const sourceSeed: PipelineStagePayload | null = baseArgs
      ? { stage: 0, ...argsToSourceStage(baseArgs, sourceMeta) }
      : selectedBackendId
        ? {
            stage: 0,
            ml_backend_id: selectedBackendId,
            model_id: cfg.selectedModelId ?? undefined,
            task: cfg.selectedCatalogEntry?.task ?? cfg.activeCapabilityModel?.task,
            source: sourceMeta,
          }
        : null;
    const downstreamSeeds: Record<string, PipelineStagePayload | null> = {};
    for (const e of stagesGraph) {
      if (e.parentSid != null && e.sid !== SOURCE_SID) {
        downstreamSeeds[e.sid] = payloadBySid[e.sid] ?? null;
      }
    }
    return {
      baseUpdatedAt: serverRecord?.updated_at ?? null,
      name: pipelineName,
      scope: pipelineScope,
      setAsDefaultOnCreate,
      srcDataType: isVideo ? "video" : "image",
      srcExecUnit: isVideo ? executionUnit : undefined,
      selectedBackendId,
      selectedSid,
      graph: stagesGraph,
      sourceSeed,
      downstreamSeeds,
    };
  }, [
    cfg,
    sourceMeta,
    selectedBackendId,
    stagesGraph,
    payloadBySid,
    serverRecord?.updated_at,
    pipelineName,
    pipelineScope,
    setAsDefaultOnCreate,
    isVideo,
    executionUnit,
    selectedSid,
  ]);

  const buildDraftInputRef = useRef(buildDraftInput);
  useEffect(() => {
    buildDraftInputRef.current = buildDraftInput;
  }, [buildDraftInput]);

  useEffect(() => {
    if (!isDirty || suppressFlushRef.current) return;
    const timer = window.setTimeout(() => {
      if (!suppressFlushRef.current && isDirtyRef.current) {
        writePipelineDraft(draftKey, buildDraftInputRef.current());
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [isDirty, draftKey, buildDraftInput]);

  useEffect(() => {
    const flush = () => {
      if (isDirtyRef.current && !suppressFlushRef.current) {
        writePipelineDraft(draftKey, buildDraftInputRef.current());
      }
    };
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      flush();
    };
  }, [draftKey]);

  const handleCloseModal = () => {
    if (isDirtyRef.current && !suppressFlushRef.current) {
      writePipelineDraft(draftKey, buildDraftInputRef.current());
      pushToast({
        msg: "已自动暂存未保存草稿",
        sub: "下次打开对应编排即可继续编辑",
      });
    }
    onChangePanel(null);
  };

  const handleDiscardDraft = () => {
    suppressFlushRef.current = true;
    clearPipelineDraft(draftKey);
    if (mode === "edit" && serverRecord) {
      applyStagesHydration(serverRecord.stages ?? [], {
        name: serverRecord.name,
        scope: serverRecord.scope,
        dirty: false,
      });
    } else if (mode === "create" && fromId && pipelineQ.data) {
      applyStagesHydration(pipelineQ.data.stages ?? [], {
        name: `${pipelineQ.data.name}（副本）`,
        scope: "private",
        dirty: false,
      });
    } else {
      applyStagesHydration(null, { name: "", scope: "private", dirty: false });
    }
    pushToast({ msg: "已放弃未保存草稿" });
    queueMicrotask(() => {
      suppressFlushRef.current = false;
    });
  };

  const markDirty = useCallback(() => {
    if (!hydratingRef.current) setIsDirty(true);
  }, []);

  const syncDownstreamDirty = useCallback(
    (sid: string, payload: PipelineStagePayload | null) => {
      if (hydratingRef.current || !payload) return;
      const sig = downstreamStageSig(payload);
      if (
        mode === "edit" &&
        sid in initialStageJsonRef.current &&
        !hydratedEmittedSidsRef.current.has(sid)
      ) {
        hydratedEmittedSidsRef.current.add(sid);
        initialStageJsonRef.current[sid] = sig;
        return;
      }
      if (initialStageJsonRef.current[sid] !== sig) {
        markDirty();
      }
    },
    [mode, markDirty],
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

  const { stageNumberBySid } = useMemo(() => computeTopologicalOrder(stagesGraph), [stagesGraph]);
  const emptyStageStats = useMemo(() => new Map(), []);

  const ribbonNodes = useMemo<RibbonStageNode[]>(() => {
    const nameOf = (id?: string | null) =>
      id ? (backends.find((b) => b.id === id)?.name ?? undefined) : undefined;
    const srcShape = sourceNodeShape(sourceMeta, cfg.activeCapabilityModel);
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
        const detail = cfg.noTrackerWarning
          ? "无可用批量追踪模型"
          : cfg.classifyOnlyWarning
            ? "无可用整图源模型"
            : (cfg.selectedCatalogEntry?.name ??
              cfg.activeCapabilityModel?.display_name ??
              cfg.activeCapabilityModel?.id ??
              srcShape.productLabel);
        return {
          sid: e.sid,
          parentSid: e.parentSid,
          stageNumber: 0,
          role: srcShape.role,
          detail,
          runState: "pending",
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
      return {
        sid: e.sid,
        parentSid: e.parentSid,
        stageNumber: stageNum,
        role: roleOf(p),
        detail: detailOf(p),
        runState: "pending",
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
    selectedBackend?.name,
    conflictInfo,
    cfg,
    sourceMeta,
    backends,
    isVideo,
  ]);

  const hasDownstreamCards = stagesGraph.some((e) => e.parentSid != null && e.sid !== SOURCE_SID);

  const allWarnings = useMemo(() => {
    const out: string[] = [];
    if (hasKeyConflict) {
      out.push(
        `多个下游阶段写入同名属性键（${Array.from(conflictInfo.displayFinals).join("、")}），保存前请为对应阶段补充「属性键前缀」。`,
      );
    }
    return out;
  }, [hasKeyConflict, conflictInfo.displayFinals]);

  const validateAndSerialize = () => {
    const issues: PipelineValidationIssue[] = [];
    const trimmedName = pipelineName.trim();
    if (!trimmedName) {
      setNameError("请输入编排名称");
      issues.push({ id: "name", message: "请填写编排名称" });
    } else {
      setNameError(null);
    }

    const baseArgs = cfg.buildArgs("skip_predicted");
    if (!baseArgs || !cfg.configReady) {
      issues.push({
        id: "source",
        message: "阶段 #1 尚未配置就绪，请先选择可用模型或填写提示词",
        sid: SOURCE_SID,
      });
    }

    if (hasDownstreamCards && !allDownstreamReady) {
      for (const e of stagesGraph) {
        if (e.parentSid == null || e.sid === SOURCE_SID) continue;
        if (!payloadBySid[e.sid]) {
          const num = (stageNumberBySid[e.sid] ?? 1) + 1;
          issues.push({
            id: `stage-${e.sid}`,
            message: `阶段 #${num} 尚未选择模型`,
            sid: e.sid,
          });
        }
      }
    }

    if (hasKeyConflict) {
      const firstConflictSid = Object.keys(conflictInfo.perCard)[0];
      issues.push({
        id: "key-conflict",
        message: `存在同名属性键冲突（${Array.from(conflictInfo.displayFinals).join("、")}），请补充「属性键前缀」`,
        sid: firstConflictSid,
      });
    }

    setValidationIssues(issues);
    if (issues.length > 0) {
      if (!trimmedName) {
        nameInputRef.current?.focus();
      } else if (issues[0]?.sid) {
        setSelectedSid(issues[0].sid);
      }
      return null;
    }

    const serialized = serializePipelineStagesTopologically({
      stagesGraph,
      sourceStage: argsToSourceStage(baseArgs!, sourceMeta),
      downstreamBySid: payloadBySid,
    });
    if (!serialized) {
      setValidationIssues([{ id: "serialize", message: "编排阶段结构不完整，请核对各阶段配置" }]);
      return null;
    }
    return { name: trimmedName, stages: serialized.stages };
  };

  const handleSave = async (
    action: "create" | "update" | "save_private_copy",
    options?: { andRun?: boolean },
  ) => {
    const validated = validateAndSerialize();
    if (!validated) return;

    const targetScope: ProjectPipelineScope =
      action === "save_private_copy" ? "private" : pipelineScope;

    try {
      if (action === "update" && loadedPipeline) {
        const updated = await updateProjectPipeline.mutateAsync({
          id: loadedPipeline.id,
          payload: {
            name: validated.name,
            scope: targetScope,
            stages: validated.stages,
          },
        });
        suppressFlushRef.current = true;
        clearPipelineDraft(draftKey);
        setIsDirty(false);
        pushToast({
          msg: "已保存编排修改",
          sub: `${updated.name} · ${updated.stages.length} 阶段`,
          kind: "success",
        });
        if (options?.andRun) {
          onChangePanel(null);
          onOpenRunTab(updated);
        } else {
          onChangePanel(returnToView ? { mode: "view", pipeline: updated } : null);
        }
        return;
      }

      const shouldSetDefault =
        action === "save_private_copy" ? true : setAsDefaultOnCreate || Boolean(options?.andRun);
      const created = await createProjectPipeline.mutateAsync({
        name: validated.name,
        scope: targetScope,
        project_id: targetScope === "private" ? projectId : null,
        organization_id: null,
        stages: validated.stages,
        is_default: targetScope === "private" && shouldSetDefault,
      });

      const saved =
        targetScope !== "private" && shouldSetDefault
          ? await applyProjectPipeline.mutateAsync({
              pipelineId: created.id,
              setDefault: true,
            })
          : created;

      suppressFlushRef.current = true;
      clearPipelineDraft(draftKey);
      setIsDirty(false);
      pushToast({
        msg: shouldSetDefault ? "已创建并设为项目默认编排" : "已创建编排",
        sub: `${created.name} · ${created.stages.length} 阶段`,
        kind: "success",
      });
      onChangePanel(null);
      if (options?.andRun) onOpenRunTab(saved);
    } catch (err) {
      pushToast({
        msg: action === "update" ? "保存修改失败" : "创建编排失败",
        sub: describePipelineError(err),
        kind: "warning",
      });
    }
  };

  const handleSetDefaultInPlace = async () => {
    if (!loadedPipeline) return;
    try {
      if (isProjectOwnedPrivatePipeline(loadedPipeline, projectId)) {
        await updateProjectPipeline.mutateAsync({
          id: loadedPipeline.id,
          payload: { is_default: true },
        });
      } else {
        await applyProjectPipeline.mutateAsync({
          pipelineId: loadedPipeline.id,
          setDefault: true,
        });
      }
      pushToast({
        msg: "已设为项目默认编排",
        sub: loadedPipeline.name,
        kind: "success",
      });
    } catch (err) {
      pushToast({
        msg: "设为项目默认失败",
        sub: describePipelineError(err),
        kind: "warning",
      });
    }
  };

  const handleDeleteCurrent = async () => {
    if (!loadedPipeline) return;
    const confirmed = await confirmDialog({
      tone: "danger",
      title: `删除编排「${loadedPipeline.name}」`,
      description: "删除后无法恢复该编排配置，若为项目默认编排将同时解除默认状态。",
      details: `可见范围：${PIPELINE_SCOPE_LABELS[loadedPipeline.scope]} · ${loadedPipeline.stages.length} 个阶段`,
      confirmLabel: "删除编排",
    });
    if (!confirmed) return;

    try {
      await deleteProjectPipeline.mutateAsync(loadedPipeline.id);
      suppressFlushRef.current = true;
      clearPipelineDraft(draftKey);
      setIsDirty(false);
      pushToast({ msg: "已删除编排", sub: loadedPipeline.name, kind: "success" });
      onChangePanel(null);
    } catch (err) {
      pushToast({
        msg: "删除编排失败",
        sub: describePipelineError(err),
        kind: "warning",
      });
    }
  };

  const allowedScopes: ProjectPipelineScope[] = [];
  if (mode === "edit" && loadedPipeline) {
    if (loadedPipeline.scope === "organization") {
      allowedScopes.push("organization");
    } else if (isSuperAdmin) {
      allowedScopes.push("private", "public");
    } else {
      allowedScopes.push(loadedPipeline.scope);
    }
  } else {
    allowedScopes.push("private");
    if (isSuperAdmin) allowedScopes.push("public");
  }

  const saving =
    createProjectPipeline.isPending ||
    updateProjectPipeline.isPending ||
    applyProjectPipeline.isPending;

  const overflowActions: PipelineEditorOverflowAction[] = [];
  if (mode === "edit" && loadedPipeline && !readOnly) {
    overflowActions.push({
      id: "save-as-copy",
      label: "另存为新编排",
      icon: "copy",
      onSelect: () => void handleSave("create"),
    });
    if (!loadedPipeline.is_default) {
      overflowActions.push({
        id: "set-default",
        label: isProjectOwnedPrivatePipeline(loadedPipeline, projectId)
          ? "设为项目默认"
          : "套用并设为默认",
        icon: "check",
        onSelect: () => void handleSetDefaultInPlace(),
      });
    }
    overflowActions.push({
      id: "delete",
      label: "删除编排",
      icon: "trash",
      danger: true,
      disabled: deleteProjectPipeline.isPending,
      onSelect: () => void handleDeleteCurrent(),
    });
  }

  if (mode === "edit" && !loadedPipeline && pipelineQ.isLoading) {
    return (
      <Modal open onClose={handleCloseModal} width={1040} title="编辑编排">
        <div
          className="py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
          role="status"
        >
          正在加载编排配置…
        </div>
      </Modal>
    );
  }

  if (mode === "edit" && !loadedPipeline && pipelineQ.isError) {
    return (
      <Modal
        open
        onClose={handleCloseModal}
        width={640}
        title="无法加载该编排"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={handleCloseModal}>
              关闭
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => void pipelineQ.refetch()}
            >
              重试
            </Button>
          </div>
        }
      >
        <p role="alert" className="text-sm text-status-danger">
          {describePipelineError(pipelineQ.error, "编排不存在或无权查看")}
        </p>
      </Modal>
    );
  }

  const modalityLabel = isVideo ? "视频序列" : sceneMode ? "2D 连续帧场景" : "静态图像";

  return (
    <Modal
      open
      onClose={handleCloseModal}
      width={1040}
      title={
        <PipelineModalTitle
          title={
            mode === "create"
              ? fromId
                ? "复制为新编排"
                : "新建编排"
              : `编辑编排：${loadedPipeline?.name ?? ""}`
          }
          modeBadge={mode === "create" ? "新建模式" : "编辑模式"}
          extraBadges={
            <>
              <Badge variant="outline">{projectName}</Badge>
              <Badge variant="outline">{modalityLabel}</Badge>
            </>
          }
          isDirty={isDirty}
        />
      }
      footer={
        <PipelineEditorModalFooter
          isDirty={isDirty}
          hasStoredDraft={restoredDraftAt != null || hasPipelineDraft(draftKey)}
          onBackToView={
            returnToView && loadedPipeline
              ? () => {
                  if (isDirtyRef.current && !suppressFlushRef.current) {
                    writePipelineDraft(draftKey, buildDraftInputRef.current());
                  }
                  onChangePanel({ mode: "view", pipeline: loadedPipeline });
                }
              : undefined
          }
          onDiscardDraft={handleDiscardDraft}
          overflowActions={overflowActions}
          onClose={handleCloseModal}
          secondaryAction={
            !readOnly
              ? {
                  label: mode === "create" ? "创建并去执行预标" : "保存并去执行预标",
                  loading: saving,
                  onClick: () =>
                    void handleSave(mode === "edit" ? "update" : "create", { andRun: true }),
                }
              : undefined
          }
          primaryActionLabel={
            readOnly
              ? "另存为本项目私有编排"
              : mode === "create"
                ? setAsDefaultOnCreate
                  ? "创建并设为默认"
                  : "创建编排"
                : "保存修改"
          }
          primaryActionLoading={saving}
          onPrimaryAction={() => {
            if (readOnly) {
              void handleSave("save_private_copy");
              return;
            }
            void handleSave(mode === "edit" ? "update" : "create");
          }}
        />
      }
    >
      <PipelineEditorFormShell
        restoredDraftAt={restoredDraftAt}
        draftStaleNotice={draftStaleNotice}
        onDiscardDraft={handleDiscardDraft}
        readOnly={readOnly}
        readOnlyNotice={
          readOnly
            ? "此编排为只读共享模板，不能直接覆盖原模板。你可以在此调整阶段参数，然后点击右下角「另存为本项目私有编排」。"
            : undefined
        }
        name={pipelineName}
        onNameChange={(v) => {
          setPipelineName(v);
          if (nameError && v.trim()) setNameError(null);
          markDirty();
        }}
        nameError={nameError}
        nameInputRef={nameInputRef}
        scope={pipelineScope}
        allowedScopes={allowedScopes}
        onScopeChange={(next) => {
          setPipelineScope(next);
          markDirty();
        }}
        extraMetaControl={
          mode === "create" ? (
            <>
              <span className="text-xs font-medium text-muted-foreground">默认生效</span>
              <label className="inline-flex h-(--sc-ctrl-h-sm) cursor-pointer items-center gap-2 text-sm text-foreground">
                <SelectionCheckbox
                  checked={setAsDefaultOnCreate}
                  onChange={() => {
                    setSetAsDefaultOnCreate((v) => !v);
                    markDirty();
                  }}
                  aria-label="创建后设为当前项目默认编排"
                />
                <span>创建后设为项目默认</span>
              </label>
            </>
          ) : undefined
        }
        validationIssues={validationIssues}
        onFocusStage={(sid) => setSelectedSid(sid)}
        warnings={allWarnings}
      >
        <PipelineRibbonComposer
          projectId={projectId}
          dataType={dataType}
          sceneMode={sceneMode}
          executionUnit={executionUnit}
          onExecutionUnitChange={(next) => {
            setExecutionUnit(next);
            markDirty();
          }}
          videoSampling={project.videoSampling}
          singleStageLockedReason={
            isVideo
              ? "视频项目（整段追踪与逐帧检测）当前固定单阶段运行，暂不支持挂载下游裁剪阶段"
              : null
          }
          readOnly={readOnly}
          cfg={cfg}
          backends={backends}
          selectedBackendId={selectedBackendId}
          onSelectBackend={(next) => {
            setSelectedBackendId(next);
            markDirty();
          }}
          projectMlBackendId={project.mlBackendId}
          projectClasses={project.projectClasses}
          projectAttributeKeys={project.projectAttributeKeys}
          sourceEffectiveClasses={sourceEffectiveClasses}
          stagesGraph={stagesGraph}
          selectedSid={selectedSid}
          onSelectSid={setSelectedSid}
          nodes={ribbonNodes}
          stageStatByIndex={emptyStageStats}
          stagesRunning={false}
          hydrationEpoch={hydrationEpoch}
          loadedSeedsBySid={loadedSeedsBySid}
          conflictPerCard={conflictInfo.perCard}
          stageCapsBySid={stageCapsRef.current}
          onAddChild={(parentSid) => {
            addStage(parentSid);
            markDirty();
          }}
          onRemoveStage={(sid) => {
            removeStage(sid);
            markDirty();
          }}
          onReparentStage={(childSid, newParentSid) => {
            onReparent(childSid, newParentSid);
            markDirty();
          }}
          canReparentConn={canReparentConn}
          onStageChange={(sid, payload) => {
            onStageChange(sid, payload);
            syncDownstreamDirty(sid, payload);
          }}
          onStageCaps={onStageCaps}
        />
      </PipelineEditorFormShell>
    </Modal>
  );
}
