import { Badge } from "@/components/ui/Badge";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import type { PipelineStagePayload } from "@/hooks/usePreannotation";
import {
  buildStageTree,
  resolvePipelineModality,
  stageRoleSummary,
  type StageTreeNode,
} from "./pipelinePresentation";

export interface PipelineTopologyGraphProps {
  stages: readonly PipelineStagePayload[];
  size?: "card" | "detail";
  backendNameById?: ReadonlyMap<string, string>;
  enabledBackendIds?: ReadonlySet<string>;
}

function resolveNodeCaption(
  stage: PipelineStagePayload,
  backendNameById?: ReadonlyMap<string, string>,
): { primary: string; secondary: string | null; full: string } {
  const bk = stage.ml_backend_id
    ? (backendNameById?.get(stage.ml_backend_id) ?? stage.ml_backend_id.slice(0, 8))
    : "";
  const model = stage.model_id ?? stage.task ?? "";
  if (bk && model) {
    return { primary: bk, secondary: model, full: `${bk} · ${model}` };
  }
  const single = model || bk || "未指定模型";
  return { primary: single, secondary: null, full: single };
}

function FlowArrow() {
  return (
    <span className="inline-flex shrink-0 items-center text-muted-foreground" aria-hidden="true">
      <span className="block h-px w-3 bg-strong" />
      <Icon name="chevRight" size={12} className="-ms-1 rtl:rotate-180" />
    </span>
  );
}

function StageNodeChip({
  node,
  size,
  backendNameById,
  enabledBackendIds,
}: {
  node: StageTreeNode;
  size: "card" | "detail";
  backendNameById?: ReadonlyMap<string, string>;
  enabledBackendIds?: ReadonlySet<string>;
}) {
  const role = stageRoleSummary(node.stage);
  const caption = resolveNodeCaption(node.stage, backendNameById);
  const missingBackend = Boolean(
    enabledBackendIds &&
    enabledBackendIds.size > 0 &&
    node.stage.ml_backend_id &&
    !enabledBackendIds.has(node.stage.ml_backend_id),
  );
  const writeKeys =
    node.stage.write?.target === "attributes" && node.stage.write.keys?.length
      ? node.stage.write.keys.join(", ")
      : null;

  const tooltipText = missingBackend
    ? `${caption.full}（当前项目未启用该模型服务）`
    : writeKeys
      ? `${caption.full} · 写入属性：${writeKeys}`
      : caption.full;

  return (
    <Tooltip name={tooltipText} side="top">
      <div
        className={`flex shrink-0 flex-col gap-1 rounded-md px-2.5 py-1.5 ${
          missingBackend
            ? "bg-status-danger-soft text-status-danger"
            : "bg-muted/70 text-foreground"
        } ${size === "detail" ? "min-w-36 max-w-56" : "min-w-28 max-w-44"}`}
      >
        <div className="flex items-center gap-1.5">
          <bdi className="font-mono text-xs font-semibold">#{node.displayNumber}</bdi>
          <Badge variant={role.variant}>{role.label}</Badge>
          {missingBackend && (
            <Icon name="alert-triangle" size={12} className="shrink-0 text-status-danger" />
          )}
          {!missingBackend && node.stage.on_failure === "drop_box" && (
            <Badge variant="warning">丢框</Badge>
          )}
          {!missingBackend && node.stage.write?.target === "intermediate" && (
            <Badge variant="outline">中间层</Badge>
          )}
        </div>

        <div
          className={`truncate text-xs ${
            missingBackend ? "text-status-danger" : "text-muted-foreground"
          }`}
        >
          {caption.primary}
          {caption.secondary ? (
            <>
              <span className="mx-1 opacity-60">·</span>
              <bdi className="font-mono">{caption.secondary}</bdi>
            </>
          ) : null}
        </div>

        {size === "detail" && writeKeys && (
          <div className="truncate text-xs text-muted-foreground">
            写入：<bdi className="font-mono">{writeKeys}</bdi>
          </div>
        )}
      </div>
    </Tooltip>
  );
}

function StageSubtree({
  node,
  size,
  backendNameById,
  enabledBackendIds,
}: {
  node: StageTreeNode;
  size: "card" | "detail";
  backendNameById?: ReadonlyMap<string, string>;
  enabledBackendIds?: ReadonlySet<string>;
}) {
  const kids = node.children;
  return (
    <div className="flex items-center">
      <StageNodeChip
        node={node}
        size={size}
        backendNameById={backendNameById}
        enabledBackendIds={enabledBackendIds}
      />

      {kids.length === 1 && (
        <>
          <FlowArrow />
          <StageSubtree
            node={kids[0]}
            size={size}
            backendNameById={backendNameById}
            enabledBackendIds={enabledBackendIds}
          />
        </>
      )}

      {kids.length > 1 && (
        <div className="flex items-center">
          <span className="block h-px w-3 shrink-0 bg-strong" aria-hidden="true" />
          <div className="flex flex-col gap-2">
            {kids.map((child, idx) => {
              const isFirst = idx === 0;
              const isLast = idx === kids.length - 1;
              return (
                <div key={child.stage.stage} className="relative flex items-center ps-3">
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute start-0 border-s border-strong ${
                      isFirst ? "top-1/2 bottom-0" : isLast ? "top-0 bottom-1/2" : "inset-y-0"
                    }`}
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute start-0 top-1/2 w-3 border-t border-strong"
                  />
                  <Icon
                    name="chevRight"
                    size={12}
                    aria-hidden="true"
                    className="-ms-1 me-0.5 shrink-0 text-muted-foreground rtl:rotate-180"
                  />
                  <StageSubtree
                    node={child}
                    size={size}
                    backendNameById={backendNameById}
                    enabledBackendIds={enabledBackendIds}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function PipelineTopologyGraph({
  stages,
  size = "card",
  backendNameById,
  enabledBackendIds,
}: PipelineTopologyGraphProps) {
  if (stages.length === 0) {
    return <p className="text-xs text-muted-foreground">尚未配置推理阶段</p>;
  }

  const modality = resolvePipelineModality({ stages: [...stages] });
  const { roots } = buildStageTree(stages);

  return (
    <div
      role="img"
      aria-label={`编排拓扑图：${modality.label}，共 ${stages.length} 个阶段`}
      className="overflow-x-auto overscroll-contain py-1"
    >
      <div className="inline-flex min-w-max items-center">
        <div className="flex shrink-0 flex-col gap-0.5 rounded-md bg-muted/40 px-2.5 py-1.5 text-muted-foreground">
          <span className="text-xs font-medium text-foreground">数据源</span>
          <span className="text-xs">{modality.label}</span>
        </div>

        <FlowArrow />

        {roots.length === 1 ? (
          <StageSubtree
            node={roots[0]}
            size={size}
            backendNameById={backendNameById}
            enabledBackendIds={enabledBackendIds}
          />
        ) : (
          <div className="flex flex-col gap-2">
            {roots.map((root) => (
              <StageSubtree
                key={root.stage.stage}
                node={root}
                size={size}
                backendNameById={backendNameById}
                enabledBackendIds={enabledBackendIds}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
