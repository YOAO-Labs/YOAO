import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { ProjectResponse } from "@/api/projects";
import { useLocation } from "react-router-dom";
import { Input } from "@/components/shadcn/ui/input";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/shadcn/ui/empty";
import { Skeleton } from "@/components/shadcn/ui/skeleton";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { TableSkeleton } from "@/components/ui/TableSkeleton";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { usePermissions } from "@/hooks/usePermissions";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import { currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { ProjectDirectoryRow } from "./ProjectDirectoryItem";
import { ProjectGrid, projectGridClass } from "./ProjectGrid";

export const projectListLayout = {
  toolbar: "mb-3 flex flex-wrap items-center justify-between gap-2",
  toolbarActions: "ms-auto flex max-w-full flex-wrap items-center justify-end gap-2 max-sm:w-full",
} as const;

export function ProjectSearch({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="relative min-w-0 flex-1 sm:flex-none">
      <span className="sr-only">搜索项目</span>
      <Icon
        name="search"
        size={14}
        aria-hidden="true"
        className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        name="project-search"
        placeholder="搜索项目..."
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-(--sc-ctrl-h-sm) ps-7 text-xs md:text-xs sm:w-56"
      />
    </label>
  );
}

const PROJECT_COLUMNS = [
  { label: "项目", className: "text-start" },
  { label: "负责人", className: "w-32 text-start" },
  { label: "进度", className: "w-40 text-start" },
  { label: "AI 模型", className: "w-25 text-start" },
  { label: "状态", className: "w-22 text-start" },
  { label: "截止 / 更新", className: "w-28 text-end" },
  { label: "操作", className: "w-40 text-end" },
];

interface ProjectResultsProps {
  view: "list" | "grid";
  loading: boolean;
  projects: ProjectResponse[];
  total?: number | null;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  isFetchNextPageError?: boolean;
  onFetchNextPage?: () => void;
  resetKey?: string;
  filtered: boolean;
  onClearFilters: () => void;
  createAction: ReactNode;
  canManage: (project: ProjectResponse) => boolean;
  onSettings: (project: ProjectResponse) => void;
}

export function ProjectResults({
  view,
  loading,
  projects,
  total,
  hasNextPage = false,
  isFetchingNextPage = false,
  isFetchNextPageError = false,
  onFetchNextPage,
  resetKey,
  filtered,
  onClearFilters,
  createAction,
  canManage,
  onSettings,
}: ProjectResultsProps) {
  const returnTo = currentWorkbenchReturnTo(useLocation());
  const lastRowCount = useRef(0);
  const lastHeight = useRef(0);
  const results = useRef<HTMLDivElement>(null);
  const resultsRef = useElementStyle<HTMLDivElement>(
    loading && lastHeight.current ? { minHeight: lastHeight.current } : undefined,
    results,
  );
  useLayoutEffect(() => {
    if (loading) return;
    lastRowCount.current = projects.length;
    const element = results.current;
    if (!element || !projects.length) {
      lastHeight.current = 0;
      return;
    }
    const measure = () => {
      lastHeight.current = element.getBoundingClientRect().height;
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [loading, projects.length, view]);
  if (!loading && projects.length === 0) {
    return (
      <Empty className="gap-3">
        <EmptyHeader>
          <EmptyMedia className="mb-0 text-muted-foreground">
            <Icon name={filtered ? "search" : "folderKanban"} size={20} />
          </EmptyMedia>
          <EmptyTitle>{filtered ? "没有匹配的项目" : "暂无项目"}</EmptyTitle>
          <EmptyDescription>
            {filtered
              ? "清空搜索和筛选条件，查看所有可访问的项目。"
              : "项目用于组织数据、分配标注任务和跟踪进度。"}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          {filtered ? <Button onClick={onClearFilters}>清空筛选</Button> : createAction}
        </EmptyContent>
      </Empty>
    );
  }

  if (view === "grid") {
    return (
      <div ref={resultsRef}>
        {loading ? (
          <>
            <span role="status" className="sr-only">
              正在加载项目
            </span>
            <div aria-hidden="true" className={projectGridClass}>
              {Array.from({ length: lastRowCount.current || 6 }, (_, index) => (
                <Skeleton key={index} className="h-40 rounded-lg animate-none" />
              ))}
            </div>
          </>
        ) : (
          <ProjectGrid
            projects={projects}
            canManage={canManage}
            onSettings={onSettings}
            returnTo={returnTo}
            total={total}
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            isFetchNextPageError={isFetchNextPageError}
            onFetchNextPage={onFetchNextPage}
            resetKey={resetKey}
          />
        )}
      </div>
    );
  }

  return (
    <div ref={resultsRef}>
      <ProjectTable
        busy={loading}
        skeletonRows={lastRowCount.current || 6}
        projects={projects}
        total={total}
        hasNextPage={hasNextPage}
        isFetchingNextPage={isFetchingNextPage}
        isFetchNextPageError={isFetchNextPageError}
        onFetchNextPage={onFetchNextPage}
        resetKey={resetKey}
        canManage={canManage}
        onSettings={onSettings}
        returnTo={returnTo}
      />
    </div>
  );
}

function ProjectTable({
  busy,
  skeletonRows,
  projects,
  total,
  hasNextPage,
  isFetchingNextPage,
  isFetchNextPageError,
  onFetchNextPage,
  resetKey,
  canManage,
  onSettings,
  returnTo,
}: {
  busy: boolean;
  skeletonRows: number;
  projects: ProjectResponse[];
  total?: number | null;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  onFetchNextPage?: () => void;
  resetKey?: string;
  canManage: (project: ProjectResponse) => boolean;
  onSettings: (project: ProjectResponse) => void;
  returnTo: string;
}) {
  const { isPersonal } = usePermissions();
  const columns = isPersonal
    ? PROJECT_COLUMNS.filter((col) => col.label !== "负责人")
    : PROJECT_COLUMNS;
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange } = useVirtualInfiniteList({
    itemCount: projects.length,
    estimateSize: 56,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage: () => onFetchNextPage?.(),
    resetKey,
    scrollElementRef,
    enabled: !busy,
  });

  return (
    <div className="@container/project-table min-w-0">
      <p className="hidden pb-2 text-xs text-muted-foreground @max-[896px]/project-table:block">
        横向滚动查看全部列和操作。
      </p>
      {busy && (
        <span role="status" className="sr-only">
          正在加载项目
        </span>
      )}
      <VirtualTableViewport
        items={busy ? [] : projects}
        getItemKey={(project) => project.id}
        columnCount={columns.length}
        estimateSize={56}
        tableAriaLabel="项目表格"
        tableAriaBusy={busy}
        scrollElementRef={scrollElementRef}
        sentinelRef={busy ? undefined : sentinelRef}
        onVisibleRangeChange={handleVisibleRange}
        className="max-h-[min(68vh,720px)] min-w-0 overscroll-x-contain border-y border-border"
        tableClassName={cn(
          listStyles.table,
          "min-w-224 table-fixed text-start [&_tr>:first-child]:ps-4 [&_tr>:last-child]:pe-4 [&_td]:py-2",
        )}
        header={
          <tr className="border-b border-border">
            {columns.map(({ label, className }) => (
              <th key={label} scope="col" className={className}>
                {label}
              </th>
            ))}
          </tr>
        }
        empty={busy ? <TableSkeleton rows={skeletonRows} columns={columns.length} /> : undefined}
        renderRow={(project) => (
          <ProjectDirectoryRow
            key={project.id}
            project={project}
            canManage={canManage(project)}
            onSettings={onSettings}
            returnTo={returnTo}
          />
        )}
        footer={
          !busy ? (
            <VirtualListFooter
              loadedCount={projects.length}
              total={total}
              hasNextPage={hasNextPage}
              isFetchingNextPage={isFetchingNextPage}
              isFetchNextPageError={isFetchNextPageError}
              onRetryNextPage={onFetchNextPage}
              onLoadMore={onFetchNextPage}
            />
          ) : undefined
        }
      />
    </div>
  );
}
