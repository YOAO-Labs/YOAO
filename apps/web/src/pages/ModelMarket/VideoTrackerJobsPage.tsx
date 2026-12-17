import { listStyles } from "@/components/ui/listStyles";
import { CopyableError } from "@/components/ui/CopyableError";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { SearchInput } from "@/components/ui/SearchInput";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { videoTrackerJobsApi } from "@/api/videoTrackerJobs";
import type {
  VideoTrackerJobCounts,
  VideoTrackerJobListItem,
  VideoTrackerJobStatus,
} from "@/api/videoTrackerJobs";
import { projectsApi } from "@/api/projects";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import {
  QUEUE_FILTER_PANEL_CLASS,
  QUEUE_SEARCH_WIDTH,
  QueueRefreshButton,
  QueueStateSurface,
  QueueToolbar,
  queueTableSurfaceClass,
} from "@/pages/AIPreAnnotate/components/PreannotateQueuePrimitives";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { useAuthStore } from "@/stores/authStore";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";

type StatusFilter = "" | VideoTrackerJobStatus;

const STATUS_ORDER: VideoTrackerJobStatus[] = [
  "queued",
  "running",
  "pending_review",
  "partially_reviewed",
  "accepted",
  "discarded",
  "completed",
  "failed",
  "cancelled",
];

const STATUS_LABEL: Record<VideoTrackerJobStatus, string> = {
  queued: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  pending_review: "待审阅",
  partially_reviewed: "部分审阅",
  accepted: "已采纳",
  discarded: "已丢弃",
};

const FEATURED_STATUSES: VideoTrackerJobStatus[] = [
  "running",
  "pending_review",
  "accepted",
  "discarded",
];

const EMPTY_COUNTS: VideoTrackerJobCounts = {
  queued: 0,
  running: 0,
  completed: 0,
  failed: 0,
  cancelled: 0,
  pending_review: 0,
  partially_reviewed: 0,
  accepted: 0,
  discarded: 0,
};

export function VideoTrackerJobsPanel({
  projectId,
  lockProject = false,
}: {
  projectId?: string;
  lockProject?: boolean;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const token = useAuthStore((state) => state.token);
  const authOwnerKey = `${userId ?? "anonymous"}:${token ?? "none"}`;
  const selectedProjectId = lockProject
    ? (projectId ?? "")
    : (searchParams.get("project_id") ?? projectId ?? "");
  const rawStatus = searchParams.get("video_status");
  const statusFilter = STATUS_ORDER.includes(rawStatus as VideoTrackerJobStatus)
    ? (rawStatus as VideoTrackerJobStatus)
    : ("" as StatusFilter);
  const rawModelKey = searchParams.get("video_model_key");
  const modelKey = (rawModelKey ?? "").trim();
  const [modelDraft, setModelDraft] = useState(modelKey);
  const lastUrlModelKey = useRef(modelKey);
  const syncingModelDraft = useRef(false);
  const debouncedModelKey = useDebouncedValue(modelDraft, 250);
  const filterKey = `${authOwnerKey}|${selectedProjectId}|${statusFilter}|${modelKey}`;

  useEffect(() => {
    if (lastUrlModelKey.current === modelKey) return;
    lastUrlModelKey.current = modelKey;
    if (debouncedModelKey.trim() !== modelKey) syncingModelDraft.current = true;
    if (modelDraft !== modelKey) {
      setModelDraft(modelKey);
    }
  }, [debouncedModelKey, modelDraft, modelKey]);

  useEffect(() => {
    if (syncingModelDraft.current) {
      if (debouncedModelKey.trim() === modelKey && debouncedModelKey.trim() === modelDraft.trim()) {
        syncingModelDraft.current = false;
      }
      return;
    }
    const nextModelKey = debouncedModelKey.trim();
    if (nextModelKey !== modelDraft.trim()) return;
    if (nextModelKey === modelKey) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (nextModelKey) next.set("video_model_key", nextModelKey);
        else next.delete("video_model_key");
        return next;
      },
      { replace: true },
    );
  }, [debouncedModelKey, modelDraft, modelKey, setSearchParams]);

  useEffect(() => {
    const next = new URLSearchParams(searchParams);
    let changed = false;
    const normalizedStatus = statusFilter || null;
    if (rawStatus !== null && rawStatus !== normalizedStatus) {
      if (normalizedStatus) next.set("video_status", normalizedStatus);
      else next.delete("video_status");
      changed = true;
    }
    if (rawModelKey !== null && rawModelKey !== modelKey) {
      if (modelKey) next.set("video_model_key", modelKey);
      else next.delete("video_model_key");
      changed = true;
    }
    if (changed) setSearchParams(next, { replace: true });
  }, [modelKey, rawModelKey, rawStatus, searchParams, setSearchParams, statusFilter]);

  const projectsQ = useQuery({
    queryKey: ["projects", "video-tracker-job-filter", authOwnerKey],
    queryFn: ({ signal }) => projectsApi.list({ data_type: ["video"] }, { signal }),
    enabled: !lockProject,
    staleTime: 1000 * 60,
  });

  const jobsQ = useInfiniteQuery({
    queryKey: ["video-tracker-jobs", authOwnerKey, selectedProjectId, statusFilter, modelKey],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      videoTrackerJobsApi.list(
        {
          project_id: selectedProjectId || undefined,
          status: statusFilter || undefined,
          model_key: modelKey || undefined,
          cursor: pageParam || undefined,
          limit: 50,
        },
        { signal },
      ),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    staleTime: 1000 * 30,
  });

  const [filterOpen, setFilterOpen] = useState(false);
  const items = useMemo(
    () => jobsQ.data?.pages.flatMap((page) => page.items) ?? [],
    [jobsQ.data?.pages],
  );
  const counts = jobsQ.data?.pages[0]?.counts ?? EMPTY_COUNTS;
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 52,
    hasNextPage: Boolean(jobsQ.hasNextPage),
    isFetchingNextPage: jobsQ.isFetchingNextPage,
    isFetchNextPageError: jobsQ.isFetchNextPageError,
    fetchNextPage: () => jobsQ.fetchNextPage(),
    resetKey: filterKey,
    scrollElementRef: scrollRef,
    enabled: !jobsQ.isLoading,
  });
  const projectFilterOptions = useMemo<FilterComboboxOption[]>(
    () =>
      (projectsQ.data ?? []).map((project) => ({
        value: project.id,
        label: `${project.name}${project.display_id ? ` (${project.display_id})` : ""}`,
        keywords: [project.name, project.display_id ?? "", project.id],
      })),
    [projectsQ.data],
  );
  const statusFilterOptions = useMemo<FilterComboboxOption[]>(
    () => STATUS_ORDER.map((status) => ({ value: status, label: STATUS_LABEL[status] })),
    [],
  );
  const activeFilterCount =
    Number(Boolean(!lockProject && selectedProjectId)) + Number(Boolean(statusFilter));
  const hasAnyFilter = Boolean(
    (!lockProject && selectedProjectId) || statusFilter || modelKey || modelDraft.trim(),
  );
  const clearVideoFilters = () => {
    setModelDraft("");
    updateVideoUrl(
      {
        project_id: lockProject ? undefined : "",
        video_status: "",
        video_model_key: "",
      },
      { replace: false, resetPagination: true },
    );
  };
  const updateVideoUrl = (
    patch: {
      project_id?: string;
      video_status?: StatusFilter;
      video_model_key?: string;
    },
    options: { replace?: boolean; resetPagination?: boolean } = {},
  ) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (patch.project_id !== undefined) {
          if (patch.project_id) next.set("project_id", patch.project_id);
          else next.delete("project_id");
        }
        if (patch.video_status !== undefined) {
          if (patch.video_status) next.set("video_status", patch.video_status);
          else next.delete("video_status");
        }
        if (patch.video_model_key !== undefined) {
          const value = patch.video_model_key.trim();
          if (value) next.set("video_model_key", value);
          else next.delete("video_model_key");
        }
        return next;
      },
      { replace: options.replace ?? true },
    );
  };

  return (
    <section
      aria-label="视频任务历史"
      className={lockProject ? "flex flex-col gap-3" : `${listStyles.pane} gap-3`}
    >
      <QueueToolbar
        title="视频追踪任务"
        countText={`共 ${total} 条`}
        meta={
          total > 0 ? (
            <div className="inline-flex flex-wrap items-center gap-1.5" aria-label="关键状态计数">
              {FEATURED_STATUSES.map((status) => (
                <Badge key={status} variant={statusVariant(status)}>
                  {STATUS_LABEL[status]} {counts[status]}
                </Badge>
              ))}
            </div>
          ) : undefined
        }
        controls={
          <>
            <SearchInput
              type="search"
              ariaLabel="筛选追踪模型"
              value={modelDraft}
              onChange={(value) => {
                syncingModelDraft.current = false;
                setModelDraft(value);
              }}
              placeholder="例如 sam2-video…"
              width={QUEUE_SEARCH_WIDTH}
            />
            <FilterPanel
              open={filterOpen}
              onOpenChange={setFilterOpen}
              trigger={<FilterTrigger count={activeFilterCount} />}
              title="筛选视频追踪任务"
              className={QUEUE_FILTER_PANEL_CLASS}
              footer={
                activeFilterCount > 0 ? (
                  <div className="flex justify-end">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        updateVideoUrl(
                          {
                            project_id: lockProject ? undefined : "",
                            video_status: "",
                          },
                          { replace: false, resetPagination: true },
                        )
                      }
                    >
                      清除筛选
                    </Button>
                  </div>
                ) : undefined
              }
            >
              <div className="space-y-3">
                {!lockProject && (
                  <FilterCombobox
                    label="筛选视频项目"
                    placeholder="全部视频项目"
                    options={projectFilterOptions}
                    value={selectedProjectId || null}
                    emptyValue=""
                    onValueChange={(next) =>
                      updateVideoUrl(
                        { project_id: next ?? "" },
                        { replace: false, resetPagination: true },
                      )
                    }
                    className="w-full"
                  />
                )}
                <FilterCombobox
                  label="筛选视频任务状态"
                  placeholder="全部状态"
                  options={statusFilterOptions}
                  value={statusFilter || null}
                  emptyValue=""
                  onValueChange={(next) =>
                    updateVideoUrl(
                      { video_status: (next ?? "") as StatusFilter },
                      { replace: false, resetPagination: true },
                    )
                  }
                  className="w-full"
                />
              </div>
            </FilterPanel>
            <QueueRefreshButton
              ariaLabel="刷新视频追踪任务"
              isFetching={jobsQ.isFetching}
              onClick={() => void jobsQ.refetch()}
            />
          </>
        }
      />

      {activeFilterCount > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {!lockProject && selectedProjectId && (
            <ActiveFilterChip
              label="视频项目"
              value={
                projectFilterOptions.find((opt) => opt.value === selectedProjectId)?.label ??
                selectedProjectId
              }
              onClick={() => setFilterOpen(true)}
              onRemove={() =>
                updateVideoUrl({ project_id: "" }, { replace: false, resetPagination: true })
              }
            />
          )}
          {statusFilter && (
            <ActiveFilterChip
              label="状态"
              value={STATUS_LABEL[statusFilter]}
              onClick={() => setFilterOpen(true)}
              onRemove={() =>
                updateVideoUrl({ video_status: "" }, { replace: false, resetPagination: true })
              }
            />
          )}
        </div>
      )}

      {jobsQ.isLoading ? (
        <QueueStateSurface state={{ kind: "loading", message: "正在加载视频追踪任务…" }} />
      ) : jobsQ.isError ? (
        <QueueStateSurface
          state={{
            kind: "error",
            title: "视频追踪任务加载失败",
            description: "请检查网络连接，或点击重新加载获取最新追踪状态。",
            onRetry: () => void jobsQ.refetch(),
            isRetrying: jobsQ.isFetching,
          }}
        />
      ) : items.length === 0 ? (
        hasAnyFilter ? (
          <QueueStateSurface
            state={{
              kind: "empty",
              title: "当前筛选条件下没有匹配的视频追踪任务",
              description: "可调整模型标识、视频项目或追踪审阅状态筛选条件后重试。",
              action: (
                <Button type="button" size="sm" variant="default" onClick={clearVideoFilters}>
                  清除筛选
                </Button>
              ),
            }}
          />
        ) : (
          <QueueStateSurface
            state={{
              kind: "empty",
              icon: "sparkles",
              title: "暂无视频追踪任务",
              description: "去视频工作台发起追踪，任务与候选审阅状态会出现在这里。",
            }}
          />
        )
      ) : (
        <div
          className={queueTableSurfaceClass({ fillHeight: !lockProject, itemCount: items.length })}
        >
          <VirtualTableViewport
            items={items}
            getItemKey={(job) => job.id}
            columnCount={lockProject ? 6 : 7}
            estimateSize={52}
            tableClassName={listStyles.table}
            scrollElementRef={scrollRef}
            sentinelRef={sentinelRef}
            onVisibleRangeChange={handleVisibleRange}
            header={
              <tr>
                {!lockProject && <th>项目</th>}
                <th>状态</th>
                <th>模型</th>
                <th>帧范围</th>
                <th>方向</th>
                <th className="text-end">开始</th>
                <th className="text-end">操作</th>
              </tr>
            }
            renderRow={(job) => (
              <JobRow
                key={job.id}
                job={job}
                showProjectColumn={!lockProject}
                onOpenWorkbench={() =>
                  navigate(
                    buildWorkbenchUrl(job.project_id, {
                      taskId: job.task_id,
                      trackId: job.annotation_id,
                      frameIndex: job.from_frame,
                      returnTo: currentWorkbenchReturnTo(location),
                    }),
                  )
                }
              />
            )}
            footer={
              <VirtualListFooter
                loadedCount={items.length}
                total={total > 0 ? total : undefined}
                hasNextPage={Boolean(jobsQ.hasNextPage)}
                isFetchingNextPage={jobsQ.isFetchingNextPage}
                isFetchNextPageError={jobsQ.isFetchNextPageError}
                onRetryNextPage={() => void jobsQ.fetchNextPage()}
                onLoadMore={triggerNextPage}
              />
            }
          />
        </div>
      )}
    </section>
  );
}

function JobRow({
  job,
  showProjectColumn,
  onOpenWorkbench,
}: {
  job: VideoTrackerJobListItem;
  showProjectColumn: boolean;
  onOpenWorkbench: () => void;
}) {
  return (
    <tr>
      {showProjectColumn && (
        <td className="whitespace-nowrap">
          <div>
            <span className="font-medium text-foreground">{job.project_name ?? "(已删除)"}</span>
            {job.project_display_id && (
              <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                ({job.project_display_id})
              </span>
            )}
          </div>
          {job.status === "failed" && job.error_message && (
            <div className="mt-1 break-words text-xs text-status-danger">
              <CopyableError message={job.error_message} />
            </div>
          )}
        </td>
      )}
      <td className="whitespace-nowrap">
        <StatusBadge status={job.status} />
        {!showProjectColumn && job.status === "failed" && job.error_message && (
          <div className="mt-1 max-w-72 break-words text-xs text-status-danger">
            <CopyableError message={job.error_message} truncate />
          </div>
        )}
      </td>
      <td className="text-xs">
        {job.model_key ? (
          <span className="font-medium text-foreground">{job.model_key}</span>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>
      <td className="whitespace-nowrap text-xs text-foreground tabular-nums">
        {job.from_frame != null && job.to_frame != null
          ? `F${job.from_frame} → F${job.to_frame}`
          : "—"}
      </td>
      <td className="whitespace-nowrap text-xs text-muted-foreground">
        {directionLabel(job.direction)}
      </td>
      <td className={`${listStyles.numericCell} text-xs text-muted-foreground`}>
        {formatRelative(job.started_at)}
      </td>
      <td className="whitespace-nowrap text-end">
        <div className="inline-flex items-center justify-end gap-1">
          <Button
            type="button"
            size="xs"
            variant={job.status === "pending_review" ? "default" : "ghost"}
            disabled={!job.task_id}
            onClick={onOpenWorkbench}
          >
            返回视频工作台
            <Icon name="arrowRight" size={12} className="rtl:-scale-x-100" />
          </Button>
        </div>
      </td>
    </tr>
  );
}

function statusVariant(status: VideoTrackerJobStatus) {
  if (status === "running") return "ai" as const;
  if (status === "pending_review" || status === "partially_reviewed") return "warning" as const;
  if (status === "accepted" || status === "completed") return "success" as const;
  if (status === "failed") return "danger" as const;
  return "default" as const;
}

function StatusBadge({ status }: { status: VideoTrackerJobStatus }) {
  return (
    <Badge variant={statusVariant(status)} dot={status === "running"}>
      {STATUS_LABEL[status]}
    </Badge>
  );
}

function directionLabel(direction: string | null) {
  if (direction === "forward") return "向后追踪";
  if (direction === "backward") return "向前追踪";
  if (direction === "bidirectional") return "双向追踪";
  return direction || "—";
}

function formatRelative(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const diffMs = Date.now() - date.getTime();
  const sec = Math.max(0, Math.round(diffMs / 1000));
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day} 天前`;
  return date.toLocaleDateString("zh-CN");
}
