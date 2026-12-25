import { useEffect, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { hasLocalSessionBootstrapProvider } from "@/api/localSession";
import { useAuthStore } from "@/stores/authStore";

export function RequireAuth({ children }: { children: ReactNode }) {
  const token = useAuthStore((s) => s.token);
  const logoutReason = useAuthStore((s) =>
    s.session.status === "anonymous" ? s.session.logoutReason : "none",
  );
  const localBootstrapStatus = useAuthStore((s) => s.localBootstrapStatus);
  const location = useLocation();
  const canAutoBootstrap =
    !token && logoutReason !== "proactive" && hasLocalSessionBootstrapProvider();

  useEffect(() => {
    if (!canAutoBootstrap || localBootstrapStatus !== "idle") return;
    void useAuthStore.getState().bootstrapLocalSession();
  }, [canAutoBootstrap, localBootstrapStatus]);

  if (!token) {
    if (
      canAutoBootstrap &&
      (localBootstrapStatus === "idle" || localBootstrapStatus === "bootstrapping")
    ) {
      return (
        <div
          role="status"
          aria-live="polite"
          className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground"
        >
          正在连接本地工作区…
        </div>
      );
    }
    const proactive = logoutReason === "proactive";
    return <Navigate to="/login" replace state={proactive ? undefined : { from: location }} />;
  }
  return <>{children}</>;
}
