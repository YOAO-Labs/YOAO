import { Suspense, lazy, useEffect, useState } from "react";
import { Outlet } from "react-router-dom";
import { TopBar } from "@/components/shell/TopBar";
import { Sidebar } from "@/components/shell/Sidebar";
import { SidebarDrawer } from "@/components/shell/SidebarDrawer";
import { PerfHud, usePerfHudStore } from "@/components/PerfHud";
import { Toaster } from "@/components/shadcn/ui/sonner";
import { useToastStore } from "@/components/ui/Toast";
import { DecisionDialogHost } from "@/components/ui/DecisionDialogHost";
import { BugReportFAB } from "@/components/bugreport/BugReportFAB";
import { PageLoader } from "@/components/PageLoader";
import { useHeartbeat } from "@/hooks/useHeartbeat";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useAppStore } from "@/stores/appStore";
import { useBugDrawerStore } from "@/stores/bugDrawerStore";
import { initBugReportCapture, patchFetchForBugCapture } from "@/utils/bugReportCapture";
import styles from "@/App.module.css";

const BugReportDrawer = lazy(() =>
  import("@/components/bugreport/BugReportDrawer").then((m) => ({ default: m.BugReportDrawer })),
);

export function AppShell() {
  const workspace = useAppStore((s) => s.workspace);
  const pushToast = useToastStore((s) => s.push);
  const compact = useMediaQuery("(max-width: 1023px)");
  const [drawerOpen, setDrawerOpen] = useState(false);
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
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && (e.key === "P" || e.key === "p")) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        if (tag === "input" || tag === "textarea" || target?.isContentEditable) return;
        e.preventDefault();
        usePerfHudStore.getState().toggle();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className={compact ? `${styles.appShell} ${styles.appShellCompact}` : styles.appShell}>
      <TopBar
        workspace={workspace}
        onWorkspaceChange={() => pushToast({ msg: "切换工作区面板已展开" })}
        showHamburger={compact}
        onOpenDrawer={() => setDrawerOpen(true)}
      />
      {compact ? (
        <>
          <aside className={styles.hiddenSidebarSlot} aria-hidden="true" />
          <SidebarDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)}>
            <Sidebar reviewCount={0} drawer />
          </SidebarDrawer>
        </>
      ) : (
        <Sidebar reviewCount={0} />
      )}
      <main className={styles.main}>
        <Suspense fallback={<PageLoader />}>
          <Outlet />
        </Suspense>
      </main>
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
      <PerfHud />
    </div>
  );
}
