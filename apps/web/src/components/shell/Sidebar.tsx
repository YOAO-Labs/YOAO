import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { lazy, Suspense, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useElementStyle } from "@/components/ui/useElementStyle";
import {
  useSidebarLayout,
  clampSidebarWidth,
  SIDEBAR_MIN,
  SIDEBAR_MAX,
  SIDEBAR_COLLAPSED,
  SIDEBAR_DEFAULT,
} from "./useSidebarLayout";
import { Link, NavLink, useLocation, useMatch } from "react-router-dom";
import { cn } from "@/lib/utils";
import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { useProjectPage } from "@/hooks/useProjects";
import type { ProjectResponse } from "@/api/projects";
import { usePermissions } from "@/hooks/usePermissions";
import { useFailedPredictions } from "@/hooks/useFailedPredictions";
import { useAdminStats } from "@/hooks/useDashboard";
import {
  NAV,
  getVisibleNavSections,
  resolveSidebarRoutePanel,
  type NavSection,
  type SidebarPanel,
} from "./navigation";

const ProjectContextNav = lazy(() =>
  import("./ProjectContextNav").then((module) => ({ default: module.ProjectContextNav })),
);

const NAV_ITEM_CLASS =
  "relative flex min-h-9 flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md px-2.5 py-1.5 text-start text-sm text-secondary-foreground no-underline hover:bg-accent hover:text-foreground";
const NAV_ITEM_ACTIVE_CLASS =
  "bg-selected font-medium text-foreground hover:bg-selected before:absolute before:inset-y-2 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground";
const RAIL_ITEM =
  "relative flex min-h-10 w-10 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground";
const RAIL_SELECTED =
  "bg-selected text-foreground before:absolute before:inset-y-2 before:-start-2 before:w-0.5 before:rounded-full before:bg-foreground";
const BADGE =
  "inline-flex items-center whitespace-nowrap rounded-md px-1.5 text-xs font-medium tabular-nums";

function ProjectShortcut({ project }: { project: ProjectResponse }) {
  const owner = useIsProjectOwner(project);
  return (
    <Link
      to={`/projects/${project.id}/${owner ? "settings" : "data-manager"}`}
      className="flex min-h-8 items-start gap-2 rounded-md px-2.5 py-1.5 text-xs text-secondary-foreground hover:bg-accent hover:text-foreground"
    >
      <Icon name="folder" size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
      <bdi className="min-w-0 wrap-anywhere">{project.name}</bdi>
    </Link>
  );
}

function WorkspaceProjects() {
  const { data, isPending, isError, refetch } = useProjectPage({ limit: 3, include_total: false });
  return (
    <section className="mt-6 px-2.5">
      <h3 className="mb-1 px-2.5 text-xs font-medium text-muted-foreground">项目快捷入口</h3>
      {isError ? (
        <p className="px-2.5 py-1 text-xs text-muted-foreground">
          项目未能加载。{" "}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void refetch()}
          >
            重试
          </button>
        </p>
      ) : isPending ? (
        <p role="status" className="px-2.5 py-1 text-xs text-muted-foreground">
          正在加载项目…
        </p>
      ) : data?.items.length ? (
        data.items.map((project) => <ProjectShortcut key={project.id} project={project} />)
      ) : (
        <p className="px-2.5 py-1 text-xs text-muted-foreground">暂无可访问的项目</p>
      )}
    </section>
  );
}

interface SidebarProps {
  reviewCount: number;
  onDismiss?: () => void;
  utilities?: ReactNode;
  layout?: ReturnType<typeof useSidebarLayout>;
  panelId?: string;
}

export function Sidebar({
  reviewCount,
  onDismiss,
  utilities,
  layout: sharedLayout,
  panelId: sharedPanelId,
}: SidebarProps) {
  const drawer = onDismiss !== undefined;
  const location = useLocation();
  const projectRoute = useMatch("/projects/:id/*");
  const fallbackPanelId = useId();
  const panelId = sharedPanelId ?? fallbackPanelId;
  const [browsedState, setBrowsedState] = useState<{
    entry: string;
    id: NavSection["id"];
  } | null>(null);
  const browsed = browsedState?.entry === location.key ? browsedState.id : null;
  const localLayout = useSidebarLayout();
  const { width, collapsed: savedCollapsed, setLayout } = sharedLayout ?? localLayout;
  const drag = useRef<{ x: number; width: number; sign: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const appMotion = useAppMotion();
  const { allowedPages, hasAnyPermission, role } = usePermissions();
  const sections = useMemo(() => getVisibleNavSections(role, allowedPages), [allowedPages, role]);
  const routePanel = useMemo<SidebarPanel>(
    () =>
      resolveSidebarRoutePanel({
        pathname: location.pathname,
        search: location.search,
        role,
        allowedPages,
        sections,
        projectId: projectRoute?.params.id,
      }),
    [allowedPages, location.pathname, location.search, projectRoute?.params.id, role, sections],
  );
  const browsedSection = drawer ? sections.find(({ id }) => id === browsed) : undefined;
  const panel: SidebarPanel = drawer
    ? browsedSection
      ? { kind: "section", section: browsedSection }
      : routePanel.kind === "none" && sections[0]
        ? { kind: "section", section: sections[0] }
        : routePanel
    : routePanel;
  const hasPanel = panel.kind !== "none";
  const collapsed = !drawer && (!hasPanel || savedCollapsed);
  const activeRailSectionId: NavSection["id"] | null = browsedSection
    ? browsedSection.id
    : routePanel.kind === "project"
      ? "workspace"
      : routePanel.kind === "section"
        ? routePanel.section.id
        : null;
  const sidebarRef = useElementStyle<HTMLElement>({
    width: drawer ? "100%" : SIDEBAR_COLLAPSED + (collapsed ? 0 : width),
  });
  const showAi = !collapsed && panel.kind === "section" && panel.section.id === "ai";
  const canSeeFailed = hasAnyPermission("ml-backend.manage");
  const failedQuery = useFailedPredictions(1, 1, false, showAi && canSeeFailed);
  const failedTotal = canSeeFailed ? (failedQuery.data?.total ?? 0) : 0;
  const adminStatsQ = useAdminStats(showAi && role === "super_admin");
  const preAnnotatedTotal =
    role === "super_admin" ? (adminStatsQ.data?.pre_annotated_batches ?? 0) : 0;

  const panelBody =
    !collapsed && panel.kind !== "none" ? (
      <ScrollArea
        as={panel.kind === "project" ? "div" : "nav"}
        aria-label={
          panel.kind === "project"
            ? undefined
            : panel.kind === "subnav"
              ? panel.nav.label
              : panel.section.label
        }
        className="h-full overflow-y-auto overflow-x-hidden overscroll-contain pb-3"
      >
        {panel.kind === "project" ? (
          <Suspense
            fallback={
              <p role="status" className="p-3 text-xs text-muted-foreground">
                正在加载项目导航…
              </p>
            }
          >
            <ProjectContextNav key={panel.projectId} projectId={panel.projectId} />
          </Suspense>
        ) : panel.kind === "subnav" ? (
          <>
            <h2 className="flex min-h-11 items-center border-b border-border px-4 py-2 text-sm font-semibold">
              {panel.nav.label}
            </h2>
            <div className="space-y-0.5 px-2.5 pt-3">
              {panel.nav.items.map((item) => (
                <Link
                  key={item.key}
                  to={item.to}
                  replace={item.replace}
                  aria-current={item.active ? "page" : undefined}
                  onClick={(event) => {
                    if (
                      item.active &&
                      event.button === 0 &&
                      !event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      !event.shiftKey
                    ) {
                      event.preventDefault();
                      onDismiss?.();
                    }
                  }}
                  className={cn(NAV_ITEM_CLASS, item.active && NAV_ITEM_ACTIVE_CLASS)}
                >
                  <Icon name={item.icon} size={15} className="shrink-0" />
                  <span>{item.label}</span>
                </Link>
              ))}
            </div>
          </>
        ) : (
          <>
            <h2 className="flex min-h-11 items-center border-b border-border px-4 py-2 text-sm font-semibold">
              {panel.section.label}
            </h2>
            <div className="space-y-0.5 px-2.5 pt-3">
              {panel.section.items.map((item) => {
                const review = item.page === "review" && reviewCount > 0;
                const ai = item.page === "ai-pre";
                return (
                  <NavLink
                    key={item.path}
                    to={item.path}
                    className={({ isActive }) =>
                      cn(NAV_ITEM_CLASS, isActive && NAV_ITEM_ACTIVE_CLASS)
                    }
                  >
                    <Icon name={item.icon} size={15} className="shrink-0" />
                    <span>{item.label}</span>
                    {review && (
                      <span className={cn(BADGE, "ms-auto bg-muted text-secondary-foreground")}>
                        {reviewCount} 待审核
                      </span>
                    )}
                    {ai && (preAnnotatedTotal > 0 || failedTotal > 0) && (
                      <span className="ms-auto inline-flex flex-wrap gap-1">
                        {preAnnotatedTotal > 0 && (
                          <span className={cn(BADGE, "bg-status-info-soft text-status-info")}>
                            {preAnnotatedTotal} 待接管
                          </span>
                        )}
                        {failedTotal > 0 && (
                          <span className={cn(BADGE, "bg-status-danger-soft text-status-danger")}>
                            {failedTotal} 失败
                          </span>
                        )}
                      </span>
                    )}
                  </NavLink>
                );
              })}
            </div>
            {panel.section.id === "workspace" && <WorkspaceProjects />}
          </>
        )}
      </ScrollArea>
    ) : null;

  return (
    <aside
      ref={sidebarRef}
      aria-label="主导航"
      data-drawer={drawer ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      className="sc-sidebar-shell relative flex h-full min-h-0 min-w-0 border-e border-border bg-card"
    >
      <div className="flex w-14 shrink-0 flex-col items-center border-e border-border bg-muted dark:bg-background">
        {drawer && (
          <div className="flex w-full shrink-0 justify-center pt-2">
            <button
              type="button"
              aria-label="关闭导航菜单"
              onClick={onDismiss}
              className={cn(RAIL_ITEM, "min-h-11 w-11")}
            >
              <Icon name="x" size={18} />
            </button>
          </div>
        )}
        <ScrollArea
          as="nav"
          aria-label="功能分区"
          className="min-h-0 w-full flex-1 overflow-y-auto overscroll-contain"
        >
          <div className="flex flex-col items-center gap-2 py-3">
            <Tooltip name={NAV.overview.label}>
              <NavLink
                end
                to={NAV.overview.path}
                aria-label={NAV.overview.label}
                className={({ isActive }) =>
                  cn(RAIL_ITEM, isActive && RAIL_SELECTED, drawer && "min-h-12 w-11")
                }
              >
                <Icon name={NAV.overview.icon} size={18} />
                {drawer && <span className="text-xs">概览</span>}
              </NavLink>
            </Tooltip>
            {sections.map((group) => {
              const active = group.id === activeRailSectionId;
              const icon = <Icon name={group.icon} size={18} />;
              const className = cn(RAIL_ITEM, active && RAIL_SELECTED);
              return drawer ? (
                <button
                  key={group.id}
                  type="button"
                  aria-label={group.label}
                  aria-pressed={active}
                  aria-controls={panelId}
                  onClick={() => setBrowsedState({ entry: location.key, id: group.id })}
                  className={cn(className, "min-h-12 w-11")}
                >
                  {icon}
                  <span className="text-xs">{group.shortLabel}</span>
                </button>
              ) : (
                <Tooltip key={group.id} name={group.label}>
                  <Link
                    to={active && collapsed ? location : group.items[0].path}
                    aria-label={group.label}
                    aria-current={active ? "true" : undefined}
                    className={className}
                    onClick={(event) => {
                      if (
                        !savedCollapsed ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.altKey ||
                        event.shiftKey
                      )
                        return;
                      if (active) event.preventDefault();
                      setLayout((previous) => ({ ...previous, collapsed: false }));
                    }}
                  >
                    {icon}
                  </Link>
                </Tooltip>
              );
            })}
          </div>
        </ScrollArea>
        {utilities && (
          <div
            role="group"
            aria-label="通知与账户"
            className="flex w-full shrink-0 flex-col items-center gap-1 py-2"
          >
            <div aria-hidden="true" className="mb-1 h-px w-7 bg-border" />
            {utilities}
          </div>
        )}
      </div>
      {appMotion && !drawer ? (
        <appMotion.SidebarPanelMotion open={!collapsed && panel.kind !== "none"} panelId={panelId}>
          {panelBody}
        </appMotion.SidebarPanelMotion>
      ) : (
        <div id={panelId} hidden={collapsed} className="min-h-0 min-w-0 flex-1">
          {panelBody}
        </div>
      )}
      {!drawer && !collapsed && (
        <div
          role="separator"
          tabIndex={0}
          aria-label="调整侧边栏宽度"
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN}
          aria-valuemax={SIDEBAR_MAX}
          aria-valuenow={width}
          title="拖动调整宽度，双击恢复默认；方向键微调"
          className="absolute inset-y-0 -end-1 z-base w-2 touch-none cursor-col-resize select-none hover:bg-accent focus-visible:bg-accent"
          onDoubleClick={() => setLayout((previous) => ({ ...previous, width: SIDEBAR_DEFAULT }))}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            drag.current = {
              x: event.clientX,
              width,
              sign: getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1,
            };
            setDragging(true);
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!drag.current) return;
            const next = clampSidebarWidth(
              drag.current.width + (event.clientX - drag.current.x) * drag.current.sign,
            );
            setLayout((previous) => ({ ...previous, width: next }));
          }}
          onPointerUp={(event) => {
            drag.current = null;
            setDragging(false);
            event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={() => {
            drag.current = null;
            setDragging(false);
          }}
          onLostPointerCapture={() => {
            drag.current = null;
            setDragging(false);
          }}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
            const next =
              event.key === "Home"
                ? SIDEBAR_MIN
                : event.key === "End"
                  ? SIDEBAR_MAX
                  : width + ((event.key === "ArrowLeft") !== rtl ? -10 : 10);
            setLayout((previous) => ({ ...previous, width: clampSidebarWidth(next) }));
          }}
        />
      )}
    </aside>
  );
}
