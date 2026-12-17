import { useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { trainingDatasetsApi } from "@/api/trainingDatasets";
import { asyncJobsApi } from "@/api/asyncJobs";
import { Page } from "@/components/layout/Page";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { useAuthStore } from "@/stores/authStore";
import { randomId } from "@/utils/id";
import { TrainingDatasetInsights } from "../Projects/TrainingDatasetInsights";
import { ProjectTrainingDataActions } from "../Projects/ProjectTrainingDataVersions";
import { TrainingError, TrainingLoading } from "./TrainingFeedback";
import { useTrainingSessionRevision, useTrainingViewOwner } from "./trainingViewOwner";
import { trainingListPath } from "./TrainingListControls";
import { LineageOriginLink } from "./LineageOriginLink";

export function TrainingDatasetDetailBody({
  projectId,
  datasetId,
  onDeleted,
  embedded = false,
}: {
  projectId: string;
  datasetId: string;
  onDeleted?: () => void;
  embedded?: boolean;
}) {
  const revision = useTrainingSessionRevision();
  const userId = useAuthStore((state) => state.user?.id);
  const { key: scope } = useMemo(
    () => ({ key: randomId(), projectId, datasetId, revision, userId }),
    [projectId, datasetId, revision, userId],
  );
  return (
    <TrainingDatasetContent
      key={scope}
      projectId={projectId}
      datasetId={datasetId}
      scope={scope}
      onDeleted={onDeleted}
      embedded={embedded}
    />
  );
}

export function TrainingDatasetPage() {
  const { id = "", datasetId = "" } = useParams();
  return <TrainingDatasetDetailBody projectId={id} datasetId={datasetId} />;
}

function TrainingDatasetContent({
  projectId,
  datasetId,
  scope,
  onDeleted,
  embedded = false,
}: {
  projectId: string;
  datasetId: string;
  scope: string;
  onDeleted?: () => void;
  embedded?: boolean;
}) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const session = useTrainingViewOwner(projectId, scope);
  const [error, setError] = useState("");
  const detail = useQuery({
    queryKey: ["training-dataset", projectId, scope, datasetId],
    queryFn: async ({ signal }) => {
      session.assert(signal);
      const version = await trainingDatasetsApi.getSummary(projectId, datasetId, { signal });
      session.assert(signal);
      if (version.id !== datasetId || version.project_id !== projectId)
        throw new Error("数据版本归属已变化，请重新选择");
      return version;
    },
    refetchInterval: (query) =>
      query.state.data && ["pending", "running"].includes(query.state.data.status) ? 2000 : false,
    retry: false,
  });
  const action = useMutation({
    mutationFn: async (kind: "retry" | "download" | "delete" | "cancel") => {
      session.assert();
      const version = detail.data;
      if (!version) return;
      setError("");
      if (kind === "download") {
        const result = await trainingDatasetsApi.download(projectId, datasetId);
        if (!session.owns()) return;
        const link = document.createElement("a");
        link.href = result.url;
        link.download = `${version.name}.zip`;
        link.rel = "noopener";
        link.click();
      } else if (kind === "retry") await trainingDatasetsApi.retry(projectId, datasetId);
      else if (kind === "cancel" && version.async_job_id)
        await asyncJobsApi.cancel(version.async_job_id);
      else if (
        kind === "delete" &&
        (await confirmDialog({
          title: `删除训练数据版本“${version.name}”`,
          description: "将删除冻结图片和训练包。被后续版本引用的数据不能删除。",
          tone: "danger",
          confirmLabel: "删除数据版本",
        }))
      ) {
        session.assert();
        await trainingDatasetsApi.remove(projectId, datasetId);
        if (!session.owns()) return;
        const returnParams = new URLSearchParams(params);
        if (version.task === "segment" || (version.task && params.has("data_task")))
          returnParams.set("data_task", version.task);
        if (onDeleted) onDeleted();
        else navigate(trainingListPath(projectId, "data", returnParams));
      }
    },
    onSuccess: () => {
      if (!session.owns()) return;
      void client.invalidateQueries({ queryKey: ["training-dataset", projectId] });
      void client.invalidateQueries({ queryKey: ["training-datasets", projectId] });
      void client.invalidateQueries({ queryKey: ["task-datasets", projectId] });
    },
    onError: (reason: Error) => {
      if (session.owns()) setError(reason.message);
    },
  });
  const body = (
    <>
      {embedded ? (
        detail.data && (
          <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
            <ProjectTrainingDataActions
              version={detail.data}
              pending={action.isPending}
              onAction={(kind) => action.mutate(kind)}
            />
          </div>
        )
      ) : (
        <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-heading font-semibold">训练数据详情</h1>
          <div className="flex flex-wrap items-center gap-3">
            <LineageOriginLink projectId={projectId} returnTo={params.get("returnTo")} />
            {detail.data && (
              <ProjectTrainingDataActions
                version={detail.data}
                pending={action.isPending}
                onAction={(kind) => action.mutate(kind)}
              />
            )}
          </div>
        </header>
      )}
      {detail.isLoading && <TrainingLoading label="正在加载所选数据版本…" />}
      {(error || detail.error) && (
        <TrainingError
          message={error || detail.error!.message}
          onRetry={() => {
            setError("");
            void detail.refetch();
          }}
        />
      )}
      {detail.data && <TrainingDatasetInsights projectId={projectId} version={detail.data} />}
    </>
  );

  return embedded ? body : <Page>{body}</Page>;
}
