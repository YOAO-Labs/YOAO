import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Avatar } from "@/components/ui/Avatar";
import { Badge } from "@/components/ui/Badge";
import { Can } from "@/components/guards/Can";
import { useProjectsInfinite, useProjectStats } from "@/hooks/useProjects";
import { usePermissions } from "@/hooks/usePermissions";
import { type ProjectResponse } from "@/api/projects";
import { CreateProjectWizard } from "@/components/projects/LazyCreateProjectWizard";
import { ImportDatasetWizard } from "@/components/datasets/ImportDatasetWizard";
import { useAuthStore } from "@/stores/authStore";
import { useAuditLogs } from "@/hooks/useAudit";
import { auditActionLabel } from "@/utils/auditLabels";
import { ProjectFilterControl } from "./ProjectFilterControl";
import { ProjectFilterSummary } from "./ProjectFilterSummary";
import type { DashboardFilters } from "./dashboardUrlState";
import {
  DASHBOARD_FILTER_KEYS,
  dashboardUrlCodec,
  EMPTY_DASHBOARD_URL_STATE,
  type DashboardStatus,
} from "./dashboardUrlState";
import { ProjectResults, ProjectSearch, projectListLayout } from "./ProjectTable";
import { ProjectDirectorySummary } from "./ProjectDirectorySummary";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";
import { useDashboardQuerySync } from "./useDashboardQuerySync";

const FILTERS = ["全部", "进行中", "待审核", "已完成"] as const;
const FILTER_STATUS_MAP: Record<string, DashboardStatus | undefined> = {
  全部: undefined,
  进行中: "in_progress",
  待审核: "pending_review",
  已完成: "completed",
};

export function DashboardPage() {
  const [filterOpen, setFilterOpen] = useState(false);
  const { isPersonal } = usePermissions();
  const visibleFilters = useMemo(
    () => (isPersonal ? FILTERS.filter((item) => item !== "待审核") : FILTERS),
    [isPersonal],
  );
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const urlState = useUrlFilterState({
    codec: dashboardUrlCodec,
    defaults: EMPTY_DASHBOARD_URL_STATE,
    ownedKeys: DASHBOARD_FILTER_KEYS,
  });
  const {
    currentUrl,
    query,
    setQuery: updateQuery,
    clearFilters,
    patchUrl,
    writeSearchParams,
  } = useDashboardQuerySync(urlState);
  const filter =
    currentUrl.status === "in_progress"
      ? "进行中"
      : currentUrl.status === "pending_review"
        ? "待审核"
        : currentUrl.status === "completed"
          ? "已完成"
          : "全部";
  const advanced = useMemo<DashboardFilters>(
    () => ({
      status: currentUrl.status,
      data_type: currentUrl.data_type,
      member_id: currentUrl.member_id,
      created_from: currentUrl.created_from,
      created_to: currentUrl.created_to,
    }),
    [
      currentUrl.created_from,
      currentUrl.created_to,
      currentUrl.data_type,
      currentUrl.member_id,
      currentUrl.status,
    ],
  );
  const wizardOpen = searchParams.get("new") === "1";
  const wizardSourceProjectId = searchParams.get("from") || undefined;
  const viewMode: "list" | "grid" = searchParams.get("layout") === "grid" ? "grid" : "list";
  const setViewMode = (mode: "list" | "grid") => {
    const next = dashboardUrlCodec.encode(searchParams, {
      ...currentUrl,
      query: query.trim(),
    });
    if (mode === "grid") next.set("layout", "grid");
    else next.delete("layout");
    writeSearchParams(next, { replace: true });
  };
  const [importOpen, setImportOpen] = useState(false);
  const currentUser = useAuthStore((s) => s.user);

  const canManageProject = (p: ProjectResponse): boolean => {
    if (!currentUser) return false;
    if (currentUser.role === "super_admin") return true;
    return currentUser.role === "project_admin" && p.owner_id === currentUser.id;
  };

  const onSettings = (p: ProjectResponse) => navigate(`/projects/${p.id}/settings/general`);

  const openWizard = () => {
    const next = new URLSearchParams(searchParams);
    next.set("new", "1");
    writeSearchParams(next);
  };
  const closeWizard = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("new");
    next.delete("from");
    writeSearchParams(next, { replace: true });
  };

  const projectQueryParams = useMemo(
    () => ({
      limit: 20,
      status: currentUrl.status,
      search: currentUrl.query || undefined,
      data_type: currentUrl.data_type.length > 0 ? currentUrl.data_type : undefined,
      member_id: currentUrl.member_id,
      created_from: currentUrl.created_from,
      created_to: currentUrl.created_to,
    }),
    [
      currentUrl.created_from,
      currentUrl.created_to,
      currentUrl.data_type,
      currentUrl.member_id,
      currentUrl.query,
      currentUrl.status,
    ],
  );
  const {
    data: projectPages,
    isLoading,
    isError,
    isFetchNextPageError,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    refetch,
  } = useProjectsInfinite(projectQueryParams);
  const projects = useMemo(() => {
    const seen = new Set<string>();
    const out: ProjectResponse[] = [];
    for (const page of projectPages?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [projectPages]);
  const totalProjects = projectPages?.pages[0]?.total ?? null;
  const hasLoadedPages = Boolean(projectPages?.pages.length);
  const resetKey = useMemo(() => JSON.stringify(projectQueryParams), [projectQueryParams]);

  const advancedActiveCount = useMemo(() => {
    let n = 0;
    if (advanced.data_type.length) n += 1;
    if (advanced.member_id) n += 1;
    if (advanced.created_from || advanced.created_to) n += 1;
    return n;
  }, [advanced]);

  const applyFilters = (next: DashboardFilters) => {
    patchUrl(
      {
        query: query.trim(),
        status: next.status,
        data_type: next.data_type,
        member_id: next.member_id,
        created_from: next.created_from,
        created_to: next.created_to,
      },
      { replace: false },
    );
  };
  const updateFilterTab = (next: string) => {
    patchUrl({ status: FILTER_STATUS_MAP[next], query: query.trim() }, { replace: false });
  };

  const { data: stats } = useProjectStats();
  const { data: audit } = useAuditLogs({ limit: 8, business_only: true });
  const recentActivity = audit?.items ?? [];
  const filtered = Boolean(currentUrl.query || advanced.status || advancedActiveCount);
  const createProject = (
    <Button variant="primary" size="sm" onClick={openWizard}>
      <Icon name="plus" size={14} />
      新建项目
    </Button>
  );
  const showEmptyCreate = !isError && !isLoading && !filtered && projects.length === 0;

  return (
    <Page width="full">
      <PageHeader
        title={NAV.projects.label}
        actions={
          <>
            <Can permission="dataset.create">
              <Button size="sm" onClick={() => setImportOpen(true)}>
                <Icon name="plus" size={14} />
                新建数据集
              </Button>
              <ImportDatasetWizard
                open={importOpen}
                onClose={() => setImportOpen(false)}
                onUploaded={() => navigate("/datasets")}
              />
            </Can>
            <Can permission="project.create">
              {!showEmptyCreate && createProject}
              <CreateProjectWizard
                open={wizardOpen}
                onClose={closeWizard}
                sourceProjectId={wizardSourceProjectId}
              />
            </Can>
          </>
        }
      />
      <ProjectDirectorySummary stats={stats} />
      <section aria-labelledby="my-projects-title">
        <div className={projectListLayout.toolbar}>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <h2 id="my-projects-title" className="text-sm font-semibold">
              我的项目
            </h2>
            <SegmentedControl
              aria-label="状态"
              value={filter}
              onValueChange={(next) => {
                if (next !== null) updateFilterTab(next);
              }}
              className="flex-wrap bg-card"
            >
              {visibleFilters.map((option) => (
                <SegmentedControlItem className="text-xs" key={option} value={option}>
                  {option}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>
          <div className={projectListLayout.toolbarActions}>
            <ProjectSearch value={query} onChange={updateQuery} />
            <ProjectFilterControl
              open={filterOpen}
              onOpenChange={setFilterOpen}
              initial={advanced}
              onApply={applyFilters}
              count={advancedActiveCount}
            />
            <Button
              size="sm"
              onClick={() => setViewMode(viewMode === "grid" ? "list" : "grid")}
              title={viewMode === "grid" ? "切换到列表视图" : "切换到网格视图"}
              className={
                viewMode === "grid"
                  ? "w-(--sc-ctrl-h-sm) bg-muted px-0 has-[>svg]:px-0"
                  : "w-(--sc-ctrl-h-sm) px-0 has-[>svg]:px-0"
              }
            >
              <Icon name={viewMode === "grid" ? "list" : "grid"} size={14} />
            </Button>
          </div>
        </div>
        <ProjectFilterSummary
          filters={advanced}
          onChange={applyFilters}
          onEdit={() => setFilterOpen(true)}
        />
        {isError && !isFetchNextPageError && hasLoadedPages && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-3 border-b border-border bg-status-caution-soft px-4 py-2 text-xs"
          >
            刷新失败，当前显示上次成功加载的项目
            <Button size="xs" onClick={() => void refetch()}>
              重新加载
            </Button>
          </div>
        )}
        {isError && !hasLoadedPages ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-center gap-3 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
          >
            项目列表暂时无法加载
            <Button size="xs" onClick={() => void refetch()}>
              重新加载
            </Button>
          </div>
        ) : (
          <ProjectResults
            view={viewMode}
            loading={isLoading}
            projects={projects}
            total={totalProjects}
            hasNextPage={Boolean(hasNextPage)}
            isFetchingNextPage={isFetchingNextPage}
            isFetchNextPageError={isFetchNextPageError}
            onFetchNextPage={() => void fetchNextPage()}
            resetKey={resetKey}
            filtered={filtered}
            onClearFilters={clearFilters}
            createAction={<Can permission="project.create">{createProject}</Can>}
            canManage={canManageProject}
            onSettings={onSettings}
          />
        )}
      </section>
      <div className="mt-6 grid grid-cols-1 gap-5 border-t border-border pt-4 md:grid-cols-2">
        <section aria-labelledby="dashboard-ai-title" className="min-w-0">
          <h2 id="dashboard-ai-title" className="flex items-center gap-2 text-sm font-semibold">
            <Icon name="sparkles" size={16} stroke={3} className="text-muted-foreground" />
            AI 预标注
          </h2>
          <p className="mt-2 text-sm text-body">在主导航的「AI 预标注」中运行批量预标。</p>
          <p className="mt-1 text-xs text-muted-foreground">在「完整历史」中查看任务进度和结果。</p>
        </section>

        <section aria-labelledby="dashboard-activity-title" className="min-w-0">
          <h2
            id="dashboard-activity-title"
            className="flex items-center gap-2 text-sm font-semibold"
          >
            <Icon name="activity" size={16} stroke={3} className="text-muted-foreground" />
            近期活动
          </h2>
          {recentActivity.length === 0 ? (
            <p className="pt-2 text-sm text-muted-foreground">暂无业务事件</p>
          ) : (
            <ul className="m-0 mt-2 list-none divide-y divide-border p-0">
              {recentActivity.map((it) => (
                <li
                  key={it.id}
                  className="flex flex-wrap items-start gap-x-2.5 gap-y-1 py-2.5 text-sm"
                >
                  <Avatar initial={(it.actor_email ?? "?").slice(0, 1).toUpperCase()} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 break-all font-medium">
                        {it.actor_email ?? "匿名"}
                      </span>
                      <Badge>{auditActionLabel(it.action)}</Badge>
                      {it.target_type && (
                        <span className="text-xs text-muted-foreground">
                          {it.target_type}
                          {it.target_id && (
                            <CopyValueButton
                              value={it.target_id}
                              kind="id"
                              label={`复制${it.target_type} ID`}
                            />
                          )}
                        </span>
                      )}
                    </div>
                  </div>
                  <span className="whitespace-nowrap text-xs text-muted-foreground">
                    {relativeTime(it.created_at)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Page>
  );
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.round(diff / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}
