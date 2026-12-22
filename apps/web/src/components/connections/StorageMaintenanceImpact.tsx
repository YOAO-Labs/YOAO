import { useQuery } from "@tanstack/react-query";
import type {
  StorageLocationOut,
  StorageMaintenanceImpact as Impact,
} from "@/api/generated/types.gen";
import { apiClient } from "@/api/client";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionRevision } from "@/hooks/useSessionGuard";
import { useAuthStore } from "@/stores/authStore";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { cacheBytes } from "@/utils/cachePolicy";
import { storageAccessDenied } from "./storageQueryState";

const IMPACT_BOUNDARY_ITEMS = [
  "责任按保存位置统计，包含在途、失败与退休记录；同一文件可能对应多份责任，数量不是物理对象数，当前用途绑定仅决定后续新分配。",
  "位置配置保存后，旧扫描与登记在后续检查点停止写入，自动同步阻塞；旧完整缓存失配，回收受读租约保护。",
  "停用来源位置会拒绝新的引用原图读取（含完整缓存）；撤回目录使用权不影响既有任务按项目权限读取，已就绪冻结内容独立于源位置保留。",
  "临时输入与来源血缘仅统计当前已记录关系；零数量不能证明无引用，此盘点不提供归档、退役或回收许可。",
] as const;

export function canViewStorageMaintenanceImpact(location: StorageLocationOut, role: string | null) {
  const defaultStorage =
    location.kind === "s3" && location.id === "4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7";
  return (
    role === "super_admin" &&
    (location.kind === "filesystem" || Boolean(location.connection_id) || defaultStorage)
  );
}

export function StorageMaintenanceImpact({
  location,
  active = true,
}: {
  location: StorageLocationOut;
  active?: boolean;
}) {
  const revision = useSessionRevision();
  const { role } = usePermissions();
  if (!canViewStorageMaintenanceImpact(location, role)) {
    return null;
  }
  return (
    <ImpactOwner
      key={`${revision}/${location.id}/${location.config_revision}`}
      location={location}
      active={active}
    />
  );
}

function ImpactOwner({ location, active }: { location: StorageLocationOut; active: boolean }) {
  const session = useAuthStore((state) => state.sessionId);
  const revision = useSessionRevision();
  const query = useQuery({
    queryKey: [
      "storage-maintenance-impact",
      session,
      revision,
      location.id,
      location.config_revision,
    ],
    queryFn: ({ signal }) =>
      apiClient.get<Impact>(`/storage-locations/${location.id}/maintenance-impact`, { signal }),
    enabled: active,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const denied = storageAccessDenied(query.error);
  const changed =
    !!query.data &&
    (query.data.config_revision !== location.config_revision ||
      query.data.location_id !== location.id);
  const data = denied || changed ? undefined : query.data;
  return (
    <section aria-label="维护影响" className="min-w-0 space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h3 className="text-sm font-semibold">维护影响</h3>
          <InfoHint
            kind="caution"
            label="查看维护影响统计口径与边界"
            title="统计口径与维护边界"
            content={`仅统计已保存关系，不读取源文件（位置修订 ${location.config_revision}）。`}
            items={IMPACT_BOUNDARY_ITEMS}
          />
        </div>
        <Button size="sm" disabled={query.isFetching} onClick={() => void query.refetch()}>
          刷新维护盘点
        </Button>
      </div>
      {query.error && (
        <p role="alert" className="text-xs leading-relaxed text-status-danger">
          {data ? "刷新失败，保留上次盘点。" : "无法读取维护盘点。"}
          {verifiedContentError(query.error)}
        </p>
      )}
      {changed && !denied && (
        <p role="alert" className="text-xs text-status-caution">
          位置配置已变化，请关闭并重新打开位置详情后盘点。
        </p>
      )}
      {query.isPending && (
        <p role="status" className="text-xs text-muted-foreground">
          正在盘点已保存的关系…
        </p>
      )}
      {data && <StorageMaintenanceDetails data={data} />}
    </section>
  );
}

export function StorageMaintenanceDetails({ data }: { data: Impact }) {
  const c = data.counts;
  const rows: [string, string][] = c
    ? [
        ["来源", `${c.sources} 个 · 启用 ${c.enabled_sources} · 已注销 ${c.unregistered_sources}`],
        ["业务关系", `${c.datasets} 个数据集 · ${c.projects} 个项目`],
        ["业务样本", `${c.items} 个 · 其中原地引用 ${c.reference_items}`],
        ["任务与标注", `${c.tasks} 个任务 · ${c.annotations} 条标注`],
        ["活动扫描与登记", `${c.active_scans} 个扫描 · ${c.active_registrations} 个预检/登记`],
        ["已启用自动同步", `${c.enabled_schedules} 个来源`],
        [
          "预览记录",
          `就绪 ${c.ready_previews} · 失败 ${c.failed_previews} · ${cacheBytes(c.preview_bytes)}`,
        ],
        [
          "完整原图缓存账本",
          `${c.cache_entries} 条 · ${cacheBytes(c.cache_bytes)} · 有效读租约 ${c.active_cache_read_leases}`,
        ],
        ["可关联临时输入", `活动状态 ${c.active_input_leases} · 待清理 ${c.cleanup_input_leases}`],
        [
          "有位置血缘的冻结版本",
          `就绪 ${c.ready_lineage_versions} · 未完成 ${c.unfinished_lineage_versions}`,
        ],
      ]
    : [];
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground tabular-nums">
        统计于 {new Date(data.measured_at).toLocaleString("zh-CN")}
      </p>
      <section aria-label="保存目标">
        <h4 className="mb-1 text-sm font-medium">保存目标</h4>
        {typeof c?.target_records === "number" ? (
          <>
            <ImpactRows
              rows={[
                ["保存定位责任", `${c.target_records} 条`],
                [
                  "可证明业务关联",
                  `${c.target_related_datasets} 个数据集 · ${c.target_related_projects} 个项目 · ${c.target_related_tasks} 个任务`,
                ],
                ["保存在此的训练记录", `${c.target_versions} 个版本 · ${c.target_runs} 个实验`],
                ["当前用途绑定", `${c.current_bindings} 项`],
              ]}
            />
            <details className="group mt-2">
              <summary className="inline-flex min-h-6 cursor-pointer list-none items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                <Icon
                  name="chevRight"
                  size={12}
                  className="shrink-0 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                />
                <span>查看九用途责任明细</span>
              </summary>
              <div className="pt-1">
                <ImpactRows
                  rows={[
                    ["标注文件", `${c.target_annotations} 条`],
                    ["数据集原件", `${c.target_datasets} 条`],
                    ["训练文件", `${c.target_training} 条`],
                    ["媒体缓存", `${c.target_media_cache} 条`],
                    ["审计归档", `${c.target_audit_archive} 条`],
                    ["导入暂存", `${c.target_import} 条`],
                    ["导出文件", `${c.target_export} 条`],
                    ["头像", `${c.target_avatars} 条`],
                    ["报告附件", `${c.target_bug_reports} 条`],
                  ]}
                />
              </div>
            </details>
            {c.unlocated_targets > 0 && (
              <p className="mt-2 text-xs text-muted-foreground tabular-nums">
                全平台未定位历史责任 {c.unlocated_targets} 条（未归入此位置）。
              </p>
            )}
          </>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">
            保存目标盘点暂不可用，请刷新维护盘点。
          </p>
        )}
      </section>
      <section aria-label="来源关系" className="border-t border-border pt-3">
        <h4 className="mb-1 text-sm font-medium">来源关系</h4>
        <ImpactRows rows={rows} />
      </section>
    </div>
  );
}

function ImpactRows({ rows }: { rows: readonly (readonly [string, string])[] }) {
  return (
    <dl className="divide-y divide-border">
      {rows.map(([label, value]) => (
        <div key={label} className="grid gap-1 py-1.5 sm:grid-cols-[11rem_minmax(0,1fr)] sm:gap-4">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-words text-sm tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
