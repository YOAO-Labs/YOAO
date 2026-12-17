import type { ReactNode } from "react";

import type { ProjectPipeline } from "@/api/projectPipelines";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { PipelineTopologyGraph } from "./PipelineTopologyGraph";
import {
  PIPELINE_SCOPE_LABELS,
  countMissingProjectBackends,
  isProjectOwnedPrivatePipeline,
  resolvePipelineModality,
} from "./pipelinePresentation";

export interface PipelineCardGridProjectContext {
  projectId: string;
  defaultPipelineId?: string | null;
  enabledBackendIds: ReadonlySet<string>;
  backendNameById: ReadonlyMap<string, string>;
}

export interface PipelineCardGridProps {
  pipelines: readonly ProjectPipeline[];
  totalCount: number;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  hasActiveFilters: boolean;
  filterSummary?: string;
  onClearFilters: () => void;
  emptyTitle: string;
  emptyDescription: string;
  emptyAction?: ReactNode;
  mode: "global" | "project";
  projectContext?: PipelineCardGridProjectContext;
  canEdit: (pipeline: ProjectPipeline) => boolean;
  hasDraft?: (pipeline: ProjectPipeline) => boolean;
  onView: (pipeline: ProjectPipeline) => void;
  onEdit?: (pipeline: ProjectPipeline) => void;
  onDuplicate?: (pipeline: ProjectPipeline) => void;
  onApplyToProject?: (pipeline: ProjectPipeline) => void;
  onSetProjectDefault?: (pipeline: ProjectPipeline) => void;
  onUnsetProjectDefault?: (pipeline: ProjectPipeline) => void;
  onOpenRunTab?: () => void;
  onDelete?: (pipeline: ProjectPipeline) => void;
  busyPipelineId?: string | null;
}

export function PipelineCardGrid({
  pipelines,
  totalCount,
  isLoading,
  isError,
  onRetry,
  hasActiveFilters,
  filterSummary,
  onClearFilters,
  emptyTitle,
  emptyDescription,
  emptyAction,
  mode,
  projectContext,
  canEdit,
  hasDraft,
  onView,
  onEdit,
  onDuplicate,
  onApplyToProject,
  onSetProjectDefault,
  onUnsetProjectDefault,
  onOpenRunTab,
  onDelete,
  busyPipelineId,
}: PipelineCardGridProps) {
  if (isLoading) {
    return (
      <div
        className="py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
        role="status"
      >
        正在加载编排列表…
      </div>
    );
  }

  if (isError) {
    return (
      <div
        role="alert"
        className="flex flex-col items-center gap-2 py-(--sc-pad-empty-y) text-center"
      >
        <p className="text-sm font-medium text-status-danger">加载编排列表失败</p>
        <p className="text-xs text-muted-foreground">请检查网络连接或服务端状态后重试。</p>
        <Button type="button" size="sm" variant="default" onClick={onRetry}>
          重试
        </Button>
      </div>
    );
  }

  if (totalCount === 0) {
    return (
      <div className="flex flex-col items-center gap-2.5 py-(--sc-pad-empty-y) text-center">
        <p className="text-sm font-medium text-foreground">{emptyTitle}</p>
        <p className="max-w-md text-xs text-muted-foreground">{emptyDescription}</p>
        {emptyAction && <div className="pt-1">{emptyAction}</div>}
      </div>
    );
  }

  if (pipelines.length === 0 && hasActiveFilters) {
    return (
      <div className="flex flex-col items-center gap-2.5 py-(--sc-pad-empty-y) text-center">
        <p className="text-sm font-medium text-foreground">
          没有匹配「{filterSummary || "当前筛选条件"}」的编排
        </p>
        <p className="text-xs text-muted-foreground">请尝试调整搜索词或重置筛选条件。</p>
        <Button type="button" size="sm" variant="default" onClick={onClearFilters}>
          清除筛选
        </Button>
      </div>
    );
  }

  const ordered =
    mode === "project" && projectContext?.defaultPipelineId
      ? pipelines.slice().sort((a, b) => {
          const aDef = a.id === projectContext.defaultPipelineId ? 0 : 1;
          const bDef = b.id === projectContext.defaultPipelineId ? 0 : 1;
          return aDef - bDef;
        })
      : pipelines;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {ordered.map((p) => {
        const modality = resolvePipelineModality(p);
        const editable = canEdit(p);
        const isBusy = busyPipelineId === p.id;
        const isDefault =
          mode === "project" ? p.id === projectContext?.defaultPipelineId : Boolean(p.is_default);
        const missingCount =
          mode === "project" && projectContext
            ? countMissingProjectBackends(p.stages, projectContext.enabledBackendIds)
            : 0;
        const ownedPrivate =
          mode === "project" && projectContext
            ? isProjectOwnedPrivatePipeline(p, projectContext.projectId)
            : false;
        const draftExists = hasDraft?.(p) ?? false;

        return (
          <article
            key={p.id}
            aria-label={`编排卡片：${p.name}`}
            className={`flex min-w-0 flex-col justify-between gap-3 rounded-lg border bg-card p-(--sc-pad-panel) transition-colors ${
              isDefault && mode === "project"
                ? "border-foreground/45"
                : "border-border hover:border-strong"
            }`}
          >
            <div className="flex flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onView(p)}
                    className="max-w-full truncate text-start text-sm font-semibold text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    {p.name}
                  </button>
                  {isDefault && (
                    <Badge variant="ai">{mode === "project" ? "当前默认" : "项目默认"}</Badge>
                  )}
                  <Badge variant="outline">{PIPELINE_SCOPE_LABELS[p.scope]}</Badge>
                  {mode === "global" && <Badge variant="outline">{modality.label}</Badge>}
                  {mode === "project" &&
                    (missingCount > 0 ? (
                      <Badge variant="danger">缺 {missingCount} 个服务</Badge>
                    ) : (
                      <Badge variant="success">服务就绪</Badge>
                    ))}
                  {draftExists && <Badge variant="warning">有未保存草稿</Badge>}
                </div>

                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isBusy}
                        aria-label={`更多操作：${p.name}`}
                      >
                        <Icon name="more" size={14} />
                      </Button>
                    }
                  />
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => onView(p)}>
                      <Icon name="eye" size={14} />
                      查看详情
                    </DropdownMenuItem>
                    {editable && onDuplicate && (
                      <DropdownMenuItem onClick={() => onDuplicate(p)}>
                        <Icon name="copy" size={14} />
                        复制为新编排
                      </DropdownMenuItem>
                    )}
                    {mode === "project" && isDefault && ownedPrivate && onUnsetProjectDefault && (
                      <DropdownMenuItem onClick={() => onUnsetProjectDefault(p)}>
                        <Icon name="x" size={14} />
                        取消默认
                      </DropdownMenuItem>
                    )}
                    {editable && onDelete && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          className="text-status-danger focus:bg-status-danger-soft focus:text-status-danger data-highlighted:bg-status-danger-soft data-highlighted:text-status-danger"
                          onClick={() => onDelete(p)}
                        >
                          <Icon name="trash" size={14} />
                          删除编排
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>

              <PipelineTopologyGraph
                stages={p.stages}
                size="card"
                backendNameById={projectContext?.backendNameById}
                enabledBackendIds={projectContext?.enabledBackendIds}
              />

              {mode === "project" && missingCount > 0 && (
                <p className="text-xs text-status-danger">
                  引用了当前项目未启用的模型服务，请先在项目设置启用或编辑替换为可用服务。
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                <span>共 {p.stages.length} 阶段</span>
                {mode === "global" && <span>· 已套用 {p.usage_count ?? 0} 次</span>}
                {mode === "project" && <span>· {modality.label}</span>}
                {p.created_by_name && <span>· {p.created_by_name}</span>}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {mode === "global" && onApplyToProject && (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={isBusy}
                    aria-label={`将编排 ${p.name} 套用到项目`}
                    onClick={() => onApplyToProject(p)}
                  >
                    套用到项目
                  </Button>
                )}

                {mode === "project" && isDefault && onOpenRunTab && (
                  <Button type="button" size="xs" variant="default" onClick={onOpenRunTab}>
                    去执行预标
                  </Button>
                )}

                {mode === "project" && !isDefault && onSetProjectDefault && (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={isBusy}
                    aria-label={
                      ownedPrivate
                        ? `将编排 ${p.name} 设为项目默认`
                        : `将共享模板 ${p.name} 套用并设为项目默认`
                    }
                    onClick={() => onSetProjectDefault(p)}
                  >
                    {ownedPrivate ? "设为默认" : "套用并设为默认"}
                  </Button>
                )}

                {editable && onEdit ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={isBusy}
                    aria-label={`编辑编排 ${p.name}`}
                    onClick={() => onEdit(p)}
                  >
                    {draftExists ? "继续编辑" : "编辑"}
                  </Button>
                ) : (
                  onDuplicate && (
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={isBusy}
                      aria-label={`复制编排 ${p.name} 为新编排`}
                      onClick={() => onDuplicate(p)}
                    >
                      复制
                    </Button>
                  )
                )}
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}
