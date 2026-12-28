import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { storageAccessDenied } from "./storageQueryState";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { datasetSourcesApi } from "@/api/datasetSources";
import { storageApi } from "@/api/storage";
import type {
  StorageLocationList,
  StorageLocationOut,
  StorageProbeOut,
} from "@/api/generated/types.gen";
import { useAuthStore } from "@/stores/authStore";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { InfoHint } from "@/components/ui/InfoHint";
import { listStyles } from "@/components/ui/listStyles";
import { Modal } from "@/components/ui/Modal";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { StorageOriginalCachePanel } from "./StorageOriginalCachePanel";
import { FilesystemLocationsPanel } from "./FilesystemLocationsPanel";
import { StorageConnectionsPanel } from "./StorageConnectionsPanel";
import { StorageLocationSourceSummary } from "./StorageLocationSourceSummary";
import {
  StorageMaintenanceImpact,
  canViewStorageMaintenanceImpact,
} from "./StorageMaintenanceImpact";
import {
  StorageLocationMaintenance,
  canViewStorageLocationMaintenance,
} from "./StorageLocationMaintenance";
import { StorageBindingChangeButton } from "./StorageBindingChangeButton";
import { LocationHealthSummary, LocationSourceScale } from "./StorageLocationListSummary";
import { MigrationInventoryPanel } from "./MigrationInventoryPanel";
import { safeDatasetReturn } from "@/components/datasets/storageNavigation";
import { SiteAgentsPanel } from "@/components/storage/SiteAgentsPanel";

const PURPOSES = [
  ["annotations", "标注文件"],
  ["datasets", "托管数据集"],
  ["bug-reports", "问题附件"],
  ["media-cache", "派生媒体缓存"],
  ["audit-archive", "审计归档"],
  ["import", "导入暂存"],
  ["export", "导出文件"],
  ["avatars", "用户头像"],
  ["training", "冻结训练数据"],
] as const;
const BINDING_CHANGE_POLICIES = {
  training: "reviewed_training_switch",
  annotations: "reviewed_annotations_switch",
  avatars: "reviewed_avatar_switch",
  "bug-reports": "reviewed_bug_attachment_switch",
  "audit-archive": "reviewed_audit_archive_switch",
  export: "reviewed_export_switch",
  import: "reviewed_import_switch",
  datasets: "reviewed_dataset_switch",
  "media-cache": "reviewed_media_cache_switch",
} as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND: Record<string, string> = {
  filesystem: "服务器目录",
  s3: "S3 兼容对象存储",
  sftp: "SFTP",
  agent: "站点 Agent",
};
const CAPABILITY: Record<string, string> = {
  reference: "原地引用",
  list: "列举",
  read: "读取",
  range: "范围读取",
  write: "写入",
  delete: "删除",
  presign: "签名访问",
};
type Location = StorageLocationOut & { allowed_actions?: string[] };

export interface StorageLocationsConsoleProps {
  usagePanel?: ReactNode;
  videoFailuresPanel?: ReactNode;
}

export function StorageLocationsConsole({
  usagePanel,
  videoFailuresPanel,
}: StorageLocationsConsoleProps = {}) {
  const revision = useSessionRevision();
  const { role } = usePermissions();
  return (
    <ConsoleOwner
      key={`${revision}/${role}`}
      usagePanel={usagePanel}
      videoFailuresPanel={videoFailuresPanel}
    />
  );
}

function ConsoleOwner({ usagePanel, videoFailuresPanel }: StorageLocationsConsoleProps) {
  const { role } = usePermissions();
  const owner = useAuthStore((s) => `${s.user?.id}/${s.sessionId}/${s.user?.role}`);
  const location = useLocation();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const allowed = role === "super_admin" || role === "project_admin";
  const rawTab = params.get("tab");
  const tab =
    rawTab === "agents"
      ? "agents"
      : rawTab === "migration"
        ? "migration"
        : rawTab === "bindings"
          ? "bindings"
          : rawTab === "usage"
            ? "usage"
            : rawTab === "video-failures"
              ? "video-failures"
              : "locations";
  const rawId = params.get("location") ?? "";
  const locationId = UUID.test(rawId) ? rawId : "";
  const returnTo = safeDatasetReturn(params.get("returnTo"));
  const storageParams = new URLSearchParams(location.search);
  storageParams.delete("returnTo");
  const storageContext = `${location.pathname}${storageParams.size ? `?${storageParams}` : ""}`;
  const desktopGrantParam = params.get("desktopGrant");
  const [createKind, setCreateKind] = useState<"filesystem" | "connection" | null>(
    desktopGrantParam && role === "super_admin" && tab === "locations" ? "filesystem" : null,
  );
  useEffect(() => {
    if (desktopGrantParam && role === "super_admin" && tab === "locations") {
      setCreateKind("filesystem");
    }
  }, [desktopGrantParam, role, tab]);
  const dialogTrigger = useRef<HTMLElement | null>(null);
  const locationsScrollRef = useRef<HTMLDivElement | null>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const locations = useInfiniteQuery({
    queryKey: ["storage-source-locations", owner],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      datasetSourcesApi.locationPage(pageParam, signal, 20, pageParam === undefined),
    getNextPageParam: (last) => (last.has_more && last.next_cursor ? last.next_cursor : undefined),
    enabled: allowed && tab === "locations",
    retry: false,
  });
  const detail = useQuery({
    queryKey: ["storage-location", owner, locationId],
    queryFn: ({ signal }) => datasetSourcesApi.location(locationId, signal),
    enabled: allowed && tab === "locations" && !!locationId,
    gcTime: 0,
    retry: false,
  });
  const probes = useQuery({
    queryKey: ["storage-location-probes", owner, locationId, detail.data?.config_revision],
    queryFn: ({ signal }) => storageApi.probes(locationId, signal),
    enabled: allowed && tab === "locations" && !!detail.data,
    retry: false,
  });
  const bindings = useQuery({
    queryKey: ["storage-bindings", owner],
    queryFn: ({ signal }) => storageApi.bindings(signal),
    enabled: role === "super_admin" && tab === "bindings",
    retry: false,
  });
  const locationData = storageAccessDenied(locations.error) ? undefined : locations.data;
  const locationItems = useMemo(() => {
    const seen = new Set<string>();
    const list: StorageLocationList["items"][number][] = [];
    for (const page of locationData?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        list.push(item);
      }
    }
    return list;
  }, [locationData]);
  const locationTotal = locationData?.pages[0]?.total ?? null;
  const locationsError =
    locations.error && !locations.isFetchNextPageError ? locations.error : null;
  const { sentinelRef: locationsSentinelRef, handleVisibleRange: handleLocationsVisibleRange } =
    useVirtualInfiniteList({
      itemCount: locationItems.length,
      estimateSize: 64,
      hasNextPage: !!locations.hasNextPage,
      isFetchingNextPage: locations.isFetchingNextPage,
      isFetchNextPageError: locations.isFetchNextPageError,
      fetchNextPage: () => locations.fetchNextPage(),
      scrollElementRef: locationsScrollRef,
      enabled: allowed && tab === "locations",
    });
  const bindingData = storageAccessDenied(bindings.error) ? undefined : bindings.data;
  const probeData = storageAccessDenied(probes.error) ? undefined : probes.data;
  const patch = (values: Record<string, string | null>, options?: { replace: boolean }) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      Object.entries(values).forEach(([key, value]) =>
        value === null ? next.delete(key) : next.set(key, value),
      );
      return next;
    }, options);
  };
  const selected = (storageAccessDenied(detail.error) ? undefined : detail.data) as
    | Location
    | undefined;
  const returnLink = returnTo && (
    <Link
      className="inline-flex items-center text-sm text-foreground underline decoration-border-strong underline-offset-2"
      to={returnTo}
    >
      {new URL(returnTo, "https://dataset.invalid").searchParams.has("import")
        ? "继续导入数据集"
        : "打开数据集工作台"}
    </Link>
  );
  if (!allowed) return <p className="text-sm text-muted-foreground">当前账号没有存储管理权限。</p>;
  return (
    <>
      {returnLink && <div className="mb-4 flex justify-end">{returnLink}</div>}
      {tab === "agents" ? (
        role !== "super_admin" ? (
          <section className="border-t border-border pt-4">
            <h2 className="mb-1 text-sm font-semibold">站点与 Agent</h2>
            <p className="text-xs text-muted-foreground">站点与 Agent 管理仅超级管理员可查看。</p>
          </section>
        ) : (
          <SiteAgentsPanel />
        )
      ) : tab === "migration" ? (
        role !== "super_admin" ? (
          <section className="border-t border-border pt-4">
            <h2 className="mb-1 text-sm font-semibold">迁移准备</h2>
            <p className="text-xs text-muted-foreground">底层存储迁移准备仅超级管理员可查看。</p>
          </section>
        ) : (
          <MigrationInventoryPanel />
        )
      ) : tab === "usage" ? (
        role !== "super_admin" ? (
          <section className="border-t border-border pt-4">
            <h2 className="mb-1 text-sm font-semibold">平台对象占用</h2>
            <p className="text-xs text-muted-foreground">平台对象占用仅超级管理员可查看。</p>
          </section>
        ) : (
          (usagePanel ?? null)
        )
      ) : tab === "video-failures" ? (
        (videoFailuresPanel ?? null)
      ) : tab === "bindings" ? (
        <section className="border-t border-border pt-4">
          <div>
            <div className="mb-3 flex items-center gap-1.5">
              <h2 className="text-sm font-semibold">平台用途映射</h2>
              <InfoHint
                kind="caution"
                label="查看平台用途映射说明"
                content="用途与物理桶独立计列；「已配置」仅表示用途映射有效，不代表位置在线或迁移完成。"
              />
            </div>
            {role !== "super_admin" ? (
              <p className="text-xs text-muted-foreground">全局用途映射仅超级管理员可查看。</p>
            ) : (
              <>
                {bindings.isFetching && (
                  <p role="status" className="mb-2 text-xs">
                    正在读取用途配置…
                  </p>
                )}
                {bindings.error && (
                  <p role="alert" className="mb-2 text-xs text-status-danger">
                    {bindingData ? "刷新失败，保留上次配置。" : "无法读取用途配置。"}
                    {verifiedContentError(bindings.error)}
                  </p>
                )}
                <ScrollArea className="overflow-x-auto">
                  <table aria-label="平台用途映射" className={`${listStyles.table} min-w-max`}>
                    <thead>
                      <tr className="border-b border-border text-muted-foreground">
                        {["用途", "位置", "桶 / 前缀", "读写策略", "用途代次", "状态"].map(
                          (label) => (
                            <th key={label} className="px-2 py-2 font-medium">
                              {label}
                            </th>
                          ),
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {PURPOSES.map(([purpose, label]) => {
                        const binding = bindingData?.find((row) => row.purpose === purpose);
                        return (
                          <tr key={purpose} className="border-b border-border">
                            <td className="px-2 py-2">
                              <div>{label}</div>
                              <div className="mt-1 text-xs text-muted-foreground">{purpose}</div>
                            </td>
                            <td className="px-2 py-2">
                              {binding?.location_id ? (
                                <Link
                                  className="text-foreground underline decoration-border-strong underline-offset-2"
                                  to={`/storage?${new URLSearchParams({ tab: "locations", location: binding.location_id, ...(returnTo ? { returnTo } : {}) })}`}
                                >
                                  查看位置
                                </Link>
                              ) : (
                                "未配置"
                              )}
                            </td>
                            <td className="px-2 py-2">
                              <span className="block max-w-56 break-all">
                                {binding?.bucket ?? "未配置"}
                              </span>
                            </td>
                            <td className="min-w-44 px-2 py-2">
                              <div>
                                读取：
                                {binding?.read_policy === "consumer_owned_compatibility"
                                  ? "对象记录与兼容路径"
                                  : "未提供"}
                              </div>
                              <div className="mt-1">
                                写入：
                                {binding?.write_policy === "deployment_mapping"
                                  ? "当前部署目标"
                                  : binding?.write_policy === "current_binding"
                                    ? "当前登记目标"
                                    : "未提供"}
                              </div>
                            </td>
                            <td className="px-2 py-2 tabular-nums">
                              {binding?.generation ?? "—"}
                              <div className="mt-1 whitespace-nowrap text-xs text-muted-foreground">
                                位置修订 {binding?.location_config_revision ?? "未提供"}
                              </div>
                            </td>
                            <td className="px-2 py-2">
                              {!bindingData
                                ? "待读取"
                                : binding?.state === "configured"
                                  ? "已配置"
                                  : binding?.state === "mismatch"
                                    ? "配置不匹配"
                                    : "未配置"}
                              {(purpose === "training" ||
                                purpose === "annotations" ||
                                purpose === "avatars" ||
                                purpose === "bug-reports" ||
                                purpose === "audit-archive" ||
                                purpose === "export" ||
                                purpose === "import" ||
                                purpose === "datasets" ||
                                purpose === "media-cache") &&
                                binding?.state === "configured" &&
                                binding.change_policy === BINDING_CHANGE_POLICIES[purpose] && (
                                  <StorageBindingChangeButton
                                    purpose={purpose}
                                    binding={binding}
                                    onApplied={async () => {
                                      await Promise.all(
                                        [
                                          ["storage-bindings"],
                                          ["storage-source-locations"],
                                          ["storage-location"],
                                          ["avatar-binding-candidates"],
                                          ["bug-attachment-binding-candidates"],
                                          ["audit-archive-binding-candidates"],
                                          ["export-binding-candidates"],
                                          ["import-binding-candidates"],
                                          ["dataset-binding-candidates"],
                                          ["media-cache-binding-candidates"],
                                          ["annotations-binding-candidates"],
                                          ["training-binding-candidates"],
                                          ["storage-buckets"],
                                        ].map((queryKey) => client.invalidateQueries({ queryKey })),
                                      );
                                    }}
                                  />
                                )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollArea>
                {!!bindingData?.length &&
                  bindingData.every((row) => row.change_policy === "legacy_mapping_locked") && (
                    <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                      当前部署映射锁定，受控用途切换尚未开放。已固定位置的对象按记录读取，其余入口保留既有兼容规则。
                    </p>
                  )}
                {bindingData?.some((row) =>
                  Object.values(BINDING_CHANGE_POLICIES).some(
                    (policy) => row.change_policy === policy,
                  ),
                ) && (
                  <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                    已开放用途需验证目标并预览确认，其他用途保持锁定。切换仅影响后续新分配，已有和在途对象继续按保存的位置读取。
                  </p>
                )}
              </>
            )}
          </div>
        </section>
      ) : (
        <>
          <section className="border-t border-border pt-4">
            <div>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">存储位置</h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {locationTotal ?? (locationData ? locationItems.length : "…")} 个
                </span>
              </div>
              <div className="mb-3 flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={locations.isFetching}
                  onClick={() => void locations.refetch()}
                >
                  {locations.isFetching ? "刷新中…" : "刷新列表"}
                </Button>
                {role === "super_admin" && (
                  <Button
                    size="sm"
                    onClick={(event) => {
                      dialogTrigger.current = event.currentTarget;
                      setCreateKind("filesystem");
                    }}
                  >
                    登记目录
                  </Button>
                )}
                <Button
                  size="sm"
                  onClick={(event) => {
                    dialogTrigger.current = event.currentTarget;
                    setCreateKind("connection");
                  }}
                >
                  新建远端连接
                </Button>
              </div>
              {locations.isPending && (
                <p role="status" className="text-xs text-muted-foreground">
                  正在加载位置…
                </p>
              )}
              {locationsError && (
                <p role="alert" className="mb-2 text-xs text-status-danger">
                  {locationData ? "刷新失败，位置列表可能过期。" : "无法读取位置。"}
                  {verifiedContentError(locationsError)}
                </p>
              )}
              <VirtualTableViewport
                items={locationItems}
                getItemKey={(item) => item.id}
                columnCount={5}
                estimateSize={64}
                tableAriaLabel="存储位置列表"
                tableClassName={listStyles.table}
                className={`${listStyles.scroll} max-h-[68vh]`}
                scrollElementRef={locationsScrollRef}
                sentinelRef={locationsSentinelRef}
                onVisibleRangeChange={handleLocationsVisibleRange}
                header={
                  <tr>
                    <th>存储位置</th>
                    <th>启用与维护</th>
                    <th>节点健康</th>
                    <th>已索引源规模</th>
                    <th className="text-right">操作</th>
                  </tr>
                }
                renderRow={(item) => (
                  <tr key={item.id}>
                    <td className="min-w-40">
                      <button
                        className="break-all text-left text-sm font-medium text-foreground underline decoration-border-strong underline-offset-2"
                        onClick={(event) => {
                          dialogTrigger.current = event.currentTarget;
                          setCreateKind(null);
                          patch({ location: item.id });
                        }}
                        aria-haspopup="dialog"
                      >
                        {item.name}
                      </button>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {KIND[item.kind] ?? item.kind}
                      </p>
                    </td>
                    <td className="min-w-28">
                      <Badge variant={item.enabled ? "success" : "outline"}>
                        {item.enabled ? "已启用" : "已停用"}
                      </Badge>
                      {item.maintenance_state && item.maintenance_state !== "active" && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {item.maintenance_state === "draining" ? "访问排空中" : "访问已停止"}
                        </p>
                      )}
                    </td>
                    <td className="min-w-44">
                      <LocationHealthSummary
                        value={item.health}
                        now={now}
                        configRevision={item.config_revision}
                      />
                    </td>
                    <td className="min-w-44">
                      <LocationSourceScale value={item.source_usage} />
                    </td>
                    <td className="min-w-24 text-right">
                      <Button
                        size="sm"
                        aria-label={`查看 ${item.name} 详情`}
                        aria-haspopup="dialog"
                        onClick={(event) => {
                          dialogTrigger.current = event.currentTarget;
                          setCreateKind(null);
                          patch({ location: item.id });
                        }}
                      >
                        查看详情
                      </Button>
                    </td>
                  </tr>
                )}
                empty={
                  locationData && locationItems.length === 0 ? (
                    <tr>
                      <td colSpan={5} className={listStyles.empty}>
                        暂无获授权的存储位置。
                      </td>
                    </tr>
                  ) : null
                }
                footer={
                  locationData ? (
                    <VirtualListFooter
                      loadedCount={locationItems.length}
                      total={locationTotal}
                      hasNextPage={!!locations.hasNextPage}
                      isFetchingNextPage={locations.isFetchingNextPage}
                      isFetchNextPageError={locations.isFetchNextPageError}
                      onRetryNextPage={() => void locations.fetchNextPage()}
                      onLoadMore={() => void locations.fetchNextPage()}
                      loadMoreLabel="加载更多存储位置"
                    />
                  ) : null
                }
              />
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                健康仅说明节点当时的探测结果。源规模按本位置可见的已采纳记录去重，不能与平台对象字节相加。
                刷新只读取已有记录；站点和物理容量未提供，平台对象快照在“平台对象占用”单独展示。
              </p>
            </div>
          </section>
          <Modal
            open={!!createKind || !!rawId}
            title={
              createKind === "filesystem"
                ? "登记目录"
                : createKind === "connection"
                  ? "新建远端连接"
                  : "存储位置详情"
            }
            width={createKind ? 680 : 720}
            returnFocusRef={dialogTrigger}
            onClose={() => {
              setCreateKind(null);
              if (rawId) patch({ location: null });
            }}
          >
            {createKind ? (
              <>
                {returnLink && <div className="mb-3 flex justify-end">{returnLink}</div>}
                {createKind === "filesystem" ? (
                  <FilesystemLocationsPanel
                    onCreated={(item) => {
                      void client.invalidateQueries({ queryKey: ["storage-source-locations"] });
                      setCreateKind(null);
                      patch({ location: item.id });
                    }}
                  />
                ) : (
                  <StorageConnectionsPanel
                    hideList
                    hideHeaderAction
                    showForm
                    onShowFormChange={(open) => {
                      if (!open) setCreateKind(null);
                    }}
                    onCreated={(connection) => {
                      void client.invalidateQueries({ queryKey: ["storage-source-locations"] });
                      setCreateKind(null);
                      if (connection.location_id) {
                        patch({ location: connection.location_id });
                      }
                    }}
                  />
                )}
              </>
            ) : (
              <>
                {!selected && returnLink && (
                  <div className="mb-3 flex justify-end">{returnLink}</div>
                )}
                {rawId && !locationId && (
                  <p role="alert" className="text-xs text-status-danger">
                    存储位置链接无效。
                  </p>
                )}
                {locationId && detail.isPending && (
                  <p role="status" className="text-xs text-muted-foreground">
                    正在读取位置详情…
                  </p>
                )}
                {detail.error && (
                  <p role="alert" className="mb-3 text-xs text-status-danger">
                    {selected ? "刷新失败，详情可能过期。" : "位置不可用或当前账号无权查看。"}
                    {verifiedContentError(detail.error)}
                  </p>
                )}
                {selected && (
                  <LocationDetailBody
                    key={selected.id}
                    selected={selected}
                    role={role}
                    now={now}
                    probesPending={probes.isPending}
                    probesError={probes.error}
                    probeData={probeData}
                    returnLink={returnLink}
                    storageContext={storageContext}
                    onDeleted={() => patch({ location: null }, { replace: true })}
                  />
                )}
              </>
            )}
          </Modal>
        </>
      )}
    </>
  );
}

type DetailTab = "overview" | "cache" | "maintenance";

function LocationDetailBody({
  selected,
  role,
  now,
  probesPending,
  probesError,
  probeData,
  returnLink,
  storageContext,
  onDeleted,
}: {
  selected: Location;
  role: string | null;
  now: number;
  probesPending: boolean;
  probesError: unknown;
  probeData?: StorageProbeOut[];
  returnLink?: ReactNode;
  storageContext: string;
  onDeleted: () => void;
}) {
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const capabilities = Object.entries(selected.declared_capabilities ?? {});
  const supportedCaps = capabilities
    .filter(([, value]) => Boolean(value))
    .map(([key]) => CAPABILITY[key] ?? key);
  const unsupportedCaps = capabilities
    .filter(([, value]) => !value)
    .map(([key]) => CAPABILITY[key] ?? key);

  const hasFilesystemConfig =
    selected.kind === "filesystem" &&
    Boolean(selected.allowed_actions?.includes("manage_location"));
  const hasConnectionConfig = !hasFilesystemConfig && Boolean(selected.connection_id);
  const hasOriginalCache =
    Boolean(selected.allowed_actions?.includes("manage_location")) &&
    ["filesystem", "s3", "sftp"].includes(selected.kind);
  const hasMaintenanceControl = canViewStorageLocationMaintenance(selected, role);
  const hasMaintenanceImpact = canViewStorageMaintenanceImpact(selected, role);
  const hasMaintenanceTab = hasMaintenanceControl || hasMaintenanceImpact;
  const showTabs = hasOriginalCache || hasMaintenanceTab;

  const overviewContent = (
    <div className="space-y-4">
      {hasFilesystemConfig ? (
        <FilesystemLocationsPanel locationId={selected.id} showProbe={false} embedded />
      ) : hasConnectionConfig ? (
        <StorageConnectionsPanel
          connectionId={selected.connection_id!}
          hideHeaderAction
          embedded
          onDeleted={onDeleted}
          allowManage={selected.allowed_actions?.includes("manage_connection") ?? false}
        />
      ) : null}

      <section
        aria-label="节点能力探测"
        className={
          hasFilesystemConfig || hasConnectionConfig ? "border-t border-border pt-4" : undefined
        }
      >
        <div className="mb-2 flex items-center gap-1.5">
          <h3 className="text-sm font-semibold">节点能力探测</h3>
          <InfoHint
            kind="help"
            label="查看节点能力探测说明"
            content="探测仅说明指定节点当时的访问能力；位置启用状态与实时连接健康分别统计。"
          />
        </div>
        {selected.allowed_actions?.includes("probe") && (
          <LocationProbeForm
            key={`${selected.id}/${selected.config_revision}`}
            locationId={selected.id}
            enabled={selected.enabled}
          />
        )}
        {Boolean(probesError) && (
          <p role="alert" className="mb-2 text-xs text-status-danger">
            {probeData ? "刷新失败，保留上次探测记录。" : "无法读取探测记录。"}
            {verifiedContentError(probesError)}
          </p>
        )}
        {probesPending ? (
          <p role="status" className="text-xs text-muted-foreground">
            正在读取探测记录…
          </p>
        ) : !probeData || probeData.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            尚无节点探测记录，声明能力尚未在节点核验。
          </p>
        ) : (
          <ul className="divide-y divide-border text-xs">
            {probeData.map((probe) => {
              const stale = new Date(probe.expires_at).getTime() <= now || probe.code === "stale";
              return (
                <li key={probe.node_id} className="py-2">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <span className="font-mono text-xs">{probe.node_id}</span>
                    <Badge variant={stale ? "warning" : probe.ok ? "success" : "danger"}>
                      {stale ? "已过期" : probe.ok ? "探测通过" : "探测未通过"}
                    </Badge>
                    <span className="font-mono text-xs text-muted-foreground">{probe.code}</span>
                  </div>
                  <div className="mt-1 text-muted-foreground tabular-nums">
                    观察于 {new Date(probe.observed_at).toLocaleString("zh-CN")} · 到期{" "}
                    {new Date(probe.expires_at).toLocaleString("zh-CN")}
                  </div>
                  <div className="mt-1 text-muted-foreground">
                    {Object.entries(probe.capabilities)
                      .map(([key, value]) => `${CAPABILITY[key] ?? key}：${value}`)
                      .join(" · ")}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <StorageLocationSourceSummary locationId={selected.id} returnTo={storageContext} />
    </div>
  );

  return (
    <div className="space-y-4">
      <section aria-label="存储位置摘要" className="space-y-2.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="m-0 break-all text-sm font-semibold text-foreground">
                {selected.name}
              </h3>
              <Badge variant={selected.enabled ? "success" : "outline"} dot>
                {selected.enabled ? "已启用" : "已停用"}
              </Badge>
              {selected.maintenance_state && selected.maintenance_state !== "active" && (
                <Badge variant="warning">
                  {selected.maintenance_state === "draining" ? "访问排空中" : "访问已停止"}
                </Badge>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground tabular-nums">
              <span>
                {KIND[selected.kind] ?? selected.kind} · 配置修订 {selected.config_revision}
              </span>
              <InfoHint
                kind="help"
                label="查看容量与统计范围说明"
                items={[
                  "底层物理容量与存储配额暂未提供。",
                  "已采纳源文件的逻辑去重规模见下方「来源诊断」。",
                  ...(role === "super_admin"
                    ? ["平台托管桶的对象字节快照见「平台对象占用」，不代表磁盘容量。"]
                    : []),
                ]}
              />
            </div>
          </div>
          {returnLink}
        </div>
        {capabilities.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <span className="text-xs text-muted-foreground">声明能力</span>
            {supportedCaps.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {supportedCaps.map((label) => (
                  <Badge key={label} variant="outline">
                    {label}
                  </Badge>
                ))}
              </div>
            ) : (
              <span className="text-xs text-muted-foreground">暂无已声明支持项</span>
            )}
            {unsupportedCaps.length > 0 && (
              <span className="text-xs text-muted-foreground">
                未支持：{unsupportedCaps.join("、")}
              </span>
            )}
          </div>
        )}
      </section>

      {showTabs ? (
        <Tabs<DetailTab> value={detailTab} onValueChange={setDetailTab}>
          <TabsList className="mb-1">
            <TabsTrigger value="overview">概览与诊断</TabsTrigger>
            {hasOriginalCache && <TabsTrigger value="cache">原图缓存</TabsTrigger>}
            {hasMaintenanceTab && <TabsTrigger value="maintenance">维护与影响</TabsTrigger>}
          </TabsList>
          <TabsContent value="overview" className="pt-2">
            {overviewContent}
          </TabsContent>
          {hasOriginalCache && (
            <TabsContent value="cache" className="pt-2">
              <StorageOriginalCachePanel
                key={`${selected.id}/${selected.config_revision}`}
                location={selected}
              />
            </TabsContent>
          )}
          {hasMaintenanceTab && (
            <TabsContent value="maintenance" className="space-y-4 pt-2">
              {hasMaintenanceControl && (
                <StorageLocationMaintenance
                  location={selected}
                  active={detailTab === "maintenance"}
                />
              )}
              {hasMaintenanceImpact && (
                <div className={hasMaintenanceControl ? "border-t border-border pt-4" : undefined}>
                  <StorageMaintenanceImpact
                    location={selected}
                    active={detailTab === "maintenance"}
                  />
                </div>
              )}
            </TabsContent>
          )}
        </Tabs>
      ) : (
        <div className="border-t border-border pt-4">{overviewContent}</div>
      )}
    </div>
  );
}

function LocationProbeForm({ locationId, enabled }: { locationId: string; enabled: boolean }) {
  const capture = useSessionGuard();
  const client = useQueryClient();
  const [node, setNode] = useState("api");
  const [sample, setSample] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const probe = async () => {
    const current = capture();
    setBusy(true);
    setError("");
    try {
      await datasetSourcesApi.probe(locationId, node.trim(), sample || undefined);
      if (current()) await client.invalidateQueries({ queryKey: ["storage-location-probes"] });
    } catch (error) {
      if (current()) setError(verifiedContentError(error));
    } finally {
      if (current()) setBusy(false);
    }
  };
  const field =
    "h-(--sc-ctrl-h-md) rounded-md border border-input bg-background px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground";
  return (
    <div className="mb-3 text-sm">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1">
          探测节点
          <input
            className={field}
            value={node}
            onChange={(event) => setNode(event.target.value)}
            placeholder="api 或 worker hostname"
            disabled={busy || !enabled}
          />
        </label>
        <label className="grid gap-1">
          可选样例文件
          <input
            className={field}
            value={sample}
            onChange={(event) => setSample(event.target.value)}
            placeholder="位置内相对路径"
            disabled={busy || !enabled}
          />
        </label>
        <Button size="sm" disabled={busy || !enabled || !node.trim()} onClick={() => void probe()}>
          {busy ? "探测中…" : "探测此位置"}
        </Button>
      </div>
      {!enabled && <p className="mt-2 text-muted-foreground">位置已停用，保留历史探测记录。</p>}
      {error && (
        <p role="alert" className="mt-2 text-status-danger">
          {error}
        </p>
      )}
    </div>
  );
}
