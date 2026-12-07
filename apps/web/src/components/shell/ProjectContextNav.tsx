import { useMemo, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, matchPath, useLocation } from "react-router-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronsUpDown,
  ClipboardCheck,
  Database,
  GitBranch,
  Target,
} from "lucide-react";

import type { ProjectResponse } from "@/api/projects";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { useProjectAccess } from "@/hooks/useProjectAccess";
import { useProject, useProjectsInfinite } from "@/hooks/useProjects";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import {
  getProjectSettingsNavigation,
  projectSettingsSectionUrl,
  projectWorkbenchEntries,
} from "@/pages/Projects/projectSettingsNavigation";
import { currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";

const rowClass =
  "relative flex min-h-8 min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground";
const groupLabelClass = "px-2 pb-1 text-xs font-medium text-muted-foreground";

function ContextLink({
  to,
  children,
  active,
  replace,
  testId,
}: {
  to: string;
  children: ReactNode;
  active?: boolean;
  replace?: boolean;
  testId?: string;
}) {
  return (
    <Link
      to={to}
      replace={replace}
      aria-current={active ? "page" : undefined}
      data-testid={testId}
      onClick={(event) => {
        if (
          active &&
          event.button === 0 &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey
        ) {
          event.preventDefault();
        }
      }}
      className={cn(
        rowClass,
        active &&
          "bg-selected font-medium text-foreground before:absolute before:inset-y-1.5 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground",
      )}
    >
      {children}
    </Link>
  );
}

function ProjectSwitchOptions({ projectId, area }: { projectId: string; area?: string }) {
  const searchInput = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState<string>();
  const query = useDebouncedValue(search.trim());
  const projects = useProjectsInfinite({ limit: 20, search: query || undefined });
  const access = useProjectAccess(target);
  const checking = Boolean(target) && access.isPending;
  const hasLoaded = Boolean(projects.data?.pages.length);
  const initialError = projects.isError && !hasLoaded && !projects.isFetchNextPageError;
  const ready = query === search.trim() && !projects.isPending && !initialError;
  const items = useMemo(() => {
    if (!ready) return undefined;
    const seen = new Set<string>();
    const out: ProjectResponse[] = [];
    for (const page of projects.data?.pages ?? []) {
      for (const item of page.items) {
        if (item.id === projectId || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [projectId, projects.data, ready]);
  const { sentinelRef } = useVirtualInfiniteList({
    itemCount: items?.length ?? 0,
    estimateSize: 44,
    hasNextPage: Boolean(projects.hasNextPage),
    isFetchingNextPage: projects.isFetchingNextPage,
    isFetchNextPageError: projects.isFetchNextPageError,
    fetchNextPage: () => projects.fetchNextPage(),
    resetKey: query,
    scrollElementRef: scrollRef,
    enabled: ready,
  });

  if (target && access.access) {
    const canManage = access.hasCapability("project.manage");
    const canOpenSettings =
      canManage &&
      (access.access.access_kind === "owner" || access.access.access_kind === "super_admin");
    const destination =
      area === "settings" && canOpenSettings
        ? "settings"
        : area === "learning" && canManage
          ? "learning"
          : access.hasCapability("project.read")
            ? "data-manager"
            : null;
    if (destination) return <Navigate to={`/projects/${target}/${destination}`} />;
  }

  const message = checking
    ? "正在校验项目权限…"
    : target
      ? "无法进入所选项目，请选择其他项目。"
      : initialError
        ? "无法加载项目，请重试。"
        : !ready
          ? "正在加载项目…"
          : !items?.length && !projects.hasNextPage
            ? "没有其他项目"
            : "";

  return (
    <>
      <Input
        ref={searchInput}
        aria-label="搜索项目"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setTarget(undefined);
        }}
        placeholder="搜索项目…"
        className="h-(--sc-ctrl-h-sm)"
      />
      <div role="status" className={cn("text-xs text-muted-foreground", message && "py-2")}>
        {message}
      </div>
      {initialError && (
        <Button type="button" size="sm" variant="outline" onClick={() => void projects.refetch()}>
          重试
        </Button>
      )}
      {ready && ((items && items.length > 0) || projects.hasNextPage) && (
        <div ref={scrollRef} className="max-h-72 overflow-y-auto overscroll-contain">
          {items && items.length > 0 && (
            <ul className="space-y-0.5">
              {items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={cn(rowClass, "w-full flex-col items-start gap-0 text-start")}
                    onClick={() => setTarget(item.id)}
                  >
                    <span className="max-w-full wrap-anywhere text-foreground">{item.name}</span>
                    <span className="max-w-full wrap-anywhere font-mono text-xs">
                      {item.display_id}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />
          {(projects.hasNextPage ||
            projects.isFetchingNextPage ||
            projects.isFetchNextPageError) && (
            <VirtualListFooter
              loadedCount={items?.length ?? 0}
              hasNextPage={Boolean(projects.hasNextPage)}
              isFetchingNextPage={projects.isFetchingNextPage}
              isFetchNextPageError={projects.isFetchNextPageError}
              onRetryNextPage={() => void projects.fetchNextPage()}
              onLoadMore={() => void projects.fetchNextPage()}
              loadMoreLabel="加载更多项目"
              showCount={false}
              showEndLabel={false}
              className="px-1 py-1.5"
            />
          )}
        </div>
      )}
    </>
  );
}

function ProjectSwitcher({ project, area }: { project: ProjectResponse; area?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={`${project.name}，切换项目`}
        className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-start hover:bg-accent"
      >
        <span className="min-w-0">
          <bdi className="block wrap-anywhere text-sm font-semibold">{project.name}</bdi>
          <span className="mt-0.5 block wrap-anywhere font-mono text-xs text-muted-foreground">
            {project.display_id}
          </span>
        </span>
        <ChevronsUpDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-(--available-height) w-(--anchor-width) space-y-1.5 overflow-auto p-2"
      >
        <PopoverTitle className="text-sm">切换项目</PopoverTitle>
        {open && <ProjectSwitchOptions projectId={project.id} area={area} />}
      </PopoverContent>
    </Popover>
  );
}

export function ProjectContextNav({ projectId }: { projectId: string }) {
  const location = useLocation();
  const area = matchPath("/projects/:id/:area/*", location.pathname)?.params.area;
  const projectQuery = useProject(projectId);
  const { access, capabilities, hasCapability, isPending } = useProjectAccess(projectId);
  const project = access && !projectQuery.isError ? projectQuery.data : undefined;
  const isOwner = useIsProjectOwner(project);
  const canManage = hasCapability("project.manage");
  const canRead = hasCapability("project.read");
  const settings =
    project && isOwner && canManage
      ? getProjectSettingsNavigation(
          project,
          access?.access_kind === "super_admin",
          location.search,
        )
      : undefined;
  const workbenches = project ? projectWorkbenchEntries(project, capabilities, location) : [];
  const current = currentWorkbenchReturnTo(location);
  const base = `/projects/${projectId}`;

  return (
    <nav aria-label="项目导航" className="min-w-0 space-y-4 px-2.5 pb-4">
      <div className="space-y-2">
        <Link to="/projects" className={cn(rowClass, "text-xs")}>
          <ArrowLeft aria-hidden="true" className="size-3.5 shrink-0" />
          所有项目
        </Link>
        {project ? (
          <ProjectSwitcher key={location.pathname} project={project} area={area} />
        ) : (
          (isPending || projectQuery.isPending) && (
            <p role="status" className="px-2 text-xs text-muted-foreground">
              正在加载项目…
            </p>
          )
        )}
      </div>
      {project && (workbenches.length > 0 || canRead || canManage) && (
        <div>
          <p className={groupLabelClass}>核心工作流</p>
          <ul className="space-y-0.5">
            {workbenches.map(({ role, label, to }) => {
              const Icon = role === "reviewer" ? ClipboardCheck : Target;
              return (
                <li key={role}>
                  <ContextLink to={to}>
                    <Icon aria-hidden="true" className="size-4 shrink-0" />
                    <span>{label}</span>
                    <ArrowUpRight aria-hidden="true" className="ms-auto size-3 shrink-0" />
                  </ContextLink>
                </li>
              );
            })}
            {canRead && (
              <li>
                <ContextLink
                  to={area === "data-manager" ? current : `${base}/data-manager`}
                  active={area === "data-manager"}
                >
                  <Database aria-hidden="true" className="size-4 shrink-0" />
                  <span>Data Manager</span>
                </ContextLink>
              </li>
            )}
            {canManage && (
              <li>
                <ContextLink
                  to={area === "learning" ? current : `${base}/learning`}
                  active={area === "learning"}
                >
                  <GitBranch aria-hidden="true" className="size-4 shrink-0" />
                  <span>训练与血缘</span>
                </ContextLink>
              </li>
            )}
          </ul>
        </div>
      )}
      {settings && (
        <div>
          <p className={groupLabelClass}>项目设置</p>
          <ul className="space-y-0.5">
            {settings.sections.map(({ key, label }) => {
              const active = area === "settings" && key === settings.selected.key;
              return (
                <li key={key}>
                  <ContextLink
                    to={
                      active
                        ? current
                        : projectSettingsSectionUrl(
                            projectId,
                            key,
                            area === "settings" ? location : undefined,
                          )
                    }
                    active={active}
                    replace={area === "settings"}
                    testId={`settings-tab-${key}`}
                  >
                    {label}
                  </ContextLink>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </nav>
  );
}
