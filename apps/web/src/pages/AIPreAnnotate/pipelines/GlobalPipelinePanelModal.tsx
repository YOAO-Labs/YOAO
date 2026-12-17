import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { hasInput, INPUT_BBOX_PROMPT_ID, INPUT_CROP_ID } from "@/api/capabilityInputs";
import { useCapabilityInstances } from "@/api/mlCapabilities";
import type { ProjectPipeline, ProjectPipelineScope } from "@/api/projectPipelines";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { confirmDialog } from "@/components/ui/decisionDialog";
import type { PipelineSource, PipelineStagePayload } from "@/hooks/usePreannotation";
import {
  useCreateProjectPipeline,
  useDeleteProjectPipeline,
  useProjectPipeline,
  useUpdateProjectPipeline,
} from "@/hooks/useProjectPipelines";
import { useAuthStore } from "@/stores/authStore";
import { GlobalStageInspector, type GlobalModelOption } from "../components/GlobalStageInspector";
import type { RibbonStageNode } from "../components/PipelineRibbonComposer";
import { GEOMETRIC_TASKS, supportsFullImageInput } from "../components/usePreannotateConfig";
import { usePipelineComposer } from "../hooks/usePipelineComposer";
import {
  ROOT_SID,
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
import { PipelineTopologyRibbon } from "./PipelineTopologyRibbon";
import {
  clearPipelineDraft,
  downstreamStageSig,
  globalCreateDraftKey,
  globalEditDraftKey,
  hasPipelineDraft,
  readPipelineDraft,
  sourceStageSig,
  writePipelineDraft,
  type PipelineDraftInput,
} from "./pipelineDraftStore";
import {
  PIPELINE_SCOPE_LABELS,
  canCreatePublicPipeline,
  canEditPipeline,
  describePipelineError,
} from "./pipelinePresentation";

export type GlobalPipelinePanelState =
  | { mode: "view"; pipeline: ProjectPipeline }
  | { mode: "create"; fromId?: string | null }
  | { mode: "edit"; pipelineId: string; pipeline?: ProjectPipeline | null; returnToView?: boolean };

export interface GlobalPipelinePanelModalProps {
  panel: GlobalPipelinePanelState | null;
  onChangePanel: (next: GlobalPipelinePanelState | null) => void;
  onRequestApply: (pipeline: ProjectPipeline) => void;
  onRequestDuplicate: (pipeline: ProjectPipeline) => void;
}

export function GlobalPipelinePanelModal({
  panel,
  onChangePanel,
  onRequestApply,
  onRequestDuplicate,
}: GlobalPipelinePanelModalProps) {
  const me = useAuthStore((s) => s.user);
  const isSuperAdmin = canCreatePublicPipeline(me);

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
    const editDraftExists = hasPipelineDraft(globalEditDraftKey(pipeline.id));

    return (
      <Modal
        open
        onClose={() => onChangePanel(null)}
        width={780}
        title={pipeline.name}
        footer={
          <PipelineModalViewFooter
            pipeline={pipeline}
            mode="global"
            canEdit={editable}
            hasDraft={editDraftExists}
            onClose={() => onChangePanel(null)}
            onSwitchToEdit={() =>
              onChangePanel({
                mode: "edit",
                pipelineId: pipeline.id,
                pipeline,
                returnToView: true,
              })
            }
            onDuplicate={() => onRequestDuplicate(pipeline)}
            onApplyToProject={() => {
              onChangePanel(null);
              onRequestApply(pipeline);
            }}
          />
        }
      >
        <PipelineModalViewBody pipeline={pipeline} mode="global" />
      </Modal>
    );
  }

  return (
    <GlobalPipelineEditorModal
      key={panel.mode === "edit" ? `edit:${panel.pipelineId}` : `create:${panel.fromId ?? "blank"}`}
      mode={panel.mode}
      pipelineId={panel.mode === "edit" ? panel.pipelineId : undefined}
      initialPipeline={panel.mode === "edit" ? (panel.pipeline ?? null) : null}
      fromId={panel.mode === "create" ? (panel.fromId ?? null) : null}
      returnToView={panel.mode === "edit" ? Boolean(panel.returnToView) : false}
      isSuperAdmin={isSuperAdmin}
      onChangePanel={onChangePanel}
      onRequestApply={onRequestApply}
    />
  );
}

function GlobalPipelineEditorModal({
  mode,
  pipelineId,
  initialPipeline,
  fromId,
  returnToView,
  isSuperAdmin,
  onChangePanel,
  onRequestApply,
}: {
  mode: "create" | "edit";
  pipelineId?: string;
  initialPipeline: ProjectPipeline | null;
  fromId: string | null;
  returnToView: boolean;
  isSuperAdmin: boolean;
  onChangePanel: (next: GlobalPipelinePanelState | null) => void;
  onRequestApply: (pipeline: ProjectPipeline) => void;
}) {
  const me = useAuthStore((s) => s.user);
  const pushToast = useToastStore((s) => s.push);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const draftKey =
    mode === "edit" && pipelineId ? globalEditDraftKey(pipelineId) : globalCreateDraftKey(fromId);

  const targetPipelineId = mode === "edit" ? pipelineId : (fromId ?? undefined);
  const pipelineQ = useProjectPipeline(targetPipelineId, {
    enabled: Boolean(targetPipelineId),
  });
  const serverRecord = pipelineQ.data ?? (mode === "edit" ? initialPipeline : null);

  const capabilityInstancesQ = useCapabilityInstances();
  const createProjectPipeline = useCreateProjectPipeline();
  const updateProjectPipeline = useUpdateProjectPipeline();
  const deleteProjectPipeline = useDeleteProjectPipeline();

  const [pipelineName, setPipelineName] = useState("");
  const [pipelineScope, setPipelineScope] = useState<ProjectPipelineScope>(
    isSuperAdmin ? "public" : "private",
  );
  const [srcDataType, setSrcDataType] = useState<"image" | "video">("image");
  const [srcExecUnit, setSrcExecUnit] = useState<"video" | "frame">("video");
  const [sourcePayload, setSourcePayload] = useState<PipelineStagePayload | null>(null);
  const [loadedSourceSeed, setLoadedSourceSeed] = useState<PipelineStagePayload | null>(null);
  const [loadedDownstreamSeedBySid, setLoadedDownstreamSeedBySid] = useState<
    Record<string, PipelineStagePayload>
  >({});
  const [hydrationEpoch, setHydrationEpoch] = useState(0);
  const [isDirty, setIsDirty] = useState(false);
  const [restoredDraftAt, setRestoredDraftAt] = useState<number | null>(null);
  const [draftStaleNotice, setDraftStaleNotice] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [validationIssues, setValidationIssues] = useState<PipelineValidationIssue[]>([]);

  const initialStageJsonRef = useRef<Record<string, string>>({});
  const hydratedEmittedSidsRef = useRef<Set<string>>(new Set());
  const hydratedKeyRef = useRef("");
  const hydratingRef = useRef(false);
  const suppressFlushRef = useRef(false);
  const isDirtyRef = useRef(false);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  const globalModelOptions = useMemo<GlobalModelOption[]>(() => {
    const out: GlobalModelOption[] = [];
    for (const inst of capabilityInstancesQ.data?.instances ?? []) {
      for (const model of inst.models ?? []) {
        out.push({
          key: `${inst.backend_id}::${model.id}`,
          backendId: inst.backend_id,
          backendName: inst.name,
          model,
          disabled: inst.state === "error",
        });
      }
    }
    return out;
  }, [capabilityInstancesQ.data]);

  const downstreamPool = useMemo<GlobalModelOption[]>(
    () =>
      globalModelOptions.filter((o) => {
        const m = o.model;
        if (m.is_interactive || m.composition === "composite") return false;
        const prompts = m.supported_prompts ?? [];
        const requiresTextOnly = prompts.includes("text") && !prompts.includes("none");
        return (
          m.task === "classify" ||
          (m.task === "detect" && !requiresTextOnly) ||
          (m.task === "ocr" && hasInput(m.supported_inputs, INPUT_CROP_ID)) ||
          (m.task === "segment" &&
            (prompts.includes("bbox") || hasInput(m.supported_inputs, INPUT_BBOX_PROMPT_ID)))
        );
      }),
    [globalModelOptions],
  );

  const isVideo = srcDataType === "video";
  const isVideoTracking = isVideo && srcExecUnit === "video";
  const isVideoFrame = isVideo && srcExecUnit === "frame";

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
    stageCapsRef,
    hydrate: hydrateComposer,
    hydrateDraft,
    reset: resetComposer,
  } = usePipelineComposer({
    availableBackendCount: Math.max(2, globalModelOptions.length),
    hasCompatibleDownstream: !isVideo && downstreamPool.some((o) => !o.disabled),
    onWarn: (msg, sub) => pushToast({ msg, sub, kind: "warning" }),
    onCascadeDelete: (n) => pushToast({ msg: "已移除阶段", sub: `同步移除了 ${n} 个下游子阶段` }),
  });

  const applyServerHydration = useCallback(
    (sourceRecord: ProjectPipeline | null, isCopy: boolean) => {
      hydratingRef.current = true;
      hydratedEmittedSidsRef.current.clear();
      setRestoredDraftAt(null);
      setDraftStaleNotice(false);
      setNameError(null);
      setValidationIssues([]);

      if (!sourceRecord) {
        resetComposer();
        initialStageJsonRef.current = {};
        setPipelineName("");
        setPipelineScope(isSuperAdmin ? "public" : "private");
        setSrcDataType("image");
        setSrcExecUnit("video");
        setLoadedSourceSeed(null);
        setSourcePayload(null);
        setLoadedDownstreamSeedBySid({});
        setHydrationEpoch((n) => n + 1);
        setIsDirty(false);
        queueMicrotask(() => {
          hydratingRef.current = false;
        });
        return;
      }

      setPipelineName(isCopy ? `${sourceRecord.name}（副本）` : sourceRecord.name);
      setPipelineScope(isCopy ? "public" : sourceRecord.scope);
      const hydrated = hydrateComposer(sourceRecord.stages ?? []);
      const baseline: Record<string, string> = {};
      if (hydrated.sourceSeed) {
        baseline[SOURCE_SID] = sourceStageSig(hydrated.sourceSeed);
      }
      for (const [sid, seed] of Object.entries(hydrated.downstreamSeeds)) {
        baseline[sid] = downstreamStageSig(seed);
      }
      initialStageJsonRef.current = baseline;
      setHydrationEpoch((n) => n + 1);
      setLoadedSourceSeed(hydrated.sourceSeed);
      setSourcePayload(hydrated.sourceSeed);
      setLoadedDownstreamSeedBySid(hydrated.downstreamSeeds);
      if (
        hydrated.sourceSeed?.source?.data_type === "video" ||
        hydrated.sourceSeed?.task === "tracker"
      ) {
        setSrcDataType("video");
        setSrcExecUnit(hydrated.sourceSeed?.source?.execution_unit === "frame" ? "frame" : "video");
      } else {
        setSrcDataType("image");
      }
      setIsDirty(isCopy);
      queueMicrotask(() => {
        hydratingRef.current = false;
      });
    },
    [hydrateComposer, isSuperAdmin, resetComposer],
  );

  useEffect(() => {
    if (mode === "edit" && !serverRecord) return;
    if (mode === "create" && fromId && !pipelineQ.data) return;

    const hydrationKey = `${mode}:${targetPipelineId ?? "blank"}:${serverRecord?.updated_at ?? ""}`;
    if (hydratedKeyRef.current === hydrationKey) return;
    hydratedKeyRef.current = hydrationKey;

    const savedDraft = readPipelineDraft(draftKey);
    if (savedDraft) {
      hydratingRef.current = true;
      hydratedEmittedSidsRef.current.clear();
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
      setPipelineName(savedDraft.name);
      setPipelineScope(savedDraft.scope);
      setSrcDataType(savedDraft.srcDataType ?? "image");
      setSrcExecUnit(savedDraft.srcExecUnit ?? "video");
      setLoadedSourceSeed(savedDraft.sourceSeed);
      setSourcePayload(savedDraft.sourceSeed);
      setLoadedDownstreamSeedBySid(nonNullDownstream);
      setHydrationEpoch((n) => n + 1);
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

    applyServerHydration(
      mode === "edit" ? serverRecord : (pipelineQ.data ?? null),
      mode === "create" && Boolean(fromId),
    );
  }, [
    mode,
    serverRecord,
    fromId,
    pipelineQ.data,
    targetPipelineId,
    draftKey,
    hydrateDraft,
    applyServerHydration,
  ]);

  const buildDraftInput = useCallback((): PipelineDraftInput => {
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
      srcDataType,
      srcExecUnit,
      selectedSid,
      graph: stagesGraph,
      sourceSeed: sourcePayload,
      downstreamSeeds,
    };
  }, [
    stagesGraph,
    payloadBySid,
    serverRecord?.updated_at,
    pipelineName,
    pipelineScope,
    srcDataType,
    srcExecUnit,
    selectedSid,
    sourcePayload,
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
    applyServerHydration(mode === "edit" ? serverRecord : (pipelineQ.data ?? null), false);
    pushToast({ msg: "已放弃未保存草稿" });
    queueMicrotask(() => {
      suppressFlushRef.current = false;
    });
  };

  const markDirty = useCallback(() => {
    if (!hydratingRef.current) setIsDirty(true);
  }, []);

  const syncStageDirty = useCallback(
    (sid: string, sig: string) => {
      if (hydratingRef.current) return;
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

  const onSourceChange = useCallback(
    (payload: PipelineStagePayload | null) => {
      setSourcePayload(payload);
      onStageChange(SOURCE_SID, payload);
      if (payload != null) {
        syncStageDirty(SOURCE_SID, sourceStageSig(payload));
      }
    },
    [onStageChange, syncStageDirty],
  );

  const onSourceCaps = useCallback(
    (caps: Parameters<typeof onStageCaps>[1]) => onStageCaps(SOURCE_SID, caps),
    [onStageCaps],
  );

  const nameOfBackend = useCallback(
    (id?: string | null) => globalModelOptions.find((o) => o.backendId === id)?.backendName,
    [globalModelOptions],
  );

  const classesForSid = useCallback(
    (sid: string): string[] => {
      const payload = sid === SOURCE_SID ? sourcePayload : (payloadBySid[sid] ?? null);
      if (!payload?.ml_backend_id || !payload?.model_id) return [];
      const opt = globalModelOptions.find(
        (o) => o.key === `${payload.ml_backend_id}::${payload.model_id}`,
      );
      return (opt?.model.classes ?? []).map((c) => c.name);
    },
    [sourcePayload, payloadBySid, globalModelOptions],
  );

  const srcMeta = useMemo<PipelineSource>(
    () => ({
      kind: "dataset",
      data_type: srcDataType,
      execution_unit: isVideo ? srcExecUnit : undefined,
    }),
    [srcDataType, isVideo, srcExecUnit],
  );

  const sourcePool = useMemo(
    () =>
      globalModelOptions.filter((o) => {
        if (o.model.is_interactive) return false;
        if (isVideoTracking) return o.model.task === "tracker";
        if (!supportsFullImageInput(o.model)) return false;
        if (isVideoFrame) return o.model.task === "detect";
        return (
          GEOMETRIC_TASKS.includes(o.model.task ?? "") ||
          o.model.task === "ocr" ||
          o.model.task === "doc_layout"
        );
      }),
    [globalModelOptions, isVideoTracking, isVideoFrame],
  );

  const { stageNumberBySid } = useMemo(() => computeTopologicalOrder(stagesGraph), [stagesGraph]);

  const ribbonNodes = useMemo<RibbonStageNode[]>(() => {
    const srcOption = sourcePayload
      ? globalModelOptions.find(
          (o) => o.key === `${sourcePayload.ml_backend_id}::${sourcePayload.model_id}`,
        )
      : null;
    const srcShape = sourceNodeShape(srcMeta, srcOption?.model);
    return stagesGraph.map<RibbonStageNode>((e) => {
      if (e.parentSid == null) {
        return {
          sid: e.sid,
          parentSid: null,
          stageNumber: null,
          role: { label: "数据源", variant: "accent", icon: "box" },
          detail: srcShape.sourceTypeLabel,
          runState: "pending",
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
        return {
          sid: e.sid,
          parentSid: e.parentSid,
          stageNumber: 0,
          role: srcShape.role,
          detail: srcOption?.model.display_name ?? "未选择源模型",
          runState: "pending",
          producesGeometry: true,
          canAddChild: !isVideo && canAddChildAt(e.sid),
          conflict: false,
          ready: !!sourcePayload,
          backendName: srcOption?.backendName,
          modelId: srcOption?.model.id,
          taskType: srcOption?.model.task,
          warning: stageWarning(sourcePayload, stageCapsRef.current[SOURCE_SID]),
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
        backendName: nameOfBackend(p?.ml_backend_id),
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
    sourcePayload,
    srcMeta,
    stagesGraph,
    payloadBySid,
    stageNumberBySid,
    canAddChildAt,
    conflictInfo,
    nameOfBackend,
    globalModelOptions,
    stageCapsRef,
    isVideo,
  ]);

  const nodeBySid = useMemo(() => new Map(ribbonNodes.map((n) => [n.sid, n])), [ribbonNodes]);

  useEffect(() => {
    if (!stagesGraph.some((e) => e.sid === selectedSid)) {
      setSelectedSid(SOURCE_SID);
    }
  }, [selectedSid, stagesGraph, setSelectedSid]);

  const selectedNode = nodeBySid.get(selectedSid) ?? nodeBySid.get(SOURCE_SID) ?? ribbonNodes[0];
  const activeSid = selectedNode?.sid ?? SOURCE_SID;
  const hasDownstreamCards = stagesGraph.some((e) => e.parentSid != null && e.sid !== SOURCE_SID);
  const singleStageLockedReason = isVideo
    ? "视频模态（整段追踪与逐帧检测）当前固定单阶段运行，暂不支持挂载下游裁剪阶段"
    : null;

  const lineageText = useMemo(() => {
    const chain: string[] = [];
    let cur: string | null = activeSid;
    const guard = new Set<string>();
    while (cur && !guard.has(cur)) {
      guard.add(cur);
      const n = nodeBySid.get(cur);
      if (!n) break;
      if (n.sid === ROOT_SID) {
        chain.unshift(`数据源（${n.sourceTypeLabel ?? "图像"}）`);
      } else {
        const num = n.stageNumber != null ? `#${n.stageNumber + 1}` : "";
        chain.unshift(`${num} ${n.role.label}`.trim());
      }
      cur = n.parentSid;
    }
    return chain.join(" → ");
  }, [activeSid, nodeBySid]);

  const validParentsForChild = (childSid: string): Array<{ sid: string; label: string }> => {
    const currentParent = stagesGraph.find((e) => e.sid === childSid)?.parentSid ?? SOURCE_SID;
    const candidates: Array<{ sid: string; label: string }> = [];
    for (const n of ribbonNodes) {
      if (n.sid === ROOT_SID || n.sid === childSid) continue;
      if (n.sid === currentParent || canReparentConn(childSid, n.sid)) {
        const num = n.stageNumber != null ? `#${n.stageNumber + 1}` : "#1";
        candidates.push({
          sid: n.sid,
          label: `${num} ${n.role.label}（${n.detail || "未命名"}）`,
        });
      }
    }
    return candidates;
  };

  const allWarnings = useMemo(() => {
    const out: string[] = [];
    if (hasKeyConflict) {
      out.push(
        `多个下游阶段写入同名属性键（${Array.from(conflictInfo.displayFinals).join("、")}），保存前请为对应阶段补充「属性键前缀」。`,
      );
    }
    const srcWarn = stageWarning(sourcePayload, stageCapsRef.current[SOURCE_SID]);
    if (srcWarn) out.push(`阶段 #1：${srcWarn}`);
    for (const e of stagesGraph) {
      if (e.parentSid == null || e.sid === SOURCE_SID) continue;
      const w = stageWarning(payloadBySid[e.sid], stageCapsRef.current[e.sid]);
      const num = (stageNumberBySid[e.sid] ?? 1) + 1;
      if (w) out.push(`阶段 #${num}：${w}`);
    }
    return out;
  }, [
    hasKeyConflict,
    conflictInfo.displayFinals,
    sourcePayload,
    stagesGraph,
    payloadBySid,
    stageNumberBySid,
    stageCapsRef,
  ]);

  const validateAndSerialize = () => {
    const issues: PipelineValidationIssue[] = [];
    const trimmedName = pipelineName.trim();
    if (!trimmedName) {
      setNameError("请输入编排名称");
      issues.push({ id: "name", message: "请填写编排名称" });
    } else {
      setNameError(null);
    }

    if (!sourcePayload) {
      issues.push({ id: "source", message: "阶段 #1 尚未选择源模型", sid: SOURCE_SID });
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
        message: `存在同名属性键冲突（${Array.from(conflictInfo.displayFinals).join("、")}），请补充「属性键前缀」区分`,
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
      sourceStage: {
        ...sourcePayload!,
        source: srcMeta,
      },
      downstreamBySid: payloadBySid,
    });
    if (!serialized) {
      setValidationIssues([{ id: "serialize", message: "编排阶段结构不完整，请核对各阶段配置" }]);
      return null;
    }
    return { name: trimmedName, stages: serialized.stages };
  };

  const handleSave = async (action: "create" | "update") => {
    const validated = validateAndSerialize();
    if (!validated) return;

    try {
      if (action === "update" && serverRecord) {
        const updated = await updateProjectPipeline.mutateAsync({
          id: serverRecord.id,
          payload: {
            name: validated.name,
            scope: pipelineScope,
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
        onChangePanel(returnToView ? { mode: "view", pipeline: updated } : null);
        return;
      }

      const created = await createProjectPipeline.mutateAsync({
        name: validated.name,
        scope: "public",
        project_id: null,
        organization_id: null,
        stages: validated.stages,
        is_default: false,
      });
      suppressFlushRef.current = true;
      clearPipelineDraft(draftKey);
      setIsDirty(false);
      pushToast({
        msg: "已创建全局编排",
        sub: `${created.name} · ${created.stages.length} 阶段`,
        kind: "success",
      });
      onChangePanel(null);
    } catch (err) {
      pushToast({
        msg: action === "update" ? "保存修改失败" : "创建编排失败",
        sub: describePipelineError(err),
        kind: "warning",
      });
    }
  };

  const handleDeleteCurrent = async () => {
    if (!serverRecord) return;
    const confirmed = await confirmDialog({
      tone: "danger",
      title: `删除编排「${serverRecord.name}」`,
      description: "删除后无法恢复该编排配置，不影响历史已生成的预标结果。",
      details: `可见范围：${PIPELINE_SCOPE_LABELS[serverRecord.scope]} · ${serverRecord.stages.length} 个阶段`,
      confirmLabel: "删除编排",
    });
    if (!confirmed) return;

    try {
      await deleteProjectPipeline.mutateAsync(serverRecord.id);
      suppressFlushRef.current = true;
      clearPipelineDraft(draftKey);
      setIsDirty(false);
      pushToast({ msg: "已删除编排", sub: serverRecord.name, kind: "success" });
      onChangePanel(null);
    } catch (err) {
      pushToast({
        msg: "删除编排失败",
        sub: describePipelineError(err),
        kind: "warning",
      });
    }
  };

  const loadedPipeline = mode === "edit" ? serverRecord : null;
  const canEditCurrent =
    mode === "create"
      ? isSuperAdmin
      : loadedPipeline != null && canEditPipeline(loadedPipeline, me);
  const readOnly = mode === "edit" && loadedPipeline != null && !canEditCurrent;

  const allowedScopes: ProjectPipelineScope[] =
    mode === "edit" && loadedPipeline ? [loadedPipeline.scope] : ["public"];

  const overflowActions: PipelineEditorOverflowAction[] = [];
  if (mode === "edit" && loadedPipeline) {
    if (isSuperAdmin) {
      overflowActions.push({
        id: "save-as-copy",
        label: "另存为新公共模板",
        icon: "copy",
        onSelect: () => void handleSave("create"),
      });
    }
    overflowActions.push({
      id: "apply",
      label: "套用到项目",
      icon: "sparkles",
      onSelect: () => {
        if (isDirtyRef.current && !suppressFlushRef.current) {
          writePipelineDraft(draftKey, buildDraftInputRef.current());
        }
        onChangePanel(null);
        onRequestApply(loadedPipeline);
      },
    });
    if (!readOnly) {
      overflowActions.push({
        id: "delete",
        label: "删除编排",
        icon: "trash",
        danger: true,
        disabled: deleteProjectPipeline.isPending,
        onSelect: () => void handleDeleteCurrent(),
      });
    }
  }

  const saving = createProjectPipeline.isPending || updateProjectPipeline.isPending;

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

  if (mode === "create" && !isSuperAdmin) {
    return (
      <Modal
        open
        onClose={handleCloseModal}
        width={560}
        title="仅超级管理员可新建全局公共编排"
        footer={
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="default" onClick={handleCloseModal}>
              知道了
            </Button>
          </div>
        }
      >
        <p className="text-sm text-muted-foreground">
          请返回编排库点击「选择项目新建编排」，进入具体项目内新建并管理项目私有编排。
        </p>
      </Modal>
    );
  }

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
                ? "复制为新公共编排"
                : "新建编排"
              : `编辑编排：${loadedPipeline?.name ?? ""}`
          }
          modeBadge={mode === "create" ? "新建模式" : "编辑模式"}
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
          primaryActionLabel={mode === "create" ? "创建编排" : "保存修改"}
          primaryActionLoading={saving}
          primaryActionDisabled={readOnly}
          onPrimaryAction={() => void handleSave(mode === "edit" ? "update" : "create")}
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
            ? "你当前没有覆盖修改此编排的权限，可点击「套用到项目」或在项目内复制修改。"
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
        validationIssues={validationIssues}
        onFocusStage={(sid) => setSelectedSid(sid)}
        warnings={allWarnings}
      >
        <div className="flex flex-col gap-4">
          <PipelineTopologyRibbon
            ariaLabel="全局编排拓扑步骤条"
            stagesGraph={stagesGraph}
            nodes={ribbonNodes}
            activeSid={activeSid}
            onSelectSid={setSelectedSid}
            onAddChild={(parentSid) => {
              addStage(parentSid);
              markDirty();
            }}
            onRemoveStage={(sid) => {
              removeStage(sid);
              markDirty();
            }}
            readOnly={readOnly}
            singleStageLockedReason={singleStageLockedReason}
            emptyDownstreamHint={
              !downstreamPool.some((o) => !o.disabled)
                ? "当前平台暂无兼容裁剪图或框提示的下游原子模型"
                : null
            }
            workbenchTitle={
              activeSid === ROOT_SID
                ? "数据源 · 适用模态与模型池"
                : activeSid === SOURCE_SID
                  ? "阶段 #1 · 源阶段模型配置"
                  : `阶段 #${(selectedNode?.stageNumber ?? 1) + 1} · 下游节点配置`
            }
            lineageText={lineageText}
            selectedNode={selectedNode}
          />

          {activeSid === ROOT_SID && (
            <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">1. 数据模态</span>
                <SegmentedControl
                  aria-label="全局编排数据模态"
                  value={srcDataType}
                  onValueChange={(v) => {
                    const next = (v as "image" | "video") || "image";
                    if (next === srcDataType) return;
                    setSrcDataType(next);
                    setSourcePayload(null);
                    setLoadedSourceSeed(null);
                    onStageChange(SOURCE_SID, null);
                    if (next === "video") {
                      for (const e of stagesGraph) {
                        if (e.parentSid != null && e.sid !== SOURCE_SID) removeStage(e.sid);
                      }
                    }
                    setHydrationEpoch((n) => n + 1);
                    markDirty();
                  }}
                >
                  <SegmentedControlItem value="image">静态图像</SegmentedControlItem>
                  <SegmentedControlItem value="video">视频序列</SegmentedControlItem>
                </SegmentedControl>
                <p className="text-xs text-muted-foreground">
                  套用到具体项目时将按模态过滤，仅展示匹配当前项目数据类型的编排模板。
                </p>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {isVideo ? "2. 视频执行单位" : "2. 平台模型池"}
                </span>
                {isVideo ? (
                  <>
                    <SegmentedControl
                      aria-label="全局视频执行单位"
                      value={srcExecUnit}
                      onValueChange={(v) => {
                        const next = (v as "video" | "frame") || "video";
                        if (next === srcExecUnit) return;
                        setSrcExecUnit(next);
                        setSourcePayload(null);
                        setLoadedSourceSeed(null);
                        onStageChange(SOURCE_SID, null);
                        setHydrationEpoch((n) => n + 1);
                        markDirty();
                      }}
                    >
                      <SegmentedControlItem value="video">整段追踪</SegmentedControlItem>
                      <SegmentedControlItem value="frame">逐帧检测</SegmentedControlItem>
                    </SegmentedControl>
                    <p className="text-xs text-muted-foreground">
                      {isVideoTracking
                        ? "整段追踪模式可选支持批量追踪的模型，产出跨帧轨迹。"
                        : "逐帧检测模式按项目抽帧采样策略逐帧执行整图检测。"}
                    </p>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground tabular-nums">
                    当前平台已发现 {sourcePool.length} 个可用整图源模型、{downstreamPool.length}{" "}
                    个兼容裁剪图或框提示的下游原子模型。
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">3. 下一步</span>
                <p className="text-xs text-muted-foreground">
                  前往阶段 #1 选择源阶段模型；完成后点击右下角保存即可沉淀到编排库。
                </p>
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    onClick={() => setSelectedSid(SOURCE_SID)}
                  >
                    前往阶段 #1 配置源模型
                  </Button>
                </div>
              </div>
            </div>
          )}

          <GlobalStageInspector
            key={`${hydrationEpoch}:${loadedPipeline?.id ?? fromId ?? "source-new"}`}
            kind="source"
            stageIndex={0}
            pool={sourcePool}
            isLoadingPool={capabilityInstancesQ.isLoading}
            value={sourcePayload ?? loadedSourceSeed}
            onChange={onSourceChange}
            onCaps={onSourceCaps}
            warning={stageWarning(sourcePayload, stageCapsRef.current[SOURCE_SID])}
            hidden={activeSid !== SOURCE_SID}
            displayIndex={1}
            layoutMode="three-col"
            hideHeader
          />

          {stagesGraph.map((e) => {
            if (e.parentSid == null || e.sid === SOURCE_SID) return null;
            const stageNum = stageNumberBySid[e.sid] ?? 1;
            const parentStageNum = stageNumberBySid[e.parentSid] ?? 0;
            return (
              <GlobalStageInspector
                key={`${hydrationEpoch}:${e.sid}`}
                kind="stage"
                stageIndex={stageNum}
                parentStageIndex={parentStageNum}
                parentSid={e.parentSid}
                validParentOptions={validParentsForChild(e.sid)}
                onReparentStage={(newParentSid) => {
                  onReparent(e.sid, newParentSid);
                  markDirty();
                }}
                pool={downstreamPool}
                isLoadingPool={capabilityInstancesQ.isLoading}
                parentClasses={classesForSid(e.parentSid)}
                value={payloadBySid[e.sid] ?? loadedDownstreamSeedBySid[e.sid] ?? null}
                onChange={(payload) => {
                  onStageChange(e.sid, payload);
                  if (payload != null) {
                    syncStageDirty(e.sid, downstreamStageSig(payload));
                  }
                }}
                onCaps={(c) => onStageCaps(e.sid, c)}
                conflictKeys={conflictInfo.perCard[e.sid]}
                warning={stageWarning(payloadBySid[e.sid], stageCapsRef.current[e.sid])}
                hidden={activeSid !== e.sid}
                displayIndex={stageNum + 1}
                layoutMode="three-col"
                hideHeader
              />
            );
          })}
        </div>
      </PipelineEditorFormShell>
    </Modal>
  );
}
