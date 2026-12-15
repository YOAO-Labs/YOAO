import { StorageUsagePanel } from "./StorageUsagePanel";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Card } from "@/components/ui/Card";
import { useRetryVideoAsset, useVideoAssetFailures } from "@/hooks/useStorage";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useToastStore } from "@/components/ui/Toast";
import { useQueryClient } from "@tanstack/react-query";
import type { VideoAssetFailureItem, VideoAssetKind } from "@/api/storage";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { CopyableError } from "@/components/ui/CopyableError";
import { StorageLocationsConsole } from "@/components/connections/StorageLocationsConsole";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";

const VIDEO_ASSET_LABELS: Record<VideoAssetKind, string> = {
  probe: "视频信息",
  poster: "视频预览",
  frame_timetable: "帧时间表",
  chunk: "视频分块",
  frame: "帧缓存",
};
const CARD_TITLE_CLASS = "m-0 text-sm font-semibold";

function assetDetail(asset: VideoAssetFailureItem): string {
  if (asset.asset_type === "chunk") return `chunk #${asset.chunk_id ?? "?"}`;
  if (asset.asset_type === "frame") {
    return `frame ${asset.frame_index ?? "?"} · ${asset.width ?? "?"}px ${asset.format ?? ""}`;
  }
  return asset.file_name;
}

function VideoAssetFailuresPanel() {
  const capture = useSessionGuard();
  const qc = useQueryClient();
  const [jobId, setJobId] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const {
    data,
    isPending,
    isError,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = useVideoAssetFailures(20);
  const retry = useRetryVideoAsset();
  const pushToast = useToastStore((s) => s.push);
  const items = useMemo(() => {
    const seen = new Set<string>();
    const list: VideoAssetFailureItem[] = [];
    for (const page of data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.asset_key)) continue;
        seen.add(item.asset_key);
        list.push(item);
      }
    }
    return list;
  }, [data]);
  const total = data?.pages[0]?.total ?? null;
  const queryError = isError && !isFetchNextPageError;
  const countForBadge = total ?? items.length;
  const { sentinelRef, handleVisibleRange } = useVirtualInfiniteList({
    itemCount: items.length,
    estimateSize: 58,
    hasNextPage: !!hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
    scrollElementRef: scrollRef,
  });

  const onRetry = (asset: VideoAssetFailureItem) => {
    const current = capture();
    retry.mutate(
      {
        asset_type: asset.asset_type,
        dataset_item_id: asset.dataset_item_id,
        chunk_id: asset.chunk_id,
        frame_index: asset.frame_index,
        width: asset.width,
        format: asset.format === "jpeg" ? "jpeg" : asset.format === "webp" ? "webp" : null,
      },
      {
        onSuccess: (response) => {
          if (!current()) return;
          if (response.job_id) setJobId(response.job_id);
          else pushToast({ msg: "重试任务已创建，请刷新查看处理结果", kind: "success" });
        },
        onError: (err) =>
          current() && pushToast({ msg: "重试失败", sub: (err as Error).message, kind: "error" }),
      },
    );
  };

  const thClass = "px-3 py-2.5 text-left text-xs font-medium text-muted-foreground";
  const tdClass = "px-3 py-2.5 align-middle";

  return (
    <div>
      <Card>
        <div className="flex justify-between gap-3 px-4 py-3.5">
          <div className="flex items-center gap-1.5">
            <h2 ref={heading} tabIndex={-1} className={CARD_TITLE_CLASS}>
              视频资产失败
            </h2>
            <InfoHint
              kind="help"
              label="查看视频资产失败范围"
              content="集中展示视频信息、预览、帧时间表、分块与帧缓存的失败记录。"
            />
          </div>
          <span className="self-center">
            <Badge
              role="status"
              aria-label="视频资产失败查询状态"
              variant={
                queryError
                  ? "warning"
                  : isPending
                    ? "default"
                    : countForBadge
                      ? "danger"
                      : "success"
              }
              dot
            >
              {queryError
                ? "查询不可用"
                : isPending
                  ? "加载中"
                  : countForBadge
                    ? `${countForBadge} 个失败`
                    : "当前可见范围无失败记录"}
            </Badge>
          </span>
        </div>
        {queryError && (
          <div role="alert" className="px-4 py-3 text-sm text-status-danger">
            无法加载视频资产状态{data ? "；以下为上次查询结果，可能已过期" : ""}
          </div>
        )}
        {isPending ? (
          <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
            加载中...
          </div>
        ) : queryError && !data ? null : items.length === 0 ? (
          !queryError && (
            <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
              <Icon name="check" size={26} className="mx-auto mb-2 opacity-[0.28]" />
              <div>当前可见范围暂无视频资产失败记录</div>
            </div>
          )
        ) : (
          <VirtualTableViewport
            items={items}
            getItemKey={(asset) => asset.asset_key}
            columnCount={6}
            estimateSize={58}
            tableClassName={listStyles.table}
            className="max-h-[60vh]"
            scrollElementRef={scrollRef}
            sentinelRef={sentinelRef}
            onVisibleRangeChange={handleVisibleRange}
            header={
              <tr className="border-b border-border">
                <th className={thClass}>类型</th>
                <th className={thClass}>视频</th>
                <th className={thClass}>项目 / 任务</th>
                <th className={thClass}>错误</th>
                <th className={thClass}>更新时间</th>
                <th className={thClass}>操作</th>
              </tr>
            }
            renderRow={(asset) => (
              <tr key={asset.asset_key} className="border-b border-border">
                <td className={tdClass}>
                  <Badge variant="outline">{VIDEO_ASSET_LABELS[asset.asset_type]}</Badge>
                </td>
                <td className={tdClass}>
                  <div className="font-medium">{asset.file_name}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">{assetDetail(asset)}</div>
                </td>
                <td className={tdClass}>
                  <div>{asset.project_name ?? "—"}</div>
                  <div className="font-mono mt-0.5 text-xs text-muted-foreground">
                    {asset.task_display_id ?? "—"}
                  </div>
                </td>
                <td className={`${tdClass} max-w-[420px]`}>
                  <CopyableError
                    message={asset.error}
                    label={`复制 ${asset.file_name} 的完整错误信息`}
                    className="w-full py-1 text-muted-foreground"
                    truncate
                  />
                </td>
                <td className={`${tdClass} text-xs text-muted-foreground`}>
                  {asset.updated_at ? new Date(asset.updated_at).toLocaleString() : "—"}
                </td>
                <td className={`${tdClass} whitespace-nowrap`}>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={retry.isPending}
                    onClick={() => onRetry(asset)}
                  >
                    <Icon name="refresh" size={11} />
                    重试
                  </Button>
                </td>
              </tr>
            )}
            footer={
              <VirtualListFooter
                loadedCount={items.length}
                total={total}
                hasNextPage={!!hasNextPage}
                isFetchingNextPage={isFetchingNextPage}
                isFetchNextPageError={isFetchNextPageError}
                onRetryNextPage={() => void fetchNextPage()}
                onLoadMore={() => void fetchNextPage()}
                loadMoreLabel="加载更多失败记录"
              />
            }
          />
        )}
      </Card>
      {jobId && (
        <AsyncJobDetailModal
          jobId={jobId}
          returnFocusRef={heading}
          onClose={() => {
            setJobId(null);
            void qc.invalidateQueries({ queryKey: ["storage-video-asset-failures"] });
          }}
        />
      )}
    </div>
  );
}

export function StoragePage() {
  const revision = useSessionRevision();
  return <StoragePageOwner key={revision} />;
}

const STORAGE_TAB_LABELS: Record<string, string> = {
  locations: "存储位置",
  bindings: "用途映射",
  migration: "迁移准备",
  agents: "站点与 Agent",
  usage: "平台对象占用",
  "video-failures": "视频资产失败",
};

function StoragePageOwner() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const rawTab = params.get("tab") ?? "locations";
  const tabLabel = STORAGE_TAB_LABELS[rawTab] ?? STORAGE_TAB_LABELS.locations;
  const handleRefresh = () => {
    for (const key of [
      "storage-buckets",
      "storage-managed-original-reclamation",
      "managed-original-retention",
      "managed-original-verifications",
      "storage-source-locations",
      "storage-location",
      "storage-location-probes",
      "filesystem-locations",
      "storage-source-summary",
      "storage-bindings",
      "storage-connections",
      "storage-video-asset-failures",
      "site-agent-sites",
      "site-agents",
      "site-agent-detail",
      "site-agent-locations",
    ]) {
      void qc.invalidateQueries({ queryKey: [key] });
    }
  };
  return (
    <Page>
      <PageHeader
        title={NAV.storage.label}
        meta={<Badge variant="outline">{tabLabel}</Badge>}
        actions={
          <Button onClick={handleRefresh}>
            <Icon name="refresh" size={13} />
            刷新状态
          </Button>
        }
      />
      <StorageLocationsConsole
        usagePanel={<StorageUsagePanel />}
        videoFailuresPanel={<VideoAssetFailuresPanel />}
      />
    </Page>
  );
}
