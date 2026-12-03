import { lazy, Suspense } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { Page, PageHeader } from "@/components/layout/Page";
import { PageNavTabs } from "@/components/layout/PageTabs";
import { NAV, systemHealthPath } from "@/components/shell/navigation";
import { useAuthStore } from "@/stores/authStore";
import { ServicesView } from "./health/ServicesView";

const PerformanceView = lazy(() =>
  import("./health/PerformanceView").then((m) => ({ default: m.PerformanceView })),
);

export function SystemHealthPage() {
  const session = useAuthStore((s) => s.session);
  const { search } = useLocation();
  if (session.status !== "authenticated" || session.loggingOut) return null;

  const canSeeServices = session.user.role === "super_admin";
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
        description={
          canSeeServices
            ? "查看基础服务是否可用，按宿主机排查推理负载。"
            : "按宿主机查看推理服务的资源使用情况。"
        }
      />
      {canSeeServices ? (
        <PageNavTabs
          label="系统健康视图"
          items={[
            {
              to: systemHealthPath("services", search),
              label: "服务健康",
              active: tab !== "performance",
            },
            {
              to: systemHealthPath("performance", search),
              label: "性能监控",
              active: tab === "performance",
            },
          ]}
        />
      ) : (
        <p className="mb-5 border-b border-border pb-3 text-sm text-muted-foreground">
          项目管理员 · 仅可查看性能监控
        </p>
      )}
      <div className="@container/health-stage">
        {tab === "performance" ? (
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
