import { ArrowUpCircle } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";

import { FormatMediaBadges } from "./BuiltinFormatVariants";
import { PluginBrandMark } from "./PluginBrandMark";
import type { PluginPowerSwitchState } from "./PluginDetailView";
import { STATUS_BADGE_META } from "./PluginMarketModals";
import {
  formatSourceTierBadgeLabel,
  type BackendExtensionPoint,
  type PluginDetailTab,
  type PublicBackendPluginStatusItem,
  type StaticCatalogPluginManifest,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";
import type { CatalogPluginUpdateSummary } from "./pluginUpdateHelpers";

function PluginCapabilities({
  item,
  channelMode,
}: {
  item: StaticCatalogPluginManifest;
  channelMode: string | null;
}) {
  const label = channelMode ?? `${item.capabilities.length} 项能力`;
  if (!item.capabilities.length) return channelMode;
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`${label}，查看全部能力：${item.displayName}`}
        className="relative inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center gap-0.5 rounded-md text-xs leading-none text-body hover:text-foreground hover:underline"
      >
        {label}
        <Icon name="chevDown" size={12} />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={12}
        className="max-w-[calc(100vw-24px)] text-xs"
      >
        <PopoverTitle className="text-sm wrap-anywhere">{item.displayName}</PopoverTitle>
        <ul className="mt-1 list-disc space-y-1 ps-4 text-body">
          {item.capabilities.map((cap) => (
            <li key={cap} className="wrap-anywhere">
              {cap}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

export function CatalogPluginCard({
  item,
  categoryLabel,
  isManager,
  isSuperAdmin,
  backendMatch,
  powerSwitch,
  isThemeActive,
  isPresetInstalled,
  userChannel,
  onOpenDetail,
  onOpenBind,
  onEnableOfficialFormatAdapter,
  enablingOfficialFormat = false,
  onInstallFormatAdapter,
  updateSummary = null,
  updatingPlugin = false,
  onUpdatePlugin,
}: {
  item: StaticCatalogPluginManifest;
  categoryLabel: string;
  isManager: boolean;
  isSuperAdmin: boolean;
  backendMatch: PublicBackendPluginStatusItem | null;
  powerSwitch: PluginPowerSwitchState;
  isThemeActive: boolean;
  isPresetInstalled: boolean;
  userChannel: UserNotificationChannelRecord | null;
  onOpenDetail: (tab?: PluginDetailTab) => void;
  onOpenBind: (channelId: string) => void;
  onEnableOfficialFormatAdapter?: (
    item: Extract<StaticCatalogPluginManifest, { category: BackendExtensionPoint }>,
  ) => void;
  enablingOfficialFormat?: boolean;
  onInstallFormatAdapter?: (
    item: Extract<StaticCatalogPluginManifest, { category: BackendExtensionPoint }>,
  ) => void;
  updateSummary?: CatalogPluginUpdateSummary | null;
  updatingPlugin?: boolean;
  onUpdatePlugin?: () => void;
}): ReactNode {
  const isPersonalFrontend = item.category === "ui_theme" || item.category === "workbench_preset";
  const isNotif = item.category === "notification_channel";
  const isFormatAdapter = item.category === "format_adapter";
  const channelMode = isNotif
    ? item.backendBinding.builtinPersonalChannel
      ? "个人免部署"
      : "组织内置"
    : null;
  const suffix = channelMode && `（${channelMode}）`;
  const name =
    suffix && item.displayName.endsWith(suffix)
      ? item.displayName.slice(0, -suffix.length)
      : item.displayName;
  const backendActive = backendMatch?.status === "active" || backendMatch?.status === "enabled";
  const formatMediaTypes = isFormatAdapter
    ? ((backendMatch?.media_types?.length
        ? backendMatch.media_types
        : item.backendBinding.mediaTypes) ?? [])
    : [];

  let statusBadge: ReactNode;
  if (item.category === "ui_theme") {
    statusBadge = isThemeActive ? (
      <Badge variant="success" dot>
        个人已开启
      </Badge>
    ) : (
      <Badge variant="outline">个人免审批</Badge>
    );
  } else if (item.category === "workbench_preset") {
    statusBadge = isPresetInstalled ? (
      <Badge variant="success" dot>
        已应用到工作台
      </Badge>
    ) : (
      <Badge variant="outline">个人免审批</Badge>
    );
  } else if (isNotif && userChannel?.bound) {
    statusBadge = (
      <Badge
        variant={
          userChannel.verified_at && userChannel.enabled_event_count > 0 ? "success" : "warning"
        }
        dot
      >
        {!userChannel.verified_at
          ? "待核验地址"
          : userChannel.enabled_event_count > 0
            ? `已订阅 ${userChannel.enabled_event_count} 项`
            : "已绑定 · 未选事件"}
      </Badge>
    );
  } else if (isFormatAdapter) {
    if (backendActive) {
      statusBadge = (
        <Badge variant="success" dot>
          已启用
        </Badge>
      );
    } else if (backendMatch) {
      const meta = STATUS_BADGE_META[backendMatch.status];
      statusBadge = (
        <Badge variant={meta.variant} dot={meta.dot}>
          {meta.label}
        </Badge>
      );
    } else {
      statusBadge = (
        <Badge variant="default">{item.sourceTier === "official" ? "未启用" : "未安装"}</Badge>
      );
    }
  } else if (backendMatch) {
    const meta = STATUS_BADGE_META[backendMatch.status];
    statusBadge = (
      <Badge variant={meta.variant} dot={meta.dot}>
        {isNotif && !item.backendBinding.builtinPersonalChannel && !isSuperAdmin
          ? `组织${meta.label}`
          : `平台${meta.label}`}
      </Badge>
    );
  } else {
    statusBadge = (
      <Badge variant="default">
        {isNotif && !isSuperAdmin
          ? "待管理员开通"
          : item.backendBinding.builtinPersonalChannel || item.backendBinding.builtinOrgChannel
            ? "未开通"
            : "平台未部署"}
      </Badge>
    );
  }

  const hasActiveUpdate = Boolean(updateSummary && updateSummary.activeUpdateCount > 0);
  const hasPendingInspectionUpdate = Boolean(
    updateSummary && updateSummary.pendingInspectionCount > 0,
  );
  const updatableCount = updateSummary?.updatableCount ?? 0;
  const hasAvailableUpdate = updatableCount > 0;
  const updateTargetTitle = updateSummary?.targetVersionLabel
    ? updatableCount > 1
      ? `${updatableCount} 个运行实例可更新（${updateSummary.targetVersionLabel}）`
      : `运行实例可更新至 ${updateSummary.targetVersionLabel}`
    : updatableCount > 1
      ? `${updatableCount} 个运行实例发现上游更新`
      : "运行实例发现上游更新";

  let usageAction: ReactNode = null;
  if (
    isSuperAdmin &&
    (hasAvailableUpdate || hasActiveUpdate || hasPendingInspectionUpdate) &&
    onUpdatePlugin
  ) {
    usageAction = (
      <Button
        type="button"
        size="xs"
        variant={updateSummary?.canDirectUpdateSingle && !hasActiveUpdate ? "primary" : "default"}
        disabled={updatingPlugin || hasActiveUpdate}
        aria-label={`${
          updatingPlugin || hasActiveUpdate
            ? "更新中"
            : updateSummary?.canDirectUpdateSingle
              ? "一键更新"
              : "查看更新"
        }：${item.displayName}`}
        onClick={onUpdatePlugin}
      >
        {updatingPlugin || hasActiveUpdate ? (
          <Spinner className="size-3" />
        ) : (
          <ArrowUpCircle size={12} aria-hidden="true" />
        )}
        {updatingPlugin || hasActiveUpdate
          ? "更新中…"
          : updateSummary?.canDirectUpdateSingle
            ? "一键更新"
            : "查看更新"}
      </Button>
    );
  } else if (isFormatAdapter) {
    if (isSuperAdmin) {
      if (backendActive) {
        usageAction = (
          <Button
            type="button"
            size="xs"
            variant="default"
            aria-label={`管理：${item.displayName}`}
            onClick={() => onOpenDetail("configure")}
          >
            管理
          </Button>
        );
      } else if (item.sourceTier === "official" && onEnableOfficialFormatAdapter) {
        usageAction = (
          <Button
            type="button"
            size="xs"
            variant="primary"
            disabled={enablingOfficialFormat}
            aria-label={`一键启用：${item.displayName}`}
            onClick={() => onEnableOfficialFormatAdapter(item)}
          >
            {enablingOfficialFormat ? (
              <Spinner className="size-3" />
            ) : (
              <Icon name="play" size={12} />
            )}
            {enablingOfficialFormat ? "启用中…" : "一键启用"}
          </Button>
        );
      } else if (backendMatch) {
        usageAction = (
          <Button
            type="button"
            size="xs"
            variant="default"
            aria-label={`管理：${item.displayName}`}
            onClick={() => onOpenDetail("configure")}
          >
            管理
          </Button>
        );
      } else if (onInstallFormatAdapter) {
        usageAction = (
          <Button
            type="button"
            size="xs"
            variant="primary"
            aria-label={`安装格式插件包：${item.displayName}`}
            onClick={() => onInstallFormatAdapter(item)}
          >
            安装格式插件包
          </Button>
        );
      }
    }
  } else if (isNotif && backendActive && backendMatch) {
    usageAction = (
      <Button
        type="button"
        size="xs"
        variant={userChannel?.bound ? "default" : "primary"}
        aria-label={`${userChannel?.bound ? "管理个人绑定" : "绑定我的账号"}：${item.displayName}`}
        onClick={() => onOpenBind(backendMatch.plugin_id)}
      >
        {userChannel?.bound ? "管理绑定" : "绑定账号"}
      </Button>
    );
  } else if (
    !isPersonalFrontend &&
    isManager &&
    backendActive &&
    item.backendBinding.projectActionHref &&
    item.backendBinding.projectActionLabel
  ) {
    usageAction = (
      <Link
        to={item.backendBinding.projectActionHref}
        className="inline-flex h-(--sc-ctrl-h-xs) items-center justify-center rounded-md border border-border bg-card px-(--sc-ctrl-px-xs) text-xs leading-none font-medium text-foreground no-underline hover:bg-accent"
      >
        {item.backendBinding.projectActionLabel}
      </Link>
    );
  } else if (!isPersonalFrontend && isSuperAdmin) {
    const setupLabel = isNotif
      ? item.backendBinding.builtinOrgChannel
        ? "配置凭据"
        : "开启通道"
      : "部署与启动";
    usageAction = (
      <Button
        type="button"
        size="xs"
        variant="default"
        aria-label={`${setupLabel}：${item.displayName}`}
        onClick={() => onOpenDetail("configure")}
      >
        {setupLabel}
      </Button>
    );
  }

  return (
    <article className="relative isolate grid min-w-0 grid-cols-1 grid-rows-subgrid gap-y-1.5 rounded-xl border border-border bg-card px-(--sc-pad-box-x) py-(--sc-pad-box-y) hover:border-strong">
      <div className="flex items-center gap-1.5">
        <PluginBrandMark
          category={item.category}
          iconSrc={item.brandIconSrc ?? backendMatch?.icon_url ?? null}
        />
        <button
          type="button"
          title={item.displayName}
          aria-label={item.displayName}
          className="flex min-w-0 items-center self-stretch text-start text-sm font-semibold text-foreground after:absolute after:inset-0 hover:underline"
          onClick={() => onOpenDetail("overview")}
        >
          <span className="line-clamp-2 text-balance wrap-anywhere break-keep">{name}</span>
        </button>
      </div>
      <div className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1">
          <Badge variant={item.sourceTier === "official" ? "accent" : "outline"}>
            {formatSourceTierBadgeLabel(item.sourceTier)}
          </Badge>
          <span className="min-w-0 truncate" title={item.publisher}>
            {item.publisher}
          </span>
        </span>
        <span className="min-w-0 shrink-0 truncate font-mono" title={item.version}>
          v{item.version}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-0.5 text-xs [&_[data-slot=badge]]:gap-0.5 [&_[data-slot=badge]]:px-1">
        <div className="flex flex-wrap items-center gap-1">
          {statusBadge}
          {isSuperAdmin && hasActiveUpdate ? (
            <Badge variant="accent" title="实例正在执行受控更新">
              <Spinner className="size-2.5" />
              更新中
            </Badge>
          ) : isSuperAdmin && hasPendingInspectionUpdate ? (
            <Badge variant="warning" title="原更新任务待核查，请打开详情查看">
              <ArrowUpCircle size={11} aria-hidden="true" />
              待核查
            </Badge>
          ) : isSuperAdmin && hasAvailableUpdate ? (
            <Badge
              variant={updateSummary?.hasIncompatibleUpdate ? "warning" : "accent"}
              title={updateTargetTitle}
            >
              <ArrowUpCircle size={11} aria-hidden="true" />
              可更新
            </Badge>
          ) : null}
        </div>
        <div className="relative flex min-h-(--sc-ctrl-h-xs) shrink-0 items-center gap-1 text-body">
          {powerSwitch.label}
          <Switch
            size="sm"
            className="relative after:absolute after:-inset-y-1.5 after:inset-x-0"
            checked={powerSwitch.checked}
            disabled={powerSwitch.disabled}
            aria-label={`开关：${item.displayName}`}
            title={powerSwitch.title}
            onCheckedChange={powerSwitch.onToggle}
          />
        </div>
      </div>
      <p className="line-clamp-3 self-start text-xs wrap-anywhere text-body">{item.summary}</p>
      <div className="flex flex-wrap items-center justify-between gap-0.5 text-xs text-muted-foreground">
        {isFormatAdapter && formatMediaTypes.length > 0 ? (
          <FormatMediaBadges mediaTypes={formatMediaTypes} />
        ) : (
          categoryLabel
        )}
        <PluginCapabilities item={item} channelMode={channelMode} />
      </div>
      <div className="relative flex flex-wrap items-center justify-between gap-1 border-t border-border pt-1.5">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="-ms-(--sc-ctrl-px-xs-icon)"
          aria-label={`详情：${item.displayName}`}
          onClick={() => onOpenDetail("overview")}
        >
          <Icon name="book" size={12} />
          详情
        </Button>
        {usageAction}
      </div>
    </article>
  );
}
