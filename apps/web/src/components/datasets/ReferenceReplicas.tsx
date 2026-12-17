import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import {
  referenceReplicasApi as api,
  type ReferenceReplicaCandidate,
  type ReferenceReplicaOut,
} from "@/api/referenceReplicas";
import { Button } from "@/components/ui/Button";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useDatasetOwner } from "@/hooks/useDatasets";
import { useSessionRevision } from "@/hooks/useSessionGuard";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";

const field =
  "h-(--sc-ctrl-h-sm) w-full min-w-0 rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) py-0 text-sm leading-none text-foreground";
const agentStates: Record<string, string> = {
  online: "在线",
  offline: "离线",
  degraded: "暂不可用",
  pending: "待配对",
  revoked: "授权已撤销",
  expired: "凭据已过期",
  unavailable: "暂不可用",
};
const kinds: Record<string, string> = {
  agent: "跨站点 Agent",
  filesystem: "服务器目录",
  s3: "对象存储",
};

function errorMessage(error: unknown) {
  const code =
    error instanceof ApiError && error.detailRaw && typeof error.detailRaw === "object"
      ? String((error.detailRaw as { code?: unknown }).code ?? "")
      : "";
  const messages: Record<string, string> = {
    dataset_archived: "数据集已归档，备用来源保持只读。",
    reference_replica_exists: "该备用来源已关联，请刷新列表。",
    reference_replica_content_mismatch: "两张图片的内容记录不一致，无法关联。请重新核对候选。",
    reference_replica_requires_accepted_revision: "来源修订尚未接纳，请先在来源与同步页完成核对。",
    reference_replica_changed: "备用来源关联已变化，请刷新后重试。",
    access_revoked: "当前已无管理权限，请刷新后核对。",
    api_key_authority_revoked: "当前访问权限已变化，请重新登录后核对。",
  };
  if (messages[code]) return messages[code];
  if (error instanceof ApiError && error.status === 404)
    return "样本或备用来源已不可用，请刷新列表。";
  if (error instanceof ApiError && error.status === 403) return "当前已无管理权限，请刷新后核对。";
  if (error instanceof ApiError && error.status === 429) return "备用来源服务繁忙，请稍后重试。";
  return "备用来源操作未完成，请刷新列表后重试。";
}

function SourceInfo({ source }: { source: ReferenceReplicaCandidate | ReferenceReplicaOut }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="break-words text-sm font-medium">{source.source_name}</p>
      <p className="break-words text-xs leading-relaxed text-muted-foreground">
        {source.location_name} · {kinds[source.location_kind] ?? "存储位置"}
        {source.site_name && ` · ${source.site_name}`}
        {source.agent_state && ` · Agent ${agentStates[source.agent_state] ?? "状态待核对"}`}
      </p>
    </div>
  );
}

function ReplicaRow({
  replica,
  archived,
  busy,
  onUpdate,
  onRemove,
}: {
  replica: ReferenceReplicaOut;
  archived: boolean;
  busy: boolean;
  onUpdate: (priority: number) => void;
  onRemove: () => void;
}) {
  const [priority, setPriority] = useState(String(replica.priority));
  const number = priority.trim() === "" ? NaN : Number(priority);
  const valid = Number.isInteger(number) && number >= 0 && number <= 1000;
  return (
    <div className="space-y-2 border-b border-border py-3 last:border-b-0">
      <SourceInfo source={replica} />
      {archived ? (
        <p className="text-xs text-muted-foreground">优先级：{replica.priority}</p>
      ) : (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !busy && number !== replica.priority) onUpdate(number);
          }}
        >
          <label className="grid w-28 gap-1 text-xs text-muted-foreground">
            优先级
            <input
              aria-label={`${replica.source_name}优先级`}
              className={field}
              type="number"
              min={0}
              max={1000}
              step={1}
              required
              disabled={busy}
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            />
          </label>
          <Button size="sm" type="submit" disabled={busy || !valid || number === replica.priority}>
            保存优先级
          </Button>
          <Button size="sm" type="button" disabled={busy} onClick={onRemove}>
            解除关联
          </Button>
        </form>
      )}
    </div>
  );
}

interface Props {
  itemId: string;
  archived: boolean;
  onChanged?: () => Promise<unknown>;
}

export function ReferenceReplicas(props: Props) {
  const revision = useSessionRevision();
  return (
    <ReferenceReplicasOwner key={`${revision}/${props.itemId}/${props.archived}`} {...props} />
  );
}

function ReferenceReplicasOwner({ itemId, archived, onChanged }: Props) {
  const owner = useDatasetOwner();
  const client = useQueryClient();
  const hint = useId();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newPriority, setNewPriority] = useState("100");
  const [busy, setBusy] = useState(false);
  const [serverArchived, setServerArchived] = useState(false);
  const readOnly = archived || serverArchived;
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const listKey = ["reference-replicas", itemId, ...owner.key];
  const candidateKey = ["reference-replica-candidates", itemId, ...owner.key];
  const replicas = useInfiniteQuery({
    queryKey: listKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      owner.assert(signal);
      const result = await api.list(itemId, { limit: 10, cursor: pageParam }, signal);
      owner.assert(signal);
      if (result.items.some((replica) => replica.item_id !== itemId))
        throw new Error("样本归属已变化");
      return result;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: open && owner.enabled,
  });
  const replicaItems = useMemo(
    () => replicas.data?.pages.flatMap((page) => page.items) ?? [],
    [replicas.data?.pages],
  );
  const replicaTotal = replicas.data?.pages[0]?.total ?? null;
  const replicasScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: replicasSentinelRef,
    handleVisibleRange: handleReplicasVisibleRange,
    triggerNextPage: triggerReplicasNextPage,
  } = useVirtualInfiniteList({
    itemCount: replicaItems.length,
    estimateSize: 96,
    hasNextPage: Boolean(replicas.hasNextPage),
    isFetchingNextPage: replicas.isFetchingNextPage,
    isFetchNextPageError: replicas.isFetchNextPageError,
    fetchNextPage: () => replicas.fetchNextPage(),
    resetKey: `${itemId}|replicas`,
    scrollElementRef: replicasScrollRef,
    enabled: open && !replicas.isLoading,
  });
  const candidates = useInfiniteQuery({
    queryKey: candidateKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      owner.assert(signal);
      const result = await api.candidates(itemId, { limit: 10, cursor: pageParam }, signal);
      owner.assert(signal);
      return result;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: open && adding && !readOnly && owner.enabled,
  });
  const candidateItems = useMemo(
    () => candidates.data?.pages.flatMap((page) => page.items) ?? [],
    [candidates.data?.pages],
  );
  const candidateTotal = candidates.data?.pages[0]?.total ?? null;
  const candidatesScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: candidatesSentinelRef,
    handleVisibleRange: handleCandidatesVisibleRange,
    triggerNextPage: triggerCandidatesNextPage,
  } = useVirtualInfiniteList({
    itemCount: candidateItems.length,
    estimateSize: 72,
    hasNextPage: Boolean(candidates.hasNextPage),
    isFetchingNextPage: candidates.isFetchingNextPage,
    isFetchNextPageError: candidates.isFetchNextPageError,
    fetchNextPage: () => candidates.fetchNextPage(),
    resetKey: `${itemId}|candidates`,
    scrollElementRef: candidatesScrollRef,
    enabled: open && adding && !readOnly && !candidates.isLoading,
  });
  const act = async (operation: (signal: AbortSignal) => Promise<unknown>, success: string) => {
    if (readOnly || pending.current) return;
    const current = owner.capture();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      owner.assert(controller.signal);
      await operation(controller.signal);
      owner.assert(controller.signal);
      if (!current()) return;
      setMessage(success);
      await Promise.all([
        client.invalidateQueries({ queryKey: listKey }),
        client.invalidateQueries({ queryKey: candidateKey }),
      ]);
      if (!current() || controller.signal.aborted) return;
      await onChanged?.();
    } catch (failure) {
      if (current() && !controller.signal.aborted) {
        setError(errorMessage(failure));
        if (
          failure instanceof ApiError &&
          failure.detailRaw &&
          typeof failure.detailRaw === "object" &&
          (failure.detailRaw as { code?: unknown }).code === "dataset_archived"
        )
          setServerArchived(true);
      }
    } finally {
      if (pending.current === controller) pending.current = null;
      if (current() && !controller.signal.aborted) setBusy(false);
    }
  };
  const disabled = busy || replicas.isFetching;
  const priority = newPriority.trim() === "" ? NaN : Number(newPriority);
  const validPriority = Number.isInteger(priority) && priority >= 0 && priority <= 1000;
  return (
    <details
      className="mt-4 text-sm"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-sm font-semibold">
        备用来源{replicaTotal != null ? `（${replicaTotal}）` : ""}
      </summary>
      <div className="mt-3 space-y-3">
        <p id={hint} className="text-xs leading-relaxed text-muted-foreground">
          没有可用的完整缓存时，按优先级尝试原图来源。当前来源默认 100，数字越小越优先。
          关联只增加读取来源，不会合并样本或标注；解除关联不会删除原图或样本。
        </p>
        {readOnly && (
          <p className="text-xs text-muted-foreground">数据集已归档，备用来源保持只读。</p>
        )}
        {error && (
          <p role="alert" className="text-xs leading-relaxed text-status-danger">
            {error}
          </p>
        )}
        {message && (
          <p role="status" className="text-xs text-muted-foreground">
            {message}
          </p>
        )}
        {replicas.isPending && (
          <p role="status" className="text-xs text-muted-foreground">
            正在读取备用来源…
          </p>
        )}
        {replicas.error && (
          <div className="space-y-2">
            <p role="alert" className="text-xs text-status-danger">
              {errorMessage(replicas.error)}
            </p>
            <Button
              size="sm"
              disabled={busy || replicas.isFetching}
              onClick={() => void replicas.refetch()}
            >
              重试读取备用来源
            </Button>
          </div>
        )}
        {replicas.data &&
          (replicaItems.length ? (
            <VirtualListViewport
              items={replicaItems}
              getItemKey={(replica) => `${replica.id}/${replica.priority}`}
              estimateSize={96}
              ariaLabel="已关联备用来源"
              className="max-h-72"
              scrollElementRef={replicasScrollRef}
              sentinelRef={replicasSentinelRef}
              onVisibleRangeChange={handleReplicasVisibleRange}
              footer={
                <VirtualListFooter
                  loadedCount={replicaItems.length}
                  total={replicaTotal}
                  hasNextPage={Boolean(replicas.hasNextPage)}
                  isFetchingNextPage={replicas.isFetchingNextPage}
                  isFetchNextPageError={replicas.isFetchNextPageError}
                  onRetryNextPage={() => void replicas.fetchNextPage()}
                  onLoadMore={triggerReplicasNextPage}
                  loadMoreLabel="加载更多备用来源"
                />
              }
            >
              {(replica) => (
                <ReplicaRow
                  replica={replica}
                  archived={readOnly}
                  busy={disabled}
                  onUpdate={(value) =>
                    void act(
                      (signal) => api.update(itemId, replica.id, value, signal),
                      "备用来源优先级已更新。",
                    )
                  }
                  onRemove={() =>
                    void act(
                      (signal) => api.remove(itemId, replica.id, signal),
                      "已解除备用来源关联。",
                    )
                  }
                />
              )}
            </VirtualListViewport>
          ) : (
            <p className="text-xs text-muted-foreground">尚未关联备用来源。</p>
          ))}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={busy || replicas.isFetching || candidates.isFetching}
            onClick={() => {
              setError("");
              void replicas.refetch();
              if (adding && !readOnly) void candidates.refetch();
            }}
          >
            刷新列表
          </Button>
          {!readOnly && (
            <Button
              size="sm"
              disabled={busy}
              aria-expanded={adding}
              onClick={() => setAdding((value) => !value)}
            >
              {adding ? "收起候选来源" : "关联备用来源"}
            </Button>
          )}
        </div>
        {!readOnly && adding && (
          <section aria-label="候选备用来源" className="space-y-3 pt-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              候选图片与当前样本的内容记录一致，读取时仍会核对完整图片。
            </p>
            <label className="grid w-36 gap-1 text-xs text-muted-foreground">
              新增来源优先级
              <input
                className={field}
                type="number"
                min={0}
                max={1000}
                step={1}
                value={newPriority}
                aria-describedby={`${hint} ${hint}-priority`}
                disabled={busy}
                onChange={(event) => setNewPriority(event.target.value)}
              />
            </label>
            <p id={`${hint}-priority`} className="text-xs leading-relaxed text-muted-foreground">
              填写 0–1000 的整数，默认 100。
            </p>
            {candidates.isPending && (
              <p role="status" className="text-xs text-muted-foreground">
                正在查找候选来源…
              </p>
            )}
            {candidates.error && (
              <div className="space-y-2">
                <p role="alert" className="text-xs text-status-danger">
                  {errorMessage(candidates.error)}
                </p>
                <Button
                  size="sm"
                  disabled={busy || candidates.isFetching}
                  onClick={() => void candidates.refetch()}
                >
                  重试查找候选来源
                </Button>
              </div>
            )}
            {candidates.data &&
              (candidateItems.length ? (
                <VirtualListViewport
                  items={candidateItems}
                  getItemKey={(candidate) => candidate.item_id}
                  estimateSize={72}
                  ariaLabel="可关联来源"
                  className="max-h-72"
                  scrollElementRef={candidatesScrollRef}
                  sentinelRef={candidatesSentinelRef}
                  onVisibleRangeChange={handleCandidatesVisibleRange}
                  footer={
                    <VirtualListFooter
                      loadedCount={candidateItems.length}
                      total={candidateTotal}
                      hasNextPage={Boolean(candidates.hasNextPage)}
                      isFetchingNextPage={candidates.isFetchingNextPage}
                      isFetchNextPageError={candidates.isFetchNextPageError}
                      onRetryNextPage={() => void candidates.fetchNextPage()}
                      onLoadMore={triggerCandidatesNextPage}
                      loadMoreLabel="加载更多候选来源"
                    />
                  }
                >
                  {(candidate) => (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3 last:border-b-0">
                      <SourceInfo source={candidate} />
                      <Button
                        size="sm"
                        disabled={busy || !validPriority || candidates.isFetching}
                        aria-label={`关联${candidate.source_name}`}
                        onClick={() =>
                          void act(
                            (signal) => api.add(itemId, candidate.item_id, priority, signal),
                            "备用来源已关联，样本保持独立。",
                          )
                        }
                      >
                        关联
                      </Button>
                    </div>
                  )}
                </VirtualListViewport>
              ) : (
                <p className="text-xs text-muted-foreground">暂无可关联的其他来源。</p>
              ))}
          </section>
        )}
      </div>
    </details>
  );
}
