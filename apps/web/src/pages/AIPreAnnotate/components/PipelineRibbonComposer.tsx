import { useMemo } from "react";
import { Link } from "react-router-dom";

import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { ProgressBar } from "@/components/ui/ProgressBar";
import type { PipelineStagePayload, PipelineStageStat } from "@/hooks/usePreannotation";
import { PipelineTopologyRibbon } from "../pipelines/PipelineTopologyRibbon";
import {
  ROOT_SID,
  SOURCE_SID,
  computeTopologicalOrder,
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
  readOnly?: boolean;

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
  readOnly = false,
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
  const { stageNumberBySid } = useMemo(() => computeTopologicalOrder(stagesGraph), [stagesGraph]);
  const nodeBySid = useMemo(() => new Map(nodes.map((n) => [n.sid, n])), [nodes]);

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
  const workbenchTitle =
    activeSid === ROOT_SID
      ? "数据源与模态输入"
      : activeSid === SOURCE_SID
        ? "阶段 #1 · 源阶段模型配置"
        : `阶段 #${(selectedNode?.stageNumber ?? 1) + 1} · 下游分支配置`;

  return (
    <div className="flex flex-col gap-4">
      <PipelineTopologyRibbon
        ariaLabel="流水线拓扑步骤条"
        stagesGraph={stagesGraph}
        nodes={nodes}
        activeSid={activeSid}
        onSelectSid={onSelectSid}
        onAddChild={onAddChild}
        onRemoveStage={onRemoveStage}
        readOnly={readOnly}
        sceneMode={sceneMode}
        singleStageLockedReason={singleStageLockedReason}
        workbenchTitle={workbenchTitle}
        lineageText={lineageText}
        selectedNode={selectedNode}
      />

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
              {dataType === "video" ? "视频项目" : sceneMode ? "2D 连续帧场景项目" : "静态图像项目"}
            </div>
            <p className="text-xs text-muted-foreground">
              {dataType === "video"
                ? "支持整段视频多目标追踪（生成跨帧连续轨迹）与逐帧图像检测（生成单帧矩形框）。"
                : sceneMode
                  ? "源阶段与下游阶段对每个场景帧任务独立执行，可在范围挑选器中按帧步长抽样。"
                  : "源阶段对整图产出几何框或分割掩膜，下游阶段对父框裁剪图或框提示做二次识别与分类。"}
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
                  onValueChange={(v) => onExecutionUnitChange((v as "video" | "frame") || "video")}
                >
                  <SegmentedControlItem value="video" disabled={readOnly}>
                    整段序列追踪
                  </SegmentedControlItem>
                  <SegmentedControlItem value="frame" disabled={readOnly}>
                    逐帧图像检测
                  </SegmentedControlItem>
                </SegmentedControl>
                <p className="text-xs text-muted-foreground">
                  {describeVideoSampling(videoSampling)}。
                  <Link
                    to={`/projects/${projectId}/settings/video-sampling`}
                    className="ms-1 text-foreground underline underline-offset-2"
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
              前往阶段 #1
              配置源模型；图像项目可点击阶段右侧「+」继续挂载分类、OCR、框转分割或子目标检测分支。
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
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-3">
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
              <div className="flex flex-col gap-1.5 border-b border-border pb-2">
                <span className="text-xs font-medium text-foreground">视频执行单位</span>
                <SegmentedControl
                  aria-label="源阶段视频执行单位"
                  value={executionUnit}
                  onValueChange={(v) => onExecutionUnitChange((v as "video" | "frame") || "video")}
                >
                  <SegmentedControlItem value="video" disabled={readOnly}>
                    整段追踪
                  </SegmentedControlItem>
                  <SegmentedControlItem value="frame" disabled={readOnly}>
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
                    ? "逐帧模式按项目抽帧配置产出单帧矩形框，当前固定单阶段运行。"
                    : "整段追踪模式产出跨帧目标轨迹，当前固定单阶段运行。"
                  : sourceEffectiveClasses.length > 0
                    ? `当前模型可输出 ${sourceEffectiveClasses.length} 个候选类别，下游阶段可按类名精确过滤需要裁剪处理的父框。`
                    : "源阶段产出的水平矩形框可供下游阶段按裁剪图或框提示继续推理。"}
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
  );
}
