import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { useProjectsInfinite, useProjectStats } from "@/hooks/useProjects";
import { usePermissions } from "@/hooks/usePermissions";
import type { ProjectResponse } from "@/api/projects";
import { CreateProjectWizard } from "@/components/projects/LazyCreateProjectWizard";
import { ImportDatasetWizard } from "@/components/datasets/ImportDatasetWizard";
import { ProjectDirectorySummary } from "./ProjectDirectorySummary";
import { ProjectResults, ProjectSearch, projectListLayout } from "./ProjectTable";
import { ProjectFilterControl } from "./ProjectFilterControl";
import { ProjectFilterSummary } from "./ProjectFilterSummary";
import type { DashboardFilters } from "./dashboardUrlState";
import {
  DASHBOARD_FILTER_KEYS,
  dashboardUrlCodec,
  EMPTY_DASHBOARD_URL_STATE,
  type DashboardStatus,
} from "./dashboardUrlState";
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

export function AdminProjectsDashboard() {
  const [filterOpen, setFilterOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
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

  const onSettings = (p: ProjectResponse) => navigate(`/projects/${p.id}/settings/general`);

  const filtered = Boolean(currentUrl.query || advanced.status || advancedActiveCount);
  const createProject = (
    <Button variant="primary" size="sm" onClick={openWizard} data-testid="new-project-btn">
      <Icon name="plus" size={14} />
      新建项目
    </Button>
  );
  const showEmptyCreate = !isError && !isLoading && !filtered && projects.length === 0;

  return (
    <Page width="full">
      <PageHeader
        title={NAV.projectsAdmin.label}
        actions={
          <>
            <Button size="sm" onClick={() => setImportOpen(true)}>
              <Icon name="plus" size={14} />
              新建数据集
            </Button>
            <ImportDatasetWizard
              open={importOpen}
              onClose={() => setImportOpen(false)}
              onUploaded={() => navigate("/datasets")}
            />
            {!showEmptyCreate && createProject}
            <CreateProjectWizard
              open={wizardOpen}
              onClose={closeWizard}
              sourceProjectId={wizardSourceProjectId}
            />
          </>
        }
      />
      <ProjectDirectorySummary stats={stats} />
      <section aria-label="项目列表">
        <div className={projectListLayout.toolbar}>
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
            createAction={createProject}
            canManage={() => true}
            onSettings={onSettings}
          />
        )}
      </section>
    </Page>
  );
}
