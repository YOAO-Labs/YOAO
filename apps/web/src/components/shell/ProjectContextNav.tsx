import { useRef, useState, type ReactNode } from "react";
import { Link, Navigate, matchPath, useLocation } from "react-router-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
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
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { useProjectAccess } from "@/hooks/useProjectAccess";
import { useProject, useProjectPage } from "@/hooks/useProjects";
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
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<string>();
  const query = useDebouncedValue(search.trim());
  const projects = useProjectPage({ page, page_size: 10, search: query || undefined });
  const access = useProjectAccess(target);
  const checking = Boolean(target) && access.isPending;
  const ready = query === search.trim() && !projects.isPending && !projects.isError;
  const items = ready ? projects.data?.items.filter(({ id }) => id !== projectId) : undefined;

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
      : projects.isError
        ? "无法加载项目，请重试。"
        : !ready
          ? "正在加载项目…"
          : !items?.length
            ? "此页没有其他项目"
            : "";
  const pages = projects.data?.pages ?? 0;
  const changePage = (nextPage: number) => {
    setTarget(undefined);
    setPage(nextPage);
    searchInput.current?.focus();
  };

  return (
    <>
      <Input
        ref={searchInput}
        aria-label="搜索项目"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setPage(1);
          setTarget(undefined);
        }}
        placeholder="搜索项目…"
        className="h-(--sc-ctrl-h-sm)"
      />
      <div role="status" className={cn("text-xs text-muted-foreground", message && "py-2")}>
        {message}
      </div>
      {projects.isError && (
        <Button type="button" size="sm" variant="outline" onClick={() => void projects.refetch()}>
          重试
        </Button>
      )}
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
      {pages > 1 && (
        <div className="flex items-center justify-between gap-2 border-t border-border pt-1">
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="上一页项目"
            disabled={!ready || page <= 1}
            onClick={() => changePage(page - 1)}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <span className="text-xs tabular-nums text-muted-foreground">
            {page} / {pages}
          </span>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="下一页项目"
            disabled={!ready || page >= pages}
            onClick={() => changePage(page + 1)}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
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
