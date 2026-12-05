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
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Skeleton } from "@/components/shadcn/ui/skeleton";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { TableSkeleton } from "@/components/ui/TableSkeleton";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { usePageTableHeader } from "@/hooks/usePageTableHeader";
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
        size={13}
        aria-hidden="true"
        className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        name="project-search"
        placeholder="搜索项目..."
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 ps-8 text-xs md:text-xs sm:w-56"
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
      <Empty className="gap-4 px-4 py-10 md:px-4 md:py-10">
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
        rows={
          loading
            ? []
            : projects.map((project) => (
                <ProjectDirectoryRow
                  key={project.id}
                  project={project}
                  canManage={canManage(project)}
                  onSettings={onSettings}
                  returnTo={returnTo}
                />
              ))
        }
      />
    </div>
  );
}

function ProjectTable({
  busy,
  skeletonRows,
  rows,
}: {
  busy: boolean;
  skeletonRows: number;
  rows: ReactNode[];
}) {
  const scrollRef = useRef<HTMLElement>(null);
  const headerRef = usePageTableHeader<HTMLTableSectionElement>(undefined, scrollRef);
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
      <ScrollArea
        as="section"
        ref={scrollRef}
        aria-label="项目表格"
        tabIndex={0}
        className="min-w-0 overflow-x-auto overscroll-x-contain rounded-lg bg-card ring-1 ring-border"
      >
        <table
          aria-busy={busy}
          className={cn(
            listStyles.table,
            "min-w-224 table-fixed text-start [&_tr>:first-child]:ps-4 [&_tr>:last-child]:pe-4 [&_td]:py-2",
          )}
        >
          <thead ref={headerRef} className="relative z-local-1 border-b border-border bg-card">
            <tr>
              {PROJECT_COLUMNS.map(({ label, className }) => (
                <th key={label} scope="col" className={className}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {busy ? <TableSkeleton rows={skeletonRows} columns={PROJECT_COLUMNS.length} /> : rows}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}
