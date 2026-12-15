import { Navigate, useNavigate, useParams } from "react-router-dom";
import { Page } from "@/components/layout/Page";
import { Badge } from "@/components/ui/Badge";
import { useProjectAccess } from "@/hooks/useProjectAccess";
import { useProject } from "@/hooks/useProjects";
import { useAuthStore } from "@/stores/authStore";
import { DataManagerFrame } from "./data-manager/DataManagerFrame";
import { DataManagerProjectOverview } from "./data-manager/DataManagerOverview";
import { ProjectPerformanceSummary } from "./data-manager/ProjectMembersPerformance";
import { updateDataManagerUrl } from "./data-manager/dataManagerUrlState";

export function ProjectDataManagerOverviewPage() {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data: project, isLoading, error } = useProject(id);
  const projectAccess = useProjectAccess(id);
  const user = useAuthStore((state) => state.user);
  const canViewMembers = projectAccess.hasCapability("performance.read");

  if (isLoading) {
    return (
      <Page layout="fill">
        <p role="status" className="text-center text-muted-foreground">
          正在加载项目数据…
        </p>
      </Page>
    );
  }
  if (error || !project) return <Navigate to="/unauthorized" replace />;

  return (
    <Page layout="fill">
      <DataManagerFrame
        title="项目概览"
        projectName={project.name}
        projectDisplayId={project.display_id}
        hints={[
          {
            kind: "help",
            label: "查看项目概览说明",
            content: "当前项目可见任务快照；点击指标卡片可直接进入对应数据集合。",
          },
        ]}
        headerAction={<Badge variant="outline">当前快照</Badge>}
      >
        <DataManagerProjectOverview
          projectId={id}
          summaryFilter={{}}
          onDrill={(rule) => {
            const next = updateDataManagerUrl("", {
              lens: "tasks",
              view: "builtin:all",
              query: "",
              filter: rule,
              sort: null,
              columns: null,
              selected: null,
              selectedTasks: null,
              layout: "list",
            });
            navigate(`/projects/${id}/data-manager/data?${next.toString()}`);
          }}
        >
          {canViewMembers && (
            <ProjectPerformanceSummary
              key={`${id}:${user?.id}`}
              projectId={id}
              onOpenMembers={() => navigate(`/projects/${id}/data-manager/members`)}
            />
          )}
        </DataManagerProjectOverview>
      </DataManagerFrame>
    </Page>
  );
}
