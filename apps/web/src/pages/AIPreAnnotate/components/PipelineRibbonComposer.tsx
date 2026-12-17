import { useMemo } from "react";
import { Link } from "react-router-dom";

import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { ProgressBar } from "@/components/ui/ProgressBar";
import type { PipelineStagePayload, PipelineStageStat } from "@/hooks/usePreannotation";
import {
  ROOT_SID,
  SOURCE_SID,
  computeTopologicalOrder,
  depthBySid,
  type GraphNodeModel,
  type StageCaps,
  type StageEntry,
} from "../utils/pipelineGraph";
import { PreannotateConfigForm } from "./PreannotateConfigForm";
import { StageCard } from "./StageCard";
import type { PreannotateConfig } from "./usePreannotateConfig";

export interface RibbonStageNode extends GraphNodeModel {
  stageNumber: number | null;
  isIntermediate?: boolean;
  dropsBoxOnFailure?: boolean;
}

interface PipelineRibbonComposerProps {
  projectId: string;
  dataType: string;
  sceneMode?: boolean;
  executionUnit: "video" | "frame";
  onExecutionUnitChange: (next: "video" | "frame") => void;
  videoSampling?: {
    mode?: string;
    target_fps?: number | null;
    frame_step?: number | null;
  } | null;
  singleStageLockedReason?: string | null;

  cfg: PreannotateConfig;
  backends: Array<{ id: string; name: string }>;
  selectedBackendId: string | null;
  onSelectBackend: (id: string | null) => void;
  projectMlBackendId?: string | null;
  projectClasses: string[];
  projectAttributeKeys: string[];
  sourceEffectiveClasses: string[];

  stagesGraph: StageEntry[];
  selectedSid: string;
  onSelectSid: (sid: string) => void;
  nodes: RibbonStageNode[];
  stageStatByIndex: ReadonlyMap<number, PipelineStageStat>;
  stagesRunning: boolean;
  hydrationEpoch?: number;
  loadedSeedsBySid: Readonly<Record<string, PipelineStagePayload>>;
  conflictPerCard: Readonly<Record<string, Set<string>>>;
  stageCapsBySid: Readonly<Record<string, StageCaps | null>>;

  onAddChild: (parentSid: string) => void;
  onRemoveStage: (sid: string) => void;
  onReparentStage: (childSid: string, newParentSid: string) => void;
  canReparentConn: (childSid: string, newParentSid: string) => boolean;
  onStageChange: (sid: string, payload: PipelineStagePayload | null) => void;
  onStageCaps: (sid: string, caps: StageCaps | null) => void;
}

function describeVideoSampling(sampling: PipelineRibbonComposerProps["videoSampling"]): string {
  if (!sampling || !sampling.mode || sampling.mode === "none") {
    return "按原始视频全部帧执行（未启用抽帧）";
  }
  if (sampling.mode === "fps" && sampling.target_fps) {
    return `按目标帧率抽帧（${sampling.target_fps} FPS）`;
  }
  if (sampling.mode === "step" && sampling.frame_step) {
    return `按固定帧步长抽帧（每 ${sampling.frame_step} 帧取 1 帧）`;
  }
  return `抽帧策略：${sampling.mode}`;
}

export function PipelineRibbonComposer({
  projectId,
  dataType,
  sceneMode = false,
  executionUnit,
  onExecutionUnitChange,
  videoSampling,
  singleStageLockedReason,
  cfg,
  backends,
  selectedBackendId,
  onSelectBackend,
  projectMlBackendId,
  projectClasses,
  projectAttributeKeys,
  sourceEffectiveClasses,
  stagesGraph,
  selectedSid,
  onSelectSid,
  nodes,
  stageStatByIndex,
  stagesRunning,
  hydrationEpoch = 0,
  loadedSeedsBySid,
  conflictPerCard,
  stageCapsBySid,
  onAddChild,
  onRemoveStage,
  onReparentStage,
  canReparentConn,
  onStageChange,
  onStageCaps,
}: PipelineRibbonComposerProps) {
  const depths = useMemo(() => depthBySid(stagesGraph), [stagesGraph]);
  const { stageNumberBySid } = useMemo(() => computeTopologicalOrder(stagesGraph), [stagesGraph]);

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

  const selectedNode = nodeBySid.get(selectedSid) ?? nodeBySid.get(SOURCE_SID) ?? nodes[0];
  const activeSid = selectedNode?.sid ?? SOURCE_SID;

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

  const parentClassesForSid = (parentSid: string | null): string[] => {
    if (!parentSid || parentSid === SOURCE_SID) {
      return sourceEffectiveClasses.length > 0 ? sourceEffectiveClasses : projectClasses;
    }
    const caps = stageCapsBySid[parentSid];
    if (caps?.outputClasses && caps.outputClasses.length > 0) {
      return caps.outputClasses;
    }
    return projectClasses;
  };

  const validParentsForChild = (childSid: string): Array<{ sid: string; label: string }> => {
    const currentParent = stagesGraph.find((e) => e.sid === childSid)?.parentSid ?? SOURCE_SID;
    const candidates: Array<{ sid: string; label: string }> = [];
    for (const n of nodes) {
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

  const sourceStat = stageStatByIndex.get(0);
  const totalModelStages = nodes.filter((n) => n.sid !== ROOT_SID).length;

  return (
    <div className="flex flex-col gap-4">
      <div
        role="region"
        aria-label="流水线拓扑步骤条"
        className="flex flex-col gap-2.5 border-b border-border pb-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">拓扑流向</span>
            <span className="tabular-nums">共 {totalModelStages} 个推理阶段（上限 3 层深度）</span>
            {singleStageLockedReason && (
              <span className="text-status-caution">· {singleStageLockedReason}</span>
            )}
          </div>
          {!singleStageLockedReason && selectedNode && selectedNode.canAddChild && (
            <Button
              type="button"
              size="xs"
              variant="default"
              onClick={() => onAddChild(selectedNode.sid)}
            >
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
                    const stageLabel = isRootSource ? "数据源" : `#${(node.stageNumber ?? 0) + 1}`;
                    const parentNode = node.parentSid ? nodeBySid.get(node.parentSid) : null;
                    const parentNum =
                      parentNode && parentNode.sid !== ROOT_SID && parentNode.stageNumber != null
                        ? `#${parentNode.stageNumber + 1}`
                        : null;
                    const hasIssue = Boolean(node.warning) || node.conflict;
                    const allowPlus = !singleStageLockedReason && node.canAddChild && !isRootSource;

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
                          onClick={() => onSelectSid(node.sid)}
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
                              {node.dropsBoxOnFailure && <Badge variant="warning">失败丢框</Badge>}
                            </div>

                            {!isRootSource && (
                              <>
                                {hasIssue ? (
                                  <Badge variant="warning">需检查</Badge>
                                ) : node.runState === "running" ? (
                                  <Badge variant="ai" dot>
                                    运行中
                                  </Badge>
                                ) : !node.ready ? (
                                  <Badge variant="outline">待配置</Badge>
                                ) : (
                                  <Badge variant="success">就绪</Badge>
                                )}
                              </>
                            )}
                          </div>

                          <div className="truncate text-xs text-muted-foreground">
                            {isRootSource ? (
                              <span>
                                {node.sourceTypeLabel ?? "图像"}
                                {sceneMode ? " · 连续帧场景" : ""}
                                {node.executionUnitLabel ? ` · ${node.executionUnitLabel}` : ""}
                              </span>
                            ) : (
                              <span>
                                {node.backendName ? `${node.backendName} · ` : ""}
                                {node.detail || "未配置模型"}
                              </span>
                            )}
                          </div>

                          {(parentNum || node.classFilter || node.ok != null) && !isRootSource && (
                            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                              {parentNum && (
                                <span>
                                  承接 <span className="font-mono">{parentNum}</span>
                                </span>
                              )}
                              {node.classFilter && <span>· {node.classFilter}</span>}
                              {node.ok != null && (
                                <span className="text-status-positive">
                                  ·{" "}
                                  {node.targeted != null
                                    ? `命中 ${node.ok}/${node.targeted}`
                                    : `检出 ${node.ok}`}
                                </span>
                              )}
                            </div>
                          )}
                        </button>

                        {allowPlus && (
                          <div className="flex items-center border-l border-border px-1.5">
                            <button
                              type="button"
                              aria-label={`在阶段 ${stageLabel} 后新增子阶段`}
                              title="在此阶段后新增下游子阶段"
                              onClick={() => onAddChild(node.sid)}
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
                  ? "数据源与模态输入"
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
                onClick={() => onAddChild(activeSid)}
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
                onClick={() => onRemoveStage(activeSid)}
              >
                <Icon name="trash" size={12} />
                删除此阶段
              </Button>
            )}
          </div>
        </div>

        {selectedNode?.warning && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md bg-status-caution-soft p-(--sc-pad-box) text-xs text-status-caution"
          >
            <Icon name="warning" size={14} />
            <span>{selectedNode.warning}</span>
          </div>
        )}

        {activeSid === ROOT_SID && (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">1. 项目模态</span>
              <div className="text-sm font-medium text-foreground">
                {dataType === "video"
                  ? "视频项目（video）"
                  : sceneMode
                    ? "2D 连续帧场景项目（image · scene_mode）"
                    : "静态图像项目（image）"}
              </div>
              <p className="text-xs text-muted-foreground">
                {dataType === "video"
                  ? "支持整段视频多目标追踪（生成跨帧轨迹）与逐帧图像检测（生成单帧视频框）。"
                  : sceneMode
                    ? "源阶段与下游阶段对每个场景帧任务独立执行，可在范围挑选器中按帧步长抽样。"
                    : "源阶段对整图产出几何框或分割掩膜，下游阶段对父框裁剪或几何提示做二次富集。"}
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {dataType === "video" ? "2. 视频执行单位与抽帧" : "2. 项目类别与属性承接"}
              </span>
              {dataType === "video" ? (
                <>
                  <SegmentedControl
                    aria-label="视频执行单位"
                    value={executionUnit}
                    onValueChange={(v) =>
                      onExecutionUnitChange((v as "video" | "frame") || "video")
                    }
                  >
                    <SegmentedControlItem value="video" className="h-(--sc-ctrl-h-sm)">
                      整段序列追踪
                    </SegmentedControlItem>
                    <SegmentedControlItem value="frame" className="h-(--sc-ctrl-h-sm)">
                      逐帧图像检测
                    </SegmentedControlItem>
                  </SegmentedControl>
                  <p className="text-xs text-muted-foreground">
                    {describeVideoSampling(videoSampling)}。
                    <Link
                      to={`/projects/${projectId}/settings/video-sampling`}
                      className="ml-1 text-foreground underline underline-offset-2"
                    >
                      调整视频抽帧设置
                    </Link>
                  </p>
                </>
              ) : (
                <p className="text-xs text-muted-foreground tabular-nums">
                  当前项目已定义 {projectClasses.length} 个标签类别、{projectAttributeKeys.length}{" "}
                  个属性字段。下游识别或分类阶段产出的键值将自动合并至父框属性。
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted-foreground">3. 下一步操作</span>
              <p className="text-xs text-muted-foreground">
                点击上方拓扑条中的「#1」配置源阶段模型，或在源阶段右侧点「+」添加第二层分类、OCR
                识别、框转分割或子目标检测分支。
              </p>
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => onSelectSid(SOURCE_SID)}
                >
                  前往阶段 #1 配置源模型
                </Button>
              </div>
            </div>
          </div>
        )}

        <div hidden={activeSid !== SOURCE_SID}>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-start">
            <div className="flex flex-col gap-3 lg:col-span-2">
              <span className="text-xs font-medium text-muted-foreground">
                1. 源阶段模型服务、提示词与推理参数
              </span>
              <PreannotateConfigForm
                cfg={cfg}
                backends={backends}
                selectedBackendId={selectedBackendId}
                onSelectBackend={onSelectBackend}
                projectMlBackendId={projectMlBackendId}
                backendSelectorLabel="源阶段模型服务"
                hideSourceWarnings
              />
            </div>

            <div className="flex flex-col gap-3">
              <span className="text-xs font-medium text-muted-foreground">
                2. 源阶段产物与下游衔接
              </span>
              {dataType === "video" && (
                <div className="flex flex-col gap-1.5 pb-2 border-b border-border">
                  <span className="text-xs font-medium text-foreground">视频执行单位</span>
                  <SegmentedControl
                    aria-label="源阶段视频执行单位"
                    value={executionUnit}
                    onValueChange={(v) =>
                      onExecutionUnitChange((v as "video" | "frame") || "video")
                    }
                  >
                    <SegmentedControlItem value="video" className="h-(--sc-ctrl-h-sm)">
                      整段追踪
                    </SegmentedControlItem>
                    <SegmentedControlItem value="frame" className="h-(--sc-ctrl-h-sm)">
                      逐帧检测
                    </SegmentedControlItem>
                  </SegmentedControl>
                  <span className="text-xs text-muted-foreground">
                    {describeVideoSampling(videoSampling)}
                  </span>
                </div>
              )}

              <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">输出供下游消费</span>
                  <Badge variant={cfg.configReady ? "success" : "outline"}>
                    {cfg.configReady ? "配置就绪" : "待完善"}
                  </Badge>
                </div>
                <p>
                  {dataType === "video"
                    ? executionUnit === "frame"
                      ? "逐帧模式对抽样帧产出单帧矩形框（video_bbox），当前后端固定单阶段运行。"
                      : "整段追踪模式产出跨帧目标轨迹（video_track_bbox），当前后端固定单阶段运行。"
                    : sourceEffectiveClasses.length > 0
                      ? `当前模型可输出 ${sourceEffectiveClasses.length} 个候选类别，下游阶段可按类名精确过滤需要裁剪处理的父框。`
                      : "源阶段产出的水平矩形框可供下游阶段按裁剪图（crop）或框提示（bbox）继续推理。"}
                </p>
                {sourceStat && (
                  <div className="mt-1 flex flex-col gap-1 border-t border-border pt-2 tabular-nums">
                    <ProgressBar value={stagesRunning ? 60 : 100} />
                    <span>最近一次运行源阶段共检出 {sourceStat.detected ?? 0} 个目标</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {stagesGraph.map((entry) => {
          if (entry.parentSid == null || entry.sid === SOURCE_SID) return null;
          const stageNum = stageNumberBySid[entry.sid] ?? 1;
          const stat = stageStatByIndex.get(stageNum);
          const runState: "pending" | "running" | "done" = stagesRunning
            ? "running"
            : stat
              ? "done"
              : "pending";
          return (
            <StageCard
              key={`${hydrationEpoch}:${entry.sid}`}
              id={entry.sid}
              displayIndex={stageNum + 1}
              projectId={projectId}
              backends={backends}
              projectMlBackendId={projectMlBackendId}
              sourceBackendId={cfg.backendId}
              projectClasses={projectClasses}
              parentClassOptions={parentClassesForSid(entry.parentSid)}
              projectAttributeKeys={projectAttributeKeys}
              conflictKeys={conflictPerCard[entry.sid]}
              stat={stat}
              runState={runState}
              hidden={activeSid !== entry.sid}
              initialSeed={loadedSeedsBySid[entry.sid] ?? null}
              parentSid={entry.parentSid}
              validParentOptions={validParentsForChild(entry.sid)}
              onReparentStage={(newParentSid) => onReparentStage(entry.sid, newParentSid)}
              layoutMode="three-col"
              hideHeader
              onChange={onStageChange}
              onCaps={onStageCaps}
              onRemove={onRemoveStage}
            />
          );
        })}
      </div>
    </div>
  );
}
