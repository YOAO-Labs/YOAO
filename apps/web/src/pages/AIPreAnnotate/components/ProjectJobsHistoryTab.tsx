import { useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";

import { adminPreannotateApi } from "@/api/adminPreannotate";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { VideoTrackerJobsPanel } from "@/pages/ModelMarket/VideoTrackerJobsPage";
import { useAuthStore } from "@/stores/authStore";
import { PreannotateAsyncJobsPanel } from "../AIPreAnnotateJobsPage";
import { HistoryTable } from "./HistoryTable";

type ProjectQueueSubView = "batch" | "video" | "batches";

interface ProjectJobsHistoryTabProps {
  projectId: string;
  dataType: string;
  onOpenFailuresTab: (batchId?: string) => void;
  onOpenRunTab?: () => void;
}

export function ProjectJobsHistoryTab({
  projectId,
  dataType,
  onOpenFailuresTab,
  onOpenRunTab,
}: ProjectJobsHistoryTabProps) {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const [subView, setSubView] = useState<ProjectQueueSubView>("batch");

  const isVideo = dataType === "video";
  const effectiveView: ProjectQueueSubView = !isVideo && subView === "video" ? "batch" : subView;

  const queueQ = useInfiniteQuery({
    queryKey: ["admin", "preannotate-queue", "project", userId, projectId],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      adminPreannotateApi.queue(50, {
        projectId,
        cursor: pageParam,
        includeTotal: true,
        signal,
      }),
    getNextPageParam: (lastPage) => (lastPage.has_more ? lastPage.next_cursor : undefined),
    enabled: effectiveView === "batches",
    staleTime: 15_000,
    retry: false,
  });

  const projectQueue = useMemo(() => {
    const seen = new Set<string>();
    const merged = [];
    for (const page of queueQ.data?.pages ?? []) {
      for (const item of page.items) {
        if (item.project_id !== projectId || seen.has(item.batch_id)) continue;
        seen.add(item.batch_id);
        merged.push(item);
      }
    }
    return merged;
  }, [queueQ.data?.pages, projectId]);
  const projectQueueTotal = queueQ.data?.pages[0]?.total ?? null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl
          aria-label="项目队列与历史视图切换"
          value={effectiveView}
          onValueChange={(next) => {
            if (next === "batch" || next === "video" || next === "batches") {
              setSubView(next);
            }
          }}
        >
          <SegmentedControlItem value="batch" className="h-(--sc-ctrl-h-sm)">
            批量预标与导入
          </SegmentedControlItem>
          {isVideo && (
            <SegmentedControlItem value="video" className="h-(--sc-ctrl-h-sm)">
              工作台视频追踪
            </SegmentedControlItem>
          )}
          <SegmentedControlItem value="batches" className="h-(--sc-ctrl-h-sm)">
            已预标就绪批次
          </SegmentedControlItem>
        </SegmentedControl>
      </div>

      {effectiveView === "batch" && (
        <PreannotateAsyncJobsPanel fixedProjectId={projectId} onSwitchToRunTab={onOpenRunTab} />
      )}

      {effectiveView === "video" && isVideo && (
        <VideoTrackerJobsPanel projectId={projectId} lockProject />
      )}

      {effectiveView === "batches" && (
        <HistoryTable
          items={projectQueue}
          total={projectQueueTotal}
          isLoading={queueQ.isLoading}
          hasNextPage={Boolean(queueQ.hasNextPage)}
          isFetchingNextPage={queueQ.isFetchingNextPage}
          isFetchNextPageError={queueQ.isFetchNextPageError}
          onFetchNextPage={() => {
            if (queueQ.hasNextPage && !queueQ.isFetchingNextPage) {
              void queueQ.fetchNextPage();
            }
          }}
          resetKey={projectId}
          onRetryBatch={(batchId) => onOpenFailuresTab(batchId)}
        />
      )}
    </div>
  );
}
