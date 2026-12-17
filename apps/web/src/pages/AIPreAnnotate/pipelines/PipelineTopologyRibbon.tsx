import { useMemo } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { confirmDialog } from "@/components/ui/decisionDialog";
import {
  ROOT_SID,
  SOURCE_SID,
  depthBySid,
  descendantsOf,
  type StageEntry,
} from "../utils/pipelineGraph";
import type { RibbonStageNode } from "../components/PipelineRibbonComposer";

interface PipelineTopologyRibbonProps {
  ariaLabel: string;
  stagesGraph: readonly StageEntry[];
  nodes: readonly RibbonStageNode[];
  activeSid: string;
  onSelectSid: (sid: string) => void;
  onAddChild: (parentSid: string) => void;
  onRemoveStage: (sid: string) => void;
  readOnly?: boolean;
  sceneMode?: boolean;
  singleStageLockedReason?: string | null;
  emptyDownstreamHint?: string | null;
  workbenchTitle: string;
  lineageText: string;
  selectedNode: RibbonStageNode | undefined;
}

function fullDetailText(node: RibbonStageNode, isRootSource: boolean, sceneMode: boolean): string {
  if (isRootSource) {
    return [
      node.sourceTypeLabel ?? "图像",
      sceneMode ? "连续帧场景" : null,
      node.executionUnitLabel ?? null,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return [node.backendName ?? null, node.detail || "未选择模型"].filter(Boolean).join(" · ");
}

export function PipelineTopologyRibbon({
  ariaLabel,
  stagesGraph,
  nodes,
  activeSid,
  onSelectSid,
  onAddChild,
  onRemoveStage,
  readOnly = false,
  sceneMode = false,
  singleStageLockedReason,
  emptyDownstreamHint,
  workbenchTitle,
  lineageText,
  selectedNode,
}: PipelineTopologyRibbonProps) {
  const depths = useMemo(() => depthBySid(stagesGraph as StageEntry[]), [stagesGraph]);
  const nodeBySid = useMemo(() => new Map(nodes.map((n) => [n.sid, n])), [nodes]);

  const depthColumns = useMemo(() => {
    const grouped = new Map<number, RibbonStageNode[]>();
    for (const node of nodes) {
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
  }, [nodes, depths]);

  const orderedVerticalNodes = useMemo(() => {
    const out: Array<{ node: RibbonStageNode; depth: number }> = [];
    for (const col of depthColumns) {
      for (const node of col.items) {
        out.push({ node, depth: col.depth });
      }
    }
    return out;
  }, [depthColumns]);

  const totalModelStages = nodes.filter((n) => n.sid !== ROOT_SID).length;

  const confirmAndRemoveActiveStage = async () => {
    if (activeSid === ROOT_SID || activeSid === SOURCE_SID) return;
    const descCount = descendantsOf(stagesGraph as StageEntry[], activeSid).size;
    const stageLabel = selectedNode?.stageNumber != null ? `#${selectedNode.stageNumber + 1}` : "";
    const confirmed = await confirmDialog({
      tone: "danger",
      title: `删除阶段 ${stageLabel}`.trim(),
      description:
        descCount > 0
          ? `删除该阶段将同步移除其下游 ${descCount} 个子阶段的配置，且无法撤销。`
          : "删除后将移除该阶段的配置，且无法撤销。",
      confirmLabel: "删除阶段",
    });
    if (confirmed) {
      onRemoveStage(activeSid);
    }
  };

  const renderNodeCard = (node: RibbonStageNode, layout: "horizontal" | "vertical") => {
    const isSelected = node.sid === activeSid;
    const isRootSource = node.sid === ROOT_SID;
    const stageLabel = isRootSource ? "数据源" : `#${(node.stageNumber ?? 0) + 1}`;
    const parentNode = node.parentSid ? nodeBySid.get(node.parentSid) : null;
    const parentNum =
      parentNode && parentNode.sid !== ROOT_SID && parentNode.stageNumber != null
        ? `#${parentNode.stageNumber + 1}`
        : null;
    const hasIssue = Boolean(node.warning) || node.conflict;
    const allowPlus = !readOnly && !singleStageLockedReason && node.canAddChild && !isRootSource;
    const detail = fullDetailText(node, isRootSource, sceneMode);

    const cardWidth = layout === "horizontal" ? "min-w-52 max-w-72" : "w-full min-w-0";
    const cardTone = isSelected
      ? "border-foreground bg-accent/60"
      : hasIssue
        ? "border-status-caution bg-background hover:bg-muted/40"
        : "border-border bg-background hover:bg-muted/40";

    return (
      <div
        key={node.sid}
        className={`flex ${cardWidth} items-stretch rounded-md border transition-colors ${cardTone}`}
      >
        <Tooltip name={detail} side="bottom">
          <button
            type="button"
            aria-current={isSelected ? "step" : undefined}
            onClick={() => onSelectSid(node.sid)}
            className="flex min-w-0 flex-1 flex-col gap-1 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-start"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5">
                {isRootSource ? (
                  <span className="text-xs font-semibold text-muted-foreground">{stageLabel}</span>
                ) : (
                  <bdi className="font-mono text-xs font-semibold text-foreground">
                    {stageLabel}
                  </bdi>
                )}
                <Badge variant={node.role.variant}>{node.role.label}</Badge>
                {node.dropsBoxOnFailure && <Badge variant="warning">失败丢框</Badge>}
              </div>

              {!isRootSource &&
                (hasIssue ? (
                  <Badge variant="warning">需检查</Badge>
                ) : node.runState === "running" ? (
                  <Badge variant="ai" dot>
                    运行中
                  </Badge>
                ) : !node.ready ? (
                  <Badge variant="outline">待配置</Badge>
                ) : (
                  <Badge variant="success">就绪</Badge>
                ))}
            </div>

            <div className="truncate text-xs text-muted-foreground">{detail}</div>

            {(parentNum || node.classFilter || node.ok != null) && !isRootSource && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                {parentNum && (
                  <span>
                    承接 <bdi className="font-mono">{parentNum}</bdi>
                  </span>
                )}
                {node.classFilter && <span>· {node.classFilter}</span>}
                {node.ok != null && (
                  <span className="text-status-positive">
                    ·{" "}
                    {node.targeted != null ? `命中 ${node.ok}/${node.targeted}` : `检出 ${node.ok}`}
                  </span>
                )}
              </div>
            )}
          </button>
        </Tooltip>

        {allowPlus && (
          <div className="flex items-center border-s border-border px-1.5">
            <Tooltip name={`在阶段 ${stageLabel} 后新增下游子阶段`} side="bottom">
              <button
                type="button"
                aria-label={`在阶段 ${stageLabel} 后新增子阶段`}
                onClick={() => onAddChild(node.sid)}
                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <Icon name="plus" size={14} />
              </button>
            </Tooltip>
          </div>
        )}
      </div>
    );
  };

  const selectedDetailText = selectedNode
    ? fullDetailText(selectedNode, selectedNode.sid === ROOT_SID, sceneMode)
    : "";

  return (
    <div className="flex flex-col gap-4">
      <div
        role="region"
        aria-label={ariaLabel}
        className="flex flex-col gap-2.5 border-b border-border pb-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">拓扑流向</span>
            <span className="tabular-nums">共 {totalModelStages} 个推理阶段（最多 3 层）</span>
            {singleStageLockedReason && (
              <span className="text-status-caution">· {singleStageLockedReason}</span>
            )}
            {!singleStageLockedReason && emptyDownstreamHint && (
              <span>· {emptyDownstreamHint}</span>
            )}
          </div>
          {!readOnly && !singleStageLockedReason && (
            <span className="text-xs text-muted-foreground">点击阶段上的「+」可挂载下游子阶段</span>
          )}
        </div>

        <div className="flex flex-col gap-2 sm:hidden">
          {orderedVerticalNodes.map(({ node, depth }) => (
            <div
              key={node.sid}
              className={depth > 0 ? "ms-3 border-s border-border ps-2.5" : undefined}
            >
              {renderNodeCard(node, "vertical")}
            </div>
          ))}
        </div>

        <div className="hidden overflow-x-auto overscroll-contain pb-1 sm:block">
          <div className="flex min-w-max items-center gap-2">
            {depthColumns.map((col, colIdx) => (
              <div key={col.depth} className="flex items-center gap-2">
                {colIdx > 0 && (
                  <span className="shrink-0 text-muted-foreground" aria-hidden="true">
                    <Icon name="chevRight" size={14} className="rtl:rotate-180" />
                  </span>
                )}
                <div className="flex flex-col gap-2">
                  {col.items.map((node) => renderNodeCard(node, "horizontal"))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">{workbenchTitle}</h2>
            {selectedNode && (
              <Badge variant={selectedNode.role.variant}>{selectedNode.role.label}</Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {lineageText}
            {selectedDetailText ? ` · ${selectedDetailText}` : ""}
          </p>
        </div>

        {!readOnly && activeSid !== ROOT_SID && activeSid !== SOURCE_SID && (
          <Button
            type="button"
            size="sm"
            variant="danger"
            onClick={() => void confirmAndRemoveActiveStage()}
          >
            <Icon name="trash" size={14} />
            删除此阶段
          </Button>
        )}
      </div>
    </div>
  );
}
