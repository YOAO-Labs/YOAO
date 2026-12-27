import { useContext, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useParams } from "react-router-dom";
import { captureOriginalOwner, isOriginalDownloadPath, readOriginalBytes } from "@/api/originals";
import { pointCloudManifestQueryKey } from "@/api/pointCloudOriginals";
import { tasksApi } from "@/api/tasks";
import { videoTrackerApi } from "@/api/videoTracker";
import { videoDerivativeOwnerKey } from "@/api/videoDerivatives";
import { prefetchOriginalVideoLease } from "@/hooks/useOriginalVideoPlayback";
import { WorkbenchImageReadContext } from "@/hooks/workbenchImageRead";
import {
  projectOptions,
  taskListOptions,
  taskOptions,
  workbenchQueueParams,
} from "@/hooks/workbenchOpeningQueries";
import {
  preloadStageKind,
  writeCachedProjectStageKind,
} from "@/pages/Workbench/stages/stageModules";
import { parseWorkbenchDiscussionRequest } from "@/utils/workbenchNavigation";

export function WorkbenchOpening({ mode }: { mode?: "annotate" | "review" }) {
  const { id } = useParams();
  const { search } = useLocation();
  const entrySearch = useRef(search);
  const client = useQueryClient();
  const imageRead = useContext(WorkbenchImageReadContext);
  useEffect(() => {
    if (!id || entrySearch.current !== search) return;
    const project = client.fetchQuery(projectOptions(id)).catch(() => undefined);
    const params = new URLSearchParams(search);
    const task = params.get("task");
    const discussion = parseWorkbenchDiscussionRequest(params);
    const batch = params.get("batch");
    let active = true;
    const target = !task
      ? client
          .fetchInfiniteQuery(taskListOptions(id, workbenchQueueParams(mode, batch)))
          .then((queue) => queue.pages[0]?.items[0])
          .catch(() => undefined)
      : discussion.status === "invalid"
        ? Promise.resolve(undefined)
        : client.fetchQuery(taskOptions(task)).catch(() => undefined);
    const owner = captureOriginalOwner();

    void project
      .then((projectData) => {
        if (!active || !projectData) return;
        const kind =
          projectData.type_key === "lidar"
            ? "3d"
            : projectData.type_key === "video-track"
              ? "video"
              : "image";
        writeCachedProjectStageKind(id, kind);
        preloadStageKind(kind);
      })
      .catch(() => undefined);

    void Promise.all([project, target])
      .then(([projectData, item]) => {
        if (!active || !projectData || !item || (task && item.id !== task)) return;
        const kind =
          projectData.type_key === "lidar"
            ? "3d"
            : projectData.type_key === "video-track"
              ? "video"
              : "image";

        if (kind === "image") {
          if (owner && mode !== "review" && discussion.status === "none") {
            imageRead?.start(item, id, owner);
          }
          return;
        }

        if (kind === "video") {
          if (item.file_type !== "video") return;
          const videoOwnerKey = videoDerivativeOwnerKey();
          if (videoOwnerKey) {
            void client
              .prefetchQuery({
                queryKey: ["task-video-manifest", videoOwnerKey, item.id],
                queryFn: ({ signal }) => tasksApi.getVideoManifest(item.id, { signal }),
                staleTime: 60_000,
              })
              .catch(() => undefined);
          }
          if (owner && item.original_identity_path) {
            prefetchOriginalVideoLease({ kind: "task", taskId: item.id }, owner);
          }
          void client
            .prefetchQuery({
              queryKey: ["video-segments", item.id],
              queryFn: ({ signal }) => videoTrackerApi.segments(item.id, { signal }),
              staleTime: 30_000,
            })
            .catch(() => undefined);
          return;
        }

        if (kind === "3d") {
          void client
            .fetchQuery({
              queryKey: pointCloudManifestQueryKey(item.id),
              queryFn: ({ signal }) => tasksApi.getPointCloudManifest(item.id, { signal }),
              staleTime: 60_000,
            })
            .then((manifest) => {
              if (!active || !manifest.point_cloud_url || manifest.point_cloud_lod_url) return;
              if (owner && isOriginalDownloadPath(manifest.point_cloud_url)) {
                void readOriginalBytes(manifest.point_cloud_url, {
                  owner,
                  priority: "active",
                }).catch(() => undefined);
              }
              void import("@/pages/Workbench/stages/three-d/pointCloudAssetCache")
                .then(({ loadDecodedPointCloudFrame }) =>
                  loadDecodedPointCloudFrame(
                    manifest.point_cloud_url!,
                    manifest.axis_convention ?? "iso_8855",
                    500_000,
                  ),
                )
                .catch(() => undefined);
            })
            .catch(() => undefined);
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [client, id, imageRead, mode, search]);
  return null;
}
