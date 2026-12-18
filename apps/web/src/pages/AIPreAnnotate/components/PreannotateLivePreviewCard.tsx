import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  mlBackendsApi,
  type PredictTestNormalizedItem,
  type PredictTestRequest,
  type PredictTestResponse,
} from "@/api/ml-backends";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { SelectionCheckbox } from "@/components/ui/SelectionBar";
import type { PredictMode } from "@/hooks/usePreannotation";
import type { PreannotateScopeState } from "./PreannotateScopePicker";
import {
  PreannotateClassMappingSummary,
  type ClassMappingSummary,
  type ProjectClassesConfigMap,
} from "./PreannotateClassMappingSummary";
import { PreannotateSampleOverlay } from "./PreannotateSampleOverlay";
import { useSampleTaskPicker } from "./useSampleTaskPicker";

const PREDICT_MODES: readonly PredictMode[] = ["skip_predicted", "overwrite", "append"];
const PREDICT_MODE_LABELS: Record<PredictMode, string> = {
  skip_predicted: "跳过已有预测",
  overwrite: "覆盖已有预测",
  append: "追加新预测",
};

interface ScopeSummaryView {
  wholeBatchCount: number;
  explicitTaskCount: number;
  estimatedTotalTasks: number;
  requestSliceCount: number;
}

interface ConflictResolutionConfig {
  conflictKeys: readonly string[];
  lastWins: boolean;
  onLastWinsChange: (next: boolean) => void;
}

interface Props {
  projectId: string;
  backendId: string | null;
  scope: PreannotateScopeState;
  scopeSelected: boolean;
  scopeSummary: ScopeSummaryView;
  isVideo: boolean;
  executionUnit: "video" | "frame";
  isMultiStageSavedPipeline: boolean;
  predictMode: PredictMode;
  onPredictModeChange: (next: PredictMode) => void;
  concurrency?: "serial" | "parallel";
  onConcurrencyChange?: (next: "serial" | "parallel") => void;
  conflictResolution?: ConflictResolutionConfig | null;
  maxConcurrency: number | null;
  projectClassesConfig: ProjectClassesConfigMap | undefined;
  classMappingSummary: ClassMappingSummary | null;
  liveConfidenceThreshold: number | null;
  nonConfidenceConfigSignature: string;
  buildPredictTestPayload: (options: { frameIndex?: number }) => PredictTestRequest | null;
  canRun: boolean;
  submitting: boolean;
  onRun: () => void;
}

interface PreviewRunRecord {
  taskId: string;
  configSignature: string;
  response: PredictTestResponse;
  items: PredictTestNormalizedItem[];
  frameIndex: number | null;
}

export function PreannotateLivePreviewCard({
  projectId,
  backendId,
  scope,
  scopeSelected,
  scopeSummary,
  isVideo,
  executionUnit,
  isMultiStageSavedPipeline,
  predictMode,
  onPredictModeChange,
  concurrency,
  onConcurrencyChange,
  conflictResolution,
  maxConcurrency,
  projectClassesConfig,
  classMappingSummary,
  liveConfidenceThreshold,
  nonConfidenceConfigSignature,
  buildPredictTestPayload,
  canRun,
  submitting,
  onRun,
}: Props) {
  const picker = useSampleTaskPicker({
    projectId,
    scope,
    enabled: scopeSelected,
  });

  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [runRecord, setRunRecord] = useState<PreviewRunRecord | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cancelInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setTesting(false);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    cancelInFlight();
    setTestError(null);
  }, [picker.sampleTask?.id, backendId, cancelInFlight]);

  const activeRun =
    runRecord && picker.sampleTask && runRecord.taskId === picker.sampleTask.id ? runRecord : null;

  const isConfigStale =
    activeRun !== null && activeRun.configSignature !== nonConfidenceConfigSignature;

  const visibleItems = useMemo(() => {
    if (!activeRun) return [];
    if (liveConfidenceThreshold == null) return activeRun.items;
    return activeRun.items.filter((item) => {
      if (typeof item.confidence !== "number") return true;
      return item.confidence >= liveConfidenceThreshold;
    });
  }, [activeRun, liveConfidenceThreshold]);

  const runPreview = useCallback(
    async (options: { frameIndex?: number }) => {
      if (!backendId || !picker.sampleTask) return;
      const payload = buildPredictTestPayload(options);
      if (!payload) return;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setTesting(true);
      setTestError(null);

      try {
        const response = await mlBackendsApi.predictTest(
          projectId,
          backendId,
          picker.sampleTask.id,
          payload,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        const items = response.results.flatMap((entry) => entry.normalized_items ?? []);
        setRunRecord({
          taskId: picker.sampleTask.id,
          configSignature: nonConfidenceConfigSignature,
          response,
          items,
          frameIndex: response.frame_index ?? options.frameIndex ?? null,
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : "单张试跑失败，请检查模型服务状态";
        setTestError(message);
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setTesting(false);
        }
      }
    },
    [
      backendId,
      picker.sampleTask,
      buildPredictTestPayload,
      projectId,
      nonConfidenceConfigSignature,
    ],
  );

  const canTestSingle = Boolean(backendId && picker.sampleTask && !testing);
  const firstResult = activeRun?.response.results[0] ?? null;
  const latencyMs = firstResult?.inference_time_ms ?? activeRun?.response.wall_time_ms ?? null;

  return (
    <aside
      aria-label="单张实时试跑与执行摘要"
      data-testid="preannotate-live-preview-panel"
      className="flex min-w-0 flex-col divide-y divide-border rounded-xl border border-border bg-card xl:sticky xl:top-4"
    >
      <div className="flex flex-col gap-3 p-(--sc-pad-panel)">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">单张样本试跑</h2>
            {picker.samplePositionLabel && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {picker.samplePositionLabel}
              </span>
            )}
          </div>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!picker.canCycle || picker.loading}
            onClick={() => {
              cancelInFlight();
              picker.nextSample();
            }}
          >
            <Icon name="refresh" size={12} />
            换一张
          </Button>
        </div>

        {picker.sampleTask && (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate text-foreground" title={picker.sampleTask.file_name}>
              {picker.sampleTask.file_name}
            </span>
            {picker.sampleTask.display_id && (
              <bdi className="shrink-0 font-mono text-xs">{picker.sampleTask.display_id}</bdi>
            )}
          </div>
        )}

        <PreannotateSampleOverlay
          sampleTask={picker.sampleTask}
          loading={picker.loading}
          error={picker.error}
          isVideo={isVideo}
          frameIndex={0}
          visibleItems={visibleItems}
          projectClassesConfig={projectClassesConfig}
        />

        {isMultiStageSavedPipeline && (
          <p className="text-xs text-muted-foreground">
            当前选用多阶段编排，单张试跑仅预览源阶段模型输出，完整多阶段以批量入队结果为准。
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {isVideo && executionUnit === "video" ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={!canTestSingle}
                onClick={() => void runPreview({ frameIndex: 0 })}
              >
                <Icon name="sparkles" size={14} />
                {testing ? "正在试跑…" : "试跑首帧看检出"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={!canTestSingle}
                onClick={() => void runPreview({})}
                title="调用整段视频同步追踪试跑，耗时较长"
              >
                整段追踪试跑
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={!canTestSingle}
              onClick={() =>
                void runPreview(isVideo && executionUnit === "frame" ? { frameIndex: 0 } : {})
              }
            >
              <Icon name="sparkles" size={14} />
              {testing
                ? "正在试跑…"
                : isVideo && executionUnit === "frame"
                  ? "试跑首帧"
                  : "试跑单张"}
            </Button>
          )}
          {testing && (
            <Button type="button" size="sm" variant="ghost" onClick={cancelInFlight}>
              取消
            </Button>
          )}
        </div>

        {testError && (
          <p role="alert" className="text-xs text-status-danger">
            {testError}
          </p>
        )}

        {activeRun && (
          <div className="flex flex-col gap-1.5 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
              <Badge variant={visibleItems.length > 0 ? "success" : "outline"}>
                显示 {visibleItems.length} / 总检出 {activeRun.items.length}
              </Badge>
              {latencyMs != null && <Badge variant="outline">{latencyMs} ms</Badge>}
              {firstResult?.cache_hit && <Badge variant="accent">热缓存</Badge>}
              {firstResult?.model_version && (
                <bdi className="font-mono text-xs text-muted-foreground">
                  {firstResult.model_version}
                </bdi>
              )}
            </div>
            {liveConfidenceThreshold != null && activeRun.items.length > 0 && (
              <span className="text-muted-foreground tabular-nums">
                已按当前置信度阈值 {liveConfidenceThreshold.toFixed(2)} 本地即时筛选。
              </span>
            )}
            {isConfigStale && (
              <span className="text-status-caution">
                模型或非阈值参数已变更，点击重新试跑查看最新推理结果。
              </span>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3 p-(--sc-pad-panel)">
        <PreannotateClassMappingSummary projectId={projectId} summary={classMappingSummary} />

        <div className="flex flex-col gap-2.5 text-xs">
          <div className="flex flex-col gap-1">
            <span className="font-medium text-foreground">执行范围与策略</span>
            {scopeSelected ? (
              <span className="text-foreground tabular-nums">
                {scopeSummary.wholeBatchCount > 0 ? `${scopeSummary.wholeBatchCount} 个整批` : ""}
                {scopeSummary.wholeBatchCount > 0 && scopeSummary.explicitTaskCount > 0
                  ? " + "
                  : ""}
                {scopeSummary.explicitTaskCount > 0
                  ? `${scopeSummary.explicitTaskCount} 道指定待处理题`
                  : ""}
                （预计约 {scopeSummary.estimatedTotalTasks} 题，分 {scopeSummary.requestSliceCount}{" "}
                次请求幂等入队）
              </span>
            ) : (
              <span className="text-muted-foreground">
                请先在左侧勾选至少 1 个批次，或通过「挑选任务」选择待处理题目。
              </span>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">已有预测处理</span>
            <SegmentedControl
              aria-label="已有预测处理模式"
              value={predictMode}
              onValueChange={(next) => onPredictModeChange(next || "skip_predicted")}
              className="w-full"
            >
              {PREDICT_MODES.map((m) => (
                <SegmentedControlItem key={m} value={m} className="flex-1 px-2">
                  {PREDICT_MODE_LABELS[m]}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>

          {scopeSummary.requestSliceCount > 1 && concurrency && onConcurrencyChange && (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">多请求入队方式</span>
              <SegmentedControl
                aria-label="多请求入队并发方式"
                value={concurrency}
                onValueChange={(next) => onConcurrencyChange(next || "serial")}
                className="w-full"
              >
                <SegmentedControlItem value="serial" className="flex-1 px-2">
                  串行入队
                </SegmentedControlItem>
                <SegmentedControlItem value="parallel" className="flex-1 px-2">
                  并行入队
                </SegmentedControlItem>
              </SegmentedControl>
            </div>
          )}

          {conflictResolution && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-status-caution">
              <SelectionCheckbox
                checked={conflictResolution.lastWins}
                onChange={() => conflictResolution.onLastWinsChange(!conflictResolution.lastWins)}
                aria-label="多阶段同名属性键允许末位覆盖"
              />
              <span>同名属性键（{conflictResolution.conflictKeys.join("、")}）按末位阶段覆盖</span>
            </label>
          )}

          <span className="text-muted-foreground tabular-nums">
            不修改已采纳人工标注
            {maxConcurrency != null ? ` · 最大并发 ${maxConcurrency}` : ""}
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-2 p-(--sc-pad-panel)">
        <Button
          type="button"
          variant="primary"
          className="w-full justify-center"
          disabled={!canRun}
          onClick={onRun}
        >
          <Icon name="sparkles" size={14} />
          {submitting
            ? "正在提交预标作业…"
            : scopeSelected
              ? `开始预标注（${scopeSummary.requestSliceCount} 项入队）`
              : "开始预标注"}
        </Button>
      </div>
    </aside>
  );
}
