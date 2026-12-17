import { useEffect, useId, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";

import type { ProjectPipeline } from "@/api/projectPipelines";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { useAIPreProjectSummary } from "@/hooks/useBulkPreannotateActions";
import { useDeleteProjectPipeline, useProjectPipelines } from "@/hooks/useProjectPipelines";
import { useAuthStore } from "@/stores/authStore";
import { ApplyPipelineModal } from "./pipelines/ApplyPipelineModal";
import {
  GlobalPipelinePanelModal,
  type GlobalPipelinePanelState,
} from "./pipelines/GlobalPipelinePanelModal";
import { PipelineCardGrid } from "./pipelines/PipelineCardGrid";
import {
  clearPipelineDraft,
  globalCreateDraftKey,
  globalEditDraftKey,
  hasPipelineDraft,
  usePipelineDraftVersion,
} from "./pipelines/pipelineDraftStore";
import {
  PIPELINE_SCOPE_LABELS,
  canCreatePublicPipeline,
  canEditPipeline,
  describePipelineError,
  resolvePipelineModality,
} from "./pipelines/pipelinePresentation";

type ScopeFilter = "all" | "public" | "organization" | "private";
type ModalityFilter = "all" | "image" | "video";

export interface GlobalPipelineLibraryPageProps {
  initialPanelMode?: "create" | "edit";
}

export function GlobalPipelineLibraryPage({ initialPanelMode }: GlobalPipelineLibraryPageProps) {
  const navigate = useNavigate();
  const { pipelineId: routePipelineId } = useParams();
  const [searchParams] = useSearchParams();
  const routeFromId = searchParams.get("from");
  const pushToast = useToastStore((s) => s.push);
  const me = useAuthStore((s) => s.user);
  const isSuperAdmin = canCreatePublicPipeline(me);

  const projectPipelinesQ = useProjectPipelines();
  const deleteProjectPipeline = useDeleteProjectPipeline();
  const draftVersion = usePipelineDraftVersion();

  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [modalityFilter, setModalityFilter] = useState<ModalityFilter>("all");
  const [libraryKeyword, setLibraryKeyword] = useState("");
  const [applyTargetPipeline, setApplyTargetPipeline] = useState<ProjectPipeline | null>(null);
  const [pickProjectState, setPickProjectState] = useState<{
    open: boolean;
    fromPipeline: ProjectPipeline | null;
  }>({ open: false, fromPipeline: null });
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [panelState, setPanelState] = useState<GlobalPipelinePanelState | null>(() => {
    if (initialPanelMode === "create") {
      return { mode: "create", fromId: routeFromId };
    }
    if (initialPanelMode === "edit" && routePipelineId) {
      return { mode: "edit", pipelineId: routePipelineId };
    }
    return null;
  });

  useEffect(() => {
    if (initialPanelMode === "create") {
      setPanelState({ mode: "create", fromId: routeFromId });
    } else if (initialPanelMode === "edit" && routePipelineId) {
      setPanelState((prev) =>
        prev && prev.mode === "edit" && prev.pipelineId === routePipelineId
          ? prev
          : { mode: "edit", pipelineId: routePipelineId },
      );
    }
  }, [initialPanelMode, routePipelineId, routeFromId]);

  useEffect(() => {
    const previous = document.title;
    document.title = "流水线编排 · AI 预标注 · YOAO";
    return () => {
      document.title = previous;
    };
  }, []);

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

  const hasActiveFilters =
    scopeFilter !== "all" || modalityFilter !== "all" || libraryKeyword.trim().length > 0;
  const filterSummary = [
    scopeFilter !== "all" ? PIPELINE_SCOPE_LABELS[scopeFilter] : "",
    modalityFilter === "image" ? "图像" : modalityFilter === "video" ? "视频" : "",
    libraryKeyword.trim(),
  ]
    .filter(Boolean)
    .join(" / ");

  const hasCreateDraft = useMemo(
    () => isSuperAdmin && hasPipelineDraft(globalCreateDraftKey()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isSuperAdmin, draftVersion],
  );

  const handlePanelChange = (next: GlobalPipelinePanelState | null) => {
    setPanelState(next);
    if (next === null && initialPanelMode) {
      navigate("/ai-pre/pipelines", { replace: true });
    }
  };

  const handleCreateClick = () => {
    if (isSuperAdmin) {
      setPanelState({ mode: "create", fromId: null });
    } else {
      setPickProjectState({ open: true, fromPipeline: null });
    }
  };

  const handleEdit = (pipeline: ProjectPipeline) => {
    setPanelState({ mode: "edit", pipelineId: pipeline.id, pipeline });
  };

  const handleDuplicate = (pipeline: ProjectPipeline) => {
    if (isSuperAdmin) {
      setPanelState({ mode: "create", fromId: pipeline.id });
    } else {
      setPanelState(null);
      setPickProjectState({ open: true, fromPipeline: pipeline });
    }
  };

  const handleDelete = async (pipeline: ProjectPipeline) => {
    const confirmed = await confirmDialog({
      tone: "danger",
      title: `删除编排「${pipeline.name}」`,
      description: "删除后无法恢复该编排配置，不影响历史已生成的预标结果。",
      details: `可见范围：${PIPELINE_SCOPE_LABELS[pipeline.scope]} · ${pipeline.stages.length} 个阶段`,
      confirmLabel: "删除编排",
    });
    if (!confirmed) return;

    setDeletingId(pipeline.id);
    deleteProjectPipeline.mutate(pipeline.id, {
      onSuccess: () => {
        clearPipelineDraft(globalEditDraftKey(pipeline.id));
        setPanelState((cur) => {
          if (!cur) return null;
          if (cur.mode === "view" && cur.pipeline.id === pipeline.id) return null;
          if (cur.mode === "edit" && cur.pipelineId === pipeline.id) return null;
          return cur;
        });
        pushToast({ msg: "已删除编排", sub: pipeline.name, kind: "success" });
      },
      onError: (err) =>
        pushToast({
          msg: "删除编排失败",
          sub: describePipelineError(err),
          kind: "warning",
        }),
      onSettled: () => setDeletingId(null),
    });
  };

  const clearFilters = () => {
    setScopeFilter("all");
    setModalityFilter("all");
    setLibraryKeyword("");
  };

  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="global-pipelines-heading" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="global-pipelines-heading" className="text-sm font-semibold text-foreground">
                编排库
              </h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {hasActiveFilters
                  ? `匹配 ${filteredPipelines.length} / 共 ${allPipelines.length} 条`
                  : `共 ${allPipelines.length} 条`}
              </span>
              {hasCreateDraft && <Badge variant="warning">有未保存新建草稿</Badge>}
            </div>
            {!isSuperAdmin && (
              <p className="text-xs text-muted-foreground">
                全局公共编排由超级管理员维护；你可查看、套用到项目，或选择所属项目新建与复制私有编排。
              </p>
            )}
          </div>

          <Button type="button" size="sm" variant="primary" onClick={handleCreateClick}>
            <Icon name="plus" size={14} />
            {isSuperAdmin ? (hasCreateDraft ? "继续新建编排" : "新建编排") : "选择项目新建编排"}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              aria-label="编排可见范围筛选"
              value={scopeFilter}
              onValueChange={(v) => setScopeFilter((v as ScopeFilter) || "all")}
            >
              <SegmentedControlItem value="all">全部范围</SegmentedControlItem>
              <SegmentedControlItem value="public">公共</SegmentedControlItem>
              <SegmentedControlItem value="organization">组织</SegmentedControlItem>
              <SegmentedControlItem value="private">项目私有</SegmentedControlItem>
            </SegmentedControl>

            <SegmentedControl
              aria-label="编排模态筛选"
              value={modalityFilter}
              onValueChange={(v) => setModalityFilter((v as ModalityFilter) || "all")}
            >
              <SegmentedControlItem value="all">全部模态</SegmentedControlItem>
              <SegmentedControlItem value="image">图像</SegmentedControlItem>
              <SegmentedControlItem value="video">视频</SegmentedControlItem>
            </SegmentedControl>
          </div>

          <SearchInput
            ariaLabel="搜索编排名称或模型"
            type="search"
            value={libraryKeyword}
            onChange={setLibraryKeyword}
            placeholder="搜索编排名称或模型…"
            width={220}
          />
        </div>

        <PipelineCardGrid
          pipelines={filteredPipelines}
          totalCount={allPipelines.length}
          isLoading={projectPipelinesQ.isLoading}
          isError={projectPipelinesQ.isError}
          onRetry={() => void projectPipelinesQ.refetch()}
          hasActiveFilters={hasActiveFilters}
          filterSummary={filterSummary}
          onClearFilters={clearFilters}
          emptyTitle="暂无已保存的流水线编排"
          emptyDescription={
            isSuperAdmin
              ? "新建一条多阶段预标编排后，可沉淀为全局公共模板并一键套用到任意匹配模态的项目。"
              : "当前还没有可见的编排模板。你可以选择一个项目，进入项目内新建私有编排。"
          }
          emptyAction={
            <Button type="button" size="sm" variant="primary" onClick={handleCreateClick}>
              <Icon name="plus" size={14} />
              {isSuperAdmin ? "新建编排" : "选择项目新建编排"}
            </Button>
          }
          mode="global"
          canEdit={(p) => canEditPipeline(p, me)}
          hasDraft={(p) => {
            void draftVersion;
            return hasPipelineDraft(globalEditDraftKey(p.id));
          }}
          onView={(p) => setPanelState({ mode: "view", pipeline: p })}
          onEdit={handleEdit}
          onDuplicate={handleDuplicate}
          onApplyToProject={setApplyTargetPipeline}
          onDelete={(p) => void handleDelete(p)}
          busyPipelineId={deletingId}
        />
      </section>

      <GlobalPipelinePanelModal
        panel={panelState}
        onChangePanel={handlePanelChange}
        onRequestApply={setApplyTargetPipeline}
        onRequestDuplicate={handleDuplicate}
      />

      <ApplyPipelineModal
        pipeline={applyTargetPipeline}
        onClose={() => setApplyTargetPipeline(null)}
      />

      <PickProjectForCreateModal
        open={pickProjectState.open}
        fromPipeline={pickProjectState.fromPipeline}
        onClose={() => setPickProjectState({ open: false, fromPipeline: null })}
      />
    </div>
  );
}

function PickProjectForCreateModal({
  open,
  fromPipeline,
  onClose,
}: {
  open: boolean;
  fromPipeline: ProjectPipeline | null;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const selectId = useId();
  const hintId = useId();
  const summaryQ = useAIPreProjectSummary({ enabled: open });
  const [projectId, setProjectId] = useState("");

  const eligibleProjects = useMemo(() => {
    const items = summaryQ.data?.items ?? [];
    const nonLidar = items.filter((p) => p.data_type !== "lidar");
    if (!fromPipeline) return nonLidar;
    const mod = resolvePipelineModality(fromPipeline);
    return nonLidar.filter((p) => {
      if (!p.data_type) return true;
      return mod.kind === "video" ? p.data_type === "video" : p.data_type !== "video";
    });
  }, [summaryQ.data?.items, fromPipeline]);

  useEffect(() => {
    if (!open) return;
    if (!projectId || !eligibleProjects.some((p) => p.project_id === projectId)) {
      setProjectId(eligibleProjects[0]?.project_id ?? "");
    }
  }, [open, projectId, eligibleProjects]);

  const handleConfirm = () => {
    if (!projectId) return;
    const qs = fromPipeline ? `?from=${encodeURIComponent(fromPipeline.id)}` : "";
    onClose();
    navigate(`/projects/${encodeURIComponent(projectId)}/preannotate/pipeline/new${qs}`);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={480}
      title={fromPipeline ? "复制到项目新建编排" : "选择项目新建编排"}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={!projectId}
            onClick={handleConfirm}
          >
            进入项目新建
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        {fromPipeline && (
          <p className="text-xs text-muted-foreground">
            将基于模板「{fromPipeline.name}」（{fromPipeline.stages.length}{" "}
            阶段）在目标项目中预填阶段配置并保存为项目私有编排。
          </p>
        )}

        <div className="flex flex-col gap-1.5">
          <label htmlFor={selectId} className="text-xs font-medium text-foreground">
            目标项目
          </label>
          <NativeSelect
            id={selectId}
            size="sm"
            aria-describedby={hintId}
            value={projectId}
            disabled={summaryQ.isLoading || eligibleProjects.length === 0}
            onChange={(e) => setProjectId(e.target.value)}
          >
            {eligibleProjects.length === 0 && (
              <option value="" disabled hidden>
                {summaryQ.isLoading ? "正在加载项目列表…" : "暂无可匹配的 2D 图像或视频项目"}
              </option>
            )}
            {eligibleProjects.map((p) => (
              <option key={p.project_id} value={p.project_id}>
                {p.project_name}
                {p.project_display_id ? ` (${p.project_display_id})` : ""}
              </option>
            ))}
          </NativeSelect>
          <p id={hintId} className="text-xs text-muted-foreground">
            将在所选项目的「流水线编排」页打开新建悬浮面板，并自动关联该项目的模型服务与类别配置。
          </p>
        </div>
      </div>
    </Modal>
  );
}

export default GlobalPipelineLibraryPage;
