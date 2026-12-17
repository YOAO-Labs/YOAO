import { useEffect, useMemo, useState } from "react";

import type { ProjectPipeline } from "@/api/projectPipelines";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { confirmDialog } from "@/components/ui/decisionDialog";
import {
  useApplyProjectPipeline,
  useDeleteProjectPipeline,
  useUpdateProjectPipeline,
} from "@/hooks/useProjectPipelines";
import { useUpdateProject } from "@/hooks/useProjects";
import { useAuthStore } from "@/stores/authStore";
import { PipelineCardGrid } from "./PipelineCardGrid";
import { PipelineTopologyGraph } from "./PipelineTopologyGraph";
import {
  ProjectPipelinePanelModal,
  type ProjectPipelineContextInfo,
  type ProjectPipelinePanelState,
} from "./ProjectPipelinePanelModal";
import {
  clearPipelineDraft,
  hasPipelineDraft,
  projectCreateDraftKey,
  projectEditDraftKey,
  usePipelineDraftVersion,
} from "./pipelineDraftStore";
import {
  PIPELINE_SCOPE_LABELS,
  canEditPipeline,
  countMissingProjectBackends,
  describePipelineError,
  isProjectOwnedPrivatePipeline,
} from "./pipelinePresentation";

type ProjectScopeFilter = "all" | "private" | "shared";

export interface ProjectPipelineListSectionProps {
  projectInfo: ProjectPipelineContextInfo;
  isLidar: boolean;
  pipelines: readonly ProjectPipeline[];
  pipelinesLoading: boolean;
  pipelinesError: boolean;
  onRetryPipelines: () => void;
  defaultProjectPipeline: ProjectPipeline | null;
  initialModalMode?: "create" | "edit";
  initialModalPipelineId?: string;
  initialFromId?: string | null;
  initialFromProjectDefault?: boolean;
  onExitModalRoute?: () => void;
  onOpenRunTab: (pipeline: ProjectPipeline | null) => void;
  onOpenImportWizard: () => void;
}

export function ProjectPipelineListSection({
  projectInfo,
  isLidar,
  pipelines,
  pipelinesLoading,
  pipelinesError,
  onRetryPipelines,
  defaultProjectPipeline,
  initialModalMode,
  initialModalPipelineId,
  initialFromId,
  initialFromProjectDefault,
  onExitModalRoute,
  onOpenRunTab,
  onOpenImportWizard,
}: ProjectPipelineListSectionProps) {
  const { projectId, projectName, enabledBackendIds, backendNameById, legacyPipelineStages } =
    projectInfo;
  const pushToast = useToastStore((s) => s.push);
  const me = useAuthStore((s) => s.user);
  const draftVersion = usePipelineDraftVersion();

  const updateProjectPipeline = useUpdateProjectPipeline();
  const applyProjectPipeline = useApplyProjectPipeline(projectId);
  const deleteProjectPipeline = useDeleteProjectPipeline();
  const updateProject = useUpdateProject(projectId);

  const [scopeFilter, setScopeFilter] = useState<ProjectScopeFilter>("all");
  const [keyword, setKeyword] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const [panelState, setPanelState] = useState<ProjectPipelinePanelState | null>(() => {
    if (initialModalMode === "create") {
      return {
        mode: "create",
        fromId: initialFromId ?? null,
        fromProjectDefault: Boolean(initialFromProjectDefault),
      };
    }
    if (initialModalMode === "edit" && initialModalPipelineId) {
      return { mode: "edit", pipelineId: initialModalPipelineId };
    }
    return null;
  });

  useEffect(() => {
    if (initialModalMode === "create") {
      setPanelState({
        mode: "create",
        fromId: initialFromId ?? null,
        fromProjectDefault: Boolean(initialFromProjectDefault),
      });
    } else if (initialModalMode === "edit" && initialModalPipelineId) {
      setPanelState((prev) =>
        prev && prev.mode === "edit" && prev.pipelineId === initialModalPipelineId
          ? prev
          : { mode: "edit", pipelineId: initialModalPipelineId },
      );
    }
  }, [initialModalMode, initialModalPipelineId, initialFromId, initialFromProjectDefault]);

  useEffect(() => {
    const previous = document.title;
    document.title = `流水线编排 · ${projectName} · YOAO`;
    return () => {
      document.title = previous;
    };
  }, [projectName]);

  const hasCreateDraft = useMemo(
    () => hasPipelineDraft(projectCreateDraftKey(projectId)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, draftVersion],
  );

  const filteredPipelines = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return pipelines.filter((p) => {
      if (scopeFilter === "private" && p.scope !== "private") return false;
      if (scopeFilter === "shared" && p.scope === "private") return false;
      if (!q) return true;
      const stageModels = p.stages.map((s) => `${s.model_id ?? ""} ${s.task ?? ""}`).join(" ");
      return p.name.toLowerCase().includes(q) || stageModels.toLowerCase().includes(q);
    });
  }, [pipelines, scopeFilter, keyword]);

  const hasActiveFilters = scopeFilter !== "all" || keyword.trim().length > 0;
  const filterSummary = [
    scopeFilter === "private" ? "项目私有" : scopeFilter === "shared" ? "公共与组织" : "",
    keyword.trim(),
  ]
    .filter(Boolean)
    .join(" / ");

  const hasLegacyUnnamedDefault =
    !defaultProjectPipeline && Boolean(legacyPipelineStages && legacyPipelineStages.length > 0);

  const handlePanelChange = (next: ProjectPipelinePanelState | null) => {
    setPanelState(next);
    if (next === null && initialModalMode) {
      onExitModalRoute?.();
    }
  };

  const handleSetDefault = (pipeline: ProjectPipeline) => {
    const missingCount = countMissingProjectBackends(pipeline.stages, enabledBackendIds);
    if (missingCount > 0) {
      pushToast({
        msg: "无法设为默认编排",
        sub: "该编排引用了当前项目未启用的模型服务，请先在项目设置启用对应服务，或编辑替换为可用服务。",
        kind: "warning",
      });
      return;
    }

    setBusyId(pipeline.id);
    if (isProjectOwnedPrivatePipeline(pipeline, projectId)) {
      updateProjectPipeline.mutate(
        { id: pipeline.id, payload: { is_default: true } },
        {
          onSuccess: (updated) => {
            setPanelState((cur) =>
              cur && cur.mode === "view" && cur.pipeline.id === pipeline.id
                ? { mode: "view", pipeline: updated }
                : cur,
            );
            pushToast({
              msg: "已设为当前项目默认编排",
              sub: `${updated.name} · ${updated.stages.length} 阶段`,
              kind: "success",
            });
          },
          onError: (err) => {
            pushToast({
              msg: "设为项目默认失败",
              sub: describePipelineError(err),
              kind: "warning",
            });
          },
          onSettled: () => setBusyId(null),
        },
      );
      return;
    }

    applyProjectPipeline.mutate(
      { pipelineId: pipeline.id, setDefault: true },
      {
        onSuccess: (applied) => {
          setPanelState((cur) =>
            cur && cur.mode === "view" && cur.pipeline.id === pipeline.id ? null : cur,
          );
          pushToast({
            msg: "已套用模板并设为项目默认编排",
            sub: `${applied.name} · ${applied.stages.length} 阶段`,
            kind: "success",
          });
        },
        onError: (err) => {
          pushToast({
            msg: "套用并设为默认失败",
            sub: describePipelineError(err),
            kind: "warning",
          });
        },
        onSettled: () => setBusyId(null),
      },
    );
  };

  const handleUnsetDefault = (pipeline: ProjectPipeline) => {
    setBusyId(pipeline.id);
    updateProjectPipeline.mutate(
      { id: pipeline.id, payload: { is_default: false } },
      {
        onSuccess: (updated) => {
          setPanelState((cur) =>
            cur && cur.mode === "view" && cur.pipeline.id === pipeline.id
              ? { mode: "view", pipeline: updated }
              : cur,
          );
          pushToast({
            msg: "已取消默认编排",
            sub: `编排「${updated.name}」仍保留在项目列表中`,
            kind: "success",
          });
        },
        onError: (err) => {
          pushToast({
            msg: "取消默认失败",
            sub: describePipelineError(err),
            kind: "warning",
          });
        },
        onSettled: () => setBusyId(null),
      },
    );
  };

  const handleDelete = async (pipeline: ProjectPipeline) => {
    const isDefault = pipeline.id === defaultProjectPipeline?.id;
    const confirmed = await confirmDialog({
      tone: "danger",
      title: `删除编排「${pipeline.name}」`,
      description: isDefault
        ? "该编排当前正作为项目默认编排。删除后无法恢复，项目将回退为未设置默认编排状态。"
        : "删除后无法恢复该编排配置，不影响历史已生成的预标结果。",
      details: `可见范围：${PIPELINE_SCOPE_LABELS[pipeline.scope]} · ${pipeline.stages.length} 个阶段`,
      confirmLabel: "删除编排",
    });
    if (!confirmed) return;

    setBusyId(pipeline.id);
    deleteProjectPipeline.mutate(pipeline.id, {
      onSuccess: () => {
        clearPipelineDraft(projectEditDraftKey(projectId, pipeline.id));
        setPanelState((cur) => {
          if (!cur) return null;
          if (cur.mode === "view" && cur.pipeline.id === pipeline.id) return null;
          if (cur.mode === "edit" && cur.pipelineId === pipeline.id) return null;
          return cur;
        });
        pushToast({ msg: "已删除编排", sub: pipeline.name, kind: "success" });
      },
      onError: (err) => {
        pushToast({
          msg: "删除编排失败",
          sub: describePipelineError(err),
          kind: "warning",
        });
      },
      onSettled: () => setBusyId(null),
    });
  };

  const handleClearLegacyDefault = async () => {
    const confirmed = await confirmDialog({
      tone: "danger",
      title: "清除旧版项目默认编排",
      description: "将清除当前项目保存的旧版未命名默认编排配置，操作不可撤销。",
      confirmLabel: "清除默认",
    });
    if (!confirmed) return;

    updateProject.mutate(
      { preannotate_pipeline: null },
      {
        onSuccess: () => pushToast({ msg: "已清除旧版项目编排", kind: "success" }),
        onError: (err) =>
          pushToast({
            msg: "清除旧版编排失败",
            sub: describePipelineError(err),
            kind: "warning",
          }),
      },
    );
  };

  if (isLidar) {
    return (
      <section aria-label="点云项目预标说明" className="flex flex-col items-start gap-3 py-2">
        <h2 className="text-sm font-semibold text-foreground">
          3D 点云与多模态项目无需配置在线裁剪编排
        </h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          当前平台在线流水线面向 2D 图像与视频项目。点云与多模态项目可直接导入离线算法生成的 3D
          框及关联相机 2D 预测 JSON。
        </p>
        <Button type="button" size="sm" variant="primary" onClick={onOpenImportWizard}>
          <Icon name="upload" size={14} />
          导入外部预测
        </Button>
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {hasLegacyUnnamedDefault && legacyPipelineStages && (
        <section
          aria-label="旧版项目默认编排"
          className="flex flex-col gap-3 border-s-2 border-foreground ps-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-foreground">旧版项目默认编排</span>
              <Badge variant="ai">当前默认</Badge>
              <span className="text-xs text-muted-foreground tabular-nums">
                共 {legacyPipelineStages.length} 阶段
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="default"
                onClick={() => setPanelState({ mode: "create", fromProjectDefault: true })}
              >
                <Icon name="edit" size={14} />
                升级为命名编排
              </Button>
              <Button type="button" size="xs" variant="default" onClick={() => onOpenRunTab(null)}>
                去执行预标
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={updateProject.isPending}
                onClick={() => void handleClearLegacyDefault()}
              >
                清除旧版默认
              </Button>
            </div>
          </div>
          <PipelineTopologyGraph
            stages={legacyPipelineStages}
            size="card"
            backendNameById={backendNameById}
            enabledBackendIds={enabledBackendIds}
          />
        </section>
      )}

      <section aria-labelledby="project-pipelines-heading" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="project-pipelines-heading" className="text-sm font-semibold text-foreground">
              项目编排
            </h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              {hasActiveFilters
                ? `匹配 ${filteredPipelines.length} / 共 ${pipelines.length} 条`
                : `共 ${pipelines.length} 条（已按当前项目模态过滤）`}
            </span>
            {hasCreateDraft && <Badge variant="warning">有未保存新建草稿</Badge>}
          </div>

          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => setPanelState({ mode: "create", fromId: null })}
          >
            <Icon name="plus" size={14} />
            {hasCreateDraft ? "继续新建编排" : "新建编排"}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl
            aria-label="项目可用编排范围筛选"
            value={scopeFilter}
            onValueChange={(v) => setScopeFilter((v as ProjectScopeFilter) || "all")}
          >
            <SegmentedControlItem value="all">全部</SegmentedControlItem>
            <SegmentedControlItem value="private">项目私有</SegmentedControlItem>
            <SegmentedControlItem value="shared">公共与组织</SegmentedControlItem>
          </SegmentedControl>

          <SearchInput
            ariaLabel="搜索可用编排名称或模型"
            type="search"
            value={keyword}
            onChange={setKeyword}
            placeholder="搜索编排名称或模型…"
            width={220}
          />
        </div>

        <PipelineCardGrid
          pipelines={filteredPipelines}
          totalCount={pipelines.length}
          isLoading={pipelinesLoading}
          isError={pipelinesError}
          onRetry={onRetryPipelines}
          hasActiveFilters={hasActiveFilters}
          filterSummary={filterSummary}
          onClearFilters={() => {
            setScopeFilter("all");
            setKeyword("");
          }}
          emptyTitle="暂无匹配当前项目模态的已保存编排"
          emptyDescription="点击右上角「新建编排」创建本项目专属编排，之后可直接在此设为默认并在执行预标页一键运行。"
          emptyAction={
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={() => setPanelState({ mode: "create", fromId: null })}
            >
              <Icon name="plus" size={14} />
              新建编排
            </Button>
          }
          mode="project"
          projectContext={{
            projectId,
            defaultPipelineId: defaultProjectPipeline?.id ?? null,
            enabledBackendIds,
            backendNameById,
          }}
          canEdit={(p) => canEditPipeline(p, me)}
          hasDraft={(p) => {
            void draftVersion;
            return hasPipelineDraft(projectEditDraftKey(projectId, p.id));
          }}
          onView={(p) => setPanelState({ mode: "view", pipeline: p })}
          onEdit={(p) => setPanelState({ mode: "edit", pipelineId: p.id, pipeline: p })}
          onDuplicate={(p) => setPanelState({ mode: "create", fromId: p.id })}
          onSetProjectDefault={handleSetDefault}
          onUnsetProjectDefault={handleUnsetDefault}
          onOpenRunTab={() => onOpenRunTab(defaultProjectPipeline)}
          onDelete={(p) => void handleDelete(p)}
          busyPipelineId={busyId}
        />
      </section>

      <ProjectPipelinePanelModal
        panel={panelState}
        project={projectInfo}
        onChangePanel={handlePanelChange}
        onSetProjectDefault={handleSetDefault}
        onUnsetProjectDefault={handleUnsetDefault}
        settingDefault={updateProjectPipeline.isPending || applyProjectPipeline.isPending}
        onOpenRunTab={onOpenRunTab}
      />
    </div>
  );
}
