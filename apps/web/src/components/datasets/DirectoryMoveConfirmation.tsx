import { useMemo, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import type { DatasetSourceChangeOut, SourceMoveCandidate } from "@/api/generated/types.gen";
import { useAuthStore } from "@/stores/authStore";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVerifiedImage, verifiedContentError } from "@/hooks/useVerifiedImage";

export function DirectoryMoveConfirmation({
  entry,
  registrationId,
  scanId,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  entry: DatasetSourceChangeOut;
  registrationId: string;
  scanId: string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: (target: SourceMoveCandidate) => void;
}) {
  const userId = useAuthStore((state) => state.user?.id);
  const sessionId = useAuthStore((state) => state.sessionId);
  const [target, setTarget] = useState<SourceMoveCandidate | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const candidates = useInfiniteQuery({
    queryKey: [
      "directory-move-candidates",
      userId,
      sessionId,
      registrationId,
      entry.before_revision_id,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.moveCandidates(registrationId, entry.path_digest, pageParam, signal),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
  });
  const candidateItems = useMemo(
    () => candidates.data?.pages.flatMap((page) => page.items) ?? [],
    [candidates.data?.pages],
  );
  const candidateTotal = candidates.data?.pages[0]?.total ?? null;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: candidateItems.length,
    estimateSize: 36,
    hasNextPage: Boolean(candidates.hasNextPage),
    isFetchingNextPage: candidates.isFetchingNextPage,
    isFetchNextPageError: candidates.isFetchNextPageError,
    fetchNextPage: () => candidates.fetchNextPage(),
    resetKey: `${registrationId}|${entry.path_digest}`,
    scrollElementRef: scrollRef,
    enabled: !candidates.isLoading,
  });
  const image = useVerifiedImage(
    target
      ? `/dataset-scans/${scanId}/entries/${target.path_digest}/content?sha256=${target.candidate_sha256}`
      : null,
  );
  return (
    <Modal
      open
      title="确认移动并保留样本"
      onClose={() => {
        if (!busy) onClose();
      }}
      width={640}
      footer={
        <div className="flex justify-end gap-2">
          <Button size="sm" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !target || !reviewed || !image.url}
            onClick={() => {
              if (target) onConfirm(target);
            }}
          >
            {busy ? "正在重定位…" : "确认移动此样本"}
          </Button>
        </div>
      }
    >
      <p>
        旧路径：<span className="break-all font-medium">{entry.relative_path}</span>
      </p>
      <p className="mt-2">
        本轮未见不代表文件已删除。以下新增路径具有相同内容摘要，请明确选择移动目标；确认后原样本、任务和标注按目标路径继续使用。
      </p>
      <p className="my-2 break-all text-xs text-muted-foreground">
        原样本 {entry.before_item_id} · SHA256 {entry.before_sha256}
      </p>
      {candidates.error && (
        <p role="alert" className="text-status-danger">
          {verifiedContentError(candidates.error)}
        </p>
      )}
      {candidates.isPending && <p role="status">正在查找同内容新增路径…</p>}
      {candidateItems.length > 0 && (
        <VirtualListViewport
          items={candidateItems}
          getItemKey={(candidate) => candidate.path_digest}
          estimateSize={36}
          ariaLabel="同内容移动候选路径"
          className="my-2 max-h-60"
          scrollElementRef={scrollRef}
          sentinelRef={sentinelRef}
          onVisibleRangeChange={handleVisibleRange}
          footer={
            <VirtualListFooter
              loadedCount={candidateItems.length}
              total={candidateTotal}
              hasNextPage={Boolean(candidates.hasNextPage)}
              isFetchingNextPage={candidates.isFetchingNextPage}
              isFetchNextPageError={candidates.isFetchNextPageError}
              onRetryNextPage={() => void candidates.fetchNextPage()}
              onLoadMore={triggerNextPage}
              loadMoreLabel="加载更多候选"
            />
          }
        >
          {(candidate) => (
            <label className="my-2 flex items-start gap-2 break-all">
              <input
                type="radio"
                name="move-target"
                checked={target?.path_digest === candidate.path_digest}
                disabled={busy}
                onChange={() => {
                  setTarget(candidate);
                  setReviewed(false);
                }}
              />
              {candidate.relative_path}
            </label>
          )}
        </VirtualListViewport>
      )}
      {!candidates.isPending && !candidates.error && candidateTotal === 0 && (
        <p>没有可用的同内容新增路径。已有样本保持原身份；可重新扫描后核对。</p>
      )}
      {target && <p className="my-2 break-all">移动到：{target.relative_path}</p>}
      {image.url && (
        <img
          src={image.url}
          alt="移动目标的核验原图"
          className="max-h-56 w-full rounded-md bg-muted object-contain outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
        />
      )}
      {image.error && (
        <p role="alert" className="text-status-danger">
          {image.error}
        </p>
      )}
      {target && !image.url && (
        <Button size="sm" disabled={busy} onClick={image.retry}>
          重新读取目标
        </Button>
      )}
      <label className="mt-3 flex items-start gap-2">
        <input
          type="checkbox"
          checked={reviewed}
          disabled={busy || !target}
          onChange={(event) => setReviewed(event.target.checked)}
        />
        已核对旧路径与目标，保留原样本、任务和标注
      </label>
      {error && (
        <p role="alert" className="mt-2 text-xs text-status-danger">
          {error}
        </p>
      )}
    </Modal>
  );
}
