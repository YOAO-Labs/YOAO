import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import { hasInput, INPUT_BBOX_PROMPT_ID, INPUT_CROP_ID } from "@/api/capabilityInputs";
import { useCapabilityInstances } from "@/api/mlCapabilities";
import {
  projectPipelinesApi,
  type ProjectPipeline,
  type ProjectPipelineScope,
} from "@/api/projectPipelines";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { useAIPreProjectSummary } from "@/hooks/useBulkPreannotateActions";
import type { PipelineSource, PipelineStagePayload } from "@/hooks/usePreannotation";
import {
  useCreateProjectPipeline,
  useDeleteProjectPipeline,
  useProjectPipelines,
  useUpdateProjectPipeline,
} from "@/hooks/useProjectPipelines";
import { useQueryClient } from "@tanstack/react-query";
import { GlobalStageInspector, type GlobalModelOption } from "./components/GlobalStageInspector";
import type { RibbonStageNode } from "./components/PipelineRibbonComposer";
import { GEOMETRIC_TASKS, supportsFullImageInput } from "./components/usePreannotateConfig";
import { usePipelineComposer } from "./hooks/usePipelineComposer";
import {
  ROOT_SID,
  SOURCE_SID,
  classFilterText,
  computeTopologicalOrder,
  depthBySid,
  detailOf,
  producesGeometry,
  roiText,
  roleOf,
  serializePipelineStagesTopologically,
  sourceNodeShape,
  stageWarning,
  variantText,
} from "./utils/pipelineGraph";

const SCOPE_LABELS: Record<ProjectPipelineScope, string> = {
  private: "项目私有",
  organization: "组织共享",
  public: "全局公共",
};

type ScopeFilter = "all" | "public" | "organization" | "private";
type ModalityFilter = "all" | "image" | "video";

function describePipelineError(error: unknown): string {
  const detailRaw = (error as { detailRaw?: unknown })?.detailRaw;
  if (
    detailRaw &&
    typeof detailRaw === "object" &&
    "unenabled_backends" in detailRaw &&
    Array.isArray((detailRaw as { unenabled_backends?: unknown }).unenabled_backends)
  ) {
    const ids = (detailRaw as { unenabled_backends: string[] }).unenabled_backends;
    return `目标项目尚未启用编排所需的模型服务: ${ids.join("、")}`;
  }
  return (error as Error)?.message ?? "操作失败";
}

function resolvePipelineModality(p: ProjectPipeline): {
  kind: "image" | "video";
  label: string;
} {
  const root = p.stages.find((s) => s.parent_stage == null) ?? p.stages[0];
  const dt = root?.source?.data_type;
  const unit = root?.source?.execution_unit;
  if (dt === "video" || root?.task === "tracker") {
    return {
      kind: "video",
      label: unit === "frame" ? "视频 · 逐帧检测" : "视频 · 整段追踪",
    };
  }
  return { kind: "image", label: "图像" };
}

export default function GlobalPipelineLibraryPage() {
  const pushToast = useToastStore((s) => s.push);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const nameInputId = useId();
  const scopeSelectId = useId();
  const librarySearchId = useId();
  const applyProjectSelectId = useId();
  const applyProjectHintId = useId();

  const createProjectPipeline = useCreateProjectPipeline();
  const updateProjectPipeline = useUpdateProjectPipeline();
  const deleteProjectPipeline = useDeleteProjectPipeline();
  const capabilityInstancesQ = useCapabilityInstances();
  const projectPipelinesQ = useProjectPipelines(undefined);
  const projectsSummaryQ = useAIPreProjectSummary();

  const [pipelineName, setPipelineName] = useState("");
  const [loadedPipeline, setLoadedPipeline] = useState<ProjectPipeline | null>(null);
  const [pipelineScope, setPipelineScope] = useState<ProjectPipelineScope>("public");

  const [libraryKeyword, setLibraryKeyword] = useState("");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [modalityFilter, setModalityFilter] = useState<ModalityFilter>("all");

  const [applyTargetPipeline, setApplyTargetPipeline] = useState<ProjectPipeline | null>(null);
  const [applyProjectId, setApplyProjectId] = useState("");
  const [applyingToProject, setApplyingToProject] = useState(false);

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

  const [srcDataType, setSrcDataType] = useState<"image" | "video">("image");
  const [srcExecUnit, setSrcExecUnit] = useState<"video" | "frame">("video");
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
    reset: resetComposer,
  } = usePipelineComposer({
    availableBackendCount: Math.max(2, globalModelOptions.length),
    hasCompatibleDownstream: !isVideo && downstreamPool.some((o) => !o.disabled),
    onWarn: (msg, sub) => pushToast({ msg, sub, kind: "warning" }),
    onCascadeDelete: (n) => pushToast({ msg: "已移除阶段", sub: `同步移除了 ${n} 个下游子阶段` }),
  });

  const [sourcePayload, setSourcePayload] = useState<PipelineStagePayload | null>(null);
  const [hydrationEpoch, setHydrationEpoch] = useState(0);
  const [loadedSourceSeed, setLoadedSourceSeed] = useState<PipelineStagePayload | null>(null);
  const [loadedDownstreamSeedBySid, setLoadedDownstreamSeedBySid] = useState<
    Record<string, PipelineStagePayload>
  >({});

  const onSourceChange = useCallback(
    (payload: PipelineStagePayload | null) => {
      setSourcePayload(payload);
      onStageChange(SOURCE_SID, payload);
    },
    [onStageChange],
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
  const depths = useMemo(() => depthBySid(stagesGraph), [stagesGraph]);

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
  const depthColumns = useMemo(() => {
    const grouped = new Map<number, RibbonStageNode[]>();
    for (const node of ribbonNodes) {
      const d = depths[node.sid] ?? 0;
      const list = grouped.get(d) ?? [];
      list.push(node);
      grouped.set(d, list);
    }
    return Array.from(grouped.entries())
      .sort(([a], [b]) => a - b)
      .map(([depth, items]) => ({
        depth,
        items: items.slice().sort((a, b) => (a.stageNumber ?? -1) - (b.stageNumber ?? -1)),
      }));
  }, [ribbonNodes, depths]);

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
    const srcWarn = stageWarning(sourcePayload, stageCapsRef.current[SOURCE_SID]);
    if (srcWarn) out.push(`阶段 #1: ${srcWarn}`);
    for (const e of stagesGraph) {
      if (e.parentSid == null || e.sid === SOURCE_SID) continue;
      const w = stageWarning(payloadBySid[e.sid], stageCapsRef.current[e.sid]);
      const num = (stageNumberBySid[e.sid] ?? 1) + 1;
      if (w) out.push(`阶段 #${num}: ${w}`);
    }
    return out;
  }, [sourcePayload, stagesGraph, payloadBySid, stageNumberBySid, stageCapsRef]);

  const savePipeline = async (mode: "create" | "update") => {
    const name = pipelineName.trim();
    if (!name) {
      pushToast({ msg: "请输入编排模板名称", kind: "warning" });
      return;
    }
    if (!sourcePayload) {
      pushToast({ msg: "请先为阶段 #1 选择源模型", kind: "warning" });
      return;
    }
    if (hasDownstreamCards && !allDownstreamReady) {
      pushToast({ msg: "下游阶段尚未全部配齐", sub: "请检查待配置的下游阶段", kind: "warning" });
      return;
    }
    if (hasKeyConflict) {
      pushToast({
        msg: "存在同名属性键冲突",
        sub: `冲突键: ${Array.from(conflictInfo.displayFinals).join("、")}，请填写属性键前缀区分`,
        kind: "warning",
      });
      return;
    }

    const serialized = serializePipelineStagesTopologically({
      stagesGraph,
      sourceStage: {
        ...sourcePayload,
        source: srcMeta,
      },
      downstreamBySid: payloadBySid,
    });
    if (!serialized) {
      pushToast({ msg: "流水线序列化失败", sub: "请检查各阶段完整性", kind: "warning" });
      return;
    }

    try {
      if (mode === "update" && loadedPipeline) {
        const updated = await updateProjectPipeline.mutateAsync({
          id: loadedPipeline.id,
          payload: {
            name,
            scope: pipelineScope,
            stages: serialized.stages,
          },
        });
        setLoadedPipeline(updated);
        pushToast({
          msg: "已覆盖更新编排模板",
          sub: `${updated.name} · ${updated.stages.length} 阶段`,
          kind: "success",
        });
        return;
      }

      const created = await createProjectPipeline.mutateAsync({
        name,
        scope: "public",
        project_id: null,
        organization_id: null,
        stages: serialized.stages,
        is_default: false,
      });
      setLoadedPipeline(created);
      setPipelineScope(created.scope);
      pushToast({
        msg: "已保存为全局公共编排",
        sub: `${created.name} · ${serialized.stages.length} 阶段`,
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

  const resetToBlank = () => {
    resetComposer();
    setHydrationEpoch((n) => n + 1);
    setLoadedPipeline(null);
    setPipelineName("");
    setPipelineScope("public");
    setLoadedSourceSeed(null);
    setSourcePayload(null);
    setLoadedDownstreamSeedBySid({});
  };

  const loadFromPipeline = useCallback(
    (p: ProjectPipeline) => {
      setLoadedPipeline(p);
      setPipelineName(p.name);
      setPipelineScope(p.scope);
      const stages = p.stages ?? [];
      const hydrated = hydrateComposer(stages);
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
      pushToast({
        msg: "已加载至编排工作台",
        sub: `${p.name} · ${stages.length} 阶段`,
        kind: "success",
      });
    },
    [hydrateComposer, pushToast],
  );

  const onDeletePipeline = (id: string, name: string) => {
    deleteProjectPipeline.mutate(id, {
      onSuccess: () => {
        if (loadedPipeline?.id === id) resetToBlank();
        pushToast({ msg: "已删除编排模板", sub: name, kind: "success" });
      },
      onError: (e) =>
        pushToast({
          msg: "删除编排模板失败",
          sub: (e as Error).message,
          kind: "warning",
        }),
    });
  };

  const allPipelines = useMemo(() => projectPipelinesQ.data ?? [], [projectPipelinesQ.data]);
  const filteredPipelines = useMemo(() => {
    const q = libraryKeyword.trim().toLowerCase();
    return allPipelines.filter((p) => {
      if (scopeFilter !== "all" && p.scope !== scopeFilter) return false;
      const mod = resolvePipelineModality(p);
      if (modalityFilter !== "all" && mod.kind !== modalityFilter) return false;
      if (!q) return true;
      const stageModels = p.stages.map((s) => `${s.model_id ?? ""} ${s.task ?? ""}`).join(" ");
      return p.name.toLowerCase().includes(q) || stageModels.toLowerCase().includes(q);
    });
  }, [allPipelines, scopeFilter, modalityFilter, libraryKeyword]);

  const eligibleProjects = useMemo(() => {
    const items = projectsSummaryQ.data?.items ?? [];
    if (!applyTargetPipeline) return items;
    const targetMod = resolvePipelineModality(applyTargetPipeline);
    return items.filter((proj) => {
      if (!proj.data_type) return true;
      if (targetMod.kind === "video") return proj.data_type === "video";
      return proj.data_type !== "video" && proj.data_type !== "lidar";
    });
  }, [projectsSummaryQ.data?.items, applyTargetPipeline]);

  useEffect(() => {
    if (!applyTargetPipeline) return;
    if (!applyProjectId || !eligibleProjects.some((p) => p.project_id === applyProjectId)) {
      setApplyProjectId(eligibleProjects[0]?.project_id ?? "");
    }
  }, [applyTargetPipeline, applyProjectId, eligibleProjects]);

  const confirmApplyToProject = async (andNavigate: boolean) => {
    if (!applyTargetPipeline || !applyProjectId) return;
    setApplyingToProject(true);
    try {
      await projectPipelinesApi.apply(applyProjectId, {
        pipeline_id: applyTargetPipeline.id,
        set_default: true,
      });
      void queryClient.invalidateQueries({ queryKey: ["project-pipelines"] });
      void queryClient.invalidateQueries({ queryKey: ["project", applyProjectId] });
      pushToast({
        msg: "已套用为目标项目默认编排",
        sub: applyTargetPipeline.name,
        kind: "success",
      });
      const destId = applyProjectId;
      setApplyTargetPipeline(null);
      if (andNavigate) {
        navigate(`/projects/${destId}/preannotate/run`);
      }
    } catch (err) {
      pushToast({
        msg: "套用到项目失败",
        sub: describePipelineError(err),
        kind: "warning",
      });
    } finally {
      setApplyingToProject(false);
    }
  };

  const totalModelStages = ribbonNodes.filter((n) => n.sid !== ROOT_SID).length;

  return (
    <div className="flex flex-col gap-6">
      <section aria-label="编排编辑器" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border pb-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor={nameInputId} className="text-xs font-medium text-muted-foreground">
                编排模板名称
              </label>
              <input
                id={nameInputId}
                type="text"
                value={pipelineName}
                onChange={(e) => setPipelineName(e.target.value)}
                placeholder="例如 道路目标检测 → 车辆属性识别"
                className="h-(--sc-ctrl-h-sm) w-64 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={scopeSelectId} className="text-xs font-medium text-muted-foreground">
                可见范围
              </label>
              <select
                id={scopeSelectId}
                value={loadedPipeline ? pipelineScope : "public"}
                disabled={!loadedPipeline || loadedPipeline.scope !== "public"}
                onChange={(e) => setPipelineScope(e.target.value as ProjectPipelineScope)}
                className="h-(--sc-ctrl-h-sm) rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground disabled:opacity-75"
              >
                <option value="public">全局公共</option>
                {loadedPipeline?.scope === "organization" && (
                  <option value="organization">组织共享</option>
                )}
                {loadedPipeline?.scope === "private" && <option value="private">项目私有</option>}
              </select>
            </div>

            {loadedPipeline && (
              <div className="flex h-(--sc-ctrl-h-sm) items-center gap-1.5 text-xs text-muted-foreground">
                <Badge variant="ai">正在编辑：{loadedPipeline.name}</Badge>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {loadedPipeline && (
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={
                  !sourcePayload ||
                  (hasDownstreamCards && !allDownstreamReady) ||
                  hasKeyConflict ||
                  updateProjectPipeline.isPending
                }
                onClick={() => void savePipeline("update")}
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
                !sourcePayload ||
                (hasDownstreamCards && !allDownstreamReady) ||
                hasKeyConflict ||
                createProjectPipeline.isPending
              }
              onClick={() => void savePipeline("create")}
            >
              <Icon name="save" size={12} />
              {loadedPipeline ? "另存为新公共编排" : "保存公共编排"}
            </Button>
            {(loadedPipeline || sourcePayload || hasDownstreamCards) && (
              <Button type="button" size="sm" variant="ghost" onClick={resetToBlank}>
                新建空白
              </Button>
            )}
          </div>
        </div>

        {(allWarnings.length > 0 || hasKeyConflict) && (
          <div
            role="status"
            className="flex flex-col gap-1 rounded-md bg-status-caution-soft p-(--sc-pad-box) text-xs text-status-caution"
          >
            {hasKeyConflict && (
              <div className="flex items-center gap-1.5 font-medium">
                <Icon name="warning" size={13} />
                <span>
                  多个下游阶段写入同名属性键（{Array.from(conflictInfo.displayFinals).join("、")}
                  ），保存前请为对应阶段补充「属性键前缀」。
                </span>
              </div>
            )}
            {allWarnings.map((w, idx) => (
              <div key={idx} className="flex items-center gap-1.5">
                <Icon name="warning" size={13} />
                <span>{w}</span>
              </div>
            ))}
          </div>
        )}

        <div
          role="region"
          aria-label="全局编排拓扑步骤条"
          className="flex flex-col gap-2.5 border-b border-border pb-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">拓扑流向</span>
              <span className="tabular-nums">
                共 {totalModelStages} 个推理阶段（上限 3 层深度）
              </span>
              {singleStageLockedReason && (
                <span className="text-status-caution">· {singleStageLockedReason}</span>
              )}
              {!singleStageLockedReason &&
                downstreamPool.length === 0 &&
                !capabilityInstancesQ.isLoading && (
                  <span>· 当前平台尚未注册支持裁剪图或框提示的下游模型</span>
                )}
            </div>
            {!singleStageLockedReason && selectedNode?.canAddChild && activeSid !== ROOT_SID && (
              <Button type="button" size="xs" variant="default" onClick={() => addStage(activeSid)}>
                <Icon name="plus" size={12} />
                在当前阶段后加子阶段
              </Button>
            )}
          </div>

          <div className="overflow-x-auto overscroll-contain pb-1">
            <div className="flex min-w-max items-center gap-2">
              {depthColumns.map((col, colIdx) => (
                <div key={col.depth} className="flex items-center gap-2">
                  {colIdx > 0 && (
                    <span className="shrink-0 text-muted-foreground" aria-hidden="true">
                      <Icon name="chevRight" size={14} />
                    </span>
                  )}
                  <div className="flex flex-col gap-2">
                    {col.items.map((node) => {
                      const isSelected = node.sid === activeSid;
                      const isRootSource = node.sid === ROOT_SID;
                      const stageLabel = isRootSource
                        ? "数据源"
                        : `#${(node.stageNumber ?? 0) + 1}`;
                      const parentNode = node.parentSid ? nodeBySid.get(node.parentSid) : null;
                      const parentNum =
                        parentNode && parentNode.sid !== ROOT_SID && parentNode.stageNumber != null
                          ? `#${parentNode.stageNumber + 1}`
                          : null;
                      const hasIssue = Boolean(node.warning) || node.conflict;
                      const allowPlus =
                        !singleStageLockedReason && node.canAddChild && !isRootSource;

                      return (
                        <div
                          key={node.sid}
                          className={
                            isSelected
                              ? "flex min-w-52 max-w-72 items-stretch rounded-md border border-foreground bg-accent/60 transition-colors"
                              : hasIssue
                                ? "flex min-w-52 max-w-72 items-stretch rounded-md border border-status-caution bg-background transition-colors hover:bg-muted/40"
                                : "flex min-w-52 max-w-72 items-stretch rounded-md border border-border bg-background transition-colors hover:bg-muted/40"
                          }
                        >
                          <button
                            type="button"
                            aria-current={isSelected ? "step" : undefined}
                            onClick={() => setSelectedSid(node.sid)}
                            className="flex min-w-0 flex-1 flex-col gap-1 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-left"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={
                                    isRootSource
                                      ? "text-xs font-semibold text-muted-foreground"
                                      : "font-mono text-xs font-semibold text-foreground"
                                  }
                                >
                                  {stageLabel}
                                </span>
                                <Badge variant={node.role.variant}>{node.role.label}</Badge>
                                {node.dropsBoxOnFailure && (
                                  <Badge variant="warning">失败丢框</Badge>
                                )}
                              </div>
                              {!isRootSource &&
                                (hasIssue ? (
                                  <Badge variant="warning">需检查</Badge>
                                ) : !node.ready ? (
                                  <Badge variant="outline">待配置</Badge>
                                ) : (
                                  <Badge variant="success">就绪</Badge>
                                ))}
                            </div>

                            <div className="truncate text-xs text-muted-foreground">
                              {isRootSource ? (
                                <span>
                                  {node.sourceTypeLabel ?? "图像"}
                                  {node.executionUnitLabel ? ` · ${node.executionUnitLabel}` : ""}
                                </span>
                              ) : (
                                <span>
                                  {node.backendName ? `${node.backendName} · ` : ""}
                                  {node.detail || "未选择模型"}
                                </span>
                              )}
                            </div>

                            {(parentNum || node.classFilter) && !isRootSource && (
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                {parentNum && (
                                  <span>
                                    承接 <span className="font-mono">{parentNum}</span>
                                  </span>
                                )}
                                {node.classFilter && <span>· {node.classFilter}</span>}
                              </div>
                            )}
                          </button>

                          {allowPlus && (
                            <div className="flex items-center border-l border-border px-1.5">
                              <button
                                type="button"
                                aria-label={`在阶段 ${stageLabel} 后新增子阶段`}
                                title="在此阶段后新增下游子阶段"
                                onClick={() => addStage(node.sid)}
                                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                              >
                                <Icon name="plus" size={12} />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-4 pt-1">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
            <div className="flex flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  {activeSid === ROOT_SID
                    ? "数据源与目标模态"
                    : activeSid === SOURCE_SID
                      ? "阶段 #1 · 源阶段模型工作台"
                      : `阶段 #${(selectedNode?.stageNumber ?? 1) + 1} · 下游分支工作台`}
                </h2>
                {selectedNode && (
                  <Badge variant={selectedNode.role.variant}>{selectedNode.role.label}</Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">{lineageText}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!singleStageLockedReason && selectedNode?.canAddChild && activeSid !== ROOT_SID && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => addStage(activeSid)}
                >
                  <Icon name="plus" size={12} />
                  新建下游子阶段
                </Button>
              )}
              {activeSid !== ROOT_SID && activeSid !== SOURCE_SID && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => removeStage(activeSid)}
                >
                  <Icon name="trash" size={12} />
                  删除此阶段
                </Button>
              )}
            </div>
          </div>

          {activeSid === ROOT_SID && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-start">
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">1. 适用数据模态</span>
                <SegmentedControl
                  aria-label="编排适用数据类型"
                  value={srcDataType}
                  onValueChange={(v) => {
                    const next = (v as "image" | "video") || "image";
                    setSrcDataType(next);
                  }}
                >
                  <SegmentedControlItem value="image" className="h-(--sc-ctrl-h-sm)">
                    图像项目
                  </SegmentedControlItem>
                  <SegmentedControlItem value="video" className="h-(--sc-ctrl-h-sm)">
                    视频项目
                  </SegmentedControlItem>
                </SegmentedControl>
                <p className="text-xs text-muted-foreground">
                  图像编排支持最多 3 层级联裁剪与框转分割；视频编排保存单阶段追踪或逐帧检测配置。
                </p>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {isVideo ? "2. 视频执行单位" : "2. 全局可用模型概览"}
                </span>
                {isVideo ? (
                  <>
                    <SegmentedControl
                      aria-label="视频编排执行单位"
                      value={srcExecUnit}
                      onValueChange={(v) => setSrcExecUnit((v as "video" | "frame") || "video")}
                    >
                      <SegmentedControlItem value="video" className="h-(--sc-ctrl-h-sm)">
                        整段序列追踪
                      </SegmentedControlItem>
                      <SegmentedControlItem value="frame" className="h-(--sc-ctrl-h-sm)">
                        逐帧图像检测
                      </SegmentedControlItem>
                    </SegmentedControl>
                    <p className="text-xs text-muted-foreground">
                      {isVideoTracking
                        ? "源阶段仅列出多目标追踪（tracker）模型，产出跨帧轨迹。"
                        : "源阶段列出 2D 目标检测模型，按项目抽帧配置逐帧产出单帧框。"}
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
                  点击拓扑条中的「#1」选择源阶段模型；完成后可直接保存为公共模板并一键套用到任意项目。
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
            key={`${hydrationEpoch}:${loadedPipeline?.id ?? "source-new"}`}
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
                onReparentStage={(newParentSid) => onReparent(e.sid, newParentSid)}
                pool={downstreamPool}
                isLoadingPool={capabilityInstancesQ.isLoading}
                parentClasses={classesForSid(e.parentSid)}
                value={payloadBySid[e.sid] ?? loadedDownstreamSeedBySid[e.sid] ?? null}
                onChange={(payload) => onStageChange(e.sid, payload)}
                onCaps={(caps) => onStageCaps(e.sid, caps)}
                onRemove={() => removeStage(e.sid)}
                warning={stageWarning(payloadBySid[e.sid], stageCapsRef.current[e.sid])}
                conflictKeys={conflictInfo.perCard[e.sid]}
                hidden={activeSid !== e.sid}
                displayIndex={stageNum + 1}
                layoutMode="three-col"
                hideHeader
              />
            );
          })}
        </div>
      </section>

      <section
        aria-labelledby="named-pipeline-library"
        className="flex flex-col gap-3 border-t border-border pt-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 id="named-pipeline-library" className="text-sm font-semibold text-foreground">
              已保存编排模板库
            </h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              （匹配 {filteredPipelines.length} / 共 {allPipelines.length} 条）
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              aria-label="编排可见范围筛选"
              value={scopeFilter}
              onValueChange={(v) => setScopeFilter((v as ScopeFilter) || "all")}
            >
              <SegmentedControlItem value="all" className="h-(--sc-ctrl-h-sm)">
                全部范围
              </SegmentedControlItem>
              <SegmentedControlItem value="public" className="h-(--sc-ctrl-h-sm)">
                公共
              </SegmentedControlItem>
              <SegmentedControlItem value="organization" className="h-(--sc-ctrl-h-sm)">
                组织
              </SegmentedControlItem>
              <SegmentedControlItem value="private" className="h-(--sc-ctrl-h-sm)">
                项目私有
              </SegmentedControlItem>
            </SegmentedControl>

            <SegmentedControl
              aria-label="编排模态筛选"
              value={modalityFilter}
              onValueChange={(v) => setModalityFilter((v as ModalityFilter) || "all")}
            >
              <SegmentedControlItem value="all" className="h-(--sc-ctrl-h-sm)">
                全部模态
              </SegmentedControlItem>
              <SegmentedControlItem value="image" className="h-(--sc-ctrl-h-sm)">
                图像
              </SegmentedControlItem>
              <SegmentedControlItem value="video" className="h-(--sc-ctrl-h-sm)">
                视频
              </SegmentedControlItem>
            </SegmentedControl>

            <label htmlFor={librarySearchId} className="sr-only">
              搜索编排名称或模型
            </label>
            <input
              id={librarySearchId}
              type="search"
              value={libraryKeyword}
              onChange={(e) => setLibraryKeyword(e.target.value)}
              placeholder="搜索编排名称或模型…"
              className="h-(--sc-ctrl-h-sm) w-52 rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
            />
          </div>
        </div>

        {projectPipelinesQ.isLoading ? (
          <div className="py-6 text-center text-sm text-muted-foreground" role="status">
            正在加载编排模板库…
          </div>
        ) : filteredPipelines.length === 0 ? (
          <div className="rounded-md border border-border bg-muted/20 p-(--sc-pad-panel) text-center text-sm text-muted-foreground">
            {allPipelines.length === 0
              ? "暂无已保存的流水线编排。在上方拓扑工作台配置完成后点击「保存公共编排」即可沉淀为可复用模板。"
              : "当前筛选条件下没有匹配的编排模板。"}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="border-b border-border bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">编排名称</th>
                  <th className="w-32 px-(--sc-pad-box-x) py-2 font-medium">可见范围</th>
                  <th className="w-36 px-(--sc-pad-box-x) py-2 font-medium">适用模态</th>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">阶段拓扑链路</th>
                  <th className="w-24 px-(--sc-pad-box-x) py-2 text-right font-medium">已套用</th>
                  <th className="w-56 px-(--sc-pad-box-x) py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredPipelines.map((p) => {
                  const mod = resolvePipelineModality(p);
                  const isEditingThis = loadedPipeline?.id === p.id;
                  return (
                    <tr key={p.id} className={isEditingThis ? "bg-accent/45" : "hover:bg-muted/30"}>
                      <td className="px-(--sc-pad-box-x) py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{p.name}</span>
                          {p.is_default && <Badge variant="ai">项目默认</Badge>}
                          {isEditingThis && <Badge variant="accent">编辑中</Badge>}
                        </div>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2.5">
                        <Badge variant="outline">{SCOPE_LABELS[p.scope]}</Badge>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2.5 text-xs text-muted-foreground">
                        {mod.label}
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          {p.stages.map((st, idx) => {
                            const stRole =
                              st.parent_stage == null
                                ? {
                                    label: st.task === "tracker" ? "追踪" : "源检测",
                                    variant: "accent" as const,
                                  }
                                : roleOf(st);
                            return (
                              <span key={st.stage} className="inline-flex items-center gap-1">
                                {idx > 0 && (
                                  <span className="text-muted-foreground" aria-hidden="true">
                                    →
                                  </span>
                                )}
                                <Badge variant={stRole.variant}>
                                  #{idx + 1} {stRole.label}
                                </Badge>
                                {st.model_id && (
                                  <span className="text-muted-foreground">{st.model_id}</span>
                                )}
                                {st.on_failure === "drop_box" && (
                                  <Badge variant="warning">丢框</Badge>
                                )}
                              </span>
                            );
                          })}
                        </div>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2.5 text-right text-xs text-muted-foreground tabular-nums">
                        {p.usage_count ?? 0} 次
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2.5 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="default"
                            aria-label={`加载编排 ${p.name} 到工作台编辑`}
                            onClick={() => loadFromPipeline(p)}
                          >
                            加载编辑
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="default"
                            aria-label={`将编排 ${p.name} 套用到项目`}
                            onClick={() => setApplyTargetPipeline(p)}
                          >
                            套用到项目
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={deleteProjectPipeline.isPending}
                            aria-label={`删除编排 ${p.name}`}
                            onClick={() => onDeletePipeline(p.id, p.name)}
                          >
                            删除
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Modal
        open={applyTargetPipeline != null}
        onClose={() => {
          if (!applyingToProject) setApplyTargetPipeline(null);
        }}
        width={520}
        title={<span className="text-heading font-semibold">套用编排模板到项目</span>}
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={applyingToProject}
              onClick={() => setApplyTargetPipeline(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={!applyProjectId || applyingToProject}
              onClick={() => void confirmApplyToProject(false)}
            >
              仅设为默认
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={!applyProjectId || applyingToProject}
              onClick={() => void confirmApplyToProject(true)}
            >
              套用并前往项目预标
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          {applyTargetPipeline && (
            <div className="rounded-md border border-border bg-muted/20 p-(--sc-pad-box) text-xs">
              <div className="font-medium text-foreground">
                模板：{applyTargetPipeline.name}（{applyTargetPipeline.stages.length} 阶段）
              </div>
              <div className="mt-1 text-muted-foreground">
                套用后将在目标项目生成/更新默认私有编排，项目管理员可在「执行预标」页直接按该多阶段方案批量运行。
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label htmlFor={applyProjectSelectId} className="text-xs font-medium text-foreground">
              目标项目
            </label>
            <select
              id={applyProjectSelectId}
              aria-describedby={applyProjectHintId}
              value={applyProjectId}
              onChange={(e) => setApplyProjectId(e.target.value)}
              disabled={eligibleProjects.length === 0 || applyingToProject}
              className="h-(--sc-ctrl-h-sm) w-full rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground"
            >
              {eligibleProjects.length === 0 ? (
                <option value="" disabled hidden>
                  暂无匹配模态的项目
                </option>
              ) : (
                eligibleProjects.map((proj) => (
                  <option key={proj.project_id} value={proj.project_id}>
                    {proj.project_name}
                  </option>
                ))
              )}
            </select>
            <span id={applyProjectHintId} className="text-xs text-muted-foreground">
              目标项目须已启用该编排各阶段引用的模型服务；若尚未启用，服务端将提示缺失的服务标识。
            </span>
          </div>
        </div>
      </Modal>
    </div>
  );
}
