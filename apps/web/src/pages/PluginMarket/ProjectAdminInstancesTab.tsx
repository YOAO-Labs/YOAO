import { useMemo, type ReactNode } from "react";

import type { ManageablePluginInstanceOut } from "@/api/plugins";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/shadcn/ui/table";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { listStyles } from "@/components/ui/listStyles";
import { SearchInput } from "@/components/ui/SearchInput";

import { resolveBuiltinNotificationIconSrc } from "./officialPluginCatalog";
import { PluginBrandMark } from "./PluginBrandMark";
import {
  EXTENSION_POINT_LABELS,
  RUNTIME_KIND_LABELS,
  STATUS_BADGE_META,
} from "./PluginMarketModals";
import { formatSourceTierBadgeLabel, type GovernanceExtensionFilter } from "./pluginMarketTypes";

export interface TrackedStartJobBanner {
  jobId: string;
  instanceName: string;
  status: string;
  phase: string;
  latestMessage: string | null;
  error: string | null;
}

export interface ProjectAdminInstancesTabProps {
  instances: readonly ManageablePluginInstanceOut[];
  isLoading: boolean;
  isError: boolean;
  errorMessage: string | null;
  isFetching: boolean;
  extFilter: GovernanceExtensionFilter;
  searchQuery: string;
  startingKey: string | null;
  trackedJobBanner?: TrackedStartJobBanner | null;
  onExtChange: (ext: GovernanceExtensionFilter) => void;
  onSearchChange: (q: string) => void;
  onRefresh: () => void;
  onStartInstance: (instance: ManageablePluginInstanceOut) => void;
  onDismissTrackedJob?: () => void;
}

export function ProjectAdminInstancesTab({
  instances,
  isLoading,
  isError,
  errorMessage,
  isFetching,
  extFilter,
  searchQuery,
  startingKey,
  trackedJobBanner,
  onExtChange,
  onSearchChange,
  onRefresh,
  onStartInstance,
  onDismissTrackedJob,
}: ProjectAdminInstancesTabProps): ReactNode {
  const visibleInstances = useMemo(
    () =>
      instances.filter(
        (item) =>
          !(
            item.extension_point === "format_adapter" &&
            (item.source_tier === "builtin" || item.execution_mode === "builtin")
          ),
      ),
    [instances],
  );

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return visibleInstances.filter((item) => {
      if (extFilter !== "all" && item.extension_point !== extFilter) return false;
      if (q) {
        const hay = [
          item.display_name,
          item.plugin_id,
          item.version,
          item.description ?? "",
          ...item.capabilities,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [visibleInstances, extFilter, searchQuery]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="max-w-full overflow-x-auto">
          <SegmentedControl
            aria-label="按扩展点筛选已部署实例"
            value={extFilter}
            onValueChange={(next) => onExtChange((next ?? "all") as GovernanceExtensionFilter)}
          >
            <SegmentedControlItem value="all">全部扩展点</SegmentedControlItem>
            <SegmentedControlItem value="inference">推理服务</SegmentedControlItem>
            <SegmentedControlItem value="trainer">训练器</SegmentedControlItem>
            <SegmentedControlItem value="format_adapter">格式适配器</SegmentedControlItem>
            <SegmentedControlItem value="notification_channel">通知渠道</SegmentedControlItem>
          </SegmentedControl>
        </div>

        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
          <InfoHint
            kind="caution"
            label="查看项目管理员操作权限说明"
            title="权限范围"
            content="项目管理员仅可启动已通过超级管理员部署与安全核验的平台插件实例；新插件部署、资格核验、资产审批、停用与退役操作仅限超级管理员。"
          />
          <SearchInput
            ariaLabel="搜索已部署插件实例"
            placeholder="搜索名称、插件 ID 或能力"
            value={searchQuery}
            onChange={onSearchChange}
            width={240}
          />
          <Button
            type="button"
            size="sm"
            variant="default"
            onClick={onRefresh}
            disabled={isFetching}
          >
            <Icon name="refresh" size={14} className={isFetching ? "animate-spin" : undefined} />
            刷新
          </Button>
        </div>
      </div>

      {trackedJobBanner && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {(trackedJobBanner.status === "queued" || trackedJobBanner.status === "running") && (
              <Spinner className="size-3.5 shrink-0" />
            )}
            <span className="font-medium">容器启动任务 · {trackedJobBanner.instanceName}</span>
            <Badge
              variant={
                trackedJobBanner.status === "succeeded"
                  ? "success"
                  : trackedJobBanner.status === "failed" ||
                      trackedJobBanner.status === "interrupted"
                    ? "danger"
                    : "accent"
              }
            >
              {trackedJobBanner.phase}
            </Badge>
            <span className="text-muted-foreground">
              {trackedJobBanner.error ??
                trackedJobBanner.latestMessage ??
                "正在等待宿主机部署器执行容器启动与健康检查…"}
            </span>
          </div>
          {onDismissTrackedJob &&
            trackedJobBanner.status !== "queued" &&
            trackedJobBanner.status !== "running" && (
              <Button type="button" size="xs" variant="ghost" onClick={onDismissTrackedJob}>
                关闭提示
              </Button>
            )}
        </div>
      )}

      {isLoading ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 border-y border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
        >
          <Spinner className="size-4" />
          正在读取已部署插件实例…
        </div>
      ) : isError ? (
        <div
          role="alert"
          className="flex flex-col items-center gap-2 border-y border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-status-danger"
        >
          <Icon name="warning" size={18} />
          <CopyableError message={errorMessage ?? "无法读取平台插件实例列表"} />
          <Button type="button" size="sm" variant="default" onClick={onRefresh}>
            <Icon name="refresh" size={12} />
            重试加载
          </Button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center gap-2 border-y border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon name="layers" size={20} className="text-muted-foreground" />
          <div className="text-sm font-medium text-foreground">
            {visibleInstances.length === 0 ? "平台尚未部署可管理的后端插件" : "没有匹配的插件实例"}
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            {visibleInstances.length === 0
              ? "请联系超级管理员完成插件部署与核验，随后您可在此按需启动已停用或待启用的实例。"
              : "可尝试切换扩展点筛选或清空搜索关键词。"}
          </p>
        </div>
      ) : (
        <Table containerClassName={listStyles.surface}>
          <TableHeader>
            <TableRow>
              <TableHead>插件实例</TableHead>
              <TableHead>扩展点</TableHead>
              <TableHead>来源与运行方式</TableHead>
              <TableHead>状态</TableHead>
              <TableHead>能力与门禁说明</TableHead>
              <TableHead className="text-right">开启 / 关闭</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.map((item) => {
              const key = `${item.extension_point}:${item.instance_id}`;
              const statusMeta = STATUS_BADGE_META[item.status];
              const isActive = item.status === "active" || item.status === "enabled";
              const isStarting = startingKey === key;
              const isRequiredProtected = isActive && item.can_disable === false;
              const switchTitle = isRequiredProtected
                ? (item.disable_blocker_reason ?? "平台能力依赖此格式，不可停用")
                : isActive
                  ? "停用平台插件仅限超级管理员"
                  : item.can_start
                    ? `开启：${item.display_name}`
                    : (item.start_blocker_reason ?? "等待超级管理员完成部署与核验");

              return (
                <TableRow key={key}>
                  <TableCell>
                    <div className="flex min-w-0 max-w-[280px] items-center gap-2">
                      <PluginBrandMark
                        category={item.extension_point}
                        iconSrc={
                          item.icon_url ??
                          (item.extension_point === "notification_channel"
                            ? resolveBuiltinNotificationIconSrc(item.plugin_id)
                            : null)
                        }
                        size="sm"
                      />
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {item.display_name}
                        </span>
                        <span className="break-all font-mono text-xs text-muted-foreground">
                          {item.plugin_id} · v{item.version} · r{item.revision}
                        </span>
                      </div>
                    </div>
                  </TableCell>

                  <TableCell>
                    <span className="text-sm text-foreground">
                      {EXTENSION_POINT_LABELS[item.extension_point]}
                    </span>
                  </TableCell>

                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={item.source_tier === "official" ? "accent" : "outline"}>
                        {formatSourceTierBadgeLabel(item.source_tier)}
                      </Badge>
                      <Badge variant="default">{RUNTIME_KIND_LABELS[item.execution_mode]}</Badge>
                    </div>
                  </TableCell>

                  <TableCell>
                    <Badge variant={statusMeta.variant} dot={statusMeta.dot}>
                      {statusMeta.label}
                    </Badge>
                  </TableCell>

                  <TableCell>
                    <div className="flex max-w-[320px] flex-col gap-1">
                      {item.capabilities.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {item.capabilities.slice(0, 4).map((cap) => (
                            <Badge key={cap} variant="outline">
                              {cap}
                            </Badge>
                          ))}
                        </div>
                      )}
                      {item.start_blocker_reason && (
                        <span className="text-xs text-muted-foreground">
                          {item.start_blocker_reason}
                        </span>
                      )}
                      {isRequiredProtected && item.disable_blocker_reason && (
                        <span className="text-xs text-muted-foreground">
                          {item.disable_blocker_reason}
                        </span>
                      )}
                    </div>
                  </TableCell>

                  <TableCell className="text-right">
                    <div className="inline-flex items-center justify-end gap-2">
                      <span className="text-xs text-muted-foreground">
                        {isStarting
                          ? "启动中"
                          : isRequiredProtected
                            ? "不可停用"
                            : isActive
                              ? "已开启"
                              : item.can_start
                                ? "已关闭"
                                : "不可开启"}
                      </span>
                      <Switch
                        size="sm"
                        checked={isActive}
                        disabled={!item.can_start || startingKey !== null}
                        aria-label={`开关：${item.display_name}`}
                        title={switchTitle}
                        onCheckedChange={(checked) => {
                          if (checked && item.can_start) {
                            onStartInstance(item);
                          }
                        }}
                      />
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
