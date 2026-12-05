import { lazy, Suspense, useEffect, useRef } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { Page, PageHeader } from "@/components/layout/Page";
import { Badge } from "@/components/ui/Badge";
import { getSystemHealthNavigation, NAV, systemHealthPath } from "@/components/shell/navigation";
import { useAuthStore } from "@/stores/authStore";
import { ServicesView } from "./health/ServicesView";

const PerformanceView = lazy(() =>
  import("./health/PerformanceView").then((m) => ({ default: m.PerformanceView })),
);

export function SystemHealthPage() {
  const session = useAuthStore((s) => s.session);
  const { search } = useLocation();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const authenticated = session.status === "authenticated" && !session.loggingOut;
  const role =
    authenticated && session.user.role === "super_admin" ? "super_admin" : "project_admin";
  const { canSeeServices, activeTab, selected } = getSystemHealthNavigation(role, search);
  const prevTabRef = useRef(activeTab);

  useEffect(() => {
    if (prevTabRef.current === activeTab) return;
    prevTabRef.current = activeTab;
    headingRef.current?.focus();
  }, [activeTab]);

  if (!authenticated) return null;

  const tab = new URLSearchParams(search).get("tab");
  if (!canSeeServices && tab !== "performance") {
    return <Navigate to={systemHealthPath("performance", search)} replace />;
  }
  if (tab !== null && tab !== "services" && tab !== "performance") {
    return <Navigate to={systemHealthPath("services", search)} replace />;
  }
  const owner = JSON.stringify([session.sessionId, session.user.id, session.user.role]);

  return (
    <Page>
      <PageHeader
        title={NAV.adminHealth.label}
        meta={<Badge variant="outline">{selected.label}</Badge>}
        description={
          canSeeServices
            ? selected.description
            : "项目管理员 · 按宿主机查看推理服务的资源使用情况。"
        }
        headingRef={headingRef}
      />
      <div className="@container/health-stage">
        {activeTab === "performance" ? (
          <Suspense
            fallback={
              <p role="status" className="text-sm text-muted-foreground">
                正在加载性能监控…
              </p>
            }
          >
            <PerformanceView key={owner} />
          </Suspense>
        ) : (
          <ServicesView key={owner} owner={owner} />
        )}
      </div>
    </Page>
  );
}
