import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { useAuthStore } from "@/stores/authStore";

export function RequireAuth({ children }: { children: ReactNode }) {
  const token = useAuthStore((s) => s.token);
  const logoutReason = useAuthStore((s) =>
    s.session.status === "anonymous" ? s.session.logoutReason : "none",
  );
  const location = useLocation();

  if (!token) {
    const proactive = logoutReason === "proactive";
    return <Navigate to="/login" replace state={proactive ? undefined : { from: location }} />;
  }
  return <>{children}</>;
}
