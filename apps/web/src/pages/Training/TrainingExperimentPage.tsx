import { useMemo } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { Page } from "@/components/layout/Page";
import { useAuthStore } from "@/stores/authStore";
import { randomId } from "@/utils/id";
import { ProjectTrainingPanel } from "../Projects/ProjectTrainingPanel";
import { useTrainingSessionRevision } from "./trainingViewOwner";

export function TrainingExperimentPage() {
  const { id = "", runId = "" } = useParams();
  const [params] = useSearchParams();
  const revision = useTrainingSessionRevision();
  const userId = useAuthStore((state) => state.user?.id);
  const { key: scope } = useMemo(
    () => ({ key: randomId(), id, runId, revision, userId }),
    [id, runId, revision, userId],
  );
  return (
    <Page>
      <ProjectTrainingPanel
        key={scope}
        projectId={id}
        scope={scope}
        mode="detail"
        initialRunId={runId}
        initialAttemptId={params.get("attempt") ?? ""}
      />
    </Page>
  );
}
