import { cachePolicyLabels, type CachePolicy } from "@/utils/cachePolicy";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { storageLocationLink } from "./storageNavigation";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import { listStyles } from "@/components/ui/listStyles";
import { Button } from "@/components/ui/Button";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useAuthStore } from "@/stores/authStore";
import {
  formatVerifiedContentErrorReceipt,
  useVerifiedImage,
  verifiedContentError,
} from "@/hooks/useVerifiedImage";
import { DirectoryRegistrationProgress } from "./DirectoryRegistrationProgress";
import { DirectorySyncSchedule } from "./DirectorySyncSchedule";
import { DirectorySourceProtection } from "./DirectorySourceProtection";
import { DirectoryCachedPreview, DirectorySourceControls } from "./DirectorySourceControls";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { parseReference } from "@/utils/referenceContent";
import { AgentSourceStatus } from "./AgentSourceStatus";

const disclosure = "cursor-pointer text-sm font-semibold";
const scanStatus: Record<string, string> = {
  pending: "等待中",
  running: "进行中",
  completed: "完成",
  failed: "失败",
  cancelled: "已取消",
};

const field =
  "min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground";

export function ReferenceImagePreview({ itemId, sha256 }: { itemId: string; sha256: string }) {
  const image = useVerifiedImage(`/dataset-items/${itemId}/content?sha256=${sha256}`);
  const receipt = image.error ? formatVerifiedContentErrorReceipt(image.errorReceipt) : null;
  return (
    <div className="mt-2 rounded-md border border-border p-2">
      {image.url ? (
        <img src={image.url} alt="已核验原图" className="max-h-56 max-w-full object-contain" />
      ) : (
        <div role="status" className="text-xs text-muted-foreground">
          <p>{image.error ?? "正在核验并读取原图…"}</p>
          {receipt && <p className="mt-0.5 break-all text-xs text-muted-foreground">{receipt}</p>}
        </div>
      )}
      <Button size="sm" onClick={image.retry}>
        重读原图
      </Button>
    </div>
  );
}

export function ReferenceItemPreview({ filePath }: { filePath: string }) {
  const [open, setOpen] = useState(false);
  const identity = parseReference(filePath);
  if (!identity) return null;
  return (
    <>
      <Button size="sm" onClick={() => setOpen((v) => !v)}>
        {open ? "关闭原图" : "核验预览"}
      </Button>
      {open && <ReferenceImagePreview itemId={identity.itemId} sha256={identity.sha256} />}
    </>
  );
}

export interface DirectorySourceFocus {
  persistUrl?: boolean;
  archived?: boolean;
  initialSourceId?: string;
  initialScanId?: string;
}
export function DirectoryReferencePanel(props: { datasetId: string } & DirectorySourceFocus) {
  const revision = useSessionRevision();
  return (
    <DirectoryReferencePanelOwner
      key={`${revision}/${props.datasetId}/${props.archived ?? false}/${props.initialSourceId ?? ""}/${props.initialScanId ?? ""}`}
      {...props}
    />
  );
}

function DirectoryReferencePanelOwner({
  datasetId,
  initialSourceId,
  initialScanId,
  persistUrl = false,
  archived = false,
}: { datasetId: string } & DirectorySourceFocus) {
  const hintId = useId();
  const navigation = useLocation();
  const [, setSearchParams] = useSearchParams();
  const syncFocus = (sourceId: string, scanId?: string) => {
    if (!persistUrl || navigation.pathname !== `/datasets/${datasetId}`) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("tab", "sources");
        if (sourceId) next.set("source", sourceId);
        else next.delete("source");
        if (scanId) next.set("scan", scanId);
        else next.delete("scan");
        return next;
      },
      { replace: true },
    );
  };
  const session = useAuthStore((s) => s.sessionId);
  const userId = useAuthStore((s) => s.user?.id);
  const owner = `${userId}/${session}/${datasetId}`;
  const capture = useSessionGuard();
  const client = useQueryClient();
  const [sourceId, setSourceId] = useState(initialSourceId ?? "");
  const [selectedScanId, setSelectedScanId] = useState(initialScanId ?? "");
  const [incompleteLink, setIncompleteLink] = useState(!!initialScanId && !initialSourceId);
  const [jobId, setJobId] = useState<string | null>(null);
  const [locationId, setLocationId] = useState("");
  const [directory, setDirectory] = useState("");
  const [node, setNode] = useState("");
  const [ownership, setOwnership] = useState<"reference" | "managed_copy">("reference");
  const [cache, setCache] = useState<CachePolicy>("preview");
  const [recursive, setRecursive] = useState(true);
  const [include, setInclude] = useState("*.png,*.jpg,*.jpeg,*.webp,*.PNG,*.JPG,*.JPEG,*.WEBP");
  const [exclude, setExclude] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [browsePath, setBrowsePath] = useState<string | null>(null);
  const sources = useQuery({
    queryKey: ["dataset-sources", owner],
    queryFn: ({ signal }) => api.sources(datasetId, signal),
  });
  const locations = useQuery({
    queryKey: ["storage-locations", owner],
    queryFn: ({ signal }) => api.locations(signal),
  });
  const activeSource = sourceId || sources.data?.items[0]?.id;
  const focusedSource = useQuery({
    queryKey: ["dataset-source", owner, sourceId],
    queryFn: ({ signal }) => api.source(sourceId, signal),
    enabled: !!sourceId,
  });
  const candidateSource = sourceId
    ? focusedSource.data
    : incompleteLink
      ? undefined
      : sources.data?.items[0];
  const source = candidateSource?.dataset_id === datasetId ? candidateSource : undefined;
  const sourceMismatch = !!candidateSource && candidateSource.dataset_id !== datasetId;
  const sourceOptions = sources.data?.items ?? [];
  const visibleSources = source
    ? sourceOptions.some((s) => s.id === source.id)
      ? sourceOptions.map((item) => (item.id === source.id ? source : item))
      : [source, ...sourceOptions]
    : sourceOptions;
  const writable = !archived && !!source?.enabled && !source.unregistered_at;
  const samplePath = (path: string) => {
    const base = source!.relative_path;
    return locations.data?.items.find((l) => l.id === source!.location_id)?.kind === "s3"
      ? base + (base && !base.endsWith("/") ? "/" : "") + path
      : [base, path].filter(Boolean).join("/");
  };
  const scans = useInfiniteQuery({
    queryKey: ["dataset-scans", owner, source?.id, "history"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => api.scans(source!.id, signal, { cursor: pageParam }),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: !!source,
    refetchInterval: (q) =>
      q.state.data?.pages.some((p) =>
        p.items.some((r) => ["pending", "running"].includes(r.status)),
      )
        ? 2000
        : false,
  });
  const scanItems = useMemo(
    () => scans.data?.pages.flatMap((page) => page.items) ?? [],
    [scans.data?.pages],
  );
  const scanTotal = scans.data?.pages[0]?.total ?? null;
  const scansScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: scansSentinelRef,
    handleVisibleRange: handleScansVisibleRange,
    triggerNextPage: triggerScansNextPage,
  } = useVirtualInfiniteList({
    itemCount: scanItems.length,
    estimateSize: 40,
    hasNextPage: Boolean(scans.hasNextPage),
    isFetchingNextPage: scans.isFetchingNextPage,
    isFetchNextPageError: scans.isFetchNextPageError,
    fetchNextPage: () => scans.fetchNextPage(),
    resetKey: `${source?.id ?? ""}|scans`,
    scrollElementRef: scansScrollRef,
    enabled: Boolean(source && !scans.isLoading),
  });
  const complete = useQuery({
    queryKey: ["dataset-scans", owner, source?.id, "complete"],
    queryFn: ({ signal }) => api.scans(source!.id, signal, { complete: true, limit: 1 }),
    enabled: !!source,
  });
  const active = useQuery({
    queryKey: ["dataset-scans", owner, source?.id, "active"],
    queryFn: ({ signal }) => api.scans(source!.id, signal, { active_only: true, limit: 1 }),
    enabled: !!source,
    refetchInterval: writable ? 5000 : false,
  });
  const selected = useQuery({
    queryKey: ["dataset-scans", owner, source?.id, "selected", selectedScanId],
    queryFn: ({ signal }) => api.scan(selectedScanId, signal),
    enabled: !!source && !!selectedScanId,
    refetchInterval: (q) =>
      q.state.data && ["pending", "running"].includes(q.state.data.status) ? 2000 : false,
  });
  const latestRun = scanItems[0];
  useEffect(() => {
    if (latestRun?.status === "completed")
      void client.invalidateQueries({ queryKey: ["dataset-scans", owner, source?.id, "complete"] });
  }, [client, owner, source?.id, latestRun?.id, latestRun?.status]);
  const activeRun = active.data?.items[0];
  const previousActive = useRef<{ sourceId: string; runId: string | null } | null>(null);
  useEffect(() => {
    previousActive.current = null;
  }, [source?.id]);
  useEffect(() => {
    if (!active.isSuccess || !source?.id) return;
    const current = activeRun?.id ?? null;
    if (
      previousActive.current !== null &&
      previousActive.current.sourceId === source.id &&
      previousActive.current.runId !== current
    ) {
      void client.invalidateQueries({ queryKey: ["dataset-scans", owner, source.id, "complete"] });
      void client.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === "dataset-scans" &&
          query.queryKey[1] === owner &&
          query.queryKey[2] === source.id &&
          query.queryKey[3] === "history",
      });
    }
    previousActive.current = { sourceId: source.id, runId: current };
  }, [active.isSuccess, activeRun?.id, client, owner, source?.id]);
  const candidateRun = selectedScanId ? selected.data : latestRun;
  const runMismatch = !!candidateRun && candidateRun.source_id !== source?.id;
  const run = !runMismatch ? candidateRun : undefined;
  const sourceReturn = new URLSearchParams(navigation.search);
  sourceReturn.set("tab", "sources");
  if (source) sourceReturn.set("source", source.id);
  const focusedScanId = selectedScanId || run?.id;
  if (focusedScanId) sourceReturn.set("scan", focusedScanId);
  else sourceReturn.delete("scan");
  const sourceReturnPath = `${navigation.pathname.startsWith("/datasets/") ? navigation.pathname : `/datasets/${datasetId}`}?${sourceReturn}`;
  const registration = useQuery({
    queryKey: ["directory-active-registration", owner, source?.id],
    queryFn: ({ signal }) => api.activeRegistration(source!.id, signal),
    enabled: !!source,
    refetchInterval: writable ? 5000 : false,
  });
  const activeRegistration = registration.data;
  const readOnly =
    !writable ||
    !!activeRun ||
    run?.source_revision !== source?.config_revision ||
    run?.id !== latestRun?.id;
  const selectRun = (id: string) => {
    setSelectedScanId(id);
    if (source) syncFocus(source.id, id);
  };
  const entries = useInfiniteQuery({
    queryKey: ["dataset-scan-entries", owner, run?.id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => api.entries(run!.id, pageParam, signal),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: !!run?.complete,
  });
  const entryItems = useMemo(
    () => entries.data?.pages.flatMap((page) => page.items) ?? [],
    [entries.data?.pages],
  );
  const entryTotal = entries.data?.pages[0]?.total ?? null;
  const entriesScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: entriesSentinelRef,
    handleVisibleRange: handleEntriesVisibleRange,
    triggerNextPage: triggerEntriesNextPage,
  } = useVirtualInfiniteList({
    itemCount: entryItems.length,
    estimateSize: 48,
    hasNextPage: Boolean(entries.hasNextPage),
    isFetchingNextPage: entries.isFetchingNextPage,
    isFetchNextPageError: entries.isFetchNextPageError,
    fetchNextPage: () => entries.fetchNextPage(),
    resetKey: `${run?.id ?? ""}|entries`,
    scrollElementRef: entriesScrollRef,
    enabled: Boolean(run?.complete && !entries.isLoading),
  });
  const dirs = useInfiniteQuery({
    queryKey: ["reference-directories", owner, locationId, browsePath],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => api.browse(locationId, browsePath!, pageParam, signal),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: !!locationId && browsePath !== null,
  });
  const dirEntries = useMemo(
    () => dirs.data?.pages.flatMap((page) => page.entries) ?? [],
    [dirs.data?.pages],
  );
  const dirsScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: dirsSentinelRef,
    handleVisibleRange: handleDirsVisibleRange,
    triggerNextPage: triggerDirsNextPage,
  } = useVirtualInfiniteList({
    itemCount: dirEntries.length,
    estimateSize: 38,
    hasNextPage: Boolean(dirs.hasNextPage),
    isFetchingNextPage: dirs.isFetchingNextPage,
    isFetchNextPageError: dirs.isFetchNextPageError,
    fetchNextPage: () => dirs.fetchNextPage(),
    resetKey: `${locationId}:${browsePath ?? ""}`,
    scrollElementRef: dirsScrollRef,
    enabled: Boolean(locationId && browsePath !== null && !dirs.isLoading),
  });
  const act = async (work: (current: () => boolean) => Promise<unknown>) => {
    if (busyRef.current) return;
    if (archived) {
      setError("数据集已归档，来源管理保持只读。");
      return;
    }
    const current = capture();
    busyRef.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await work(current);
      if (!current()) return;
      await Promise.all([
        client.invalidateQueries({ queryKey: ["dataset-sources", owner] }),
        client.invalidateQueries({ queryKey: ["dataset-source", owner] }),
        client.invalidateQueries({ queryKey: ["source-sync-schedule", owner] }),
        client.invalidateQueries({ queryKey: ["dataset-scans", owner] }),
        client.invalidateQueries({ queryKey: ["dataset-scan-entries", owner] }),
        client.invalidateQueries({ queryKey: ["dataset-items", datasetId] }),
        client.invalidateQueries({ queryKey: ["dataset-item", datasetId] }),
        client.invalidateQueries({ queryKey: ["dataset-workbench", datasetId] }),
        client.invalidateQueries({ queryKey: ["datasets"] }),
      ]);
    } catch (e) {
      if (current()) setError(verifiedContentError(e));
    } finally {
      busyRef.current = false;
      if (current()) setBusy(false);
    }
  };
  return (
    <section aria-label="服务器目录接入" className="mb-4 space-y-4 text-sm">
      <div className="rounded-lg border border-border bg-card p-4">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">目录来源</h2>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
              先扫描目录，再预检差异，核对后登记图片。
            </p>
          </div>
          {source && (
            <Link
              className="text-xs text-foreground underline decoration-border-strong underline-offset-2"
              to={storageLocationLink(source.location_id, sourceReturnPath)}
            >
              查看来源存储位置
            </Link>
          )}
        </div>
        {source?.agent_status && (
          <div className="mb-3" role="status">
            <AgentSourceStatus status={source.agent_status} />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="已有目录来源"
            className={field}
            value={activeSource ?? ""}
            onChange={(e) => {
              setSourceId(e.target.value);
              syncFocus(e.target.value);
              setIncompleteLink(false);
              setSelectedScanId("");
            }}
          >
            <option value="" disabled hidden />
            {visibleSources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.unregistered_at ? "（已注销）" : !s.enabled ? "（停用）" : ""}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="primary"
            disabled={
              !writable ||
              busy ||
              !!activeRun ||
              active.isPending ||
              active.isError ||
              registration.isPending ||
              registration.isError ||
              !!activeRegistration
            }
            onClick={() =>
              void act(async (current) => {
                const probe = await api.probe(source!.location_id, source!.node_id);
                if (!current()) return;
                if (!probe.ok) throw new Error(`扫描节点不可用：${probe.code}`);
                await api.start(source!.id);
                if (current()) {
                  setSelectedScanId("");
                }
              })
            }
          >
            只读预扫描
          </Button>
          {run && (
            <>
              <span role="status" className="text-sm text-muted-foreground">
                {run.status === "completed"
                  ? "扫描完成"
                  : `扫描${scanStatus[run.status] ?? run.status}`}
                {run.counts.observed_count != null
                  ? ` · 已观测 ${run.counts.observed_count} 项`
                  : ""}
              </span>
              <Button
                size="sm"
                onClick={() => {
                  void client.invalidateQueries({ queryKey: ["dataset-scans", owner, source?.id] });
                  void registration.refetch();
                  if (run.complete) void entries.refetch();
                }}
              >
                刷新扫描
              </Button>
              {["failed", "cancelled"].includes(run.status) && (
                <Button
                  size="sm"
                  disabled={busy || readOnly || !!activeRun || !!activeRegistration}
                  onClick={() => void act(() => api.resume(run.id))}
                >
                  恢复扫描
                </Button>
              )}
            </>
          )}
        </div>
        {!activeSource && (
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            请先新增目录来源，再运行扫描。
          </p>
        )}
        {source && (
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs leading-relaxed text-muted-foreground">
            <span className="break-all">目录：{source.relative_path || "位置根目录"}</span>
            <span>
              {source.ownership_mode === "reference" ? "原地引用" : "托管复制"} ·{" "}
              {cachePolicyLabels[source.effective_cache_policy ?? source.cache_policy]}
            </span>
            <span>{source.unregistered_at ? "已注销" : source.enabled ? "已启用" : "已停用"}</span>
          </div>
        )}
        {source && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span role="status">
              当前执行：
              {active.isError || registration.isError
                ? "无法确认，请刷新"
                : active.isPending || registration.isPending
                  ? "读取中…"
                  : activeRun
                    ? `扫描 ${activeRun.status}`
                    : activeRegistration
                      ? `预检 / 登记 ${activeRegistration.status}`
                      : "无"}
            </span>
            {(activeRun?.async_job_id || activeRegistration?.async_job_id) && (
              <Button
                size="sm"
                onClick={() =>
                  setJobId(activeRun?.async_job_id ?? activeRegistration!.async_job_id)
                }
              >
                查看当前后台任务
              </Button>
            )}
          </div>
        )}
        <details hidden={archived} className="mt-3" open={!source}>
          <summary className={disclosure}>
            新增来源{" "}
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              服务器目录、S3 或 SFTP
            </span>
          </summary>
          <p className="mb-4 mt-3 text-sm leading-relaxed text-muted-foreground">
            选择已注册的存储位置，填写其下的相对路径。原图和预览缓存策略分别设置；本机文件夹请通过上传接入。
          </p>
          <div className="grid items-start gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <label className="grid gap-1">
              存储位置
              <select
                aria-label="原地引用存储位置"
                aria-describedby={`${hintId}-location`}
                className={field}
                value={locationId}
                onChange={(e) => {
                  setLocationId(e.target.value);
                  setBrowsePath(null);
                }}
              >
                <option value="" disabled hidden />
                {locations.data?.items
                  .filter((l) => l.declared_capabilities.reference && l.enabled)
                  .map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}（{l.kind === "filesystem" ? "服务器目录" : l.kind.toUpperCase()}）
                    </option>
                  ))}
              </select>
              <span
                id={`${hintId}-location`}
                className="text-xs leading-relaxed text-muted-foreground"
              >
                选择已注册且启用的存储位置。
              </span>
            </label>
            <div className="flex min-w-0 flex-wrap items-end gap-2 sm:col-span-2">
              <label className="grid min-w-0 flex-1 gap-1">
                位置下相对目录 / S3 前缀
                <input
                  className={field}
                  value={directory}
                  onChange={(e) => setDirectory(e.target.value)}
                  placeholder="例如 traffic/vehicle"
                />
              </label>
              <Button
                size="sm"
                disabled={!locationId || busy}
                onClick={() => {
                  setBrowsePath(directory);
                }}
              >
                浏览目录
              </Button>
            </div>
            <label className="grid gap-1">
              扫描节点
              <input
                className={field}
                value={node}
                onChange={(e) => setNode(e.target.value)}
                placeholder="worker 的完整 hostname"
              />
            </label>
            <label className="grid gap-1">
              原图策略
              <select
                aria-label="原图策略"
                aria-describedby={`${hintId}-ownership`}
                className={field}
                value={ownership}
                onChange={(e) => setOwnership(e.target.value as typeof ownership)}
              >
                <option value="reference">原地引用</option>
                <option value="managed_copy">托管复制</option>
              </select>
              <span
                id={`${hintId}-ownership`}
                className="text-xs leading-relaxed text-muted-foreground"
              >
                {ownership === "reference"
                  ? "原图保留在来源，不复制到平台。"
                  : "核验原图后，复制到平台独立保存。"}
              </span>
            </label>
            <label className="grid gap-1">
              缓存策略
              <select
                aria-label="缓存策略"
                aria-describedby={`${hintId}-cache`}
                className={field}
                value={cache}
                onChange={(e) => setCache(e.target.value as typeof cache)}
              >
                {Object.entries(cachePolicyLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <span
                id={`${hintId}-cache`}
                className="text-xs leading-relaxed text-muted-foreground"
              >
                请求策略受位置上限约束；按需原图须由位置管理员配置额度。
              </span>
            </label>
            <label className="grid min-w-0 gap-1 sm:col-span-2">
              图片匹配规则
              <input
                aria-label="图片匹配规则"
                className={field}
                value={include}
                onChange={(e) => setInclude(e.target.value)}
              />
            </label>
            <label className="grid gap-1">
              排除规则
              <input
                aria-label="排除规则"
                className={field}
                value={exclude}
                onChange={(e) => setExclude(e.target.value)}
                placeholder="逗号分隔，例如 temp/*,*.tmp"
              />
            </label>
            <label className="flex items-center gap-1 py-1">
              <input
                type="checkbox"
                checked={recursive}
                onChange={(e) => setRecursive(e.target.checked)}
              />
              包含子目录
            </label>
            <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
              <Button
                size="sm"
                variant="primary"
                disabled={!locationId || !node || busy}
                onClick={() =>
                  void act(async (current) => {
                    const probe = await api.probe(locationId, node);
                    if (!current()) return;
                    if (!probe.ok) throw new Error(`扫描节点不可用：${probe.code}`);
                    const created = await api.create({
                      dataset_id: datasetId,
                      location_id: locationId,
                      name: directory.split("/").filter(Boolean).pop()?.slice(0, 100) || "目录根",
                      relative_path: directory,
                      node_id: node,
                      recursive,
                      ownership_mode: ownership,
                      cache_policy: cache,
                      include_globs: include
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean),
                      exclude_globs: exclude
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean),
                    });
                    if (current()) {
                      setSourceId(created.id);
                      syncFocus(created.id);
                      setSelectedScanId("");
                      setMessage("来源已配置，请运行只读预扫描");
                    }
                  })
                }
              >
                配置目录来源
              </Button>
              <a
                className="text-foreground underline decoration-border-strong underline-offset-2"
                href="/storage"
              >
                配置存储位置
              </a>
            </div>
          </div>
          {locations.data?.items.find((l) => l.id === locationId)?.kind === "s3" && (
            <p className="mt-2 text-muted-foreground">
              S3
              前缀按原始字符匹配，保留空格、连续斜线和点段。版本或条件读取固定原件；每次使用仍核验完整摘要。
            </p>
          )}
          {locations.data?.items.find((l) => l.id === locationId)?.kind === "sftp" && (
            <p className="mt-2 text-muted-foreground">
              此位置由运维配置为只读隔离根。填写根内相对目录；不跟随发现的符号链接，每次读取仍核验完整摘要。
            </p>
          )}
          {browsePath !== null && (
            <div className="mt-2 space-y-2 rounded-md border border-border p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>目录：{browsePath || "根目录"}</span>
                <Button
                  size="sm"
                  onClick={() => {
                    setDirectory("");
                    setBrowsePath("");
                  }}
                >
                  返回位置根
                </Button>
              </div>
              {dirs.isLoading && <p className="text-xs text-muted-foreground">正在读取目录…</p>}
              {dirs.error && <span role="alert">{verifiedContentError(dirs.error)}</span>}
              {!dirs.isLoading && !dirs.error && dirEntries.length === 0 && (
                <p className="text-xs text-muted-foreground">该目录下没有子目录。</p>
              )}
              {dirEntries.length > 0 && (
                <VirtualListViewport
                  items={dirEntries}
                  getItemKey={(d) => d.relative_path}
                  estimateSize={38}
                  ariaLabel="子目录列表"
                  className="max-h-60"
                  scrollElementRef={dirsScrollRef}
                  sentinelRef={dirsSentinelRef}
                  onVisibleRangeChange={handleDirsVisibleRange}
                  footer={
                    <VirtualListFooter
                      loadedCount={dirEntries.length}
                      hasNextPage={Boolean(dirs.hasNextPage)}
                      isFetchingNextPage={dirs.isFetchingNextPage}
                      isFetchNextPageError={dirs.isFetchNextPageError}
                      onRetryNextPage={() => void dirs.fetchNextPage()}
                      onLoadMore={triggerDirsNextPage}
                    />
                  }
                >
                  {(d) => (
                    <div className="py-0.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="w-full justify-start"
                        onClick={() => {
                          setDirectory(d.relative_path);
                          setBrowsePath(d.relative_path);
                        }}
                      >
                        {d.name}
                      </Button>
                    </div>
                  )}
                </VirtualListViewport>
              )}
            </div>
          )}
        </details>
      </div>
      {jobId && <AsyncJobDetailModal jobId={jobId} onClose={() => setJobId(null)} />}
      {(sourceMismatch || runMismatch || incompleteLink) && (
        <p role="alert" className="mt-2 text-status-danger">
          链接中的数据集、来源与扫描不匹配，请重新选择来源。
        </p>
      )}
      {(error ||
        sources.error ||
        focusedSource.error ||
        locations.error ||
        scans.error ||
        complete.error ||
        active.error ||
        selected.error ||
        registration.error ||
        entries.error) && (
        <p role="alert" className="mt-2 text-status-danger">
          {error ||
            verifiedContentError(
              sources.error ||
                focusedSource.error ||
                locations.error ||
                scans.error ||
                complete.error ||
                active.error ||
                selected.error ||
                registration.error ||
                entries.error,
            )}
        </p>
      )}
      {message && (
        <p role="status" className="mt-2 text-status-positive">
          {message}
        </p>
      )}
      {run?.complete && source && (
        <DirectoryRegistrationProgress
          key={run.id}
          scanId={run.id}
          datasetId={datasetId}
          owner={owner}
          sourceRevision={source.config_revision}
          readOnly={readOnly}
        />
      )}
      {source && (
        <details
          aria-label="扫描历史"
          className="rounded-lg border border-border bg-card p-4"
          open={!!initialScanId}
        >
          <summary className={disclosure}>扫描历史</summary>
          <div className="mt-4">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span>
                最近完整扫描：
                {complete.data?.items[0]
                  ? new Date(
                      complete.data.items[0].completed_at ?? complete.data.items[0].created_at,
                    ).toLocaleString("zh-CN")
                  : "暂无"}
              </span>
              {complete.data?.items[0] && (
                <Button size="sm" onClick={() => selectRun(complete.data!.items[0].id)}>
                  查看最近完整扫描
                </Button>
              )}
              <Button size="sm" onClick={() => selectRun("")}>
                查看最新扫描
              </Button>
            </div>
            <VirtualListViewport
              items={scanItems}
              getItemKey={(item) => item.id}
              estimateSize={40}
              ariaLabel="扫描历史列表"
              className="max-h-72"
              listClassName="grid gap-1"
              scrollElementRef={scansScrollRef}
              sentinelRef={scansSentinelRef}
              onVisibleRangeChange={handleScansVisibleRange}
              footer={
                <VirtualListFooter
                  loadedCount={scanItems.length}
                  total={scanTotal}
                  hasNextPage={Boolean(scans.hasNextPage)}
                  isFetchingNextPage={scans.isFetchingNextPage}
                  isFetchNextPageError={scans.isFetchNextPageError}
                  onRetryNextPage={() => void scans.fetchNextPage()}
                  onLoadMore={triggerScansNextPage}
                  loadMoreLabel="加载更多扫描"
                />
              }
            >
              {(item) => (
                <div className="flex flex-wrap items-center gap-2 py-0.5">
                  <Button
                    size="sm"
                    aria-pressed={run?.id === item.id}
                    onClick={() => selectRun(item.id)}
                  >
                    {new Date(item.created_at).toLocaleString("zh-CN")} · {item.status} ·{" "}
                    {item.id.slice(0, 8)}
                  </Button>
                  {item.async_job_id && (
                    <Button size="sm" onClick={() => setJobId(item.async_job_id)}>
                      查看扫描任务
                    </Button>
                  )}
                </div>
              )}
            </VirtualListViewport>
            {run && (
              <p className="mt-2 break-all">
                当前查看扫描：{run.id}
                {readOnly ? " · 历史只读" : ""}
              </p>
            )}
            {!writable && (
              <p className="mt-2 text-muted-foreground">
                {archived
                  ? "数据集已归档，来源历史保持只读。"
                  : "来源已停用或注销，仅查看保留历史。"}
              </p>
            )}
          </div>
        </details>
      )}
      {run?.complete && (
        <details className="rounded-lg border border-border bg-card p-4">
          <summary className={disclosure}>
            扫描条目{" "}
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              {entryTotal ?? entryItems.length} 项 · 逐条登记与缓存预览
            </span>
          </summary>
          <VirtualTableViewport
            items={entryItems}
            getItemKey={(entry) => entry.path_digest}
            columnCount={3}
            estimateSize={48}
            className="mt-4 max-h-96 overflow-x-auto"
            tableClassName={listStyles.table}
            scrollElementRef={entriesScrollRef}
            sentinelRef={entriesSentinelRef}
            onVisibleRangeChange={handleEntriesVisibleRange}
            header={
              <tr className="text-muted-foreground">
                <th className="p-2">相对路径</th>
                <th>观测字节</th>
                <th>登记</th>
              </tr>
            }
            renderRow={(entry) => (
              <tr key={entry.path_digest} className="border-t border-border">
                <td className="p-2">{entry.relative_path}</td>
                <td>{entry.size_bytes ?? "—"}</td>
                <td>
                  {entry.registered_item_id ? (
                    <span>
                      已登记 · {source?.ownership_mode === "managed_copy" ? "托管复制" : "原地引用"}
                    </span>
                  ) : entry.kind === "file" && entry.state === "observed" ? (
                    <Button
                      size="sm"
                      disabled={busy || readOnly || !!activeRun || !!activeRegistration}
                      onClick={() =>
                        void act(async (current) => {
                          const sample = samplePath(entry.relative_path);
                          const probe = await api.probe(source!.location_id, "api", sample);
                          if (!current()) return;
                          if (!probe.ok) throw new Error(`API 原图不可读：${probe.code}`);
                          await api.register(run.id, entry.path_digest);
                          if (current())
                            setMessage("已重新核验并登记，可在文件列表预览、关联项目后标注");
                        })
                      }
                    >
                      核验并登记
                    </Button>
                  ) : (
                    entry.state
                  )}
                  {entry.preview_state === "ready" &&
                    source?.enabled &&
                    !source.unregistered_at &&
                    (source.effective_cache_policy ?? source.cache_policy) !== "none" && (
                      <DirectoryCachedPreview
                        key={`${source.id}/${source.config_revision}/${entry.path_digest}`}
                        sourceId={source.id}
                        digest={entry.path_digest}
                      />
                    )}
                  {entry.preview_state === "failed" && (
                    <span className="text-status-caution">预览生成失败；原图登记已保留</span>
                  )}
                  {entry.preview_state === "failed" &&
                    source?.enabled &&
                    !source.unregistered_at && (
                      <Button
                        size="sm"
                        disabled={busy || readOnly || !!activeRun || !!activeRegistration}
                        onClick={() =>
                          void act(async (current) => {
                            const sample = samplePath(entry.relative_path);
                            const probe = await api.probe(source.location_id, "api", sample);
                            if (!current()) return;
                            if (!probe.ok) throw new Error(`API 原图不可读：${probe.code}`);
                            await api.register(run.id, entry.path_digest);
                          })
                        }
                      >
                        重新核验并生成预览
                      </Button>
                    )}
                </td>
              </tr>
            )}
            footer={
              <VirtualListFooter
                loadedCount={entryItems.length}
                total={entryTotal}
                hasNextPage={Boolean(entries.hasNextPage)}
                isFetchingNextPage={entries.isFetchingNextPage}
                isFetchNextPageError={entries.isFetchNextPageError}
                onRetryNextPage={() => void entries.fetchNextPage()}
                onLoadMore={triggerEntriesNextPage}
                loadMoreLabel="加载更多扫描条目"
              />
            }
          />
        </details>
      )}
      {source && (
        <DirectorySourceProtection
          key={source.id}
          source={source}
          onSaved={() =>
            Promise.all([
              client.invalidateQueries({ queryKey: ["dataset-sources", owner] }),
              client.invalidateQueries({ queryKey: ["dataset-source", owner] }),
            ])
          }
        />
      )}
      {!archived && source && (
        <details className="rounded-lg border border-border bg-card p-4">
          <summary className={disclosure}>
            来源设置{" "}
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              缓存、扫描规则与停用管理
            </span>
          </summary>
          <DirectorySourceControls
            key={`${source.id}/${source.config_revision}`}
            source={source}
            act={act}
          />
        </details>
      )}
      {!archived && source?.enabled && !source.unregistered_at && (
        <details className="rounded-lg border border-border bg-card p-4">
          <summary className={disclosure}>
            周期计划{" "}
            <span className="ml-2 text-xs font-normal text-muted-foreground">自动扫描与预检</span>
          </summary>
          <DirectorySyncSchedule
            key={source.id}
            sourceId={source.id}
            owner={owner}
            datasetId={datasetId}
          />
        </details>
      )}
    </section>
  );
}
