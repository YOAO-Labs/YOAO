import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Suspense, lazy, useEffect } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { WorkspaceNavigation } from "@/components/shell/WorkspaceNavigation";
import { AppMotionProvider } from "@/components/motion/AppMotionProvider";
import { NAV, systemHealthPath } from "@/components/shell/navigation";
import { Toaster } from "@/components/shadcn/ui/sonner";
import { DecisionDialogHost } from "@/components/ui/DecisionDialogHost";
import { BugReportFAB } from "@/components/bugreport/BugReportFAB";
import { PageLoader } from "@/components/PageLoader";
import { useHeartbeat } from "@/hooks/useHeartbeat";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePermissions } from "@/hooks/usePermissions";
import { useAuthStore } from "@/stores/authStore";
import { useBugDrawerStore } from "@/stores/bugDrawerStore";
import { initBugReportCapture, patchFetchForBugCapture } from "@/utils/bugReportCapture";
import styles from "@/App.module.css";

const BugReportDrawer = lazy(() =>
  import("@/components/bugreport/BugReportDrawer").then((m) => ({ default: m.BugReportDrawer })),
);

const EDITABLE =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]';

function hasOpenDialog() {
  for (const dialog of document.querySelectorAll(
    'dialog[open], [role="dialog"], [role="alertdialog"]',
  )) {
    if (
      !dialog.closest('[hidden], [inert], [aria-hidden="true"], [data-state="closed"]') &&
      (dialog.checkVisibility?.({ checkVisibilityCSS: true }) ?? true)
    )
      return true;
  }
  return false;
}

export function AppShell() {
  const compact = useMediaQuery("(max-width: 1023px)");
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const authenticated = useAuthStore(
    (s) => s.session.status === "authenticated" && !s.session.loggingOut,
  );
  const canOpenHealth = usePermissions().canAccessPage("admin-health") && authenticated;
  const bugDrawerOpen = useBugDrawerStore((s) => s.open);
  const bugDrawerFocusId = useBugDrawerStore((s) => s.focusBugId);
  const openBugDrawer = useBugDrawerStore((s) => s.openDrawer);
  const closeBugDrawer = useBugDrawerStore((s) => s.close);

  useEffect(() => {
    patchFetchForBugCapture();
    initBugReportCapture();
  }, []);

  useHeartbeat();
  useEffect(() => {
    if (!canOpenHealth) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        !e.ctrlKey ||
        !e.shiftKey ||
        e.metaKey ||
        e.altKey ||
        e.key.toLowerCase() !== "p" ||
        e.defaultPrevented ||
        e.repeat ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.composedPath().some((node) => node instanceof Element && node.matches(EDITABLE)) ||
        document.activeElement?.closest(EDITABLE) ||
        hasOpenDialog()
      )
        return;
      e.preventDefault();
      const to = systemHealthPath("performance", pathname === NAV.adminHealth.path ? search : "");
      if (to !== pathname + search) navigate(to);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canOpenHealth, navigate, pathname, search]);

  return (
    <AppMotionProvider>
      <div className={compact ? `${styles.appShell} ${styles.appShellCompact}` : styles.appShell}>
        <a
          href="#workspace-content"
          className="fixed start-2 top-2 z-dropdown inline-flex h-(--sc-ctrl-h-md) -translate-y-[calc(100%+1rem)] items-center rounded-md bg-card px-(--sc-ctrl-px-md) text-sm leading-none font-medium focus:translate-y-0"
        >
          跳到主要内容
        </a>
        <WorkspaceNavigation compact={compact} />
        <ScrollArea as="main" id="workspace-content" tabIndex={-1} className={styles.main}>
          <Suspense fallback={<PageLoader />}>
            <Outlet />
          </Suspense>
        </ScrollArea>
        <Toaster />
        <DecisionDialogHost />
        <BugReportFAB onClick={() => openBugDrawer()} />
        {bugDrawerOpen && (
          <Suspense fallback={null}>
            <BugReportDrawer
              open={bugDrawerOpen}
              focusBugId={bugDrawerFocusId}
              onClose={closeBugDrawer}
            />
          </Suspense>
        )}
      </div>
    </AppMotionProvider>
  );
}
