import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useMatch } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { dashboardApi } from "@/api/dashboard";
import { Icon } from "@/components/ui/Icon";
import { useAdminStats } from "@/hooks/useDashboard";
import { usePermissions } from "@/hooks/usePermissions";
import { useAuthStore } from "@/stores/authStore";
import { AccountMenu } from "./AccountMenu";
import { getVisibleNavSections, resolveSidebarRoutePanel } from "./navigation";
import { RailContext, RailUtilityTrigger, type RailUtility } from "./RailUtilities";
import { Sidebar } from "./Sidebar";
import { SidebarDrawer } from "./SidebarDrawer";
import { TopBar } from "./TopBar";
import { useSidebarLayout } from "./useSidebarLayout";

const NotificationsPopover = lazy(() =>
  import("./NotificationsPopover").then((module) => ({ default: module.NotificationsPopover })),
);

const PAGE_TITLE: Record<RailUtility, string> = { notifications: "通知", account: "账户菜单" };

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]';

type NavigationSurface = { entry: string; compact: boolean; page: "navigation" | RailUtility };

export function WorkspaceNavigation({ compact }: { compact: boolean }) {
  const { key, pathname, search } = useLocation();
  const projectRoute = useMatch("/projects/:id/*");
  const { role, allowedPages, canAccessPage } = usePermissions();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const authenticated = useAuthStore(
    (s) => s.session.status === "authenticated" && !s.session.loggingOut,
  );
  const sidebarLayout = useSidebarLayout();
  const sidebarPanelId = useId();
  const sections = useMemo(() => getVisibleNavSections(role, allowedPages), [allowedPages, role]);
  const routePanel = useMemo(
    () =>
      resolveSidebarRoutePanel({
        pathname,
        search,
        role,
        allowedPages,
        sections,
        projectId: projectRoute?.params.id,
      }),
    [allowedPages, pathname, projectRoute?.params.id, role, search, sections],
  );
  const hasSidebarPanel = routePanel.kind !== "none";
  const showWorkspaceReviewBadge =
    authenticated &&
    canAccessPage("review") &&
    !sidebarLayout.collapsed &&
    routePanel.kind === "section" &&
    routePanel.section.id === "workspace";
  const adminReviewQ = useAdminStats(showWorkspaceReviewBadge && role === "super_admin");
  const reviewerCountQ = useQuery({
    queryKey: ["dashboard", "reviewer-pending-count", userId],
    queryFn: ({ signal }) => dashboardApi.getReviewerStats(signal),
    enabled: showWorkspaceReviewBadge && role !== "super_admin",
    staleTime: 30_000,
  });
  const reviewCount =
    role === "super_admin"
      ? (adminReviewQ.data?.projects_pending_review ?? 0)
      : (reviewerCountQ.data?.pending_review_count ?? 0);

  const [surface, setSurface] = useState<NavigationSurface | null>(null);
  const page = surface?.entry === key && surface.compact === compact ? surface.page : null;
  if (surface && !page) setSurface(null);
  const active = page === "navigation" ? null : page;
  const drawerOpen = compact && page !== null;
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
  const slots = { notifications, account };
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

  const toggleSidebarCollapsed = useCallback(() => {
    sidebarLayout.setLayout((previous) => ({
      ...previous,
      collapsed: !previous.collapsed,
    }));
  }, [sidebarLayout]);

  useEffect(() => {
    if (compact || !hasSidebarPanel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "b"
      ) {
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest(EDITABLE_SELECTOR)) return;
      if (document.activeElement?.closest(EDITABLE_SELECTOR)) return;
      event.preventDefault();
      toggleSidebarCollapsed();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [compact, hasSidebarPanel, toggleSidebarCollapsed]);

  const sidebar = (
    <Sidebar
      reviewCount={reviewCount}
      layout={sidebarLayout}
      panelId={sidebarPanelId}
      onDismiss={compact ? dismissNavigation : undefined}
      notificationsSlot={<div ref={setNotifications} />}
      accountSlot={<div ref={setAccount} />}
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
                onToggle: toggleSidebarCollapsed,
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
                  <Icon name="chevLeft" size={16} className="rtl:-scale-x-100" />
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
