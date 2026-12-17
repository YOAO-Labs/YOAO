import type { ProjectPipeline } from "@/api/projectPipelines";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { PipelineTopologyGraph } from "./PipelineTopologyGraph";
import { PipelineTopologySummary } from "./PipelineTopologySummary";
import {
  PIPELINE_SCOPE_LABELS,
  countMissingProjectBackends,
  isProjectOwnedPrivatePipeline,
  resolvePipelineModality,
} from "./pipelinePresentation";

export interface PipelineModalViewBodyProps {
  pipeline: ProjectPipeline;
  mode: "global" | "project";
  isProjectDefault?: boolean;
  backendNameById?: ReadonlyMap<string, string>;
  enabledBackendIds?: ReadonlySet<string>;
}

export function PipelineModalViewBody({
  pipeline,
  mode,
  isProjectDefault = false,
  backendNameById,
  enabledBackendIds,
}: PipelineModalViewBodyProps) {
  const modality = resolvePipelineModality(pipeline);
  const missingBackends =
    mode === "project" && enabledBackendIds
      ? countMissingProjectBackends(pipeline.stages, enabledBackendIds)
      : 0;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {isProjectDefault && <Badge variant="ai">当前默认</Badge>}
        <Badge variant="outline">{PIPELINE_SCOPE_LABELS[pipeline.scope]}</Badge>
        <Badge variant="outline">{modality.label}</Badge>
        {mode === "project" &&
          (missingBackends > 0 ? (
            <Badge variant="danger">缺少 {missingBackends} 个模型服务授权</Badge>
          ) : (
            <Badge variant="success">阶段服务就绪</Badge>
          ))}
        <span className="tabular-nums">共 {pipeline.stages.length} 个阶段</span>
        {typeof pipeline.usage_count === "number" && (
          <span className="tabular-nums">已套用 {pipeline.usage_count} 次</span>
        )}
        {pipeline.created_by_name && <span>创建人：{pipeline.created_by_name}</span>}
      </div>

      {missingBackends > 0 && (
        <p
          role="alert"
          className="rounded-md bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          该编排引用了当前项目未启用的模型服务，请先在「项目设置 →
          模型服务」启用对应服务，或点击下方「编辑编排」替换为可用服务。
        </p>
      )}

      <section aria-label="编排拓扑图" className="flex flex-col gap-2 border-t border-border pt-4">
        <h3 className="text-xs font-semibold text-muted-foreground">阶段拓扑图</h3>
        <PipelineTopologyGraph
          stages={pipeline.stages}
          size="detail"
          backendNameById={backendNameById}
          enabledBackendIds={enabledBackendIds}
        />
      </section>

      <section
        aria-label="阶段详细参数"
        className="flex flex-col gap-2.5 border-t border-border pt-4"
      >
        <h3 className="text-xs font-semibold text-muted-foreground">阶段参数明细</h3>
        <PipelineTopologySummary
          stages={pipeline.stages}
          variant="detailed"
          backendNameById={backendNameById}
          enabledBackendIds={enabledBackendIds}
        />
      </section>
    </div>
  );
}

export interface PipelineModalViewFooterProps {
  pipeline: ProjectPipeline;
  mode: "global" | "project";
  projectId?: string;
  canEdit: boolean;
  isProjectDefault?: boolean;
  hasDraft?: boolean;
  busy?: boolean;
  onClose: () => void;
  onSwitchToEdit?: () => void;
  onDuplicate?: () => void;
  onApplyToProject?: () => void;
  onSetProjectDefault?: () => void;
  onUnsetProjectDefault?: () => void;
  onOpenRunTab?: () => void;
}

export function PipelineModalViewFooter({
  pipeline,
  mode,
  projectId,
  canEdit,
  isProjectDefault = false,
  hasDraft = false,
  busy = false,
  onClose,
  onSwitchToEdit,
  onDuplicate,
  onApplyToProject,
  onSetProjectDefault,
  onUnsetProjectDefault,
  onOpenRunTab,
}: PipelineModalViewFooterProps) {
  const ownedPrivate =
    mode === "project" && projectId ? isProjectOwnedPrivatePipeline(pipeline, projectId) : false;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {canEdit && onSwitchToEdit && (
          <Button type="button" size="sm" variant="default" onClick={onSwitchToEdit}>
            <Icon name="edit" size={14} />
            {hasDraft ? "继续编辑草稿" : "编辑编排"}
          </Button>
        )}
        {onDuplicate && (
          <Button type="button" size="sm" variant="ghost" onClick={onDuplicate}>
            <Icon name="copy" size={14} />
            复制为新编排
          </Button>
        )}
        {mode === "project" && isProjectDefault && ownedPrivate && onUnsetProjectDefault && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={onUnsetProjectDefault}
          >
            取消默认
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          关闭
        </Button>

        {mode === "global" && onApplyToProject && (
          <Button type="button" size="sm" variant="primary" onClick={onApplyToProject}>
            套用到项目
          </Button>
        )}

        {mode === "project" && isProjectDefault && onOpenRunTab && (
          <Button type="button" size="sm" variant="primary" onClick={onOpenRunTab}>
            去执行预标
          </Button>
        )}

        {mode === "project" && !isProjectDefault && onSetProjectDefault && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={onSetProjectDefault}
          >
            {ownedPrivate ? "设为项目默认" : "套用并设为默认"}
          </Button>
        )}
      </div>
    </div>
  );
}
