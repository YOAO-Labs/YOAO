import { useParams } from "react-router-dom";
import { Page } from "@/components/layout/Page";
import { useProject } from "@/hooks/useProjects";
import { TrainingError } from "../Training/TrainingFeedback";
import { ProjectLearningPolicyPanel } from "./ProjectLearningPolicyPanel";

export function ProjectLearningAutomationPage() {
  const { id = "" } = useParams();
  const project = useProject(id);
  const unsupported = project.data && (project.data.data_type ?? "image") !== "image";
  const detectionEnabled = !!project.data?.tool_bindings?.bbox?.enabled;
  const segmentationEnabled = !!project.data?.tool_bindings?.region?.enabled;

  return (
    <Page>
      {project.error && (
        <div className="mb-4">
          <TrainingError message={project.error.message} onRetry={() => void project.refetch()} />
        </div>
      )}
      {unsupported || (project.data && !detectionEnabled && !segmentationEnabled) ? (
        <p className="rounded-lg bg-muted p-5 text-sm text-muted-foreground">
          当前自动训练支持图片目标检测与实例分割项目。
        </p>
      ) : (
        !unsupported &&
        (detectionEnabled || segmentationEnabled) && (
          <ProjectLearningPolicyPanel
            projectId={id}
            taskAvailability={{ detect: detectionEnabled, segment: segmentationEnabled }}
          />
        )
      )}
    </Page>
  );
}
