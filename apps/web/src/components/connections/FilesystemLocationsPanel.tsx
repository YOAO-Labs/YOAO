import { StorageLocationChangeButton } from "./StorageLocationChangeButton";
import { StorageCacheFields } from "./StorageCacheFields";
import { originalCacheValues, type CachePolicy } from "@/utils/cachePolicy";
import { storageAccessDenied } from "./storageQueryState";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { useEffect, useId, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { StorageLocationAccessFields } from "./StorageLocationAccessFields";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/api/client";
import { datasetSourcesApi } from "@/api/datasetSources";
import { getDesktopBridge } from "@/api/desktopBridge";
import { usePermissions } from "@/hooks/usePermissions";
import { useAuthStore } from "@/stores/authStore";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { InfoHint } from "@/components/ui/InfoHint";
import { confirmDialog } from "@/components/ui/decisionDialog";
import type { StorageLocationOut, StorageProbeOut } from "@/api/generated/types.gen";

const field =
  "h-(--sc-ctrl-h-md) rounded-md border border-input bg-background px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground";
interface FilesystemLocationsPanelProps {
  locationId?: string;
  showProbe?: boolean;
  embedded?: boolean;
  onCreated?: (location: StorageLocationOut) => void;
}
export function FilesystemLocationsPanel(props: FilesystemLocationsPanelProps = {}) {
  const revision = useSessionRevision();
  const { role } = usePermissions();
  return (
    <FilesystemLocationsPanelOwner
      key={`${revision}/${role}/${props.locationId ?? "new"}`}
      {...props}
    />
  );
}

function FilesystemLocationsPanelOwner({
  locationId,
  onCreated,
  showProbe = true,
  embedded = false,
}: FilesystemLocationsPanelProps) {
  const rootHint = useId();
  const capture = useSessionGuard();
  const { role, isPersonal } = usePermissions();
  const session = useAuthStore((s) => s.sessionId);
  const client = useQueryClient();
  const allowed = role === "super_admin";
  const [name, setName] = useState("");
  const [root, setRoot] = useState("");
  const [path, setPath] = useState("");
  const [node, setNode] = useState("api");
  const [sample, setSample] = useState("");
  const [scope, setScope] = useState<"restricted" | "global">(isPersonal ? "global" : "restricted");
  const [cachePolicy, setCachePolicy] = useState<CachePolicy>("preview");
  const [quotaMiB, setQuotaMiB] = useState("0");
  const [ttl, setTTL] = useState("86400");
  const cacheValues = originalCacheValues(cachePolicy, quotaMiB, ttl);
  const [userIds, setUserIds] = useState<string[]>([]);
  const [editing, setEditing] = useState<StorageLocationOut | null>(null);
  const [editScope, setEditScope] = useState<"restricted" | "global">("restricted");
  const [editUsers, setEditUsers] = useState<string[]>([]);
  const [searchParams, setSearchParams] = useSearchParams();
  const desktopBridge = getDesktopBridge();
  const hasDesktopGrants = Boolean(desktopBridge?.pickAndGrantFolder);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [probe, setProbe] = useState<{ name: string; result: StorageProbeOut } | null>(null);
  const roots = useQuery({
    queryKey: ["storage-roots", session],
    queryFn: ({ signal }) => apiClient.get<string[]>("/storage-locations/roots", { signal }),
    enabled: allowed && !locationId,
  });
  const desktopGrants = useQuery({
    queryKey: ["desktop-folder-grants", session],
    queryFn: () => desktopBridge!.listFolderGrants!(),
    enabled: allowed && !locationId && Boolean(desktopBridge?.listFolderGrants),
  });
  const desktopGrantParam = searchParams.get("desktopGrant");
  useEffect(() => {
    if (!desktopGrantParam || locationId) return;
    setRoot(desktopGrantParam);
    const matched = desktopGrants.data?.find((g) => g.rootHandle === desktopGrantParam);
    if (matched?.label) {
      setName((prev) => (prev.trim() ? prev : matched.label!));
    }
    setSearchParams(
      (current) => {
        if (!current.has("desktopGrant")) return current;
        const next = new URLSearchParams(current);
        next.delete("desktopGrant");
        return next;
      },
      { replace: true },
    );
  }, [desktopGrantParam, desktopGrants.data, locationId, setSearchParams]);
  const locations = useQuery({
    queryKey: ["filesystem-locations", session, locationId],
    queryFn: async ({ signal }) =>
      locationId
        ? { items: [await datasetSourcesApi.location(locationId, signal)], total: 1 }
        : { items: [], total: 0 },
    enabled: allowed,
  });
  const act = async (work: (current: () => boolean) => Promise<unknown>) => {
    const current = capture();
    setBusy(true);
    setError("");
    try {
      await work(current);
      if (!current()) return;
      await Promise.all([
        client.invalidateQueries({ queryKey: ["filesystem-locations", session] }),
        client.invalidateQueries({ queryKey: ["storage-roots", session] }),
        client.invalidateQueries({ queryKey: ["desktop-folder-grants", session] }),
        client.invalidateQueries({ queryKey: ["storage-source-locations"] }),
        client.invalidateQueries({ queryKey: ["storage-location"] }),
        client.invalidateQueries({ queryKey: ["storage-location-probes"] }),
      ]);
    } catch (e) {
      if (current()) setError(verifiedContentError(e));
    } finally {
      if (current()) setBusy(false);
    }
  };
  if (!allowed) return null;
  const embeddedDetail = embedded && !!locationId;
  return (
    <section
      aria-label="受控目录位置"
      className={embedded ? "text-sm" : "mb-5 border-t border-border pt-4"}
    >
      {!embeddedDetail && (
        <>
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <h3 className="text-sm font-semibold">受控目录位置</h3>
              <InfoHint
                kind="caution"
                label="查看挂载与重启边界说明"
                title="挂载与重启要求"
                items={[
                  hasDesktopGrants
                    ? "桌面端通过系统目录选择器动态授权本机文件夹，无需重启服务。"
                    : "仅登记部署时已挂载的存储根内子目录。",
                  "新增子目录和平台登记无需重启服务。",
                  "新增宿主机挂载通常需重建相关容器，无需重建镜像。",
                ]}
              />
            </div>
            {hasDesktopGrants && !locationId && (
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={busy}
                onClick={() =>
                  void act(async (current) => {
                    const result = await desktopBridge!.pickAndGrantFolder!();
                    if (!current() || result.cancelled) return;
                    if (!result.ok || !result.grant) {
                      throw new Error(result.error || "授权本机文件夹失败");
                    }
                    setRoot(result.grant.rootHandle);
                    if (result.grant.label) {
                      setName((prev) => (prev.trim() ? prev : result.grant!.label!));
                    }
                  })
                }
              >
                授权本机文件夹…
              </Button>
            )}
          </div>
          <p className="mb-3 text-xs text-muted-foreground">
            {hasDesktopGrants
              ? "授权本机文件夹后即可直接读取原图，不复制整库。"
              : "登记部署时已挂载的存储根内子目录。"}
          </p>
        </>
      )}
      {!locationId && (
        <>
          <div className="grid items-start gap-4 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1 text-sm">
              位置名称
              <input
                className={field}
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={100}
              />
            </label>
            <label className="grid min-w-0 gap-1 text-sm">
              受控根
              <select
                className={field}
                aria-describedby={rootHint}
                value={root}
                onChange={(e) => setRoot(e.target.value)}
              >
                <option value="" disabled hidden />
                {roots.data?.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
              <span id={rootHint} className="text-xs leading-relaxed text-muted-foreground">
                选择部署时已挂载的存储根目录。
              </span>
            </label>
            <label className="grid min-w-0 gap-1 text-sm">
              根内相对目录
              <input
                className={field}
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder="留空使用受控根"
              />
            </label>
            <div className="sm:col-span-2">
              <StorageCacheFields
                policy={cachePolicy}
                quotaMiB={quotaMiB}
                ttl={ttl}
                onPolicy={setCachePolicy}
                onQuota={setQuotaMiB}
                onTTL={setTTL}
                disabled={busy}
              />
            </div>
            <Button
              type="button"
              size="sm"
              disabled={!name.trim() || !root || busy || !cacheValues.valid}
              onClick={() =>
                void act(async (current) => {
                  const location = await apiClient.post<StorageLocationOut>("/storage-locations", {
                    name: name.trim(),
                    root_handle: root,
                    relative_path: path,
                    scope,
                    use_user_ids: userIds,
                    cache_policy: cachePolicy,
                    original_cache_quota_bytes: cacheValues.original_cache_quota_bytes,
                    original_cache_ttl_seconds: cacheValues.original_cache_ttl_seconds,
                  });
                  if (current()) {
                    setName("");
                    onCreated?.(location);
                  }
                })
              }
            >
              登记目录位置
            </Button>
          </div>
          {!isPersonal && (
            <StorageLocationAccessFields
              session={session}
              scope={scope}
              userIds={userIds}
              disabled={busy}
              onScope={setScope}
              onUsers={setUserIds}
            />
          )}
          {roots.data?.length === 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              {hasDesktopGrants
                ? "尚未授权本机文件夹，点击「授权本机文件夹…」选择目录即可原图直读。"
                : "当前 API 没有可用受控根，请由运维配置根映射与只读挂载。"}
            </p>
          )}
          {hasDesktopGrants && (desktopGrants.data?.length ?? 0) > 0 && (
            <div className="mt-4 border-t border-border pt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h4 className="text-sm font-medium text-foreground">已授权本机文件夹</h4>
                <span className="text-xs text-muted-foreground">
                  仅展示不透明句柄，不向页面暴露磁盘路径
                </span>
              </div>
              <ul className="divide-y divide-border text-sm">
                {desktopGrants.data!.map((grant) => (
                  <li
                    key={grant.rootHandle}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">
                        {grant.label || grant.rootHandle}
                      </span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {grant.rootHandle} · r{grant.grantRevision}
                      </span>
                      <Badge variant={grant.status === "active" ? "success" : "warning"}>
                        {grant.status === "active" ? "已授权" : grant.status}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {desktopBridge?.relocateFolder && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void act(async (current) => {
                              const result = await desktopBridge.relocateFolder!(grant.rootHandle);
                              if (!current() || result.cancelled) return;
                              if (!result.ok) {
                                throw new Error(result.error || "重新定位文件夹失败");
                              }
                            })
                          }
                        >
                          重新定位
                        </Button>
                      )}
                      {desktopBridge?.revokeFolder && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => {
                            void confirmDialog({
                              title: `确定撤销「${grant.label || grant.rootHandle}」的访问授权吗？`,
                              description:
                                "撤销后平台将立即停止读取该目录，但不会删除磁盘上的任何原图文件。",
                              confirmLabel: "撤销授权",
                              cancelLabel: "取消",
                              tone: "danger",
                            }).then((confirmed) => {
                              if (!confirmed) return;
                              void act(async (current) => {
                                const result = await desktopBridge.revokeFolder!(grant.rootHandle);
                                if (!current()) return;
                                if (!result.ok) {
                                  throw new Error(result.error || "撤销文件夹授权失败");
                                }
                                if (root === grant.rootHandle) setRoot("");
                              });
                            });
                          }}
                        >
                          撤销授权
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {locationId && showProbe && (
        <div className="my-3 flex flex-wrap gap-2 text-sm">
          <label className="grid gap-1">
            探测节点
            <input
              className={field}
              value={node}
              onChange={(e) => setNode(e.target.value)}
              placeholder="api 或 worker hostname"
            />
          </label>
          <label className="grid gap-1">
            可选样例文件
            <input
              className={field}
              value={sample}
              onChange={(e) => setSample(e.target.value)}
              placeholder="相对位置路径，用于验证 read"
            />
          </label>
        </div>
      )}
      <ul className="divide-y divide-border text-sm">
        {(storageAccessDenied(locations.error) ? undefined : locations.data)?.items
          .filter((l) => l.kind === "filesystem")
          .map((l) => (
            <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0">
                {embeddedDetail ? (
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span>受控目录路径</span>
                    <InfoHint
                      kind="caution"
                      label="查看挂载与重启边界说明"
                      title="挂载与重启要求"
                      items={[
                        "仅登记部署时已挂载的存储根内子目录。",
                        "新增子目录和平台登记无需重启服务。",
                        "新增宿主机挂载通常需重建相关容器，无需重建镜像。",
                      ]}
                    />
                  </span>
                ) : (
                  <span className="block font-medium">
                    {l.name}{" "}
                    <span className="ml-2 text-xs font-normal text-muted-foreground">
                      {l.enabled ? "已启用" : "已停用"}
                    </span>
                  </span>
                )}
                <span className="font-mono mt-1 block break-all text-xs text-foreground">
                  {l.root_handle}/{l.relative_path}
                </span>
              </span>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  setEditing(l);
                  setEditScope(l.scope === "global" ? "global" : "restricted");
                  setEditUsers(l.use_user_ids ?? []);
                }}
              >
                {embeddedDetail ? "配置使用范围" : `配置使用范围 ${l.name}`}
              </Button>
              {showProbe && (
                <Button
                  size="sm"
                  disabled={busy || !l.enabled || !node}
                  onClick={() =>
                    void act(async (current) => {
                      const result = await datasetSourcesApi.probe(l.id, node, sample || undefined);
                      if (current()) setProbe({ name: l.name, result });
                    })
                  }
                >
                  探测位置 {l.name}
                </Button>
              )}
            </li>
          ))}
      </ul>
      {editing && !storageAccessDenied(locations.error) && (
        <div className="mt-4" aria-label={`配置使用范围 ${editing.name}`}>
          <h3 className="text-sm font-medium">{editing.name} · 配置使用范围</h3>
          <StorageLocationAccessFields
            key={editing.id}
            session={session}
            scope={editScope}
            userIds={editUsers}
            disabled={busy}
            onScope={setEditScope}
            onUsers={setEditUsers}
          />
          <p className="my-2 text-xs text-muted-foreground">
            保存会更新位置修订，使旧扫描与登记任务停止继续写入；已登记样本和外部原图保留。撤回人员使用权不撤销既有任务的分配权限。
          </p>
          <div className="flex gap-2">
            <StorageLocationChangeButton
              location={editing}
              payload={{
                expected_revision: editing.config_revision,
                scope: editScope,
                use_user_ids: editUsers,
              }}
              label="预览使用范围变更"
              disabled={busy}
              onApplied={() =>
                act(async (current) => {
                  if (current()) setEditing(null);
                })
              }
              onDenied={() => {
                setEditing(null);
                void client.invalidateQueries({ queryKey: ["filesystem-locations", session] });
              }}
            />
            <Button size="sm" disabled={busy} onClick={() => setEditing(null)}>
              取消使用范围修改
            </Button>
          </div>
        </div>
      )}
      {probe && !storageAccessDenied(locations.error) && (
        <p role="status" className="mt-2 text-xs">
          {probe.name} · {probe.result.node_id} · {probe.result.ok ? "探测成功" : probe.result.code}{" "}
          ·{" "}
          {Object.entries(probe.result.capabilities)
            .map(([k, v]) => `${k}: ${v}`)
            .join("，")}
        </p>
      )}
      {(error || (!locationId && roots.error) || locations.error) && (
        <p role="alert" className="mt-2 text-xs text-status-danger">
          {error || verifiedContentError((!locationId && roots.error) || locations.error)}
        </p>
      )}
    </section>
  );
}
