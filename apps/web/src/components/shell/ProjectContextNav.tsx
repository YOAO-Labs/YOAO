import { useId, useMemo, useRef, useState } from "react";
import { Link, Navigate, matchPath, useLocation } from "react-router-dom";
import type { ProjectResponse } from "@/api/projects";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { usePermissions } from "@/hooks/usePermissions";
import { useProjectAccess } from "@/hooks/useProjectAccess";
import { useProject, useProjectsInfinite } from "@/hooks/useProjects";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import { parseDataManagerUrl } from "@/pages/Projects/data-manager/dataManagerUrlState";
import {
  getProjectSettingsNavigation,
  projectSettingsSectionUrl,
  projectWorkbenchEntries,
} from "@/pages/Projects/projectSettingsNavigation";
import { currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import {
  SidebarHighlightScope,
  SidebarTreeNav,
  useSidebarExpandedGroups,
  type SidebarTreeItem,
} from "./SidebarTreeNav";

const PICKER_ROW_CLASS =
  "flex min-h-(--sc-ctrl-h-md) w-full min-w-0 flex-col items-start rounded-md px-2 py-1 text-start text-sm text-secondary-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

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
        ? "settings/general"
        : area === "preannotate" && canManage
          ? "preannotate/run"
          : area === "learning" && canManage
            ? "learning"
            : access.hasCapability("project.read")
              ? "data-manager/data"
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
                    className={PICKER_ROW_CLASS}
                    onClick={() => setTarget(item.id)}
                  >
                    <bdi className="block w-full truncate text-foreground">{item.name}</bdi>
                    <bdi className="block w-full truncate font-mono text-xs text-muted-foreground">
                      {item.display_id}
                    </bdi>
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

function ProjectSwitcher({
  project,
  area,
  rtl,
}: {
  project: ProjectResponse;
  area?: string;
  rtl: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip name={project.name} desc={project.display_id} side={rtl ? "left" : "right"}>
        <PopoverTrigger
          aria-label={`${project.name}，切换项目`}
          className="sc-press flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className="min-w-0 flex-1">
            <bdi className="block truncate text-sm font-semibold text-foreground">
              {project.name}
            </bdi>
            <bdi className="mt-0.5 block truncate font-mono text-xs text-muted-foreground">
              {project.display_id}
            </bdi>
          </span>
          <Icon name="chevDown" size={14} className="shrink-0 text-muted-foreground" />
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        align="start"
        className="max-h-(--available-height) w-(--anchor-width) space-y-1.5 overflow-auto overscroll-contain p-2"
      >
        <PopoverTitle className="text-sm">切换项目</PopoverTitle>
        {open && <ProjectSwitchOptions projectId={project.id} area={area} />}
      </PopoverContent>
    </Popover>
  );
}

export function ProjectContextNav({
  projectId,
  onDismiss,
}: {
  projectId: string;
  onDismiss?: () => void;
}) {
  const location = useLocation();
  const workbenchHeadingId = useId();
  const featureHeadingId = useId();
  const { role, isPersonal } = usePermissions();
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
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
          location.pathname,
          { isPersonal },
        )
      : undefined;
  const current = currentWorkbenchReturnTo(location);
  const base = `/projects/${projectId}`;

  const workbenchItems = useMemo<SidebarTreeItem[]>(() => {
    const entries = project
      ? projectWorkbenchEntries(project, capabilities, location, { isPersonal })
      : [];
    return entries.map(({ role: wbRole, label, to }) => ({
      id: `wb-${wbRole}`,
      label,
      icon: wbRole === "reviewer" ? "clipboardCheck" : "target",
      to,
      active: false,
      external: true,
    }));
  }, [capabilities, isPersonal, location, project]);

  const featureItems = useMemo<SidebarTreeItem[]>(() => {
    if (!project) return [];
    const items: SidebarTreeItem[] = [];

    if (canRead) {
      const dmPathSection = matchPath("/projects/:id/data-manager/:section", location.pathname)
        ?.params.section;
      const dmState = area === "data-manager" ? parseDataManagerUrl(location.search) : null;
      const dmSection =
        dmPathSection === "overview" || dmPathSection === "members" || dmPathSection === "data"
          ? dmPathSection
          : (dmState?.section ?? "data");
      const onDm = area === "data-manager";
      items.push({
        id: "proj-dm",
        label: "Data Manager",
        icon: "dataManager",
        to: onDm ? current : `${base}/data-manager/data`,
        active: onDm,
        children: [
          {
            id: "dm-overview",
            label: "项目概览",
            to: onDm && dmSection === "overview" ? current : `${base}/data-manager/overview`,
            active: onDm && dmSection === "overview",
          },
          {
            id: "dm-data",
            label: "数据浏览",
            to: onDm && dmSection === "data" ? current : `${base}/data-manager/data`,
            active: onDm && dmSection === "data",
          },
          ...(canManage && !isPersonal
            ? [
                {
                  id: "dm-members",
                  label: "成员绩效",
                  to: onDm && dmSection === "members" ? current : `${base}/data-manager/members`,
                  active: onDm && dmSection === "members",
                },
              ]
            : []),
        ],
      });
    }

    if (canManage) {
      const onPreannotate = area === "preannotate";
      const prePathSection = matchPath(
        { path: "/projects/:id/preannotate/:section", end: false },
        location.pathname,
      )?.params.section;
      const preTabParam = new URLSearchParams(location.search).get("tab");
      const rawPreSection = prePathSection ?? (onPreannotate ? preTabParam : null);
      const preSection =
        rawPreSection === "pipeline" || rawPreSection === "jobs" || rawPreSection === "failures"
          ? rawPreSection
          : "run";
      items.push({
        id: "proj-preannotate",
        label: "AI 预标注",
        icon: "sparkles",
        to: onPreannotate ? current : `${base}/preannotate/run`,
        active: onPreannotate,
        children: [
          {
            id: "pre-run",
            label: "执行预标",
            to: onPreannotate && preSection === "run" ? current : `${base}/preannotate/run`,
            active: onPreannotate && preSection === "run",
          },
          {
            id: "pre-pipeline",
            label: "流水线编排",
            to:
              onPreannotate && preSection === "pipeline" ? current : `${base}/preannotate/pipeline`,
            active: onPreannotate && preSection === "pipeline",
          },
          {
            id: "pre-jobs",
            label: "队列与历史",
            to: onPreannotate && preSection === "jobs" ? current : `${base}/preannotate/jobs`,
            active: onPreannotate && preSection === "jobs",
          },
          {
            id: "pre-failures",
            label: "失败与导入",
            to:
              onPreannotate && preSection === "failures" ? current : `${base}/preannotate/failures`,
            active: onPreannotate && preSection === "failures",
          },
        ],
      });

      const onLearning = area === "learning";
      const pathname = location.pathname;
      const params = new URLSearchParams(location.search);
      const rawTab = params.get("tab");
      const onCompare = pathname.startsWith(`${base}/learning/compare`);
      const onEval = pathname.startsWith(`${base}/learning/evaluations`);
      const onActiveLearning = pathname.startsWith(`${base}/learning/active-learning`);
      const onExperiments =
        pathname === `${base}/learning/experiments` ||
        pathname.startsWith(`${base}/learning/experiments/`) ||
        pathname === `${base}/learning/new`;
      const onData =
        pathname === `${base}/learning/data` || pathname.startsWith(`${base}/learning/data/`);
      const onModels =
        pathname === `${base}/learning/models` ||
        pathname.startsWith(`${base}/learning/models/`) ||
        pathname.startsWith(`${base}/learning/lineage/`);
      const onAutomation =
        pathname === `${base}/learning/automation` ||
        pathname.startsWith(`${base}/learning/automation/`);
      const isIndexLearning =
        onLearning &&
        !onCompare &&
        !onEval &&
        !onActiveLearning &&
        !onExperiments &&
        !onData &&
        !onModels &&
        !onAutomation;

      const activeTab =
        rawTab === "data" || rawTab === "models" || rawTab === "automation" ? rawTab : "training";

      items.push({
        id: "proj-learning",
        label: "训练与血缘",
        icon: "spline",
        to: onLearning ? current : `${base}/learning/experiments`,
        active: onLearning,
        children: [
          {
            id: "learn-training",
            label: "训练实验",
            to:
              onExperiments || (isIndexLearning && activeTab === "training")
                ? current
                : `${base}/learning/experiments`,
            active: onExperiments || (isIndexLearning && activeTab === "training"),
          },
          {
            id: "learn-data",
            label: "训练数据",
            to:
              onData || (isIndexLearning && activeTab === "data")
                ? current
                : `${base}/learning/data`,
            active: onData || (isIndexLearning && activeTab === "data"),
          },
          {
            id: "learn-models",
            label: "模型与发布",
            to:
              onModels || (isIndexLearning && activeTab === "models")
                ? current
                : `${base}/learning/models`,
            active: onModels || (isIndexLearning && activeTab === "models"),
          },
          {
            id: "learn-automation",
            label: "自动训练",
            to:
              onAutomation || (isIndexLearning && activeTab === "automation")
                ? current
                : `${base}/learning/automation`,
            active: onAutomation || (isIndexLearning && activeTab === "automation"),
          },
          {
            id: "learn-compare",
            label: "实验对比",
            to: onCompare ? current : `${base}/learning/compare`,
            active: onCompare,
          },
          {
            id: "learn-eval",
            label: "样本评估",
            to: onEval ? current : `${base}/learning/evaluations`,
            active: onEval,
          },
          {
            id: "learn-al",
            label: "主动学习",
            to: onActiveLearning ? current : `${base}/learning/active-learning`,
            active: onActiveLearning,
          },
        ],
      });
    }

    if (settings) {
      const onSettings = area === "settings";
      items.push({
        id: "proj-settings",
        label: "项目设置",
        icon: "settings",
        to: onSettings ? current : `${base}/settings/general`,
        active: onSettings,
        children: settings.sections.map(({ key, label }) => {
          const active = onSettings && key === settings.selected.key;
          return {
            id: `proj-set-${key}`,
            label,
            to: active ? current : projectSettingsSectionUrl(projectId, key),
            active,
            replace: false,
            testId: `settings-tab-${key}`,
          };
        }),
      });
    }

    return items;
  }, [area, base, canManage, canRead, current, isPersonal, location, project, projectId, settings]);

  const { expandedIds, setGroupOpen, toggleGroup, openGroup } =
    useSidebarExpandedGroups(featureItems);
  const backLabel = role === "super_admin" ? "返回项目管理" : "返回项目总览";

  return (
    <SidebarHighlightScope className="h-full min-h-0">
      <nav aria-label="项目导航" className="min-w-0 space-y-3 px-3 pt-2.5 pb-4">
        <div className="space-y-1">
          <div className="relative">
            <Link
              to="/projects"
              data-sidebar="menu-button"
              onClick={() => onDismiss?.()}
              className="sc-press relative flex min-h-(--sc-ctrl-h-sm) w-full items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground no-underline hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon name="arrowLeft" size={14} className="shrink-0 rtl:rotate-180" />
              <span className="truncate">{backLabel}</span>
            </Link>
          </div>
          {project ? (
            <ProjectSwitcher key={location.pathname} project={project} area={area} rtl={rtl} />
          ) : (
            <div role="status" className="px-2 py-1 text-xs text-muted-foreground">
              {isPending || projectQuery.isPending ? "正在加载项目…" : ""}
            </div>
          )}
          <div aria-hidden="true" className="mx-2 pt-1.5">
            <div className="h-px bg-border/60" />
          </div>
        </div>

        {workbenchItems.length > 0 && (
          <section aria-labelledby={workbenchHeadingId}>
            <h3
              id={workbenchHeadingId}
              className="mb-1 px-2 text-xs font-medium text-muted-foreground"
            >
              工作台
            </h3>
            <SidebarTreeNav
              items={workbenchItems}
              expandedIds={expandedIds}
              onToggleGroup={toggleGroup}
              onSetGroupOpen={setGroupOpen}
              onOpenGroup={openGroup}
              onDismiss={onDismiss}
            />
          </section>
        )}

        {featureItems.length > 0 && (
          <section aria-labelledby={featureHeadingId}>
            <h3
              id={featureHeadingId}
              className="mb-1 px-2 text-xs font-medium text-muted-foreground"
            >
              项目功能
            </h3>
            <SidebarTreeNav
              items={featureItems}
              expandedIds={expandedIds}
              onToggleGroup={toggleGroup}
              onSetGroupOpen={setGroupOpen}
              onOpenGroup={openGroup}
              onDismiss={onDismiss}
            />
          </section>
        )}
      </nav>
    </SidebarHighlightScope>
  );
}
