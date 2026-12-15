import {
  lazy,
  Suspense,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Link, NavLink, useLocation, useMatch } from "react-router-dom";
import { Collapsible, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import type { ProjectResponse } from "@/api/projects";
import { useAppMotion, type AnimatedIconProps } from "@/components/motion/MotionRuntimeContext";
import { Button } from "@/components/shadcn/ui/button";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { useAdminStats } from "@/hooks/useDashboard";
import { useDataset } from "@/hooks/useDatasets";
import { useFailedPredictions } from "@/hooks/useFailedPredictions";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { usePermissions } from "@/hooks/usePermissions";
import { useProjectPage } from "@/hooks/useProjects";
import { cn } from "@/lib/utils";
import { useBugDrawerStore } from "@/stores/bugDrawerStore";
import {
  buildSectionTreeItems,
  buildSystemTreeItems,
  getSystemRailMeta,
  getVisibleNavSections,
  NAV,
  resolveSidebarRoutePanel,
  type NavSection,
  type SidebarPanel,
} from "./navigation";
import {
  SidebarHighlightScope,
  SidebarSubmenuMotion,
  SidebarTreeNav,
  useSidebarExpandedGroups,
} from "./SidebarTreeNav";
import treeStyles from "./SidebarTreeNav.module.css";
import {
  clampSidebarWidth,
  SIDEBAR_COLLAPSED,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  useSidebarLayout,
} from "./useSidebarLayout";

const ProjectContextNav = lazy(() =>
  import("./ProjectContextNav").then((module) => ({ default: module.ProjectContextNav })),
);

const RAIL_ITEM_DESKTOP =
  "sc-press relative flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

const RAIL_ITEM_DRAWER =
  "sc-press relative flex min-h-12 min-w-12 w-full shrink-0 flex-col items-center justify-center gap-0.5 rounded-md px-1 py-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

const RAIL_ACTIVE_DESKTOP =
  "bg-selected text-foreground before:absolute before:inset-y-2 before:-start-2 before:w-0.5 before:rounded-full before:bg-foreground";

const RAIL_ACTIVE_DRAWER =
  "bg-selected text-foreground before:absolute before:inset-y-2 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground";

const DATASET_TYPE_LABELS: Record<string, string> = {
  image: "图像",
  video: "视频",
  point_cloud: "点云",
};

type BrowsedTarget = NavSection["id"] | "settings";

function RailIconGlyph({
  engaged,
  fallback,
  Animated,
}: {
  engaged: boolean;
  fallback: IconName;
  Animated?: ComponentType<AnimatedIconProps>;
}) {
  const appMotion = useAppMotion();
  if (appMotion && Animated) {
    return (
      <appMotion.AnimateIcon animate={engaged} className="inline-flex items-center justify-center">
        <Animated size={18} aria-hidden />
      </appMotion.AnimateIcon>
    );
  }
  return <Icon name={fallback} size={18} />;
}

function RailLinkItem({
  to,
  end,
  label,
  shortLabel,
  drawer,
  active,
  fallbackIcon,
  AnimatedIcon,
  onClick,
  rtl,
}: {
  to: string | ReturnType<typeof useLocation>;
  end?: boolean;
  label: string;
  shortLabel: string;
  drawer: boolean;
  active?: boolean;
  fallbackIcon: IconName;
  AnimatedIcon?: ComponentType<AnimatedIconProps>;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  rtl: boolean;
}) {
  const [engaged, setEngaged] = useState(false);
  const pointerProps = {
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "touch") setEngaged(true);
    },
    onPointerLeave: () => setEngaged(false),
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      if (event.currentTarget.matches(":focus-visible")) setEngaged(true);
    },
    onBlur: () => setEngaged(false),
  };

  const linkNode = end ? (
    <NavLink
      end
      to={to}
      aria-label={label}
      onClick={onClick}
      {...pointerProps}
      className={({ isActive }) =>
        cn(
          drawer ? RAIL_ITEM_DRAWER : RAIL_ITEM_DESKTOP,
          isActive && (drawer ? RAIL_ACTIVE_DRAWER : RAIL_ACTIVE_DESKTOP),
        )
      }
    >
      <RailIconGlyph engaged={engaged} fallback={fallbackIcon} Animated={AnimatedIcon} />
      {drawer && <span className="text-xs leading-none">{shortLabel}</span>}
    </NavLink>
  ) : (
    <Link
      to={to}
      aria-label={label}
      aria-current={active ? "true" : undefined}
      onClick={onClick}
      {...pointerProps}
      className={cn(
        drawer ? RAIL_ITEM_DRAWER : RAIL_ITEM_DESKTOP,
        active && (drawer ? RAIL_ACTIVE_DRAWER : RAIL_ACTIVE_DESKTOP),
      )}
    >
      <RailIconGlyph engaged={engaged} fallback={fallbackIcon} Animated={AnimatedIcon} />
      {drawer && <span className="text-xs leading-none">{shortLabel}</span>}
    </Link>
  );

  return drawer ? (
    linkNode
  ) : (
    <Tooltip name={label} side={rtl ? "left" : "right"}>
      {linkNode}
    </Tooltip>
  );
}

function RailDrawerButton({
  label,
  shortLabel,
  active,
  controlsId,
  fallbackIcon,
  AnimatedIcon,
  onClick,
}: {
  label: string;
  shortLabel: string;
  active: boolean;
  controlsId: string;
  fallbackIcon: IconName;
  AnimatedIcon?: ComponentType<AnimatedIconProps>;
  onClick: () => void;
}) {
  const [engaged, setEngaged] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      aria-controls={controlsId}
      onClick={onClick}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") setEngaged(true);
      }}
      onPointerLeave={() => setEngaged(false)}
      onFocus={(event) => {
        if (event.currentTarget.matches(":focus-visible")) setEngaged(true);
      }}
      onBlur={() => setEngaged(false)}
      className={cn(RAIL_ITEM_DRAWER, active && RAIL_ACTIVE_DRAWER)}
    >
      <RailIconGlyph engaged={engaged} fallback={fallbackIcon} Animated={AnimatedIcon} />
      <span className="text-xs leading-none">{shortLabel}</span>
    </button>
  );
}

function DatasetContextHeader({ datasetId }: { datasetId: string }) {
  const { data } = useDataset(datasetId);
  if (!data) return null;
  const typeLabel = DATASET_TYPE_LABELS[data.data_type] ?? data.data_type;
  return (
    <div className="px-5 pt-0.5 pb-2">
      <bdi className="block truncate text-xs font-medium text-foreground">{data.name}</bdi>
      <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
        {data.file_count.toLocaleString()} 样本 · {typeLabel}
      </p>
      <div aria-hidden="true" className="mt-2.5 h-px bg-border/60" />
    </div>
  );
}

function ProjectShortcut({
  project,
  rtl,
  onDismiss,
}: {
  project: ProjectResponse;
  rtl: boolean;
  onDismiss?: () => void;
}) {
  const owner = useIsProjectOwner(project);
  return (
    <li data-slot="sidebar-menu-sub-item" className="relative">
      <Tooltip name={project.name} desc={project.display_id} side={rtl ? "left" : "right"}>
        <Link
          to={`/projects/${project.id}/${owner ? "settings/general" : "data-manager/data"}`}
          data-sidebar="menu-sub-button"
          onClick={() => onDismiss?.()}
          className="sc-press relative flex min-h-(--sc-ctrl-h-sm) w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-start text-xs leading-none text-secondary-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <Icon name="folder" size={14} className="shrink-0 text-muted-foreground" />
          <bdi className="min-w-0 flex-1 truncate">{project.name}</bdi>
        </Link>
      </Tooltip>
    </li>
  );
}

function WorkspaceProjects({ rtl, onDismiss }: { rtl: boolean; onDismiss?: () => void }) {
  const [open, setOpen] = useState(true);
  const headingId = useId();
  const { data, isPending, isError, refetch } = useProjectPage({ limit: 5, include_total: false });

  return (
    <section aria-labelledby={headingId} className="mt-4 px-3">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="mb-1 flex items-center justify-between gap-1">
          <h3 id={headingId} className="px-2 text-xs font-medium text-muted-foreground">
            最近项目
          </h3>
          <CollapsibleTrigger
            aria-label={`${open ? "收起" : "展开"}最近项目`}
            className="sc-press inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Icon
              name="chevRight"
              size={13}
              className={cn(treeStyles.chevron, open && treeStyles.chevronOpen)}
            />
          </CollapsibleTrigger>
        </div>

        <div role="status" className="sr-only">
          {isPending ? "正在加载最近项目…" : ""}
        </div>

        <SidebarSubmenuMotion open={open}>
          {isPending ? (
            <div className="space-y-1.5 px-2 py-1" aria-hidden="true">
              <div className="h-6 w-4/5 rounded bg-muted animate-pulse motion-reduce:animate-none" />
              <div className="h-6 w-3/4 rounded bg-muted animate-pulse motion-reduce:animate-none" />
              <div className="h-6 w-2/3 rounded bg-muted animate-pulse motion-reduce:animate-none" />
            </div>
          ) : isError ? (
            <div className="space-y-1.5 px-2 py-1 text-xs text-muted-foreground">
              <p>无法加载项目，请重试。</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
                重试
              </Button>
            </div>
          ) : data?.items.length ? (
            <ul className="space-y-0.5">
              {data.items.slice(0, 5).map((project) => (
                <ProjectShortcut
                  key={project.id}
                  project={project}
                  rtl={rtl}
                  onDismiss={onDismiss}
                />
              ))}
            </ul>
          ) : (
            <p className="px-2 py-1 text-xs text-muted-foreground">暂无可访问的项目</p>
          )}
        </SidebarSubmenuMotion>
      </Collapsible>
    </section>
  );
}

function SidebarPanelTree({
  title,
  items,
  datasetId,
  showWorkspaceProjects,
  rtl,
  onDismiss,
}: {
  title: string;
  items: ReturnType<typeof buildSectionTreeItems>;
  datasetId?: string;
  showWorkspaceProjects?: boolean;
  rtl: boolean;
  onDismiss?: () => void;
}) {
  const { expandedIds, toggleGroup, openGroup } = useSidebarExpandedGroups(items);

  return (
    <SidebarHighlightScope className="h-full min-h-0">
      <ScrollArea
        as="nav"
        aria-label={title}
        className="h-full overflow-y-auto overflow-x-hidden overscroll-contain pb-4"
      >
        <div className="flex items-center justify-between gap-2 px-5 pt-3.5 pb-1.5">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          {datasetId && (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="size-1.5 rounded-full bg-status-positive" aria-hidden="true" />
              上下文
            </span>
          )}
        </div>

        {datasetId && <DatasetContextHeader datasetId={datasetId} />}

        <div className="px-3 pt-1">
          <SidebarTreeNav
            items={items}
            expandedIds={expandedIds}
            onToggleGroup={toggleGroup}
            onOpenGroup={openGroup}
            onDismiss={onDismiss}
          />
        </div>

        {showWorkspaceProjects && <WorkspaceProjects rtl={rtl} onDismiss={onDismiss} />}
      </ScrollArea>
    </SidebarHighlightScope>
  );
}

interface SidebarProps {
  reviewCount: number;
  onDismiss?: () => void;
  utilities?: ReactNode;
  notificationsSlot?: ReactNode;
  accountSlot?: ReactNode;
  layout?: ReturnType<typeof useSidebarLayout>;
  panelId?: string;
}

export function Sidebar({
  reviewCount,
  onDismiss,
  utilities,
  notificationsSlot,
  accountSlot,
  layout: sharedLayout,
  panelId: sharedPanelId,
}: SidebarProps) {
  const drawer = onDismiss !== undefined;
  const location = useLocation();
  const projectRoute = useMatch("/projects/:id/*");
  const datasetRoute = useMatch("/datasets/:datasetId");
  const fallbackPanelId = useId();
  const panelId = sharedPanelId ?? fallbackPanelId;
  const [browsedState, setBrowsedState] = useState<{
    entry: string;
    id: BrowsedTarget;
  } | null>(null);
  const browsed = browsedState?.entry === location.key ? browsedState.id : null;
  const localLayout = useSidebarLayout();
  const { width, collapsed: savedCollapsed, setLayout } = sharedLayout ?? localLayout;
  const drag = useRef<{ x: number; width: number; sign: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const appMotion = useAppMotion();
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
  const { allowedPages, hasAnyPermission, role } = usePermissions();
  const bugDrawerOpen = useBugDrawerStore((s) => s.open);
  const openBugDrawer = useBugDrawerStore((s) => s.openDrawer);
  const sections = useMemo(() => getVisibleNavSections(role, allowedPages), [allowedPages, role]);
  const systemRail = useMemo(() => getSystemRailMeta(role, allowedPages), [allowedPages, role]);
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
  const browsedSection =
    drawer && browsed && browsed !== "settings"
      ? sections.find(({ id }) => id === browsed)
      : undefined;
  const panel = useMemo<SidebarPanel>(() => {
    if (!drawer) return routePanel;
    if (browsed === "settings" && systemRail) {
      return {
        kind: "system",
        title: systemRail.title,
        flatSettingsOnly: systemRail.flatSettingsOnly,
      };
    }
    if (browsedSection) return { kind: "section", section: browsedSection };
    if (routePanel.kind === "none" && sections[0]) {
      return { kind: "section", section: sections[0] };
    }
    return routePanel;
  }, [browsed, browsedSection, drawer, routePanel, sections, systemRail]);
  const hasPanel = panel.kind !== "none";
  const collapsed = !drawer && (!hasPanel || savedCollapsed);
  const activeRailId: BrowsedTarget | null =
    drawer && browsed === "settings"
      ? "settings"
      : browsedSection
        ? browsedSection.id
        : routePanel.kind === "project"
          ? "workspace"
          : routePanel.kind === "system"
            ? "settings"
            : routePanel.kind === "section"
              ? routePanel.section.id
              : null;
  const sidebarRef = useElementStyle<HTMLElement>({
    width: drawer ? "100%" : SIDEBAR_COLLAPSED + (collapsed ? 0 : width),
  });
  const showAi = !collapsed && panel.kind === "section" && panel.section.id === "ai";
  const canSeeFailed = hasAnyPermission("ml-backend.manage");
  const failedQuery = useFailedPredictions(
    { limit: 1, include_total: true, include_dismissed: false },
    showAi && canSeeFailed,
  );
  const failedTotal = canSeeFailed ? (failedQuery.data?.total ?? 0) : 0;
  const adminStatsQ = useAdminStats(showAi && role === "super_admin");
  const preAnnotatedTotal =
    role === "super_admin" ? (adminStatsQ.data?.pre_annotated_batches ?? 0) : 0;
  const activeDatasetId =
    panel.kind === "section" && panel.section.id === "assets"
      ? datasetRoute?.params.datasetId
      : undefined;

  const sectionTreeItems = useMemo(
    () =>
      panel.kind === "section"
        ? buildSectionTreeItems({
            section: panel.section,
            pathname: location.pathname,
            search: location.search,
            role,
            reviewCount,
            preAnnotatedTotal,
            failedTotal,
            datasetId: activeDatasetId,
          })
        : [],
    [
      activeDatasetId,
      failedTotal,
      location.pathname,
      location.search,
      panel,
      preAnnotatedTotal,
      reviewCount,
      role,
    ],
  );

  const systemTreeItems = useMemo(
    () =>
      panel.kind === "system"
        ? buildSystemTreeItems({
            pathname: location.pathname,
            search: location.search,
            role,
            allowedPages,
            flatSettingsOnly: panel.flatSettingsOnly,
          })
        : [],
    [allowedPages, location.pathname, location.search, panel, role],
  );

  const domainAnimatedIcon = (
    id: NavSection["id"],
  ): ComponentType<AnimatedIconProps> | undefined => {
    if (!appMotion) return undefined;
    switch (id) {
      case "workspace":
        return appMotion.LayoutGridIcon;
      case "ai":
        return appMotion.BrainIcon;
      case "assets":
        return appMotion.ArchiveIcon;
      case "analytics":
        return appMotion.ChartPieIcon;
      case "plugins":
        return appMotion.PuzzleIcon;
      default: {
        const _exhaustive: never = id;
        return _exhaustive;
      }
    }
  };

  const panelBody =
    !collapsed && panel.kind !== "none" ? (
      panel.kind === "project" ? (
        <ScrollArea
          as="div"
          className="h-full overflow-y-auto overflow-x-hidden overscroll-contain pb-4"
        >
          <Suspense
            fallback={
              <p role="status" className="p-4 text-xs text-muted-foreground">
                正在加载项目导航…
              </p>
            }
          >
            <ProjectContextNav
              key={panel.projectId}
              projectId={panel.projectId}
              onDismiss={onDismiss}
            />
          </Suspense>
        </ScrollArea>
      ) : panel.kind === "system" ? (
        <SidebarPanelTree
          key="panel-system"
          title={panel.title}
          items={systemTreeItems}
          rtl={rtl}
          onDismiss={onDismiss}
        />
      ) : (
        <SidebarPanelTree
          key={`panel-${panel.section.id}`}
          title={panel.section.label}
          items={sectionTreeItems}
          datasetId={activeDatasetId}
          showWorkspaceProjects={panel.section.id === "workspace"}
          rtl={rtl}
          onDismiss={onDismiss}
        />
      )
    ) : null;

  const bugReportButton = (
    <button
      type="button"
      aria-label="问题反馈"
      aria-haspopup="dialog"
      aria-expanded={bugDrawerOpen}
      onClick={() => {
        onDismiss?.();
        openBugDrawer();
      }}
      className={cn(
        drawer ? RAIL_ITEM_DRAWER : RAIL_ITEM_DESKTOP,
        bugDrawerOpen && "bg-selected text-foreground",
      )}
    >
      <Icon name="bug" size={18} />
      {drawer && <span className="text-xs leading-none">反馈</span>}
    </button>
  );

  return (
    <aside
      ref={sidebarRef}
      aria-label="主导航"
      data-drawer={drawer ? "true" : undefined}
      data-dragging={dragging ? "true" : undefined}
      className="sc-sidebar-shell relative flex h-full min-h-0 min-w-0 border-e border-border bg-card"
    >
      <div
        className={cn(
          "flex shrink-0 flex-col items-center border-e border-border bg-muted dark:bg-background",
          drawer ? "w-16 px-1" : "w-14",
        )}
      >
        {drawer && (
          <div className="flex w-full shrink-0 justify-center pt-2">
            <button
              type="button"
              aria-label="关闭导航菜单"
              onClick={onDismiss}
              className={cn(RAIL_ITEM_DESKTOP, "size-10")}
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
          <div className="flex flex-col items-center gap-1.5 py-2.5">
            <RailLinkItem
              end
              to={NAV.overview.path}
              label={NAV.overview.label}
              shortLabel="概览"
              drawer={drawer}
              fallbackIcon={NAV.overview.icon}
              AnimatedIcon={appMotion?.HouseIcon}
              rtl={rtl}
              onClick={() => onDismiss?.()}
            />
            {sections.map((group) => {
              const active = group.id === activeRailId;
              return drawer ? (
                <RailDrawerButton
                  key={group.id}
                  label={group.label}
                  shortLabel={group.shortLabel}
                  active={active}
                  controlsId={panelId}
                  fallbackIcon={group.icon}
                  AnimatedIcon={domainAnimatedIcon(group.id)}
                  onClick={() => setBrowsedState({ entry: location.key, id: group.id })}
                />
              ) : (
                <RailLinkItem
                  key={group.id}
                  to={active && collapsed ? location : group.items[0].path}
                  label={group.label}
                  shortLabel={group.shortLabel}
                  drawer={false}
                  active={active}
                  fallbackIcon={group.icon}
                  AnimatedIcon={domainAnimatedIcon(group.id)}
                  rtl={rtl}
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
                />
              );
            })}
          </div>
        </ScrollArea>

        <div
          role="group"
          aria-label="通知、反馈、设置与账户"
          className="flex w-full shrink-0 flex-col items-center gap-1 py-2"
        >
          <div aria-hidden="true" className="mb-1 h-px w-5 bg-border/60" />
          {notificationsSlot}
          {drawer ? (
            bugReportButton
          ) : (
            <Tooltip name="问题反馈" desc="提交问题或查看我的反馈" side={rtl ? "left" : "right"}>
              {bugReportButton}
            </Tooltip>
          )}
          {systemRail &&
            (drawer ? (
              <RailDrawerButton
                label={systemRail.title}
                shortLabel={systemRail.shortLabel}
                active={activeRailId === "settings"}
                controlsId={panelId}
                fallbackIcon="settings"
                AnimatedIcon={appMotion?.SettingsIcon}
                onClick={() => setBrowsedState({ entry: location.key, id: "settings" })}
              />
            ) : (
              <RailLinkItem
                to={activeRailId === "settings" && collapsed ? location : systemRail.defaultPath}
                label={systemRail.title}
                shortLabel={systemRail.shortLabel}
                drawer={false}
                active={activeRailId === "settings"}
                fallbackIcon="settings"
                AnimatedIcon={appMotion?.SettingsIcon}
                rtl={rtl}
                onClick={(event) => {
                  if (
                    !savedCollapsed ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.altKey ||
                    event.shiftKey
                  )
                    return;
                  if (activeRailId === "settings") event.preventDefault();
                  setLayout((previous) => ({ ...previous, collapsed: false }));
                }}
              />
            ))}
          {accountSlot}
          {utilities}
        </div>
      </div>

      {appMotion && !drawer ? (
        <appMotion.SidebarPanelMotion open={!collapsed && panel.kind !== "none"} panelId={panelId}>
          {panelBody}
        </appMotion.SidebarPanelMotion>
      ) : (
        <div id={panelId} hidden={collapsed} className="min-h-0 min-w-0 flex-1 overflow-hidden">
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
          className="absolute inset-y-0 -end-1.5 z-base w-2 touch-none cursor-col-resize select-none hover:bg-accent focus-visible:bg-accent"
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
            const isRtl = getComputedStyle(event.currentTarget).direction === "rtl";
            const next =
              event.key === "Home"
                ? SIDEBAR_MIN
                : event.key === "End"
                  ? SIDEBAR_MAX
                  : width + ((event.key === "ArrowLeft") !== isRtl ? -10 : 10);
            setLayout((previous) => ({ ...previous, width: clampSidebarWidth(next) }));
          }}
        />
      )}
    </aside>
  );
}
