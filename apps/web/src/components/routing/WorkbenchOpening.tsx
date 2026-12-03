import { useContext, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useParams } from "react-router-dom";
import { captureOriginalOwner } from "@/api/originals";
import { WorkbenchImageReadContext } from "@/hooks/workbenchImageRead";
import {
  projectOptions,
  taskListOptions,
  taskOptions,
  workbenchQueueParams,
} from "@/hooks/workbenchOpeningQueries";
import { stageModules } from "@/pages/Workbench/stages/stageModules";
import { parseWorkbenchDiscussionRequest } from "@/utils/workbenchNavigation";

export function WorkbenchOpening({ mode }: { mode?: "annotate" | "review" }) {
  const { id } = useParams();
  const { search } = useLocation();
  const entrySearch = useRef(search);
  const client = useQueryClient();
  const imageRead = useContext(WorkbenchImageReadContext);
  useEffect(() => {
    if (!id || entrySearch.current !== search) return;
    const project = client.fetchQuery(projectOptions(id));
    const params = new URLSearchParams(search);
    const task = params.get("task");
    const discussion = parseWorkbenchDiscussionRequest(params);
    const batch = params.get("batch");
    let active = true;
    const target = !task
      ? client
          .fetchInfiniteQuery(taskListOptions(id, workbenchQueueParams(mode, batch)))
          .then((queue) => (batch ? undefined : queue.pages[0]?.items[0]))
      : discussion.status === "invalid"
        ? Promise.resolve(undefined)
        : client.fetchQuery(taskOptions(task));
    const owner = captureOriginalOwner();
    void Promise.all([project, target])
      .then(([projectData, item]) => {
        if (
          active &&
          owner &&
          mode !== "review" &&
          projectData.type_key !== "lidar" &&
          discussion.status === "none" &&
          item &&
          (!task || item.id === task)
        ) {
          imageRead?.start(item, id, owner);
        }
      })
      .catch(() => {});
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
  }, [client, id, imageRead, mode, search]);
  return null;
}
