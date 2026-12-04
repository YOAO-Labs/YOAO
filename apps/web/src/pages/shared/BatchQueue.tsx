import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { createContext, useContext, type ReactNode } from "react";
import { ApiError } from "@/api/client";
import type { MyBatchItem } from "@/api/dashboard";
import { Thumbnail } from "@/components/Thumbnail";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { SelectionCheckbox } from "@/components/ui/SelectionBar";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import type { TaskResponse } from "@/types";
import { NARROW_WORKBENCH_QUERY } from "@/utils/workbenchNavigation";

const NarrowQueueContext = createContext(false);

export function BatchQueueLayout({
  sidebar,
  children,
}: {
  sidebar: ReactNode;
  children: ReactNode;
}) {
  const compact = useMediaQuery(NARROW_WORKBENCH_QUERY);
  return (
    <div className="@container/queue flex min-h-0 flex-1 flex-col">
      {compact && (
        <p className="mb-3 flex shrink-0 items-start gap-2 text-sm text-muted-foreground">
          <Icon name="monitor" className="mt-0.5" />
          打开标注或审核画布需要桌面端，窗口宽度至少为 768 像素。
        </p>
      )}
      <div
        className={cn(
          "grid min-h-min flex-1 grid-cols-1 gap-4 @min-[48rem]/queue:min-h-0 @min-[48rem]/queue:grid-rows-[minmax(0,1fr)]",
          sidebar && "@min-[48rem]/queue:grid-cols-[15rem_minmax(0,1fr)]",
        )}
      >
        {sidebar && (
          <ScrollArea
            as="aside"
            aria-label="项目与批次"
            className="min-w-0 border-b border-border pb-2 @min-[48rem]/queue:overflow-auto @min-[48rem]/queue:overscroll-contain @min-[48rem]/queue:border-b-0 @min-[48rem]/queue:border-e @min-[48rem]/queue:pe-3"
          >
            <details className="group/batches" open={!compact}>
              <summary className="flex min-h-8 cursor-pointer list-none items-center justify-between rounded-sm px-3 text-sm font-semibold hover:bg-accent [&::-webkit-details-marker]:hidden">
                项目与批次
                <Icon name="chevRight" size={14} className="group-open/batches:rotate-90" />
              </summary>
              {sidebar}
            </details>
          </ScrollArea>
        )}
        <ScrollArea
          as="section"
          className={cn(listStyles.pane, "@container/tasks @min-[48rem]/queue:overflow-auto")}
        >
          <NarrowQueueContext.Provider value={compact}>{children}</NarrowQueueContext.Provider>
        </ScrollArea>
      </div>
    </div>
  );
}

export function BatchQueueOpenCanvas({
  onOpen,
  disabled,
}: {
  onOpen: () => void;
  disabled?: boolean;
}) {
  const narrow = useContext(NarrowQueueContext);
  if (narrow) return null;
  return (
    <Button type="button" size="sm" variant="primary" onClick={onOpen} disabled={disabled}>
      <Icon name="target" size={12} />
      打开画布
    </Button>
  );
}

export function BatchQueueHeader({
  batch,
  onBack,
  actions,
  children,
}: {
  batch: Pick<
    MyBatchItem,
    "batch_name" | "batch_display_id" | "project_name" | "total_tasks"
  > | null;
  onBack: () => void;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="mb-4 shrink-0 space-y-2">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="-ms-1.5 text-muted-foreground hover:translate-y-0 motion-reduce:transition-none"
        onClick={onBack}
      >
        <Icon name="chevLeft" />
        返回全部批次
      </Button>
      <div className="flex flex-wrap items-end justify-between gap-3">
        {batch && (
          <div className="min-w-0 flex-[1_1_14rem]">
            <h2 className="text-md font-semibold wrap-anywhere">{batch.batch_name}</h2>
            <p className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
              <span className="font-mono wrap-anywhere">{batch.batch_display_id}</span>
              <span className="wrap-anywhere">{batch.project_name}</span>
              <span>共 {batch.total_tasks} 个任务</span>
            </p>
          </div>
        )}
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

const progressColors = {
  started: "bg-chart-1",
  review: "bg-status-caution",
  approved: "bg-status-positive",
};

type ProgressMetric = { label: string; count: number; tone: keyof typeof progressColors };

function BatchProgressMetric({ label, count, tone, total }: ProgressMetric & { total: number }) {
  const pct = total ? Math.round((count / total) * 1000) / 10 : 0;
  const ref = useElementStyle<HTMLSpanElement>({ width: `${Math.min(100, pct)}%` });
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-medium tabular-nums">
        <span>
          {count}
          <span className="text-muted-foreground"> / {total}</span>
        </span>
        <span className="text-xs text-muted-foreground">{pct}%</span>
        <span
          aria-hidden="true"
          className="mt-1.5 block h-1 w-full overflow-hidden rounded-full bg-muted"
        >
          <span ref={ref} className={cn("block h-full rounded-full", progressColors[tone])} />
        </span>
      </dd>
    </div>
  );
}

export function BatchQueueProgress({
  status,
  total,
  metrics,
  note,
}: {
  status: ReactNode;
  total: number;
  metrics: ProgressMetric[];
  note?: ReactNode;
}) {
  return (
    <section className="mb-4 shrink-0 border-y border-border py-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">批次进度</h3>
        {status}
      </div>
      <dl className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(min(100%,4.75rem),1fr))] gap-x-4 gap-y-2">
        {metrics.map((metric) => (
          <BatchProgressMetric key={metric.label} {...metric} total={total} />
        ))}
      </dl>
      {note && <p className="mt-2 text-xs tabular-nums text-muted-foreground">{note}</p>}
    </section>
  );
}

export function BatchQueueTaskRow({
  task,
  status,
  selection,
  preview,
  onOpen,
}: {
  task: TaskResponse;
  status: ReactNode;
  selection?: { checked: boolean; onToggle: () => void };
  preview?: ReactNode;
  onOpen: () => void;
}) {
  const narrow = useContext(NarrowQueueContext);
  return (
    <div
      data-selected={selection?.checked || undefined}
      className={cn(
        listStyles.row,
        "flex items-start gap-2 motion-reduce:transition-none sm:gap-3",
      )}
    >
      {selection && (
        <label className="-ms-1 flex size-6 shrink-0 cursor-pointer items-center justify-center">
          <SelectionCheckbox
            aria-label={`选择任务 ${task.display_id}`}
            checked={selection.checked}
            onChange={selection.onToggle}
          />
        </label>
      )}
      <div className="shrink-0">
        <Thumbnail src={task.thumbnail_url} blurhash={task.blurhash} width={40} height={40} />
      </div>
      <div className="grid min-w-0 flex-1 gap-2 @min-[38rem]/tasks:grid-cols-[minmax(0,1fr)_minmax(7rem,auto)] @min-[38rem]/tasks:items-center">
        <div
          className={cn("min-w-0", !narrow && "cursor-pointer")}
          onClick={narrow ? undefined : onOpen}
        >
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="font-mono text-xs font-semibold wrap-anywhere">{task.display_id}</span>
            <span className="text-sm wrap-anywhere">{task.file_name}</span>
          </div>
          <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
            {task.total_annotations} 个标注 · {task.total_predictions} 个预测
          </p>
          {preview}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">{status}</div>
      </div>
      {!narrow && (
        <Button
          type="button"
          size="sm"
          aria-label={`打开 ${task.display_id} ${task.file_name}`}
          className="px-2 hover:translate-y-0 motion-reduce:transition-none"
          onClick={onOpen}
        >
          打开
        </Button>
      )}
    </div>
  );
}

export function BatchQueueEmpty({
  icon,
  title,
  children,
}: {
  icon: Parameters<typeof Icon>[0]["name"];
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-32 flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center">
      <Icon name={icon} size={24} className="text-muted-foreground" />
      <p className="text-sm font-medium">{title}</p>
      {children}
    </div>
  );
}

export function BatchQueueLoading() {
  return (
    <p role="status" className="px-4 py-10 text-center text-sm text-muted-foreground">
      加载中…
    </p>
  );
}

function queryErrorMessage(error: unknown, resource: string): string {
  if (error instanceof ApiError && error.status === 403) {
    return `当前账号没有权限查看${resource}，请联系项目管理员。`;
  }
  if (error instanceof ApiError && error.status === 404) {
    return `${resource}已不存在或已被移除，请刷新后重试。`;
  }
  if (error instanceof ApiError && error.status >= 500) {
    return `${resource}服务暂时不可用，请稍后重试。`;
  }
  return `${resource}加载失败，请检查网络后重试。`;
}

export function BatchQueueError({
  resource,
  error,
  onRetry,
  refreshing = false,
}: {
  resource: string;
  error: unknown;
  onRetry: () => void;
  refreshing?: boolean;
}) {
  const message = queryErrorMessage(error, resource);
  const retry = (
    <Button type="button" size="sm" onClick={onRetry}>
      重新加载
    </Button>
  );
  if (refreshing) {
    return (
      <div
        className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-3 border-s-2 border-status-caution px-3 py-2.5 text-xs"
        role="alert"
      >
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <strong className="text-status-caution">{resource}更新失败</strong>
          <span className="text-muted-foreground">
            <CopyableError message={message} /> 当前内容已保留。
          </span>
        </div>
        {retry}
      </div>
    );
  }
  return (
    <div role="alert" className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      <Icon name="warning" size={24} className="text-status-danger" />
      <p className="text-sm font-semibold">无法加载{resource}</p>
      <CopyableError message={message} className="max-w-sm text-xs text-muted-foreground" />
      {retry}
    </div>
  );
}
