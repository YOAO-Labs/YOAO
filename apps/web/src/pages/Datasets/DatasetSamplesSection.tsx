import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Compass,
  FolderSearch,
  Grid2X2,
  List,
  MoreHorizontal,
  Snowflake,
  Sparkles,
  Upload,
  Wrench,
} from "lucide-react";
import {
  datasetsApi,
  type DatasetAvailabilityState,
  type DatasetItemFilters as ItemFilters,
  type DatasetItemResponse,
  type DatasetResponse,
  type DatasetWorkbench,
} from "@/api/datasets";
import { AxisConventionPicker } from "@/components/datasets/AxisConventionPicker";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Modal } from "@/components/ui/Modal";
import { VirtualGridViewport } from "@/components/ui/VirtualGridViewport";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { listStyles } from "@/components/ui/listStyles";
import {
  useBackfillDimensions,
  useBackfillMedia,
  useDatasetItems,
  useScanDatasetItems,
  useUpdateDataset,
} from "@/hooks/useDatasets";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { useVerifiedImage } from "@/hooks/useVerifiedImage";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import type { LidarAxisConvention } from "@/types";
import { parseReference } from "@/utils/referenceContent";
import { DatasetItemActiveFilterChips, DatasetItemFilters } from "./DatasetItemFilters";
import { DatasetItemAvailabilityBadge, itemPreviewPath } from "./DatasetItemInspectorModal";
import { DatasetSavedViews } from "./DatasetSavedViews";
import { mediaBackfillPending, mediaFailureHint, mediaInfo } from "./datasetMedia";
import {
  AVAILABILITY_BADGE_VARIANT,
  formatByteSize,
  formatDateZh,
  itemFileTypeLabel,
} from "./datasetPresentation";
import {
  datasetTrainingFilterJSON,
  datasetTrainingFilterSummary,
  datasetTrainingPath,
} from "./datasetTrainingSelection";
import { availabilityLabels, datasetFilterPatch } from "./datasetsUrlState";

const AXIS_SHORT_LABELS: Record<LidarAxisConvention, string> = {
  iso_8855: "ISO 8855",
  ros_rep103: "ROS REP-103",
  kitti_camera: "KITTI",
  opencv_camera: "OpenCV",
  apollo: "Apollo",
  y_forward: "Y-forward",
  sustechpoints_demo: "SUSTechPOINTS",
  raw: "Raw",
};

function ItemThumbnail({ datasetId, item }: { datasetId: string; item: DatasetItemResponse }) {
  const image = useVerifiedImage(itemPreviewPath(datasetId, item));
  const url = image.url ?? (!parseReference(item.file_path) ? item.thumbnail_url : null);
  return url ? (
    <img
      loading="lazy"
      src={url}
      alt={`${item.file_name} 缩略图`}
      className="h-28 w-full rounded-md bg-muted object-contain outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
    />
  ) : (
    <div className="flex h-28 w-full items-center justify-center rounded-md bg-muted text-xs text-muted-foreground">
      {image.error ? "预览暂不可用" : "无可用预览"}
    </div>
  );
}

export function DatasetSamplesSection({
  ds,
  workbench,
  workbenchError,
  filters,
  savedViewId,
  restoreSavedView,
  view,
  canManage,
  archived,
  onPatch,
  onInspectItem,
  onOpenImport,
  onSuccess,
  onFailure,
}: {
  ds: DatasetResponse;
  workbench: DatasetWorkbench | undefined;
  workbenchError: boolean;
  filters: ItemFilters;
  savedViewId?: string;
  restoreSavedView: boolean;
  view: "table" | "grid";
  canManage: boolean;
  archived: boolean;
  onPatch: (changes: Record<string, string | undefined>, replace?: boolean) => void;
  onInspectItem: (itemId: string, trigger: HTMLElement) => void;
  onOpenImport: () => void;
  onSuccess: (msg: string) => void;
  onFailure: (error: unknown) => void;
}) {
  const location = useLocation();
  const capture = useSessionGuard();
  const currentOwner = capture();
  const revision = useSessionRevision();
  const client = useQueryClient();
  const [freezeFilter, setFreezeFilter] = useState<{ query: string; signature: string } | null>(
    null,
  );
  useEffect(() => {
    if (freezeFilter && freezeFilter.signature !== location.key) setFreezeFilter(null);
  }, [freezeFilter, location.key]);
  const filterJson = datasetTrainingFilterJSON(filters);
  const freezeButtonRef = useRef<HTMLButtonElement>(null);

  const files = useDatasetItems(
    ds.id,
    {
      limit: 50,
      ...filters,
    },
    !restoreSavedView,
  );
  const fileItems = useMemo(
    () => (restoreSavedView ? [] : (files.data?.pages.flatMap((page) => page.items) ?? [])),
    [files.data?.pages, restoreSavedView],
  );
  const fileTotal = restoreSavedView ? 0 : (files.data?.pages[0]?.total ?? null);
  const filesScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: filesSentinelRef,
    handleVisibleRange: handleFilesVisibleRange,
    triggerNextPage: triggerFilesNextPage,
  } = useVirtualInfiniteList({
    itemCount: fileItems.length,
    estimateSize: view === "grid" ? 204 : 48,
    hasNextPage: Boolean(files.hasNextPage),
    isFetchingNextPage: files.isFetchingNextPage,
    isFetchNextPageError: files.isFetchNextPageError,
    fetchNextPage: () => files.fetchNextPage(),
    resetKey: `${ds.id}|${view}|${JSON.stringify(filters)}`,
    scrollElementRef: filesScrollRef,
    enabled: !restoreSavedView && !files.isLoading,
  });

  const scan = useScanDatasetItems(ds.id);
  const dimensions = useBackfillDimensions(ds.id);
  const media = useBackfillMedia(ds.id);
  const mediaJob = useQuery({
    queryKey: ["dataset-media-backfill", ds.id, media.data?.job_id, revision],
    enabled: !!media.data && mediaBackfillPending(media.data.status),
    initialData: media.data,
    queryFn: async ({ signal }) => {
      if (!media.data || !currentOwner()) throw new DOMException("请求已失效", "AbortError");
      return datasetsApi.mediaBackfillStatus(ds.id, media.data.job_id, { signal });
    },
    refetchInterval: ({ state }) =>
      state.status !== "error" && mediaBackfillPending(state.data?.status) ? 1500 : false,
    retry: false,
  });
  const jobStatus = mediaJob.data?.status;
  const mediaSettled = !!jobStatus && !mediaBackfillPending(jobStatus);
  const mediaBusy = media.isPending || (!!media.data && !mediaSettled);
  useEffect(() => {
    if (!mediaSettled) return;
    void client.invalidateQueries({ queryKey: ["dataset-items", ds.id] });
    void client.invalidateQueries({ queryKey: ["dataset-item", ds.id] });
  }, [client, ds.id, mediaSettled, media.data?.job_id]);

  const update = useUpdateDataset();
  const projects = workbenchError ? [] : (workbench?.projects ?? []);
  const sources = workbench?.sources ?? [];
  const availabilityCounts = workbench?.availability_counts ?? {};
  const issueCount =
    (availabilityCounts.missing ?? 0) +
    (availabilityCounts.changed ?? 0) +
    (availabilityCounts.unavailable ?? 0);
  const verifiedCount = availabilityCounts.verified ?? 0;

  const changeAxis = async (next: LidarAxisConvention) => {
    if (!canManage || next === (ds.axis_convention ?? "iso_8855") || update.isPending) return;
    if (
      (ds.project_count ?? 0) > 0 &&
      !(await confirmDialog({
        title: "切换坐标系约定",
        description: "该数据集已关联项目。若已有 3D 标注，切换坐标系后历史标注可能与点云不一致。",
        confirmLabel: "继续切换",
      }))
    )
      return;
    if (!currentOwner()) return;
    update.mutate(
      {
        id: ds.id,
        payload: { axis_convention: next },
        idempotencyKey: crypto.randomUUID(),
      },
      { onSuccess: () => onSuccess("坐标系约定已更新"), onError: onFailure },
    );
  };

  const hasFilters = Object.keys(filters).length > 0;
  const axisConvention = ds.axis_convention ?? "iso_8855";

  return (
    <section aria-label="数据样本" className={listStyles.pane}>
      {!archived && freezeFilter && freezeFilter.signature === location.key && (
        <Modal
          open
          returnFocusRef={freezeButtonRef}
          title="冻结当前筛选"
          onClose={() => setFreezeFilter(null)}
        >
          <div className="space-y-4 text-sm">
            <p>选择有管理权限的关联项目，使用该项目的标注准备训练数据版本。</p>
            <p className="break-all text-xs leading-relaxed text-muted-foreground">
              {datasetTrainingFilterSummary(JSON.parse(freezeFilter.query))}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              当前条件仍为动态查询。进入项目后核对任务资格与复制体量再创建固定版本；页面分页不限制范围。
            </p>
            <div className="space-y-1.5">
              {!workbenchError &&
                projects
                  .filter((project) => project.can_manage)
                  .map((project) => (
                    <Link
                      key={project.id}
                      to={datasetTrainingPath(project.id, ds.id, freezeFilter.query)}
                      className="flex items-center justify-between rounded-md border border-border px-3 py-2 text-sm text-foreground transition-colors hover:bg-muted"
                    >
                      <span>在「{project.name}」中准备版本</span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {project.display_id}
                      </span>
                    </Link>
                  ))}
            </div>
          </div>
        </Modal>
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <DatasetSavedViews
            datasetId={ds.id}
            filters={filters}
            selectedId={savedViewId}
            restore={restoreSavedView}
            onApply={(nextFilters, id) =>
              onPatch({
                ...datasetFilterPatch(nextFilters),
                saved_view: id,
                view_query: id ? "1" : undefined,
                page: undefined,
              })
            }
            onSelect={(id) => onPatch({ saved_view: id, view_query: id ? "1" : undefined })}
          />

          {Object.keys(availabilityCounts).length > 0 && (
            <Popover>
              <PopoverTrigger
                render={
                  <Button size="sm" variant="ghost" aria-label="查看样本原图状态汇总">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 rounded-full",
                        issueCount > 0 ? "bg-status-caution" : "bg-status-positive",
                      )}
                    />
                    <span className="tabular-nums">
                      {issueCount > 0
                        ? `状态异常 ${issueCount.toLocaleString()}`
                        : `已核验 ${verifiedCount.toLocaleString()}`}
                    </span>
                  </Button>
                }
              />
              <PopoverContent align="start" className="w-72 space-y-2.5 p-3">
                <PopoverTitle className="text-xs font-semibold text-foreground">
                  原图状态汇总
                </PopoverTitle>
                <dl className="divide-y divide-border text-xs">
                  {(Object.keys(availabilityLabels) as DatasetAvailabilityState[]).map((key) => {
                    const count = availabilityCounts[key] ?? 0;
                    return (
                      <div key={key} className="flex items-center justify-between gap-2 py-1.5">
                        <dt>
                          <Badge variant={AVAILABILITY_BADGE_VARIANT[key]} dot>
                            {availabilityLabels[key]}
                          </Badge>
                        </dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {count.toLocaleString()}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  状态基于最近观测，实际读取时重新核验。
                </p>
              </PopoverContent>
            </Popover>
          )}

          {ds.data_type === "point_cloud" && (
            <Popover>
              <PopoverTrigger
                render={
                  <Button size="sm" variant="default" aria-label="配置点云坐标系">
                    <Compass aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    <span>坐标系：{AXIS_SHORT_LABELS[axisConvention]}</span>
                  </Button>
                }
              />
              <PopoverContent
                align="start"
                className="w-[min(24rem,calc(100vw-2rem))] space-y-2 p-3"
              >
                <PopoverTitle className="text-xs font-semibold text-foreground">
                  点云坐标系约定
                </PopoverTitle>
                <AxisConventionPicker
                  value={ds.axis_convention}
                  datasetId={ds.id}
                  disabled={!canManage || update.isPending}
                  onChange={changeAxis}
                />
              </PopoverContent>
            </Popover>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
          <DatasetItemFilters
            key={JSON.stringify([
              filters.media_type,
              filters.extension,
              filters.dimension_state,
              filters.min_width,
              filters.max_width,
              filters.min_height,
              filters.max_height,
            ])}
            filters={filters}
            datasetId={ds.id}
            hasScenes={!!ds.has_scenes}
            sources={sources}
            onChange={(next) => onPatch({ ...datasetFilterPatch(next), page: undefined })}
          />

          {projects.some((project) => project.can_manage) && (
            <Button
              size="sm"
              ref={freezeButtonRef}
              disabled={
                archived ||
                restoreSavedView ||
                !files.data ||
                files.isFetching ||
                !!files.error ||
                filterJson === null ||
                workbenchError
              }
              onClick={() => {
                if (!archived && currentOwner() && filterJson !== null)
                  setFreezeFilter({ query: filterJson, signature: location.key });
              }}
            >
              <Snowflake aria-hidden="true" className="size-3.5" />
              冻结筛选
            </Button>
          )}

          {canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button size="sm" variant="default" aria-label="样本维护操作">
                    <Wrench aria-hidden="true" className="size-3.5" />
                    维护
                    <MoreHorizontal aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  disabled={scan.isPending}
                  onSelect={() =>
                    scan.mutate(undefined, {
                      onSuccess: (value) =>
                        onSuccess(
                          value.new_items
                            ? `扫描完成，新增 ${value.new_items} 个文件`
                            : "扫描完成，无新文件",
                        ),
                      onError: onFailure,
                    })
                  }
                >
                  <FolderSearch aria-hidden="true" className="me-1.5 size-3.5" />
                  {scan.isPending ? "扫描中…" : "扫描导入"}
                </DropdownMenuItem>
                {ds.data_type === "image" && (
                  <DropdownMenuItem
                    disabled={dimensions.isPending}
                    onSelect={() =>
                      dimensions.mutate(undefined, {
                        onSuccess: (receipt) =>
                          onSuccess(
                            receipt.job_id
                              ? `回填作业已提交 · ${receipt.job_id}`
                              : "回填作业已排队",
                          ),
                        onError: onFailure,
                      })
                    }
                  >
                    <Sparkles aria-hidden="true" className="me-1.5 size-3.5" />
                    {dimensions.isPending ? "回填中…" : "回填图片维度"}
                  </DropdownMenuItem>
                )}
                {ds.data_type === "video" && (
                  <DropdownMenuItem
                    disabled={mediaBusy}
                    onSelect={() =>
                      media.mutate(undefined, {
                        onError: onFailure,
                      })
                    }
                  >
                    <Sparkles aria-hidden="true" className="me-1.5 size-3.5" />
                    {media.isPending ? "正在提交…" : "补生成视频元数据"}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <SegmentedControl
            aria-label="内容展示视图"
            value={view}
            onValueChange={(next) => onPatch({ view: next === "grid" ? "grid" : undefined })}
          >
            <SegmentedControlItem value="table" aria-label="表格视图" className="w-7 px-0">
              <List aria-hidden="true" className="size-3.5" />
            </SegmentedControlItem>
            <SegmentedControlItem value="grid" aria-label="网格视图" className="w-7 px-0">
              <Grid2X2 aria-hidden="true" className="size-3.5" />
            </SegmentedControlItem>
          </SegmentedControl>
        </div>
      </div>

      <DatasetItemActiveFilterChips
        filters={filters}
        sources={sources}
        onChange={(next) => onPatch({ ...datasetFilterPatch(next), page: undefined })}
      />

      {media.data && (
        <div className="mb-2.5 flex shrink-0 flex-wrap items-center gap-2 border-s-2 border-border bg-muted/50 px-3 py-2 text-xs">
          {mediaJob.isError ? (
            <>
              <span role="alert" className="text-status-danger">
                无法获取视频元数据补生成任务状态
              </span>
              <Button size="xs" onClick={() => void mediaJob.refetch()}>
                重新查询
              </Button>
            </>
          ) : jobStatus === "failed" ? (
            <span role="alert" className="text-status-danger">
              补生成失败，{mediaFailureHint(mediaJob.data?.error_code)}
            </span>
          ) : (
            <span role="status" className="text-muted-foreground">
              {jobStatus === "ready"
                ? "视频元数据补生成任务已完成"
                : jobStatus === "canceled"
                  ? "视频元数据补生成已取消"
                  : jobStatus === "running"
                    ? "正在处理视频元数据…"
                    : "等待视频元数据补生成任务执行…"}
            </span>
          )}
        </div>
      )}

      {(files.isLoading || restoreSavedView) && (
        <p role="status" className={listStyles.empty}>
          {restoreSavedView ? "等待恢复个人视图；不可用时请重新选择视图。" : "正在加载样本…"}
        </p>
      )}
      {files.error && !fileItems.length && (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          <CopyableError
            message={files.error instanceof Error ? files.error.message : "加载样本失败，请重试"}
          />
          <Button size="xs" onClick={() => void files.refetch()}>
            重试
          </Button>
        </div>
      )}

      {view === "table" ? (
        <div
          role="region"
          aria-label="数据集样本列表"
          tabIndex={0}
          className={cn(listStyles.pane, "border-t border-border")}
        >
          <VirtualTableViewport
            items={fileItems}
            getItemKey={(item) => item.id}
            columnCount={7}
            estimateSize={48}
            tableAriaLabel="数据集样本列表"
            tableAriaBusy={files.isLoading || files.isFetchingNextPage}
            className={cn(listStyles.viewport, "overflow-x-auto")}
            tableClassName={cn(listStyles.table, "min-w-[780px]")}
            scrollElementRef={filesScrollRef}
            sentinelRef={filesSentinelRef}
            onVisibleRangeChange={handleFilesVisibleRange}
            header={
              <tr>
                <th scope="col">文件名</th>
                <th scope="col">类型</th>
                <th scope="col" className="text-end">
                  大小
                </th>
                <th scope="col">媒体信息</th>
                <th scope="col">来源</th>
                <th scope="col">原图状态</th>
                <th scope="col">登记时间</th>
              </tr>
            }
            renderRow={(item) => (
              <tr key={item.id}>
                <td className="max-w-72">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <button
                      type="button"
                      title={item.file_name}
                      className="min-w-0 truncate rounded-sm text-start font-medium text-foreground underline-offset-4 hover:underline"
                      onClick={(e) => onInspectItem(item.id, e.currentTarget)}
                    >
                      {item.file_name}
                    </button>
                    {typeof item.metadata.source_revision_number === "number" && (
                      <Badge variant="outline" className="shrink-0">
                        修订 {item.metadata.source_revision_number}
                      </Badge>
                    )}
                  </div>
                </td>
                <td className="whitespace-nowrap text-muted-foreground">
                  {itemFileTypeLabel(item.file_type)}
                </td>
                <td className={listStyles.numericCell}>{formatByteSize(item.file_size)}</td>
                <td className="whitespace-nowrap tabular-nums text-muted-foreground">
                  {mediaInfo(item)}
                </td>
                <td
                  className="max-w-44 truncate text-muted-foreground"
                  title={item.availability?.source_name ?? "托管上传"}
                >
                  {item.availability?.source_name ?? "托管上传"}
                </td>
                <td className="whitespace-nowrap">
                  <DatasetItemAvailabilityBadge item={item} />
                </td>
                <td className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  <time dateTime={item.created_at}>{formatDateZh(item.created_at)}</time>
                </td>
              </tr>
            )}
            empty={
              !restoreSavedView && !files.isLoading && !files.error ? (
                <tr>
                  <td colSpan={7}>
                    <div className="sc-empty-enter flex flex-col items-center px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                      <h2 className="text-sm font-medium text-foreground">
                        {hasFilters ? "没有匹配的样本" : "暂无已登记样本"}
                      </h2>
                      <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                        {hasFilters
                          ? "调整搜索词或筛选条件，或清除全部筛选查看全部样本。"
                          : "上传本地文件，或在「来源与同步」中配置并登记服务器目录。"}
                      </p>
                      <div className="mt-3 flex flex-wrap justify-center gap-2">
                        {hasFilters ? (
                          <Button
                            size="sm"
                            onClick={() => onPatch({ ...datasetFilterPatch({}), page: undefined })}
                          >
                            清除全部筛选
                          </Button>
                        ) : (
                          canManage && (
                            <Button size="sm" variant="primary" onClick={onOpenImport}>
                              <Upload aria-hidden="true" className="size-3.5" />
                              上传文件
                            </Button>
                          )
                        )}
                      </div>
                    </div>
                  </td>
                </tr>
              ) : null
            }
            footer={
              <VirtualListFooter
                loadedCount={fileItems.length}
                total={fileTotal}
                hasNextPage={Boolean(files.hasNextPage)}
                isFetchingNextPage={files.isFetchingNextPage}
                isFetchNextPageError={files.isFetchNextPageError}
                errorMessage={
                  files.error instanceof Error ? files.error.message : "加载更多样本失败，请重试"
                }
                onRetryNextPage={() => void files.fetchNextPage()}
                onLoadMore={triggerFilesNextPage}
                loadMoreLabel="加载更多样本"
              />
            }
          />
        </div>
      ) : fileItems.length > 0 ? (
        <div className={cn(listStyles.pane, "border-t border-border pt-3")}>
          <VirtualGridViewport
            items={fileItems}
            getItemKey={(item) => item.id}
            minColumnWidth={200}
            gap={12}
            estimateRowHeight={204}
            overscan={2}
            ariaLabel="样本缩略图网格"
            className="min-h-0 flex-1"
            scrollElementRef={filesScrollRef}
            sentinelRef={filesSentinelRef}
            onVisibleRangeChange={handleFilesVisibleRange}
            renderItem={(item) => (
              <button
                key={item.id}
                type="button"
                className="sc-card-interactive flex w-full min-w-0 flex-col rounded-lg border border-border bg-card p-2.5 text-start text-sm hover:border-strong"
                onClick={(e) => onInspectItem(item.id, e.currentTarget)}
              >
                <ItemThumbnail datasetId={ds.id} item={item} />
                <span title={item.file_name} className="mt-2 block w-full truncate font-medium">
                  {item.file_name}
                </span>
                <span className="mt-1.5 block">
                  <DatasetItemAvailabilityBadge item={item} />
                </span>
              </button>
            )}
            footer={
              <VirtualListFooter
                loadedCount={fileItems.length}
                total={fileTotal}
                hasNextPage={Boolean(files.hasNextPage)}
                isFetchingNextPage={files.isFetchingNextPage}
                isFetchNextPageError={files.isFetchNextPageError}
                errorMessage={
                  files.error instanceof Error ? files.error.message : "加载更多样本失败，请重试"
                }
                onRetryNextPage={() => void files.fetchNextPage()}
                onLoadMore={triggerFilesNextPage}
                loadMoreLabel="加载更多样本"
              />
            }
          />
        </div>
      ) : !restoreSavedView && !files.isLoading && !files.error ? (
        <div className="sc-empty-enter flex flex-col items-center border-t border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <h2 className="text-sm font-medium text-foreground">
            {hasFilters ? "没有匹配的样本" : "暂无已登记样本"}
          </h2>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">
            {hasFilters
              ? "调整搜索词或筛选条件，或清除全部筛选查看全部样本。"
              : "上传本地文件，或在「来源与同步」中配置并登记服务器目录。"}
          </p>
          {hasFilters ? (
            <Button
              size="sm"
              className="mt-3"
              onClick={() => onPatch({ ...datasetFilterPatch({}), page: undefined })}
            >
              清除全部筛选
            </Button>
          ) : (
            canManage && (
              <Button size="sm" variant="primary" className="mt-3" onClick={onOpenImport}>
                <Upload aria-hidden="true" className="size-3.5" />
                上传文件
              </Button>
            )
          )}
        </div>
      ) : null}
    </section>
  );
}
