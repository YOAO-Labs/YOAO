import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  getDesktopBridge,
  hasRegisteredUnsavedWork,
  sanitizeDesktopNavigateRoute,
  subscribeOpenDesktopDiagnostics,
  type DesktopCommandId,
} from "@/api/desktopBridge";
import { useAuthStore } from "@/stores/authStore";
import { useToastStore } from "@/components/ui/Toast";
import { confirmDialog } from "@/components/ui/decisionDialog";

const DesktopDiagnosticsModal = lazy(() =>
  import("./DesktopDiagnosticsModal").then((m) => ({ default: m.DesktopDiagnosticsModal })),
);

function hasBlockingDialogOpen(): boolean {
  for (const dialog of document.querySelectorAll(
    'dialog[open], [role="dialog"], [role="alertdialog"]',
  )) {
    if (
      !dialog.closest('[hidden], [inert], [aria-hidden="true"], [data-state="closed"]') &&
      (dialog.checkVisibility?.({ checkVisibilityCSS: true }) ?? true)
    ) {
      return true;
    }
  }
  return false;
}

export function DesktopBridgeHost() {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const authenticated = useAuthStore(
    (s) => s.session.status === "authenticated" && !s.session.loggingOut,
  );
  const sessionId = useAuthStore((s) => s.sessionId);
  const role = useAuthStore((s) => s.user?.role);
  const diagnosticsKey = authenticated ? `${sessionId}:${role}` : null;
  const [diagnosticsOwner, setDiagnosticsOwner] = useState<string | null>(null);

  const stateRef = useRef({
    authenticated,
    sessionId,
    pathname: location.pathname,
    search: location.search,
    diagnosticsKey,
  });
  stateRef.current = {
    authenticated,
    sessionId,
    pathname: location.pathname,
    search: location.search,
    diagnosticsKey,
  };
  const openFolderInFlightRef = useRef(false);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;

    const unsubNavigate =
      typeof bridge.onNavigate === "function"
        ? bridge.onNavigate((rawRoute) => {
            if (!stateRef.current.authenticated) return;
            const target = sanitizeDesktopNavigateRoute(rawRoute);
            if (!target) return;
            if (target !== stateRef.current.pathname + stateRef.current.search) {
              navigate(target);
            }
          })
        : () => {};

    const unsubCommand =
      typeof bridge.onCommand === "function"
        ? bridge.onCommand((commandId: DesktopCommandId) => {
            const snap = stateRef.current;
            if (!snap.authenticated) return;
            if (commandId === "open_diagnostics") {
              setDiagnosticsOwner(snap.diagnosticsKey);
              return;
            }
            if (commandId !== "open_folder") return;
            if (openFolderInFlightRef.current || hasBlockingDialogOpen()) return;
            if (typeof bridge.pickAndGrantFolder !== "function") return;

            openFolderInFlightRef.current = true;
            const capturedSessionId = snap.sessionId;
            const capturedPath = snap.pathname;
            const inWorkbench =
              capturedPath.includes("/annotate") || capturedPath.includes("/review");

            void (async () => {
              try {
                if (inWorkbench && (await hasRegisteredUnsavedWork())) {
                  const proceed = await confirmDialog({
                    title: "当前工作台有未保存修改，确定继续授权本机文件夹吗？",
                    confirmLabel: "继续授权",
                    cancelLabel: "取消",
                  });
                  if (!proceed) return;
                }
                if (
                  !stateRef.current.authenticated ||
                  stateRef.current.sessionId !== capturedSessionId
                ) {
                  return;
                }
                const result = await bridge.pickAndGrantFolder!();
                if (
                  !stateRef.current.authenticated ||
                  stateRef.current.sessionId !== capturedSessionId
                ) {
                  return;
                }
                if (result.cancelled) return;
                if (!result.ok || !result.grant) {
                  pushToast({
                    msg: "文件夹授权失败",
                    sub: result.error || "未能完成目录授权，请重试。",
                    kind: "error",
                  });
                  return;
                }
                await Promise.all([
                  queryClient.invalidateQueries({ queryKey: ["storage-roots"] }),
                  queryClient.invalidateQueries({ queryKey: ["storage-source-locations"] }),
                  queryClient.invalidateQueries({ queryKey: ["desktop-folder-grants"] }),
                ]);
                if (
                  !stateRef.current.authenticated ||
                  stateRef.current.sessionId !== capturedSessionId
                ) {
                  return;
                }
                const displayName = result.grant.label || result.grant.rootHandle;
                pushToast({
                  msg: `已授权本机文件夹「${displayName}」`,
                  sub: inWorkbench
                    ? "目录已就绪，可在存储位置中直接引用。"
                    : "已在存储位置中就绪，可直接登记并导入数据集。",
                  kind: "success",
                });
                const currentPath = stateRef.current.pathname;
                if (
                  !inWorkbench &&
                  currentPath === capturedPath &&
                  !currentPath.startsWith("/storage") &&
                  !(await hasRegisteredUnsavedWork())
                ) {
                  navigate(
                    `/storage?tab=locations&desktopGrant=${encodeURIComponent(result.grant.rootHandle)}`,
                  );
                }
              } finally {
                openFolderInFlightRef.current = false;
              }
            })();
          })
        : () => {};

    const unsubOpenDiagnostics = subscribeOpenDesktopDiagnostics(() => {
      setDiagnosticsOwner(stateRef.current.diagnosticsKey);
    });

    return () => {
      unsubNavigate();
      unsubCommand();
      unsubOpenDiagnostics();
    };
  }, [navigate, pushToast, queryClient]);

  if (!diagnosticsOwner || diagnosticsOwner !== diagnosticsKey) return null;
  return (
    <Suspense fallback={null}>
      <DesktopDiagnosticsModal open onClose={() => setDiagnosticsOwner(null)} />
    </Suspense>
  );
}
