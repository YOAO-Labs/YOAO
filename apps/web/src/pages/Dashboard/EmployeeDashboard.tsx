import { ListPagination } from "@/components/ui/ListPagination";
import { useListPagination } from "@/hooks/useListPagination";
import { listStyles } from "@/components/ui/listStyles";
import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Tabs } from "@ui-sdk/react/tabs";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Page, PageHeader } from "@/components/layout/Page";
import { PageTabsList, PageTab } from "@/components/layout/PageTabs";
import { NAV } from "@/components/shell/navigation";
import { useProjects } from "@/hooks/useProjects";
import { buildProjectEntryUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import type { ProjectResponse } from "@/api/projects";
import { AnnotatorDashboard } from "./AnnotatorDashboard";
import { ReviewerDashboard } from "./ReviewerDashboard";

type WorkTab = "annotate" | "review" | "browse";

export function EmployeeDashboard() {
  const [chosenTab, setTab] = useState<WorkTab | null>(null);
  const location = useLocation();
  const projectsQuery = useProjects();

  const projects = projectsQuery.data ?? [];
  const viewerProjects = projects.filter((project) => project.my_project_role === "viewer");
  const hasStaffWork = projects.some(
    (project) => project.my_project_role === "annotator" || project.my_project_role === "reviewer",
  );
  const tab: WorkTab =
    chosenTab ?? (hasStaffWork || viewerProjects.length === 0 ? "annotate" : "browse");

  if (projectsQuery.isSuccess && projects.length === 0) {
    return (
      <Page>
        <PageHeader title={NAV.projects.label} description="查看分配的标注与质检任务" />
        <div className="rounded-lg border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon name="folder" size={36} className="mx-auto mb-3 opacity-25" />
          <h2 className="text-heading font-semibold">等待分配项目</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            你还没有加入任何项目，请联系项目负责人将你添加为标注员或质检员。
          </p>
        </div>
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader
        title={NAV.projects.label}
        description="查看分配的标注与质检任务"
        actions={
          <>
            <Link
              to="/annotate"
              state={location.state}
              className={buttonVariants({ variant: "outline" })}
            >
              查看标注批次
            </Link>
            <Link to="/review" className={buttonVariants({ variant: "outline" })}>
              查看审核批次
            </Link>
          </>
        }
      />
      <Tabs
        value={tab}
        onValueChange={(next) => {
          if (next !== null) setTab(next as WorkTab);
        }}
        activation="manual"
      >
        <PageTabsList aria-label="工作模式">
          <PageTab value="annotate" icon="target" data-testid="employee-tab-annotate">
            标注工作
          </PageTab>
          <PageTab value="review" icon="check" data-testid="employee-tab-review">
            质检工作
          </PageTab>
          {viewerProjects.length > 0 && (
            <PageTab value="browse" icon="folder" data-testid="employee-tab-browse">
              浏览项目
            </PageTab>
          )}
        </PageTabsList>
      </Tabs>
      {tab === "annotate" ? (
        <AnnotatorDashboard />
      ) : tab === "review" ? (
        <ReviewerDashboard />
      ) : (
        <ViewerProjectsTab projects={viewerProjects} />
      )}
    </Page>
  );
}

function ViewerProjectsTab({ projects }: { projects: ProjectResponse[] }) {
  const pagination = useListPagination(projects);
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-sm text-muted-foreground">
        你在这些项目中拥有只读访问权限，可浏览项目数据。
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {pagination.items.map((project) => (
          <li
            key={project.id}
            className={`flex items-center justify-between gap-3 rounded-lg border border-border bg-card ${listStyles.row}`}
            data-testid="viewer-project-card"
          >
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">{project.name}</div>
              <div className="truncate text-xs text-muted-foreground">观察者 · 只读访问</div>
            </div>
            <Button
              size="sm"
              onClick={() =>
                navigate(
                  buildProjectEntryUrl(project.id, "viewer", {
                    returnTo: currentWorkbenchReturnTo(location),
                  }),
                )
              }
            >
              打开
            </Button>
          </li>
        ))}
      </ul>
      <ListPagination
        label="只读项目"
        page={pagination.page}
        pageSize={pagination.pageSize}
        total={pagination.total}
        onPageChange={pagination.setPage}
        onPageSizeChange={pagination.setPageSize}
      />
    </div>
  );
}
