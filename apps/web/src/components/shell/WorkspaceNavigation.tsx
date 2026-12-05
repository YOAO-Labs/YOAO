import {
  lazy,
  Suspense,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useMatch } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { usePermissions } from "@/hooks/usePermissions";
import { AccountMenu } from "./AccountMenu";
import { JobsBell } from "./JobsBell";
import { getVisibleNavSections, resolveSidebarRoutePanel } from "./navigation";
import { RailContext, RailUtilityTrigger, type RailUtility } from "./RailUtilities";
import { Sidebar } from "./Sidebar";
import { SidebarDrawer } from "./SidebarDrawer";
import { TopBar } from "./TopBar";
import { useSidebarLayout } from "./useSidebarLayout";

const NotificationsPopover = lazy(() =>
  import("./NotificationsPopover").then((module) => ({ default: module.NotificationsPopover })),
);

const PAGE_TITLE = { jobs: "后台任务", notifications: "通知", account: "账户菜单" };

type NavigationSurface = { entry: string; compact: boolean; page: "navigation" | RailUtility };

export function WorkspaceNavigation({ compact }: { compact: boolean }) {
  const { key, pathname, search } = useLocation();
  const projectRoute = useMatch("/projects/:id/*");
  const { role, allowedPages } = usePermissions();
  const sidebarLayout = useSidebarLayout();
  const sidebarPanelId = useId();
  const sections = useMemo(() => getVisibleNavSections(role, allowedPages), [allowedPages, role]);
  const hasSidebarPanel = useMemo(
    () =>
      resolveSidebarRoutePanel({
        pathname,
        search,
        role,
        allowedPages,
        sections,
        projectId: projectRoute?.params.id,
      }).kind !== "none",
    [allowedPages, pathname, projectRoute?.params.id, role, search, sections],
  );
  const [surface, setSurface] = useState<NavigationSurface | null>(null);
  const page = surface?.entry === key && surface.compact === compact ? surface.page : null;
  if (surface && !page) setSurface(null);
  const active = page === "navigation" ? null : page;
  const drawerOpen = compact && page !== null;
  const [jobs, setJobs] = useState<HTMLDivElement | null>(null);
  const [notifications, setNotifications] = useState<HTMLDivElement | null>(null);
  const [account, setAccount] = useState<HTMLDivElement | null>(null);
  const [drawerBody, setDrawerBody] = useState<HTMLDivElement | null>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<HTMLButtonElement | null>(null);
  const dismissNavigation = useCallback(() => setSurface(null), []);
  const setUtility = useCallback(
    (id: RailUtility, open: boolean) => {
      setSurface((previous) => {
        if (open) return { entry: key, compact, page: id };
        if (previous?.page !== id) return previous;
        return compact ? { entry: key, compact, page: "navigation" } : null;
      });
    },
    [compact, key],
  );
  const slots = { jobs, notifications, account };
  const back = () => {
    if (!active) return;
    returnTo.current = slots[active]?.querySelector("button") ?? null;
    setUtility(active, false);
  };
  useLayoutEffect(() => {
    if (drawerOpen && active) backButton.current?.focus();
    else if (drawerOpen) returnTo.current?.focus();
    returnTo.current = null;
  }, [active, drawerOpen]);

  const sidebar = (
    <Sidebar
      reviewCount={0}
      layout={sidebarLayout}
      panelId={sidebarPanelId}
      onDismiss={compact ? dismissNavigation : undefined}
      utilities={
        <>
          <div ref={setJobs} />
          <div ref={setNotifications} />
          <div ref={setAccount} />
        </>
      }
    />
  );

  return (
    <>
      <TopBar
        showHamburger={compact}
        drawerOpen={drawerOpen}
        onOpenDrawer={() => setSurface({ entry: key, compact, page: "navigation" })}
        sidebarToggle={
          !compact && hasSidebarPanel
            ? {
                collapsed: sidebarLayout.collapsed,
                controlsId: sidebarPanelId,
                onToggle: () =>
                  sidebarLayout.setLayout((previous) => ({
                    ...previous,
                    collapsed: !previous.collapsed,
                  })),
              }
            : undefined
        }
      />
      {compact ? (
        <SidebarDrawer
          open={drawerOpen}
          onClose={dismissNavigation}
          onBack={active ? back : undefined}
          label={active ? PAGE_TITLE[active] : "导航菜单"}
        >
          <div hidden={active !== null} className="h-full">
            {sidebar}
          </div>
          {active && (
            <section id="shell-utility-page" className="flex h-full min-h-0 flex-col">
              <header className="flex min-h-12 shrink-0 items-center gap-3 border-b border-border px-2">
                <button
                  ref={backButton}
                  type="button"
                  onClick={back}
                  className="flex min-h-11 items-center gap-1 rounded-md px-1.5 text-sm text-secondary-foreground hover:bg-accent"
                >
                  <Icon name="chevLeft" size={16} />
                  返回导航
                </button>
                <h2 className="text-sm font-semibold">{PAGE_TITLE[active]}</h2>
              </header>
              <div
                ref={setDrawerBody}
                className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain"
              />
            </section>
          )}
        </SidebarDrawer>
      ) : (
        sidebar
      )}
      <RailContext.Provider
        value={{
          mode: compact ? "drawer" : "rail",
          active,
          slots,
          drawerBody,
          setUtility,
          dismissNavigation,
        }}
      >
        <JobsBell />
        <Suspense
          fallback={
            <RailUtilityTrigger
              utility="notifications"
              label="通知加载中"
              shortLabel="通知"
              open={false}
              disabled
            >
              <Icon name="bell" size={18} />
            </RailUtilityTrigger>
          }
        >
          <NotificationsPopover />
        </Suspense>
        <AccountMenu />
      </RailContext.Provider>
    </>
  );
}
