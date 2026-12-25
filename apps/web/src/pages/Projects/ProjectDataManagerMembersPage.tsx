import { Navigate, useParams } from "react-router-dom";
import { Page } from "@/components/layout/Page";
import { useProjectAccess } from "@/hooks/useProjectAccess";
import { useProject } from "@/hooks/useProjects";
import { useAuthStore } from "@/stores/authStore";
import { DataManagerFrame } from "./data-manager/DataManagerFrame";
import { ProjectMembersPerformance } from "./data-manager/ProjectMembersPerformance";

export function ProjectDataManagerMembersPage() {
  const { id = "" } = useParams<{ id: string }>();
  const user = useAuthStore((state) => state.user);
  const isPersonal = user?.edition === "personal";
  const { data: project, isLoading, error } = useProject(id);
  const projectAccess = useProjectAccess(id);
  const canViewMembers = !isPersonal && projectAccess.hasCapability("performance.read");

  if (isPersonal) return <Navigate replace to={`/projects/${id}/data-manager/data`} />;

  if (isLoading || projectAccess.isPending) {
    return (
      <Page layout="fill">
        <p role="status" className="text-center text-muted-foreground">
          正在加载项目数据…
        </p>
      </Page>
    );
  }
  if (error || !project) return <Navigate to="/unauthorized" replace />;
  if (!canViewMembers) return <Navigate replace to={`/projects/${id}/data-manager/data`} />;

  return (
    <Page layout="fill">
      <DataManagerFrame
        title="成员绩效"
        projectName={project.name}
        projectDisplayId={project.display_id}
        hints={[
          {
            kind: "help",
            label: "查看成员绩效口径",
            content:
              "对比当前项目的成员贡献与瓶颈；各项指标独立标明单位与统计范围，点击成员姓名可查看个人趋势与活动依据。",
          },
        ]}
      >
        <ProjectMembersPerformance key={`${id}:${user?.id}`} projectId={id} />
      </DataManagerFrame>
    </Page>
  );
}
