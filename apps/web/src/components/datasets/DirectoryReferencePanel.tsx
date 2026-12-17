import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, FolderInput, FolderSearch, Plus, RefreshCw } from "lucide-react";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import { AsyncJobDetailModal } from "@/components/jobs/AsyncJobDetailModal";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import {
  formatByteSize,
  formatDateTimeZh,
  type BadgeStatusVariant,
} from "@/pages/Datasets/datasetPresentation";
import { useAuthStore } from "@/stores/authStore";
import { cachePolicyLabels, type CachePolicy } from "@/utils/cachePolicy";
import { AgentSourceStatus } from "./AgentSourceStatus";
import { DirectoryRegistrationProgress } from "./DirectoryRegistrationProgress";
import { DirectoryCachedPreview, DirectorySourceControls } from "./DirectorySourceControls";
import { DirectorySourceProtection } from "./DirectorySourceProtection";
import { DirectorySyncSchedule } from "./DirectorySyncSchedule";
import { storageLocationLink } from "./storageNavigation";

const scanStatus: Record<string, { label: string; variant: BadgeStatusVariant }> = {
  pending: { label: "等待中", variant: "warning" },
  running: { label: "进行中", variant: "warning" },
  completed: { label: "完成", variant: "success" },
  failed: { label: "失败", variant: "danger" },
  cancelled: { label: "已取消", variant: "default" },
};

const fieldClass =
  "h-(--sc-ctrl-h-md) w-full min-w-0 rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground placeholder:text-muted-foreground";
const labelClass = "block text-xs font-medium text-muted-foreground";

type SourceSubTab = "sync" | "entries" | "history" | "settings";

export interface DirectorySourceFocus {
  persistUrl?: boolean;
  archived?: boolean;
  embedded?: boolean;
  initialSourceId?: string;
  initialScanId?: string;
}

export function DirectoryReferencePanel(props: { datasetId: string } & DirectorySourceFocus) {
  const revision = useSessionRevision();
  return (
    <DirectoryReferencePanelOwner
      key={`${revision}/${props.datasetId}/${props.archived ?? false}/${props.embedded ?? false}/${props.initialSourceId ?? ""}/${props.initialScanId ?? ""}`}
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
  embedded = false,
}: { datasetId: string } & DirectorySourceFocus) {
  const hintId = useId();
  const addFormId = useId();
  const navigation = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const isSourcesRoute =
    navigation.pathname === `/datasets/${datasetId}/sources` ||
    navigation.pathname === `/datasets/${datasetId}`;

  const rawSourceTab = searchParams.get("source_tab");
  const defaultTab: SourceSubTab = initialScanId ? "history" : "sync";
  const [localTab, setLocalTab] = useState<SourceSubTab>(defaultTab);
  const subTab: SourceSubTab = persistUrl
    ? rawSourceTab === "sync" ||
      rawSourceTab === "entries" ||
      rawSourceTab === "history" ||
      rawSourceTab === "settings"
      ? rawSourceTab
      : defaultTab
    : localTab;

  const setSubTab = (nextTab: SourceSubTab) => {
    if (!persistUrl || !isSourcesRoute) {
      setLocalTab(nextTab);
      return;
    }
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (nextTab === "sync") next.delete("source_tab");
        else next.set("source_tab", nextTab);
        return next;
      },
      { replace: true },
    );
  };

  const syncFocus = (nextSourceId: string, nextScanId?: string) => {
    if (!persistUrl || !isSourcesRoute) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (navigation.pathname === `/datasets/${datasetId}`) next.set("tab", "sources");
        else next.delete("tab");
        if (nextSourceId) next.set("source", nextSourceId);
        else next.delete("source");
        if (nextScanId) next.set("scan", nextScanId);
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
  const [addModalOpen, setAddModalOpen] = useState(false);
  const addTriggerRef = useRef<HTMLButtonElement>(null);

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
    estimateSize: 48,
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
  sourceReturn.delete("tab");
  if (source) sourceReturn.set("source", source.id);
  const focusedScanId = selectedScanId || run?.id;
  if (focusedScanId) sourceReturn.set("scan", focusedScanId);
  else sourceReturn.delete("scan");
  const sourceReturnBase = `/datasets/${datasetId}/sources`;
  const sourceReturnPath = `${sourceReturnBase}${sourceReturn.size ? `?${sourceReturn}` : ""}`;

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

  const selectRun = (id: string, switchToSync = false) => {
    setSelectedScanId(id);
    if (source) syncFocus(source.id, id);
    if (switchToSync) setSubTab("sync");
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

  const handleCreateSource = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!locationId) {
      setError("请选择已注册且启用的存储位置。");
      return;
    }
    if (!node.trim()) {
      setError("请填写扫描节点的完整 hostname。");
      return;
    }
    void act(async (current) => {
      const trimmedNode = node.trim();
      const probe = await api.probe(locationId, trimmedNode);
      if (!current()) return;
      if (!probe.ok) throw new Error(`扫描节点不可用：${probe.code}`);
      const created = await api.create({
        dataset_id: datasetId,
        location_id: locationId,
        name: directory.split("/").filter(Boolean).pop()?.slice(0, 100) || "目录根",
        relative_path: directory,
        node_id: trimmedNode,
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
        setAddModalOpen(false);
        setMessage("来源已配置，请运行只读预扫描");
      }
    });
  };

  const referenceLocations = (locations.data?.items ?? []).filter(
    (l) => l.declared_capabilities.reference && l.enabled,
  );
  const selectedLocationKind = locations.data?.items.find((l) => l.id === locationId)?.kind;

  const createSourceFields = (
    <form id={addFormId} noValidate className="space-y-4 text-sm" onSubmit={handleCreateSource}>
      <p className="text-xs leading-relaxed text-muted-foreground">
        选择已注册的存储位置并填写其下的相对路径。原图和预览缓存策略分别设置；本地文件夹请通过上传接入。
      </p>
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor={`${hintId}-loc-input`} className={labelClass}>
            存储位置
          </label>
          <NativeSelect
            id={`${hintId}-loc-input`}
            aria-label="原地引用存储位置"
            aria-describedby={`${hintId}-location`}
            wrapperClassName="w-full"
            value={locationId}
            onChange={(e) => {
              setLocationId(e.target.value);
              setBrowsePath(null);
            }}
          >
            <option value="" disabled hidden>
              选择存储位置…
            </option>
            {referenceLocations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}（{l.kind === "filesystem" ? "服务器目录" : l.kind.toUpperCase()}）
              </option>
            ))}
          </NativeSelect>
          <p id={`${hintId}-location`} className="text-xs leading-relaxed text-muted-foreground">
            选择已注册且启用的存储位置。
          </p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${hintId}-node-input`} className={labelClass}>
            扫描节点
          </label>
          <input
            id={`${hintId}-node-input`}
            className={fieldClass}
            value={node}
            onChange={(e) => setNode(e.target.value)}
            placeholder="worker 的完整 hostname"
          />
        </div>

        <div className="space-y-1.5 sm:col-span-2">
          <label htmlFor={`${hintId}-dir-input`} className={labelClass}>
            位置下相对目录 / S3 前缀
          </label>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <input
              id={`${hintId}-dir-input`}
              className={cn(fieldClass, "flex-1")}
              value={directory}
              onChange={(e) => setDirectory(e.target.value)}
              placeholder="例如 traffic/vehicle"
            />
            <Button
              type="button"
              size="sm"
              disabled={!locationId || busy}
              onClick={() => setBrowsePath(directory)}
            >
              浏览目录
            </Button>
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${hintId}-own-input`} className={labelClass}>
            原图策略
          </label>
          <NativeSelect
            id={`${hintId}-own-input`}
            aria-label="原图策略"
            aria-describedby={`${hintId}-ownership`}
            wrapperClassName="w-full"
            value={ownership}
            onChange={(e) => setOwnership(e.target.value as typeof ownership)}
          >
            <option value="reference">原地引用</option>
            <option value="managed_copy">托管复制</option>
          </NativeSelect>
          <p id={`${hintId}-ownership`} className="text-xs leading-relaxed text-muted-foreground">
            {ownership === "reference"
              ? "原图保留在来源，不复制到平台。"
              : "核验原图后，复制到平台独立保存。"}
          </p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${hintId}-cache-input`} className={labelClass}>
            缓存策略
          </label>
          <NativeSelect
            id={`${hintId}-cache-input`}
            aria-label="缓存策略"
            aria-describedby={`${hintId}-cache`}
            wrapperClassName="w-full"
            value={cache}
            onChange={(e) => setCache(e.target.value as typeof cache)}
          >
            {Object.entries(cachePolicyLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
          <p id={`${hintId}-cache`} className="text-xs leading-relaxed text-muted-foreground">
            请求策略受位置上限约束；按需原图须由位置管理员配置额度。
          </p>
        </div>

        <div className="space-y-1.5 sm:col-span-2">
          <label htmlFor={`${hintId}-inc-input`} className={labelClass}>
            图片匹配规则
          </label>
          <input
            id={`${hintId}-inc-input`}
            aria-label="图片匹配规则"
            className={fieldClass}
            value={include}
            onChange={(e) => setInclude(e.target.value)}
          />
        </div>

        <div className="space-y-1.5 sm:col-span-2">
          <label htmlFor={`${hintId}-exc-input`} className={labelClass}>
            排除规则
          </label>
          <input
            id={`${hintId}-exc-input`}
            aria-label="排除规则"
            className={fieldClass}
            value={exclude}
            onChange={(e) => setExclude(e.target.value)}
            placeholder="逗号分隔，例如 temp/*,*.tmp"
          />
        </div>

        <label className="flex items-center gap-2 text-sm sm:col-span-2">
          <input
            type="checkbox"
            checked={recursive}
            onChange={(e) => setRecursive(e.target.checked)}
          />
          包含子目录
        </label>
      </div>

      {selectedLocationKind === "s3" && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          S3
          前缀按原始字符匹配，保留空格、连续斜线和点段。版本或条件读取固定原件；每次使用仍核验完整摘要。
        </p>
      )}
      {selectedLocationKind === "sftp" && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          此位置由运维配置为只读隔离根。填写根内相对目录；不跟随符号链接，每次读取仍核验完整摘要。
        </p>
      )}

      {browsePath !== null && (
        <div className="space-y-2 border-t border-border pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">
              目录：
              {browsePath ? <span className="font-mono">{browsePath}</span> : <span>根目录</span>}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setDirectory("");
                setBrowsePath("");
              }}
            >
              返回位置根
            </Button>
          </div>
          {dirs.isLoading && (
            <p role="status" className="text-xs text-muted-foreground">
              正在读取目录…
            </p>
          )}
          {dirs.error && (
            <p role="alert" className="text-xs text-status-danger">
              {verifiedContentError(dirs.error)}
            </p>
          )}
          {!dirs.isLoading && !dirs.error && dirEntries.length === 0 && (
            <p className="text-xs text-muted-foreground">该目录下没有子目录。</p>
          )}
          {dirEntries.length > 0 && (
            <VirtualListViewport
              items={dirEntries}
              getItemKey={(d) => d.relative_path}
              estimateSize={36}
              ariaLabel="子目录列表"
              className="max-h-52 border-t border-border"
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
                    type="button"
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

      {embedded && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <Link
            to="/storage?tab=locations"
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            管理存储位置
          </Link>
          <Button type="submit" size="sm" variant="primary" disabled={busy}>
            {busy ? "正在配置…" : "配置目录来源"}
          </Button>
        </div>
      )}
    </form>
  );

  const combinedError =
    error ||
    (sources.error ||
    focusedSource.error ||
    locations.error ||
    scans.error ||
    complete.error ||
    active.error ||
    selected.error ||
    registration.error ||
    entries.error
      ? verifiedContentError(
          sources.error ||
            focusedSource.error ||
            locations.error ||
            scans.error ||
            complete.error ||
            active.error ||
            selected.error ||
            registration.error ||
            entries.error,
        )
      : "");

  const sourceStatusMeta = source
    ? source.unregistered_at
      ? { label: "已注销", variant: "default" as const }
      : source.enabled
        ? { label: "已启用", variant: "success" as const }
        : { label: "已停用", variant: "warning" as const }
    : null;

  return (
    <section aria-label="服务器目录接入" className="min-w-0 space-y-4 text-sm">
      {(sourceMismatch || runMismatch || incompleteLink) && (
        <p
          role="alert"
          className="border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          链接中的数据集、来源与扫描不匹配，请重新选择来源。
        </p>
      )}

      {combinedError && (
        <p
          role="alert"
          className="border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          {combinedError}
        </p>
      )}

      {message && (
        <p
          role="status"
          className="border-s-2 border-status-positive bg-status-positive-soft px-3 py-2 text-xs text-status-positive"
        >
          {message}
        </p>
      )}

      {sources.isLoading && !visibleSources.length ? (
        <p role="status" className={listStyles.empty}>
          正在加载目录来源…
        </p>
      ) : visibleSources.length === 0 ? (
        embedded ? (
          createSourceFields
        ) : (
          <div className="sc-empty-enter flex flex-col items-center px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
            <FolderInput aria-hidden="true" className="mb-2.5 size-6 text-muted-foreground" />
            <h2 className="text-sm font-medium text-foreground">尚未配置目录来源</h2>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
              从管理员已注册的服务器目录、S3 或 SFTP
              位置接入图片。先执行只读预扫描并预检差异，确认后再登记样本。
            </p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {!archived && (
                <Button
                  ref={addTriggerRef}
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    setError("");
                    setAddModalOpen(true);
                  }}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  新增目录来源
                </Button>
              )}
              <Link
                to="/storage?tab=locations"
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                <ExternalLink aria-hidden="true" className="size-3.5" />
                管理存储位置
              </Link>
            </div>
          </div>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <NativeSelect
                  size="sm"
                  aria-label="已有目录来源"
                  value={activeSource ?? ""}
                  wrapperClassName="min-w-44 max-w-full"
                  onChange={(e) => {
                    setSourceId(e.target.value);
                    syncFocus(e.target.value);
                    setIncompleteLink(false);
                    setSelectedScanId("");
                  }}
                >
                  {visibleSources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                      {s.unregistered_at ? "（已注销）" : !s.enabled ? "（停用）" : ""}
                    </option>
                  ))}
                </NativeSelect>
                {sourceStatusMeta && (
                  <Badge variant={sourceStatusMeta.variant} dot>
                    {sourceStatusMeta.label}
                  </Badge>
                )}
                <InfoHint
                  kind="help"
                  label="查看目录接入流程说明"
                  content="先执行只读预扫描，再运行接入预检核对差异，最后确认登记图片样本。"
                />
                {source && (
                  <Link
                    className={buttonVariants({ variant: "ghost", size: "xs" })}
                    to={storageLocationLink(source.location_id, sourceReturnPath)}
                  >
                    <ExternalLink aria-hidden="true" className="size-3" />
                    查看存储位置
                  </Link>
                )}
              </div>

              {source && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {source.relative_path ? (
                    <span className="break-all font-mono">{source.relative_path}</span>
                  ) : (
                    <span>位置根目录</span>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>
                    {source.ownership_mode === "reference" ? "原地引用" : "托管复制"} ·{" "}
                    {cachePolicyLabels[source.effective_cache_policy ?? source.cache_policy]}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span role="status">
                    当前执行：
                    {active.isError || registration.isError
                      ? "无法确认，请刷新"
                      : active.isPending || registration.isPending
                        ? "读取中…"
                        : activeRun
                          ? `扫描${scanStatus[activeRun.status]?.label ?? activeRun.status}`
                          : activeRegistration
                            ? `预检 / 登记（${activeRegistration.status}）`
                            : "空闲"}
                  </span>
                  {(activeRun?.async_job_id || activeRegistration?.async_job_id) && (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        setJobId(activeRun?.async_job_id ?? activeRegistration!.async_job_id)
                      }
                    >
                      查看后台任务
                    </Button>
                  )}
                </div>
              )}

              {source?.agent_status && (
                <div role="status">
                  <AgentSourceStatus status={source.agent_status} />
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {run && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void client.invalidateQueries({
                      queryKey: ["dataset-scans", owner, source?.id],
                    });
                    void registration.refetch();
                    if (run.complete) void entries.refetch();
                  }}
                >
                  <RefreshCw aria-hidden="true" className="size-3.5" />
                  刷新
                </Button>
              )}
              {run && ["failed", "cancelled"].includes(run.status) && (
                <Button
                  size="sm"
                  disabled={busy || readOnly || !!activeRun || !!activeRegistration}
                  onClick={() => void act(() => api.resume(run.id))}
                >
                  恢复扫描
                </Button>
              )}
              {!archived && (
                <Button
                  ref={addTriggerRef}
                  size="sm"
                  onClick={() => {
                    setError("");
                    setAddModalOpen(true);
                  }}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  新增来源
                </Button>
              )}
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
                    if (current()) setSelectedScanId("");
                  })
                }
              >
                <FolderSearch aria-hidden="true" className="size-3.5" />
                只读预扫描
              </Button>
            </div>
          </div>

          {source && (
            <Tabs
              value={subTab}
              activation="manual"
              onValueChange={(next) => setSubTab(next as SourceSubTab)}
              className="min-w-0"
            >
              <TabsList aria-label="目录来源详情页签" className="mb-3">
                <TabsTrigger value="sync">预检与同步</TabsTrigger>
                <TabsTrigger value="entries">
                  扫描条目
                  {run?.complete && (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {(entryTotal ?? entryItems.length).toLocaleString()}
                    </span>
                  )}
                </TabsTrigger>
                <TabsTrigger value="history">
                  扫描历史
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {(scanTotal ?? scanItems.length).toLocaleString()}
                  </span>
                </TabsTrigger>
                <TabsTrigger value="settings">规则与计划</TabsTrigger>
              </TabsList>

              <TabsContent value="sync" className="min-w-0 space-y-4">
                {run && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <Badge variant={scanStatus[run.status]?.variant ?? "outline"} dot>
                      {run.status === "completed"
                        ? "扫描完成"
                        : `扫描${scanStatus[run.status]?.label ?? run.status}`}
                    </Badge>
                    {run.counts.observed_count != null && (
                      <span className="tabular-nums">
                        已观测 {run.counts.observed_count.toLocaleString()} 项
                      </span>
                    )}
                    <span className="font-mono">{run.id.slice(0, 8)}</span>
                    {readOnly && <Badge variant="outline">历史只读</Badge>}
                  </div>
                )}

                {run?.complete ? (
                  <DirectoryRegistrationProgress
                    key={run.id}
                    scanId={run.id}
                    datasetId={datasetId}
                    owner={owner}
                    sourceRevision={source.config_revision}
                    readOnly={readOnly}
                  />
                ) : (
                  <div className="sc-empty-enter flex flex-col items-center border-t border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                    <FolderSearch
                      aria-hidden="true"
                      className="mb-2.5 size-6 text-muted-foreground"
                    />
                    <h3 className="text-sm font-medium text-foreground">
                      {run ? "等待当前扫描完成" : "尚未执行只读预扫描"}
                    </h3>
                    <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                      {run
                        ? "扫描完成后即可在此运行接入预检、核对增量差异并批量登记图片。"
                        : "点击右上角「只读预扫描」清点目录中的图片候选，再核对差异并登记。"}
                    </p>
                  </div>
                )}
              </TabsContent>

              <TabsContent value="entries" className="min-w-0 space-y-3">
                {run?.complete ? (
                  <div
                    role="region"
                    aria-label="扫描条目列表"
                    tabIndex={0}
                    className="border-t border-border"
                  >
                    <VirtualTableViewport
                      items={entryItems}
                      getItemKey={(entry) => entry.path_digest}
                      columnCount={3}
                      estimateSize={48}
                      tableAriaLabel="扫描条目列表"
                      className="max-h-[min(60dvh,36rem)] overflow-x-auto"
                      tableClassName={cn(listStyles.table, "min-w-[600px]")}
                      scrollElementRef={entriesScrollRef}
                      sentinelRef={entriesSentinelRef}
                      onVisibleRangeChange={handleEntriesVisibleRange}
                      header={
                        <tr>
                          <th scope="col">相对路径</th>
                          <th scope="col" className="text-end">
                            观测大小
                          </th>
                          <th scope="col">登记与预览</th>
                        </tr>
                      }
                      renderRow={(entry) => (
                        <tr key={entry.path_digest}>
                          <td className="max-w-md break-all font-mono text-xs">
                            {entry.relative_path}
                          </td>
                          <td className={listStyles.numericCell}>
                            {formatByteSize(entry.size_bytes)}
                          </td>
                          <td>
                            <div className="flex flex-wrap items-center gap-2">
                              {entry.registered_item_id ? (
                                <Badge variant="success" dot>
                                  已登记 ·{" "}
                                  {source.ownership_mode === "managed_copy"
                                    ? "托管复制"
                                    : "原地引用"}
                                </Badge>
                              ) : entry.kind === "file" && entry.state === "observed" ? (
                                <Button
                                  size="xs"
                                  disabled={busy || readOnly || !!activeRun || !!activeRegistration}
                                  onClick={() =>
                                    void act(async (current) => {
                                      const sample = samplePath(entry.relative_path);
                                      const probe = await api.probe(
                                        source.location_id,
                                        "api",
                                        sample,
                                      );
                                      if (!current()) return;
                                      if (!probe.ok)
                                        throw new Error(`API 原图不可读：${probe.code}`);
                                      await api.register(run.id, entry.path_digest);
                                      if (current())
                                        setMessage(
                                          "已重新核验并登记，可在数据样本列表预览、关联项目后标注",
                                        );
                                    })
                                  }
                                >
                                  核验并登记
                                </Button>
                              ) : (
                                <Badge variant="outline">{entry.state}</Badge>
                              )}
                              {entry.preview_state === "ready" &&
                                source.enabled &&
                                !source.unregistered_at &&
                                (source.effective_cache_policy ?? source.cache_policy) !==
                                  "none" && (
                                  <DirectoryCachedPreview
                                    key={`${source.id}/${source.config_revision}/${entry.path_digest}`}
                                    sourceId={source.id}
                                    digest={entry.path_digest}
                                  />
                                )}
                              {entry.preview_state === "failed" && (
                                <>
                                  <span className="text-xs text-status-caution">
                                    预览生成失败；原图登记已保留
                                  </span>
                                  {source.enabled && !source.unregistered_at && (
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      disabled={
                                        busy || readOnly || !!activeRun || !!activeRegistration
                                      }
                                      onClick={() =>
                                        void act(async (current) => {
                                          const sample = samplePath(entry.relative_path);
                                          const probe = await api.probe(
                                            source.location_id,
                                            "api",
                                            sample,
                                          );
                                          if (!current()) return;
                                          if (!probe.ok)
                                            throw new Error(`API 原图不可读：${probe.code}`);
                                          await api.register(run.id, entry.path_digest);
                                        })
                                      }
                                    >
                                      重新生成预览
                                    </Button>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                      empty={
                        !entries.isLoading ? (
                          <tr>
                            <td colSpan={3} className={listStyles.empty}>
                              本轮扫描没有可展示的条目
                            </td>
                          </tr>
                        ) : null
                      }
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
                  </div>
                ) : (
                  <p className={listStyles.empty}>完成一次只读预扫描后，可在此逐条查看与登记。</p>
                )}
              </TabsContent>

              <TabsContent value="history" className="min-w-0 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="tabular-nums">
                    最近完整扫描：
                    {complete.data?.items[0]
                      ? formatDateTimeZh(
                          complete.data.items[0].completed_at ?? complete.data.items[0].created_at,
                        )
                      : "暂无"}
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {complete.data?.items[0] && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => selectRun(complete.data!.items[0].id, true)}
                      >
                        打开最近完整扫描
                      </Button>
                    )}
                    <Button size="xs" variant="ghost" onClick={() => selectRun("", true)}>
                      回到最新扫描
                    </Button>
                  </div>
                </div>
                {!writable && (
                  <p className="text-xs text-muted-foreground">
                    {archived
                      ? "数据集已归档，来源历史保持只读。"
                      : "来源已停用或注销，仅查看保留历史。"}
                  </p>
                )}
                <div
                  role="region"
                  aria-label="扫描历史列表"
                  tabIndex={0}
                  className="border-t border-border"
                >
                  <VirtualTableViewport
                    items={scanItems}
                    getItemKey={(item) => item.id}
                    columnCount={4}
                    estimateSize={48}
                    tableAriaLabel="扫描历史列表"
                    className="max-h-[min(60dvh,32rem)] overflow-x-auto"
                    tableClassName={cn(listStyles.table, "min-w-[540px]")}
                    scrollElementRef={scansScrollRef}
                    sentinelRef={scansSentinelRef}
                    onVisibleRangeChange={handleScansVisibleRange}
                    header={
                      <tr>
                        <th scope="col">开始时间</th>
                        <th scope="col">状态</th>
                        <th scope="col">轮次 ID</th>
                        <th scope="col" className="text-end">
                          操作
                        </th>
                      </tr>
                    }
                    renderRow={(item) => {
                      const isCurrent = run?.id === item.id;
                      const st = scanStatus[item.status] ?? {
                        label: item.status,
                        variant: "outline" as const,
                      };
                      return (
                        <tr key={item.id} data-selected={isCurrent || undefined}>
                          <td className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                            <time dateTime={item.created_at}>
                              {formatDateTimeZh(item.created_at)}
                            </time>
                          </td>
                          <td className="whitespace-nowrap">
                            <Badge variant={st.variant} dot>
                              {st.label}
                            </Badge>
                          </td>
                          <td className="font-mono text-xs text-muted-foreground">
                            {item.id.slice(0, 8)}
                          </td>
                          <td className="whitespace-nowrap text-end">
                            <div className="inline-flex items-center gap-1">
                              {isCurrent && <Badge variant="outline">当前查看</Badge>}
                              <Button
                                size="xs"
                                variant="ghost"
                                aria-pressed={isCurrent}
                                onClick={() => selectRun(item.id, true)}
                              >
                                查看此轮
                              </Button>
                              {item.async_job_id && (
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  onClick={() => setJobId(item.async_job_id)}
                                >
                                  后台任务
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    }}
                    empty={
                      !scans.isLoading ? (
                        <tr>
                          <td colSpan={4} className={listStyles.empty}>
                            暂无扫描历史记录
                          </td>
                        </tr>
                      ) : null
                    }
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
                  />
                </div>
              </TabsContent>

              <TabsContent value="settings" className="min-w-0 space-y-6">
                {!archived && source.enabled && !source.unregistered_at && (
                  <DirectorySyncSchedule
                    key={source.id}
                    sourceId={source.id}
                    owner={owner}
                    datasetId={datasetId}
                  />
                )}
                {!archived && (
                  <div className="border-t border-border pt-4">
                    <DirectorySourceControls
                      key={`${source.id}/${source.config_revision}`}
                      source={source}
                      act={act}
                    />
                  </div>
                )}
                <div className="border-t border-border pt-4">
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
                </div>
              </TabsContent>
            </Tabs>
          )}
        </>
      )}

      {!embedded && (
        <Modal
          open={addModalOpen && !archived}
          onClose={() => {
            if (!busy) setAddModalOpen(false);
          }}
          title="新增目录来源"
          width={680}
          returnFocusRef={addTriggerRef}
          footer={
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link
                to="/storage?tab=locations"
                className={buttonVariants({ variant: "ghost", size: "sm" })}
              >
                <ExternalLink aria-hidden="true" className="size-3.5" />
                管理存储位置
              </Link>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() => setAddModalOpen(false)}
                >
                  取消
                </Button>
                <Button type="submit" form={addFormId} size="sm" variant="primary" disabled={busy}>
                  {busy ? "正在配置…" : "配置目录来源"}
                </Button>
              </div>
            </div>
          }
        >
          {createSourceFields}
        </Modal>
      )}

      {jobId && <AsyncJobDetailModal jobId={jobId} onClose={() => setJobId(null)} />}
    </section>
  );
}
