import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { ImportDatasetWizard } from "@/components/datasets/ImportDatasetWizard";
import { CreateProjectWizard } from "@/components/projects/LazyCreateProjectWizard";
import { useAdminStats } from "@/hooks/useDashboard";
import { useFailedPredictions } from "@/hooks/useFailedPredictions";
import { OverviewAttentionBar } from "./overview/OverviewAttentionBar";
import { OverviewAuditSection } from "./overview/OverviewAuditSection";
import { OverviewModelCostSection } from "./overview/OverviewModelCostSection";
import { OverviewProjectsSection } from "./overview/OverviewProjectsSection";
import { OverviewTeamSection } from "./overview/OverviewTeamSection";

export function AdminDashboard() {
  const { data: stats, isLoading, isError, refetch } = useAdminStats();
  const failedQuery = useFailedPredictions(1, 1, false);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const wizardOpen = searchParams.get("new") === "1";
  const wizardSourceProjectId = searchParams.get("from") || undefined;
  const [importOpen, setImportOpen] = useState(false);

  const failedTotal = failedQuery.data?.total ?? 0;

  const openWizard = () => {
    const next = new URLSearchParams(searchParams);
    next.set("new", "1");
    setSearchParams(next);
  };
  const closeWizard = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("new");
    next.delete("from");
    setSearchParams(next, { replace: true });
  };

  const refreshNotice =
    isError && stats ? (
      <div
        role="alert"
        className="mt-2 flex flex-wrap items-center gap-2 text-xs text-status-caution"
      >
        <span>刷新失败，当前显示上次成功加载的统计。</span>
        <Button size="xs" variant="ghost" onClick={() => void refetch()}>
          重新加载
        </Button>
      </div>
    ) : undefined;

  return (
    <Page>
      <PageHeader
        title={NAV.overview.label}
        description="集中掌握项目推进、模型服务开销与近期平台变更"
        notice={refreshNotice}
        actions={
          <>
            <Button onClick={() => setImportOpen(true)}>
              <Icon name="upload" size={13} />
              导入数据集
            </Button>
            <ImportDatasetWizard
              open={importOpen}
              onClose={() => setImportOpen(false)}
              onUploaded={() => navigate("/datasets")}
            />
            <Button variant="primary" onClick={openWizard}>
              <Icon name="plus" size={13} />
              新建项目
            </Button>
            <CreateProjectWizard
              open={wizardOpen}
              onClose={closeWizard}
              sourceProjectId={wizardSourceProjectId}
            />
          </>
        }
      />

      {isError && !stats ? (
        <div role="alert" className="border-y border-border py-6">
          <h2 className="text-md font-semibold">平台概览暂时无法加载</h2>
          <p className="mb-4 mt-1 text-sm text-muted-foreground">请稍后重试。</p>
          <Button onClick={() => void refetch()}>重新加载</Button>
        </div>
      ) : isLoading || !stats ? (
        <div className="py-16 text-center text-sm text-muted-foreground">加载中...</div>
      ) : (
        <>
          <StatStrip>
            <StatCard
              icon="users"
              label="用户总数"
              value={stats.total_users}
              hint={`${stats.active_users} 在线`}
            />
            <StatCard
              icon="layers"
              label="项目总数"
              value={stats.total_projects}
              hint={`${stats.projects_in_progress} 进行中`}
            />
            <StatCard icon="target" label="任务总量" value={stats.total_tasks} hint="全平台任务" />
            <StatCard
              icon="check"
              label="标注总量"
              value={stats.total_annotations}
              hint="累计有效标注"
            />
          </StatStrip>

          <OverviewAttentionBar
            preAnnotatedBatches={stats.pre_annotated_batches ?? 0}
            failedPredictions={failedTotal}
            mlBackendsTotal={stats.ml_backends_total}
            mlBackendsConnected={stats.ml_backends_connected}
          />

          <div className="flex flex-col gap-8 pb-6">
            <OverviewProjectsSection
              totalProjects={stats.total_projects}
              inProgress={stats.projects_in_progress}
              pendingReview={stats.projects_pending_review}
              completed={stats.projects_completed}
              archived={stats.projects_archived}
            />

            <OverviewModelCostSection
              backendsTotal={stats.ml_backends_total}
              backendsConnected={stats.ml_backends_connected}
            />

            <div className="grid items-start gap-8 lg:grid-cols-2">
              <OverviewTeamSection
                totalUsers={stats.total_users}
                roleDistribution={stats.role_distribution}
                registrationSeries={stats.registration_by_day ?? []}
              />
              <OverviewAuditSection />
            </div>
          </div>
        </>
      )}
    </Page>
  );
}
