import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useParams } from "react-router-dom";
import { PageLoader } from "@/components/PageLoader";
import {
  projectOptions,
  taskListOptions,
  taskOptions,
  workbenchQueueParams,
} from "@/hooks/workbenchOpeningQueries";
import { stageModules } from "@/pages/Workbench/stages/stageModules";
import { parseWorkbenchDiscussionRequest } from "@/utils/workbenchNavigation";

export function WorkbenchLoader({ mode }: { mode?: "annotate" | "review" }) {
  const { id } = useParams();
  const { search } = useLocation();
  const client = useQueryClient();
  useEffect(() => {
    if (!id) return;
    const project = client.fetchQuery(projectOptions(id));
    const params = new URLSearchParams(search);
    const task = params.get("task");
    if (!task) {
      void client.prefetchInfiniteQuery(
        taskListOptions(id, workbenchQueueParams(mode, params.get("batch"))),
      );
    } else if (parseWorkbenchDiscussionRequest(params).status !== "invalid") {
      void client.prefetchQuery(taskOptions(task));
    }
    let active = true;
    void project
      .then(async ({ type_key }) => {
        if (!active) return;
        const kind = type_key === "lidar" ? "3d" : type_key === "video-track" ? "video" : "image";
        await stageModules[kind]();
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [client, id, mode, search]);
  return <PageLoader />;
}
