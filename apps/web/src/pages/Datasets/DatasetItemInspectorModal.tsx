import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Download, Eye, ExternalLink, ShieldCheck } from "lucide-react";
import type { DatasetAvailabilityState, DatasetItemResponse } from "@/api/datasets";
import {
  captureOriginalOwner,
  isOriginalOwnerCurrent,
  readOriginal as downloadOriginalBytes,
} from "@/api/originals";
import {
  AgentSourceStatus,
  agentAvailabilityReason,
} from "@/components/datasets/AgentSourceStatus";
import { ReferenceReplicas } from "@/components/datasets/ReferenceReplicas";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { useOriginalVideoPlayback } from "@/hooks/useOriginalVideoPlayback";
import { useDatasetItem } from "@/hooks/useDatasets";
import { useVerifiedImage, verifiedContentError } from "@/hooks/useVerifiedImage";
import { useAuthStore } from "@/stores/authStore";
import { parseReference } from "@/utils/referenceContent";
import { mediaInfo } from "./datasetMedia";
import {
  AVAILABILITY_BADGE_VARIANT,
  AVAILABILITY_REASON_LABELS,
  formatByteSize,
  formatDateTimeZh,
  itemFileTypeLabel,
} from "./datasetPresentation";
import { availabilityLabels } from "./datasetsUrlState";

export function itemPreviewPath(datasetId: string, item: DatasetItemResponse) {
  return item.availability?.preview_available &&
    item.availability.allowed_actions.includes("read_preview")
    ? `/datasets/${datasetId}/items/${item.id}/preview`
    : null;
}

export function DatasetItemAvailabilityBadge({ item }: { item: DatasetItemResponse }) {
  const state: DatasetAvailabilityState = item.availability?.state ?? "unverified";
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge variant={AVAILABILITY_BADGE_VARIANT[state]} dot>
        {availabilityLabels[state]}
      </Badge>
      {item.availability?.agent_status && item.availability.agent_status.state !== "online" && (
        <AgentSourceStatus status={item.availability.agent_status} compact />
      )}
      {item.availability?.original_cache_recorded && <Badge variant="outline">完整缓存</Badge>}
    </span>
  );
}

function ManagedVideoPreview({ item }: { item: DatasetItemResponse }) {
  const [requested, setRequested] = useState(false);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const playback = useOriginalVideoPlayback({
    resource: requested ? { kind: "item", datasetId: item.dataset_id, itemId: item.id } : null,
    identityPath: item.original_identity_path,
    video,
    playbackActive: requested,
  });
  if (playback.error) {
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-2 text-xs text-status-danger"
      >
        {playback.error}
        <Button size="xs" onClick={playback.retry}>
          重试
        </Button>
      </div>
    );
  }
  if (playback.mediaPath) {
    return (
      <video
        aria-label={item.file_name}
        ref={setVideo}
        src={playback.mediaPath}
        controls
        playsInline
        muted
        autoPlay
        onCanPlay={playback.onPrimed}
        onError={playback.recover}
        className="max-h-72 w-full rounded-md bg-muted"
      />
    );
  }
  return (
    <div className="flex flex-col items-center gap-2">
      {item.thumbnail_url && (
        <img
          src={item.thumbnail_url}
          alt={`${item.file_name} 封面`}
          className="max-h-56 w-full rounded-md bg-muted object-contain"
        />
      )}
      {item.original_identity_path && (
        <Button size="sm" variant="default" disabled={requested} onClick={() => setRequested(true)}>
          {requested ? "正在核验视频…" : "预览视频"}
        </Button>
      )}
    </div>
  );
}

export function DatasetItemInspectorModal({
  datasetId,
  itemId,
  onClose,
  returnFocusRef,
  detailReturn,
  archived,
}: {
  datasetId: string;
  itemId: string;
  onClose: () => void;
  returnFocusRef: React.RefObject<HTMLElement | null>;
  detailReturn: string;
  archived: boolean;
}) {
  const result = useDatasetItem(datasetId, itemId);
  const [readOriginal, setReadOriginal] = useState(false);
  const [readPreview, setReadPreview] = useState(false);
  const item = result.data;
  const identity = item ? parseReference(item.file_path) : null;
  const managedVideo = item?.file_type === "video" && !identity && !item.availability?.source_id;
  const actions = item?.availability?.allowed_actions ?? [];
  const imagePath =
    readOriginal && item && identity && actions.includes("read_original")
      ? `/dataset-items/${item.id}/content?sha256=${identity.sha256}`
      : readPreview && item
        ? itemPreviewPath(datasetId, item)
        : null;
  const image = useVerifiedImage(imagePath);
  const userId = useAuthStore((state) => state.user?.id);
  const sessionId = useAuthStore((state) => state.sessionId);
  const downloadScope = JSON.stringify([userId, sessionId, datasetId, itemId]);
  const downloadOwner = useRef({ scope: downloadScope, active: true, epoch: 0 });
  if (downloadOwner.current.scope !== downloadScope) {
    downloadOwner.current.active = false;
    downloadOwner.current = { scope: downloadScope, active: true, epoch: 0 };
  }
  const scope = downloadOwner.current;
  const pendingDownload = useRef<AbortController | null>(null);
  const [downloadState, setDownloadState] = useState<{
    scope: string;
    pending: boolean;
    error?: string;
  }>({ scope: downloadScope, pending: false });

  useEffect(() => {
    scope.active = true;
    return () => {
      scope.active = false;
      scope.epoch += 1;
      pendingDownload.current?.abort();
      pendingDownload.current = null;
    };
  }, [scope]);

  const downloadOriginal = async () => {
    const owner = captureOriginalOwner();
    if (!item || !owner || pendingDownload.current) return;
    const epoch = scope.epoch;
    const controller = new AbortController();
    pendingDownload.current = controller;
    const current = () =>
      downloadOwner.current === scope &&
      scope.active &&
      epoch === scope.epoch &&
      !controller.signal.aborted &&
      isOriginalOwnerCurrent(owner);
    setDownloadState({ scope: downloadScope, pending: true });
    let url: string | undefined;
    let anchor: HTMLAnchorElement | undefined;
    try {
      const { blob } = await downloadOriginalBytes(
        { kind: "item", datasetId, itemId },
        { owner, signal: controller.signal },
      );
      if (!current()) return;
      url = URL.createObjectURL(blob);
      anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = item.file_name;
      anchor.hidden = true;
      document.body.appendChild(anchor);
      anchor.click();
    } catch (error) {
      if (current())
        setDownloadState({
          scope: downloadScope,
          pending: false,
          error:
            (error as { status?: number })?.status === 413
              ? "原件超过完整下载大小限制，请联系管理员处理"
              : verifiedContentError(error),
        });
    } finally {
      anchor?.remove();
      if (url) URL.revokeObjectURL(url);
      if (pendingDownload.current === controller) pendingDownload.current = null;
      if (current()) setDownloadState((previous) => ({ ...previous, pending: false }));
    }
  };

  const closeInspector = () => {
    scope.active = false;
    scope.epoch += 1;
    pendingDownload.current?.abort();
    pendingDownload.current = null;
    onClose();
  };

  const reasonText = item?.availability?.reason_code
    ? (agentAvailabilityReason(item.availability.reason_code) ??
      AVAILABILITY_REASON_LABELS[item.availability.reason_code] ??
      item.availability.reason_code)
    : null;

  return (
    <Modal
      open
      onClose={closeInspector}
      title="样本检查器"
      width={720}
      returnFocusRef={returnFocusRef}
      footer={
        item && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {actions.includes("view_location") && item.availability?.location_id && (
                <Link
                  className={buttonVariants({ variant: "ghost", size: "sm" })}
                  to={`/storage?${new URLSearchParams({ location: item.availability.location_id, returnTo: detailReturn })}`}
                >
                  <ExternalLink aria-hidden="true" className="size-3.5" />
                  查看存储位置
                </Link>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {actions.includes("read_preview") && item.availability?.preview_available && (
                <Button
                  size="sm"
                  onClick={() => {
                    setReadPreview(true);
                    setReadOriginal(false);
                  }}
                >
                  <Eye aria-hidden="true" className="size-3.5" />
                  读取只读预览
                </Button>
              )}
              {identity && actions.includes("read_original") && (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    setReadOriginal(true);
                    setReadPreview(false);
                  }}
                >
                  <ShieldCheck aria-hidden="true" className="size-3.5" />
                  核验读取原图
                </Button>
              )}
              {!identity && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={downloadState.scope === downloadScope && downloadState.pending}
                  onClick={() => void downloadOriginal()}
                >
                  <Download aria-hidden="true" className="size-3.5" />
                  {downloadState.scope === downloadScope && downloadState.pending
                    ? "正在核验并下载…"
                    : "核验下载原件"}
                </Button>
              )}
            </div>
          </div>
        )
      }
    >
      {result.isLoading && (
        <p role="status" className="py-4 text-sm text-muted-foreground">
          正在读取样本…
        </p>
      )}
      {result.error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          <CopyableError
            message={result.error instanceof Error ? result.error.message : "读取样本失败，请重试"}
          />
          <Button size="xs" onClick={() => void result.refetch()}>
            重试
          </Button>
        </div>
      )}
      {item && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="min-w-0 break-words text-sm font-semibold text-foreground">
              {item.file_name}
            </h2>
            <InfoHint
              kind="help"
              label="查看核验读取说明"
              content="来源状态是历史观测；完整缓存记录不表示来源已恢复。预览仅供只读浏览，不能代替原图。核验读取后仍须进入有权限的项目进行标注。"
            />
          </div>

          {managedVideo && <ManagedVideoPreview key={item.id} item={item} />}
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 border-y border-border py-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-muted-foreground">媒体信息</dt>
              <dd className="mt-1 tabular-nums">
                {mediaInfo(item)} · {itemFileTypeLabel(item.file_type)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">大小</dt>
              <dd className="mt-1 tabular-nums">
                {item.file_size == null
                  ? "未提供"
                  : `${formatByteSize(item.file_size)}（${item.file_size.toLocaleString()} 字节）`}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">原图状态</dt>
              <dd className="mt-1">
                <DatasetItemAvailabilityBadge item={item} />
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">完整原图缓存</dt>
              <dd className="mt-1 text-sm">
                {item.availability?.original_cache_recorded
                  ? "已有登记，读取时复核"
                  : "无当前有效记录"}
              </dd>
              {item.availability?.original_cache_expires_at && (
                <dd className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                  到期 {formatDateTimeZh(item.availability.original_cache_expires_at)}
                </dd>
              )}
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">预览状态</dt>
              <dd className="mt-1 text-sm">
                {managedVideo
                  ? item.thumbnail_url
                    ? "已有视频封面"
                    : "暂无视频封面"
                  : item.availability?.preview_available
                    ? "已有预览，读取时复核"
                    : "无可用预览"}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">来源</dt>
              <dd className="mt-1 text-sm">{item.availability?.source_name ?? "托管上传"}</dd>
              {item.availability?.agent_status && (
                <dd className="mt-1">
                  <AgentSourceStatus status={item.availability.agent_status} />
                </dd>
              )}
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">状态观测时间</dt>
              <dd className="mt-1 text-sm tabular-nums">
                {item.availability?.observed_at
                  ? formatDateTimeZh(item.availability.observed_at)
                  : "未提供"}
              </dd>
            </div>
            {reasonText && (
              <div>
                <dt className="text-xs text-muted-foreground">核验说明</dt>
                <dd className="mt-1 break-words text-sm text-muted-foreground">{reasonText}</dd>
              </div>
            )}
          </dl>

          {downloadState.scope === downloadScope && downloadState.error && (
            <p role="alert" className="text-xs text-status-danger">
              {downloadState.error}
            </p>
          )}
          {image.url && (
            <img
              src={image.url}
              alt={readOriginal ? "已核验原图" : "只读缓存预览"}
              className="max-h-96 w-full rounded-md bg-muted object-contain outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
            />
          )}
          {imagePath && !image.url && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span role="status">{image.error ?? "正在读取并复核内容…"}</span>
              {image.error && (
                <Button size="xs" onClick={image.retry}>
                  重试读取
                </Button>
              )}
            </div>
          )}
          {identity && actions.includes("manage_source") && (
            <ReferenceReplicas
              itemId={item.id}
              archived={archived}
              onChanged={() => result.refetch()}
            />
          )}
        </div>
      )}
    </Modal>
  );
}
