import { useCallback, useRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Layers } from "lucide-react";
import { modelMetrics, record, type ModelTask, type TrainedModelOut } from "@/api/trainedModels";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { TrainingError, TrainingLoading } from "../Training/TrainingFeedback";
import { trainingTaskOf } from "../Training/trainingPresentation";
import {
  TrainingListControls,
  trainingRecordPath,
  type TrainingListFilters,
} from "../Training/TrainingListControls";

export function ProjectModelList({
  projectId,
  filters,
  onChange,
  onReset,
  archive,
  onArchive,
  items,
  total,
  loading,
  error,
  onRetry,
  hasNextPage,
  isFetchingNextPage,
  isFetchNextPageError = false,
  onFetchNextPage,
  resetKey,
  params,
  onRegister,
  onSetDefault,
  task,
  taskFilter,
  defaultPreannotation,
  modelHref,
}: {
  projectId: string;
  filters: TrainingListFilters;
  onChange: (values: Partial<TrainingListFilters>) => void;
  onReset: () => void;
  archive: "exclude" | "include" | "only";
  onArchive: (value: string) => void;
  items: TrainedModelOut[];
  total?: number | null;
  loading: boolean;
  error?: string;
  onRetry: () => void;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError?: boolean;
  onFetchNextPage: () => void;
  resetKey?: string;
  params: URLSearchParams;
  onRegister: () => void;
  onSetDefault: (modelId: string, trigger: HTMLButtonElement) => void;
  task: ModelTask | "all";
  taskFilter: ReactNode;
  modelHref?: (modelId: string, params: URLSearchParams) => string;
  defaultPreannotation?: {
    modelId: string | null | undefined;
    loading: boolean;
    pending: boolean;
    onDisable: (modelId: string) => void;
  };
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const infinite = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 56,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage: onFetchNextPage,
    resetKey,
    scrollElementRef: scrollRef,
    enabled: !loading && !error,
  });
  const getItemKey = useCallback((model: TrainedModelOut) => model.id, []);
  const taskFiltered = !!filters.task && task !== "all";
  const filtered =
    archive !== "exclude" ||
    taskFiltered ||
    Object.entries(filters).some(([key, value]) => key !== "task" && !!value);
  const modelParams = new URLSearchParams(params);
  modelParams.set("model_task", task);
  const columns = [
    "模型名称",
    "型号",
    "类型",
    "状态",
    "框架",
    "类别",
    task === "segment" ? "掩码 mAP50-95" : "mAP50-95",
    "创建时间",
  ];

  return (
    <section aria-label="模型列表" className="min-w-0">
      <TrainingListControls
        kind="模型"
        filters={{ ...filters, task: "" }}
        onChange={onChange}
        onReset={onReset}
        hasExtraFilters={archive !== "exclude" || taskFiltered}
      >
        {taskFilter}
        <NativeSelect
          size="sm"
          aria-label="模型显示范围"
          value={archive}
          onChange={(event) => onArchive(event.target.value)}
        >
          <option value="exclude">未归档及默认模型</option>
          <option value="include">全部模型，包含归档</option>
          <option value="only">仅已归档模型</option>
        </NativeSelect>
      </TrainingListControls>
      {defaultPreannotation?.loading && (
        <p role="status" className="mb-3 text-xs text-muted-foreground">
          正在读取默认预标设置…
        </p>
      )}
      <div className={listStyles.surface}>
        {error && items.length === 0 ? (
          <div className="p-3">
            <TrainingError message={error} onRetry={onRetry} />
          </div>
        ) : loading ? (
          <TrainingLoading label="正在加载模型列表…" />
        ) : items.length > 0 ? (
          <VirtualTableViewport
            items={items}
            getItemKey={getItemKey}
            columnCount={columns.length}
            estimateSize={56}
            tableAriaLabel="项目模型列表"
            tableAriaBusy={loading || isFetchingNextPage}
            className="max-h-[65vh]"
            tableClassName={listStyles.table}
            scrollElementRef={scrollRef}
            sentinelRef={infinite.sentinelRef}
            onVisibleRangeChange={infinite.handleVisibleRange}
            header={
              <tr>
                {columns.map((title) => (
                  <th key={title} scope="col">
                    {title}
                  </th>
                ))}
              </tr>
            }
            renderRow={(model) => {
              const modelTask = trainingTaskOf({ task: model.task ?? model.provenance.task });
              const baseModel = model.provenance.base_model;
              const modelSpec = typeof baseModel === "string" ? baseModel : record(baseModel).id;
              const isDefault =
                !defaultPreannotation || defaultPreannotation.loading
                  ? !!model.is_current_release
                  : model.id === defaultPreannotation.modelId;
              const metrics = modelMetrics(model);
              const score =
                modelTask === "segment"
                  ? metrics["metrics/mAP50-95(M)"]
                  : (metrics["metrics/mAP50-95(B)"] ?? metrics["metrics/mAP50-95"]);
              return (
                <tr key={model.id}>
                  <td>
                    <Link
                      className="block max-w-64 truncate font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                      title={model.name}
                      to={
                        modelHref
                          ? modelHref(model.id, modelParams)
                          : trainingRecordPath(projectId, "models", model.id, modelParams)
                      }
                    >
                      {model.name}
                    </Link>
                  </td>
                  <td className="whitespace-nowrap font-mono">
                    {typeof modelSpec === "string" && modelSpec.trim() ? modelSpec : "—"}
                  </td>
                  <td className="whitespace-nowrap">
                    {modelTask === "segment" ? "实例分割" : "目标检测"}
                  </td>
                  <td className="whitespace-nowrap">
                    <span className="inline-flex items-center gap-2">
                      {isDefault && <Badge variant="success">默认预标</Badge>}
                      {model.archived ? <Badge>已归档</Badge> : !isDefault && <Badge>已注册</Badge>}
                      {isDefault && defaultPreannotation && (
                        <Button
                          size="xs"
                          variant="ghost"
                          className="text-muted-foreground hover:text-foreground"
                          disabled={defaultPreannotation.pending}
                          onClick={() => defaultPreannotation.onDisable(model.id)}
                        >
                          停用默认预标
                        </Button>
                      )}
                      {!isDefault && (
                        <Button
                          size="xs"
                          variant="ghost"
                          className="text-muted-foreground hover:text-foreground"
                          onClick={(event) => onSetDefault(model.id, event.currentTarget)}
                        >
                          设为默认预标
                        </Button>
                      )}
                    </span>
                  </td>
                  <td className="whitespace-nowrap">
                    {model.framework === "libreyolo" ? "LibreYOLO" : "Ultralytics"}{" "}
                    <span className="text-muted-foreground">{model.framework_version}</span>
                  </td>
                  <td className="whitespace-nowrap tabular-nums">{model.classes.length}</td>
                  <td className="whitespace-nowrap font-mono tabular-nums">
                    {score === undefined ? "—" : score.toFixed(4)}
                  </td>
                  <td className="whitespace-nowrap tabular-nums text-muted-foreground">
                    <time dateTime={model.created_at}>
                      {new Date(model.created_at).toLocaleString("zh-CN", { hour12: false })}
                    </time>
                  </td>
                </tr>
              );
            }}
            footer={
              <VirtualListFooter
                loadedCount={items.length}
                total={total}
                hasNextPage={hasNextPage}
                isFetchingNextPage={isFetchingNextPage}
                isFetchNextPageError={isFetchNextPageError}
                onRetryNextPage={onFetchNextPage}
                onLoadMore={onFetchNextPage}
              />
            }
          />
        ) : (
          <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
            <Layers aria-hidden="true" className="mx-auto mb-3 size-6 text-muted-foreground" />
            <h3 className="text-sm font-medium">
              {filtered ? "没有符合筛选条件的模型" : "尚未注册模型版本"}
            </h3>
            <p className="mt-2 text-xs text-muted-foreground">
              {filtered
                ? "调整筛选条件，或重置后查看全部模型。"
                : "成功训练后注册权重，完成评估与加载试用后，可设置对应类型的默认预标模型。"}
            </p>
            <Button
              size="sm"
              variant="ghost"
              className="mt-3"
              onClick={filtered ? onReset : onRegister}
            >
              {filtered ? "重置筛选" : "选择训练结果"}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
