import { Navigate, useLocation, useParams, useSearchParams } from "react-router-dom";
import { Page } from "@/components/layout/Page";
import { useProject } from "@/hooks/useProjects";
import {
  clearLearningDrawerParams,
  LearningDetailDrawer,
  learningDrawerUrl,
  parseLearningDrawer,
} from "../Training/LearningDetailDrawer";
import { TrainingError } from "../Training/TrainingFeedback";
import { trainingRecordPath } from "../Training/TrainingListControls";
import { ProjectModelsPanel } from "./ProjectModelsPanel";

export function ProjectLearningModelsPage() {
  const { id = "" } = useParams();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const project = useProject(id);
  const drawerTarget = parseLearningDrawer(params.get("drawer"));
  const closeDrawer = () => {
    setParams((prev) => clearLearningDrawerParams(prev), { replace: true });
  };

  const selectedModel = params.get("model");
  if (selectedModel) {
    return <Navigate replace to={trainingRecordPath(id, "models", selectedModel, params)} />;
  }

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
          当前模型回流支持图片目标检测与实例分割项目。
        </p>
      ) : (
        !unsupported &&
        (detectionEnabled || segmentationEnabled) && (
          <ProjectModelsPanel
            projectId={id}
            classes={[]}
            modelHref={(modelId, search) =>
              learningDrawerUrl(location.pathname, search, { kind: "model", id: modelId })
            }
            taskClasses={{
              ...(detectionEnabled
                ? {
                    detect: (project.data?.tool_bindings?.bbox?.classes ?? []).map(
                      (item) => item.name,
                    ),
                  }
                : {}),
              ...(segmentationEnabled
                ? {
                    segment: (project.data?.tool_bindings?.region?.classes ?? []).map(
                      (item) => item.name,
                    ),
                  }
                : {}),
            }}
          />
        )
      )}
      <LearningDetailDrawer projectId={id} target={drawerTarget} onClose={closeDrawer} />
    </Page>
  );
}
