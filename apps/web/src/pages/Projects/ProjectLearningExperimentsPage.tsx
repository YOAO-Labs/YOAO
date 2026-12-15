import { useMemo, useRef, type RefObject } from "react";
import { Navigate, Outlet, useLocation, useParams, useSearchParams } from "react-router-dom";
import { Page } from "@/components/layout/Page";
import { useProject } from "@/hooks/useProjects";
import { useAuthStore } from "@/stores/authStore";
import { randomId } from "@/utils/id";
import { TrainingError } from "../Training/TrainingFeedback";
import { trainingRecordPath } from "../Training/TrainingListControls";
import { useTrainingSessionRevision } from "../Training/trainingViewOwner";
import { ProjectTrainingPanel } from "./ProjectTrainingPanel";
import type { ProjectLearningOutletContext } from "./ProjectLearningRoute";

export function ProjectLearningExperimentsPage() {
  const { id = "" } = useParams();
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const [params] = useSearchParams();
  const location = useLocation();
  const userId = useAuthStore((state) => state.user?.id);
  const token = useAuthStore((state) => state.token);
  const revision = useTrainingSessionRevision();
  const owner = useMemo(
    () => ({ id, userId, token, revision, key: randomId() }),
    [id, userId, token, revision],
  );

  if (!location.pathname.endsWith("/new")) {
    const selectedRun = params.get("run") ?? params.get("return_run");
    if (selectedRun) {
      return <Navigate replace to={trainingRecordPath(id, "experiments", selectedRun, params)} />;
    }
  }

  return (
    <>
      <ProjectLearningExperimentsContent
        key={owner.key}
        projectId={id}
        scope={owner.key}
        createButtonRef={createButtonRef}
      />
      <Outlet context={{ createButtonRef } satisfies ProjectLearningOutletContext} />
    </>
  );
}

function ProjectLearningExperimentsContent({
  projectId,
  scope,
  createButtonRef,
}: {
  projectId: string;
  scope: string;
  createButtonRef: RefObject<HTMLButtonElement | null>;
}) {
  const [params, setParams] = useSearchParams();
  const project = useProject(projectId);
  const unsupported = project.data && (project.data.data_type ?? "image") !== "image";

  return (
    <Page>
      {project.error && (
        <div className="mb-4">
          <TrainingError message={project.error.message} onRetry={() => void project.refetch()} />
        </div>
      )}
      {unsupported ? (
        <p className="rounded-lg bg-muted p-5 text-sm text-muted-foreground">
          当前支持图片目标检测和单多边形实例分割训练，请切换到图片项目。
        </p>
      ) : (
        <ProjectTrainingPanel
          projectId={projectId}
          scope={scope}
          createButtonRef={createButtonRef}
          initialRunId={params.get("run") ?? params.get("return_run") ?? ""}
          initialAttemptId={params.get("attempt") ?? ""}
          onAttemptSelect={(attemptId, runId) =>
            setParams((previous) => {
              const next = new URLSearchParams(previous);
              next.set("attempt", attemptId);
              next.set("run", runId);
              return next;
            })
          }
        />
      )}
    </Page>
  );
}
