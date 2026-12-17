import { Badge } from "@/components/ui/Badge";
import { Icon } from "@/components/ui/Icon";
import type { PipelineStagePayload } from "@/hooks/usePreannotation";
import { classFilterText, roiText, variantText } from "../utils/pipelineGraph";
import { buildStageTree, stageRoleSummary, type StageTreeNode } from "./pipelinePresentation";

interface PipelineTopologySummaryProps {
  stages: readonly PipelineStagePayload[];
  variant?: "compact" | "detailed";
  backendNameById?: ReadonlyMap<string, string>;
  enabledBackendIds?: ReadonlySet<string>;
}

function backendLabel(backendId: string, backendNameById?: ReadonlyMap<string, string>): string {
  return backendNameById?.get(backendId) ?? backendId.slice(0, 8);
}

function DetailedTreeNode({
  node,
  backendNameById,
  enabledBackendIds,
}: {
  node: StageTreeNode;
  backendNameById?: ReadonlyMap<string, string>;
  enabledBackendIds?: ReadonlySet<string>;
}) {
  const { stage, displayNumber, depth, children } = node;
  const role = stageRoleSummary(stage);
  const backendMissing =
    enabledBackendIds != null &&
    stage.ml_backend_id != null &&
    !enabledBackendIds.has(stage.ml_backend_id);
  const filterDesc = stage.parent_stage != null ? classFilterText(stage) : null;
  const roiDesc = roiText(stage);
  const variantsDesc = variantText(stage);
  const writeKeys = stage.write?.keys ?? [];

  return (
    <li className={depth > 0 ? "ms-5 border-s border-border ps-3" : undefined}>
      <div className="flex flex-col gap-1.5 py-2">
        <div className="flex flex-wrap items-center gap-1.5 text-sm">
          <bdi className="font-mono text-xs font-semibold text-foreground">#{displayNumber}</bdi>
          <Badge variant={role.variant}>{role.label}</Badge>
          {stage.ml_backend_id && (
            <span className="font-medium text-foreground">
              {backendLabel(stage.ml_backend_id, backendNameById)}
            </span>
          )}
          {stage.model_id && (
            <bdi className="font-mono text-xs text-muted-foreground">{stage.model_id}</bdi>
          )}
          {stage.on_failure === "drop_box" && <Badge variant="warning">失败丢框</Badge>}
          {stage.write?.target === "intermediate" && <Badge variant="outline">仅作中间层</Badge>}
          {backendMissing && <Badge variant="danger">项目未启用该服务</Badge>}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {stage.parent_stage != null && (
            <span>
              承接上游 <bdi className="font-mono">#{stage.parent_stage + 1}</bdi>
            </span>
          )}
          {filterDesc && <span>父框筛选：{filterDesc}</span>}
          {roiDesc && <span>输入方式：{roiDesc}</span>}
          {variantsDesc && (
            <span>
              模型变体：<bdi className="font-mono">{variantsDesc}</bdi>
            </span>
          )}
          {stage.label && (
            <span>
              属性前缀：<bdi className="font-mono">{stage.label}_</bdi>
            </span>
          )}
          {stage.write?.target === "attributes" && (
            <span>
              写回属性：
              {writeKeys.length > 0 ? (
                <bdi className="font-mono">{writeKeys.join(", ")}</bdi>
              ) : (
                "全部返回属性"
              )}
            </span>
          )}
          {stage.prompt_type === "text" && <span>运行时需填写源阶段提示词</span>}
        </div>
      </div>

      {children.length > 0 && (
        <ul className="m-0 list-none p-0">
          {children.map((child) => (
            <DetailedTreeNode
              key={child.stage.stage}
              node={child}
              backendNameById={backendNameById}
              enabledBackendIds={enabledBackendIds}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function CompactStageChip({
  stage,
  displayNumber,
  backendNameById,
  enabledBackendIds,
}: {
  stage: PipelineStagePayload;
  displayNumber: number;
  backendNameById?: ReadonlyMap<string, string>;
  enabledBackendIds?: ReadonlySet<string>;
}) {
  const role = stageRoleSummary(stage);
  const backendMissing =
    enabledBackendIds != null &&
    stage.ml_backend_id != null &&
    !enabledBackendIds.has(stage.ml_backend_id);
  const bkName = backendNameById?.get(stage.ml_backend_id);

  return (
    <span className="inline-flex flex-wrap items-center gap-1 text-xs">
      <Badge variant={role.variant}>
        <bdi className="font-mono">#{displayNumber}</bdi>
        <span>{role.label}</span>
      </Badge>
      {bkName && <span className="text-foreground">{bkName}</span>}
      {stage.model_id && (
        <bdi className="font-mono text-muted-foreground">
          {bkName ? `· ${stage.model_id}` : stage.model_id}
        </bdi>
      )}
      {stage.on_failure === "drop_box" && <Badge variant="warning">失败丢框</Badge>}
      {backendMissing && <Badge variant="danger">服务未启用</Badge>}
    </span>
  );
}

function CompactBranchNode({
  node,
  backendNameById,
  enabledBackendIds,
}: {
  node: StageTreeNode;
  backendNameById?: ReadonlyMap<string, string>;
  enabledBackendIds?: ReadonlySet<string>;
}) {
  return (
    <div className={node.depth > 0 ? "ms-3 border-s border-border ps-2" : undefined}>
      <div className="py-0.5">
        <CompactStageChip
          stage={node.stage}
          displayNumber={node.displayNumber}
          backendNameById={backendNameById}
          enabledBackendIds={enabledBackendIds}
        />
      </div>
      {node.children.map((child) => (
        <CompactBranchNode
          key={child.stage.stage}
          node={child}
          backendNameById={backendNameById}
          enabledBackendIds={enabledBackendIds}
        />
      ))}
    </div>
  );
}

export function PipelineTopologySummary({
  stages,
  variant = "compact",
  backendNameById,
  enabledBackendIds,
}: PipelineTopologySummaryProps) {
  if (stages.length === 0) {
    return <span className="text-xs text-muted-foreground">未配置阶段</span>;
  }

  const { roots, hasBranches } = buildStageTree(stages);

  if (variant === "detailed") {
    return (
      <ul className="m-0 list-none divide-y divide-border p-0">
        {roots.map((root) => (
          <DetailedTreeNode
            key={root.stage.stage}
            node={root}
            backendNameById={backendNameById}
            enabledBackendIds={enabledBackendIds}
          />
        ))}
      </ul>
    );
  }

  if (hasBranches) {
    return (
      <div className="flex flex-col gap-0.5">
        {roots.map((root) => (
          <CompactBranchNode
            key={root.stage.stage}
            node={root}
            backendNameById={backendNameById}
            enabledBackendIds={enabledBackendIds}
          />
        ))}
      </div>
    );
  }

  const ordered = stages.slice().sort((a, b) => a.stage - b.stage);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {ordered.map((stage, idx) => (
        <span key={stage.stage} className="inline-flex items-center gap-1.5">
          {idx > 0 && (
            <Icon name="chevRight" size={12} className="text-muted-foreground rtl:rotate-180" />
          )}
          <CompactStageChip
            stage={stage}
            displayNumber={idx + 1}
            backendNameById={backendNameById}
            enabledBackendIds={enabledBackendIds}
          />
        </span>
      ))}
    </div>
  );
}
