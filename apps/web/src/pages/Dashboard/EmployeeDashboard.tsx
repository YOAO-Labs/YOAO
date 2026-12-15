import { listStyles } from "@/components/ui/listStyles";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { useProjects } from "@/hooks/useProjects";
import { buildProjectEntryUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import type { ProjectResponse } from "@/api/projects";
import { AnnotatorDashboard } from "./AnnotatorDashboard";
import { ReviewerDashboard } from "./ReviewerDashboard";

type WorkTab = "annotate" | "review" | "browse";

const WORK_MODE_LABELS: Record<WorkTab, string> = {
  annotate: "标注工作",
  review: "质检工作",
  browse: "浏览项目",
};

export function EmployeeDashboard() {
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const projectsQuery = useProjects();

  const projects = projectsQuery.data ?? [];
  const viewerProjects = projects.filter((project) => project.my_project_role === "viewer");
  const hasStaffWork = projects.some(
    (project) => project.my_project_role === "annotator" || project.my_project_role === "reviewer",
  );
  const rawMode = searchParams.get("mode");
  const requestedTab: WorkTab | null =
    rawMode === "annotate" ||
    rawMode === "review" ||
    (rawMode === "browse" && viewerProjects.length > 0)
      ? rawMode
      : null;
  const tab: WorkTab =
    requestedTab ?? (hasStaffWork || viewerProjects.length === 0 ? "annotate" : "browse");

  if (projectsQuery.isSuccess && projects.length === 0) {
    return (
      <Page>
        <PageHeader title={NAV.projects.label} />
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
        meta={<Badge variant="outline">{WORK_MODE_LABELS[tab]}</Badge>}
        hints={
          tab === "browse"
            ? [
                {
                  kind: "caution",
                  label: "查看只读权限说明",
                  content: "你在这些项目中拥有只读权限，可浏览项目数据但无法修改。",
                },
              ]
            : undefined
        }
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
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <div className="flex flex-col gap-3">
      <VirtualListViewport
        items={projects}
        getItemKey={(project) => project.id}
        estimateSize={64}
        ariaLabel="只读项目"
        className="max-h-[min(60dvh,32rem)]"
        listClassName="m-0 flex list-none flex-col gap-2 p-0"
      >
        {(project) => (
          <div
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
          </div>
        )}
      </VirtualListViewport>
    </div>
  );
}
