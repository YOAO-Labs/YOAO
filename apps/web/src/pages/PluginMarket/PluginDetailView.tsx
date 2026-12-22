import { Hammer, RotateCcw, Rocket, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

import type { PluginDeployJobOut } from "@/api/adminPluginDeployments";
import type { ManageablePluginInstanceOut } from "@/api/plugins";
import MarkdownView from "@/components/markdown/MarkdownView";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { listStyles } from "@/components/ui/listStyles";
import { useElementStyle } from "@/components/ui/useElementStyle";

import { BuiltinFormatVariants, FormatMediaBadges } from "./BuiltinFormatVariants";
import type { PluginContainerDeployTarget } from "./PluginDeployJobViews";
import {
  extractNotificationChannelIdFromManifest,
  extractNotificationConfigFieldsFromManifest,
} from "./NotificationChannelDeployModal";
import { PluginInferenceRuntimeSection } from "./PluginInferenceRuntimeSection";
import { ManualAndOfflineInstallPanel } from "./ManualAndOfflineInstallPanel";
import { NotificationChannelSubscriptionPanel } from "./NotificationChannelSubscriptionPanel";
import {
  EXTENSION_POINT_LABELS,
  RUNTIME_KIND_LABELS,
  STATUS_BADGE_META,
} from "./PluginMarketModals";
import {
  buildRegisterPrefillFromCatalogItem,
  validateThemeContrast,
  type BackendExtensionPoint,
  type InstalledPluginEntry,
  type LocalizedPluginMarkdown,
  type PlatformRegisterPrefill,
  type PluginCategory,
  type PluginDetailTab,
  type PluginDocLocale,
  type PublicBackendPluginStatusItem,
  type StaticCatalogPluginManifest,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";
import { resolveCatalogPluginInspection } from "./urlPluginRegistry";

const CATEGORY_LABELS: Record<PluginCategory, string> = {
  ui_theme: "外观主题",
  workbench_preset: "工作台预设",
  notification_channel: "通知渠道",
  inference: "推理模型",
  trainer: "训练框架",
  format_adapter: "数据格式",
};

function ColorSwatch({ hex }: { hex: string }) {
  const ref = useElementStyle<HTMLSpanElement>({ backgroundColor: hex });
  return (
    <span
      ref={ref}
      aria-hidden="true"
      className="inline-block size-3.5 shrink-0 rounded-xs border border-border align-middle"
    />
  );
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

type PluginDocKind = "readme" | "install";

interface ResolvedPluginDoc {
  locale: PluginDocLocale;
  filename: string;
  content: string;
}

interface PluginRepoBase {
  origin: string;
  rootPrefix: string;
  baseUrl: string;
}

function resolvePluginDoc(
  kind: PluginDocKind,
  locales: LocalizedPluginMarkdown,
  preferredLocale: PluginDocLocale,
): ResolvedPluginDoc | null {
  const zh = locales.zhCn?.trim() || "";
  const en = locales.en?.trim() || "";
  if (!zh && !en) return null;
  const locale: PluginDocLocale =
    preferredLocale === "en" ? (en ? "en" : "zh-CN") : zh ? "zh-CN" : "en";
  const baseName = kind === "readme" ? "README" : "INSTALL";
  return {
    locale,
    filename: locale === "zh-CN" ? `${baseName}.zh-CN.md` : `${baseName}.md`,
    content: locale === "zh-CN" ? zh : en,
  };
}

function resolvePluginRepoBase(item: StaticCatalogPluginManifest): PluginRepoBase | null {
  const candidates = [item.remoteSourceUrl, item.installedFromUrl, item.homepage];
  for (const rawCandidate of candidates) {
    const candidate = rawCandidate?.trim();
    if (!candidate || !/^https?:\/\//i.test(candidate)) continue;

    const ghTree = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/tree\/([^/]+)(?:\/(.*?))?\/?$/.exec(
      candidate,
    );
    if (ghTree) {
      const ref = item.remoteCommitSha || ghTree[2];
      const subPath = (ghTree[3] ?? "").replace(/^\/+|\/+$/g, "");
      const rootPrefix = `/${ghTree[1]}/blob/${ref}/`;
      const basePath = subPath ? `${rootPrefix}${subPath}/` : rootPrefix;
      return {
        origin: "https://github.com",
        rootPrefix,
        baseUrl: `https://github.com${basePath}`,
      };
    }

    const ghRoot = /^https?:\/\/github\.com\/([^/]+\/[^/@#?]+?)(?:\.git)?(?:@([^/#?]+))?\/?$/.exec(
      candidate,
    );
    if (ghRoot) {
      const ref = item.remoteCommitSha || ghRoot[2] || "main";
      const rootPrefix = `/${ghRoot[1]}/blob/${ref}/`;
      return {
        origin: "https://github.com",
        rootPrefix,
        baseUrl: `https://github.com${rootPrefix}`,
      };
    }

    const glTree = /^https?:\/\/gitlab\.com\/(.+?)\/-\/tree\/([^/]+)(?:\/(.*?))?\/?$/.exec(
      candidate,
    );
    if (glTree) {
      const ref = item.remoteCommitSha || glTree[2];
      const subPath = (glTree[3] ?? "").replace(/^\/+|\/+$/g, "");
      const rootPrefix = `/${glTree[1]}/-/blob/${ref}/`;
      const basePath = subPath ? `${rootPrefix}${subPath}/` : rootPrefix;
      return {
        origin: "https://gitlab.com",
        rootPrefix,
        baseUrl: `https://gitlab.com${basePath}`,
      };
    }

    try {
      const parsed = new URL(candidate);
      if (parsed.pathname.endsWith(".json")) {
        const dirPath = parsed.pathname.slice(0, parsed.pathname.lastIndexOf("/") + 1);
        return {
          origin: parsed.origin,
          rootPrefix: "/",
          baseUrl: `${parsed.origin}${dirPath}`,
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

function resolvePluginDocHref(rawHref: string, repoBase: PluginRepoBase | null): string {
  const trimmed = rawHref.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return rawHref;
  }
  if (!repoBase) return rawHref;
  try {
    const resolved = new URL(trimmed, repoBase.baseUrl);
    if (resolved.origin !== repoBase.origin || !resolved.pathname.startsWith(repoBase.rootPrefix)) {
      return rawHref;
    }
    return resolved.toString();
  } catch {
    return rawHref;
  }
}

function parseInAppDocLink(
  rawHref: string,
): { kind: PluginDocKind; locale: PluginDocLocale } | null {
  const pathOnly = rawHref.trim().split(/[?#]/, 1)[0].replace(/^\.\//, "");
  switch (pathOnly) {
    case "README.md":
      return { kind: "readme", locale: "en" };
    case "README.zh-CN.md":
      return { kind: "readme", locale: "zh-CN" };
    case "INSTALL.md":
      return { kind: "install", locale: "en" };
    case "INSTALL.zh-CN.md":
      return { kind: "install", locale: "zh-CN" };
    default:
      return null;
  }
}

interface PluginDocPanelProps {
  kind: PluginDocKind;
  locales: LocalizedPluginMarkdown;
  preferredLocale: PluginDocLocale;
  onLocaleChange: (locale: PluginDocLocale) => void;
  commitSha: string;
  homepage?: string;
  hasRemoteCommit: boolean;
  resolveHref: (href: string) => string;
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
  onOpenSetup: () => void;
  onRefreshRemotePlugin?: () => void;
  refreshingRemotePlugin?: boolean;
}

function PluginDocPanel({
  kind,
  locales,
  preferredLocale,
  onLocaleChange,
  commitSha,
  homepage,
  hasRemoteCommit,
  resolveHref,
  onLinkClick,
  onOpenSetup,
  onRefreshRemotePlugin,
  refreshingRemotePlugin = false,
}: PluginDocPanelProps): ReactNode {
  const resolved = resolvePluginDoc(kind, locales, preferredLocale);
  const hasBothLocales = Boolean(locales.zhCn?.trim() && locales.en?.trim());
  const defaultFilename = kind === "readme" ? "README.md" : "INSTALL.md";

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-(--sc-pad-box-y)">
        <div className="flex flex-wrap items-center gap-2">
          <Icon
            name={kind === "readme" ? "book" : "download"}
            size={14}
            className="text-muted-foreground"
          />
          <span className="font-mono text-xs font-medium text-foreground">
            {resolved?.filename ?? defaultFilename}
          </span>
          {resolved && <Badge variant="default">安全 Markdown 渲染</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {resolved && hasBothLocales && (
            <SegmentedControl
              aria-label="文档语言"
              value={resolved.locale}
              onValueChange={(next) => {
                if (next === "zh-CN" || next === "en") {
                  onLocaleChange(next);
                }
              }}
            >
              <SegmentedControlItem value="zh-CN">简体中文</SegmentedControlItem>
              <SegmentedControlItem value="en">English</SegmentedControlItem>
            </SegmentedControl>
          )}
          <span>
            锁定提交 <span className="font-mono text-foreground">{commitSha}</span>
          </span>
          {homepage && (
            <a
              href={homepage}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-foreground underline underline-offset-2"
            >
              仓库主页
            </a>
          )}
        </div>
      </div>

      {resolved ? (
        <div className="p-(--sc-pad-panel)">
          <MarkdownView
            content={resolved.content}
            resolveHref={resolveHref}
            onLinkClick={onLinkClick}
          />
        </div>
      ) : (
        <div className="flex flex-col items-start gap-3 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y)">
          <div className="flex flex-col gap-1">
            <p className="m-0 text-sm font-medium text-foreground">
              当前版本尚未包含独立的安装文档
            </p>
            <p className="m-0 text-xs text-muted-foreground">
              {hasRemoteCommit
                ? "当前缓存的官方目录提交尚未同步 INSTALL.md / INSTALL.zh-CN.md，可点击「更新」拉取最新仓库内容，或直接前往「部署与启动」完成操作。"
                : "该第三方插件仓库未提供 INSTALL.md / INSTALL.zh-CN.md，可直接前往「部署与启动」查看启用或接入步骤。"}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="default" onClick={onOpenSetup}>
              <Icon name="slidersHorizontal" size={13} />
              前往部署与启动
            </Button>
            {onRefreshRemotePlugin && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={refreshingRemotePlugin}
                onClick={onRefreshRemotePlugin}
              >
                {refreshingRemotePlugin ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <Icon name="refresh" size={13} />
                )}
                更新插件信息
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export interface PluginPowerSwitchState {
  checked: boolean;
  disabled: boolean;
  label: string;
  title: string;
  onToggle: (nextChecked: boolean) => void;
}

export interface PluginDetailViewProps {
  item: StaticCatalogPluginManifest;
  activeTab: PluginDetailTab;
  returnTabLabel: string;
  isManager: boolean;
  isSuperAdmin: boolean;
  backendMatch: PublicBackendPluginStatusItem | null;
  powerSwitch: PluginPowerSwitchState;
  matchingAdminEntries?: readonly InstalledPluginEntry[];
  matchingManageableInstances?: readonly ManageablePluginInstanceOut[];
  startingInstanceKey?: string | null;
  deployerAvailable?: boolean;
  ownedContainerIds?: ReadonlySet<string>;
  recentDeployJobs?: readonly PluginDeployJobOut[];
  deletingDeployJobId?: string | null;
  pruningDeployJobs?: boolean;
  onOpenDeployJob?: (job: PluginDeployJobOut) => void;
  onRetryDeployJob?: (job: PluginDeployJobOut) => void;
  onDeployBuiltImage?: (imageRef: string, job: PluginDeployJobOut) => void;
  onDeleteDeployJob?: (job: PluginDeployJobOut) => void;
  onPruneDeployJobs?: (jobs: readonly PluginDeployJobOut[], scope: "failed" | "all") => void;
  isThemeActive: boolean;
  isPresetInstalled: boolean;
  userChannel: UserNotificationChannelRecord | null;
  onBack: () => void;
  onTabChange: (tab: PluginDetailTab) => void;
  onOpenBind: (channelId: string) => void;
  onSaveChannelBinding?: (
    channelId: string,
    address: Record<string, string | number | boolean>,
    locale: string,
    enableRecommended: boolean,
    secrets?: Record<string, string>,
  ) => void;
  onVerifyChannelAddress?: (channelId: string) => void;
  onUnbindChannel?: (channelId: string) => void;
  onEnableRecommendedChannelEvents?: (channelId: string) => void;
  enablingRecommendedChannel?: boolean;
  onOpenGovernance: (ext: BackendExtensionPoint) => void;
  onOpenEntryDetail?: (entry: InstalledPluginEntry) => void;
  onToggleAdminEntry?: (entry: InstalledPluginEntry, nextChecked: boolean) => void;
  onStartInstance?: (instance: ManageablePluginInstanceOut) => void;
  onOpenRegister: (prefill: PlatformRegisterPrefill) => void;
  onEnableOfficialFormatAdapter?: (
    item: Extract<StaticCatalogPluginManifest, { category: BackendExtensionPoint }>,
  ) => void;
  enablingOfficialFormat?: boolean;
  onOpenDeploy?: (target: PluginContainerDeployTarget) => void;
  onRemoveUrlPlugin?: (catalogId: string) => void;
  onRefreshInferenceRuntime?: () => void;
  onRefreshRemotePlugin?: () => void;
  refreshingRemotePlugin?: boolean;
}

export function PluginDetailView({
  item,
  activeTab,
  returnTabLabel,
  isManager,
  isSuperAdmin,
  backendMatch,
  powerSwitch,
  matchingAdminEntries = [],
  matchingManageableInstances = [],
  startingInstanceKey = null,
  deployerAvailable = false,
  ownedContainerIds,
  recentDeployJobs = [],
  deletingDeployJobId = null,
  pruningDeployJobs = false,
  onOpenDeployJob,
  onRetryDeployJob,
  onDeployBuiltImage,
  onDeleteDeployJob,
  onPruneDeployJobs,
  isThemeActive,
  isPresetInstalled,
  userChannel,
  onBack,
  onTabChange,
  onOpenBind,
  onSaveChannelBinding,
  onVerifyChannelAddress,
  onUnbindChannel,
  onEnableRecommendedChannelEvents,
  enablingRecommendedChannel = false,
  onOpenGovernance,
  onOpenEntryDetail,
  onToggleAdminEntry,
  onStartInstance,
  onOpenRegister,
  onEnableOfficialFormatAdapter,
  enablingOfficialFormat = false,
  onOpenDeploy,
  onRemoveUrlPlugin,
  onRefreshInferenceRuntime,
  onRefreshRemotePlugin,
  refreshingRemotePlugin = false,
}: PluginDetailViewProps): ReactNode {
  const inspection = useMemo(() => resolveCatalogPluginInspection(item), [item]);
  const [docLocale, setDocLocale] = useState<PluginDocLocale>("zh-CN");
  const repoBase = useMemo(() => resolvePluginRepoBase(item), [item]);
  const resolveDocHref = useCallback(
    (href: string) => resolvePluginDocHref(href, repoBase),
    [repoBase],
  );
  const handleDocLinkClick = useCallback(
    (href: string, event: MouseEvent<HTMLAnchorElement>) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      const target = parseInAppDocLink(href);
      if (!target) return;
      const targetLocales =
        target.kind === "readme" ? inspection.readmeLocales : inspection.installLocales;
      const targetContent = target.locale === "zh-CN" ? targetLocales.zhCn : targetLocales.en;
      if (!targetContent?.trim()) return;
      event.preventDefault();
      setDocLocale(target.locale);
      if (activeTab !== target.kind) {
        onTabChange(target.kind);
      }
    },
    [activeTab, inspection.installLocales, inspection.readmeLocales, onTabChange],
  );
  const isPersonalFrontend = item.category === "ui_theme" || item.category === "workbench_preset";
  const isNotif = item.category === "notification_channel";
  const isBuiltinPersonalNotif =
    item.category === "notification_channel" && Boolean(item.backendBinding.builtinPersonalChannel);
  const isBuiltinFormat =
    item.category === "format_adapter" && Boolean(item.backendBinding.builtinFormat);
  const builtinCanDisable = isBuiltinFormat
    ? (backendMatch?.can_disable ?? item.backendBinding.canDisable ?? true)
    : true;
  const builtinRequiredBy = isBuiltinFormat
    ? (backendMatch?.required_by ?? item.backendBinding.requiredBy ?? [])
    : [];
  const builtinBlockerReason = isBuiltinFormat
    ? (backendMatch?.disable_blocker_reason ?? item.backendBinding.disableBlockerReason ?? null)
    : null;
  const builtinMediaTypes = isBuiltinFormat
    ? (backendMatch?.media_types ?? item.backendBinding.mediaTypes ?? [])
    : [];
  const backendActive = backendMatch?.status === "active" || backendMatch?.status === "enabled";
  const showSetupTab = !isNotif || isSuperAdmin;
  const effectiveActiveTab: PluginDetailTab =
    isNotif && !isSuperAdmin && activeTab === "setup"
      ? "subscribe"
      : isBuiltinFormat && activeTab === "install"
        ? "readme"
        : activeTab;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        const openDialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
        if (!openDialog) {
          event.preventDefault();
          onBack();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack]);

  let statusBadge: ReactNode;
  if (item.category === "ui_theme") {
    statusBadge = isThemeActive ? (
      <Badge variant="success" dot>
        个人已开启
      </Badge>
    ) : (
      <Badge variant="outline">个人免审批可用</Badge>
    );
  } else if (item.category === "workbench_preset") {
    statusBadge = isPresetInstalled ? (
      <Badge variant="success" dot>
        已应用到工作台
      </Badge>
    ) : (
      <Badge variant="outline">个人免审批可用</Badge>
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
  } else if (isBuiltinFormat) {
    statusBadge = backendActive ? (
      <Badge variant="success" dot>
        {builtinCanDisable ? "内置已启用" : "内置必需"}
      </Badge>
    ) : (
      <Badge variant="warning" dot>
        内置已停用
      </Badge>
    );
  } else if (backendMatch) {
    const meta = STATUS_BADGE_META[backendMatch.status];
    statusBadge = (
      <Badge variant={meta.variant} dot={meta.dot}>
        {isNotif && !isBuiltinPersonalNotif && !isSuperAdmin
          ? `组织${meta.label}`
          : `平台${meta.label}`}
      </Badge>
    );
  } else {
    statusBadge = (
      <Badge variant="default">
        {isNotif && !isSuperAdmin
          ? "待管理员开通"
          : isBuiltinPersonalNotif
            ? "未开通"
            : "平台未部署"}
      </Badge>
    );
  }

  let usageAction: ReactNode = null;
  if (!isPersonalFrontend) {
    if (isNotif && backendActive && backendMatch) {
      if (effectiveActiveTab !== "subscribe") {
        usageAction = (
          <Button
            type="button"
            size="sm"
            variant={userChannel?.bound ? "default" : "primary"}
            onClick={() =>
              onSaveChannelBinding ? onTabChange("subscribe") : onOpenBind(backendMatch.plugin_id)
            }
          >
            <Icon name="bell" size={13} />
            {userChannel?.bound ? "管理个人接收与订阅" : "绑定我的接收账号"}
          </Button>
        );
      }
    } else if (
      isManager &&
      backendActive &&
      item.backendBinding.projectActionHref &&
      item.backendBinding.projectActionLabel
    ) {
      usageAction = (
        <Link
          to={item.backendBinding.projectActionHref}
          className="inline-flex h-(--sc-ctrl-h-sm) items-center justify-center gap-(--sc-ctrl-gap-sm) rounded-md border border-border bg-card px-(--sc-ctrl-px-sm) text-sm leading-none font-medium text-foreground no-underline hover:bg-accent"
        >
          {item.backendBinding.projectActionLabel}
          <Icon name="arrowRight" size={13} />
        </Link>
      );
    } else if (isSuperAdmin && !isBuiltinFormat && effectiveActiveTab !== "setup") {
      if (item.category === "format_adapter") {
        usageAction = backendActive ? (
          <Button type="button" size="sm" variant="default" onClick={() => onTabChange("setup")}>
            <Icon name="slidersHorizontal" size={13} />
            管理
          </Button>
        ) : item.sourceTier === "official" && onEnableOfficialFormatAdapter ? (
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={enablingOfficialFormat}
            onClick={() => onEnableOfficialFormatAdapter(item)}
          >
            {enablingOfficialFormat ? (
              <Spinner className="size-3.5" />
            ) : (
              <Icon name="play" size={13} />
            )}
            {enablingOfficialFormat ? "启用中…" : "一键启用"}
          </Button>
        ) : backendMatch ? (
          <Button type="button" size="sm" variant="default" onClick={() => onTabChange("setup")}>
            <Icon name="slidersHorizontal" size={13} />
            管理
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => onOpenRegister(buildRegisterPrefillFromCatalogItem(item))}
          >
            <Icon name="upload" size={13} />
            安装格式插件包
          </Button>
        );
      } else {
        usageAction = (
          <Button type="button" size="sm" variant="primary" onClick={() => onTabChange("setup")}>
            <Icon name="slidersHorizontal" size={13} />
            {isNotif ? "前往平台接入" : "前往部署与启动"}
          </Button>
        );
      }
    }
  }

  const validFilesCount = inspection.files.filter((file) => file.status === "valid").length;
  const contrastReport =
    item.category === "ui_theme" ? validateThemeContrast(item.themePayload) : null;

  const canToggleAdminEntry = (
    entry: InstalledPluginEntry,
  ): { allowed: boolean; reason: string } => {
    if (entry.rawStatus === "retired") {
      return { allowed: false, reason: "已退役实例不可开关" };
    }
    const isActive = entry.rawStatus === "active" || entry.rawStatus === "enabled";
    const isInfContainer =
      entry.extensionPoint === "inference" && entry.runtimeKind === "container";
    const runnerOwns =
      isInfContainer && deployerAvailable && Boolean(ownedContainerIds?.has(entry.primaryId));

    if (isActive) {
      if (entry.extensionPoint === "format_adapter" && !entry.canDisable) {
        return {
          allowed: false,
          reason: entry.disableBlockerReason ?? "平台能力依赖此格式，不可停用",
        };
      }
      if (isInfContainer && !runnerOwns) {
        return { allowed: false, reason: "请连接宿主机部署器或使用 CLI 停止该推理容器" };
      }
      return { allowed: true, reason: `关闭：${entry.displayName}` };
    }
    if (entry.extensionPoint === "trainer" && entry.rawStatus === "registered") {
      return { allowed: false, reason: "请先完成断网冒烟资格核验（qualify）" };
    }
    if (isInfContainer) {
      if (entry.rawStatus !== "disabled") {
        return { allowed: false, reason: "请先完成容器首次安装与激活" };
      }
      if (!entry.assetApproved) {
        return { allowed: false, reason: "请先审批模型权重资产清单" };
      }
      if (!runnerOwns) {
        return { allowed: false, reason: "宿主机部署器未在线或未纳管该容器" };
      }
      return { allowed: true, reason: `开启容器：${entry.displayName}` };
    }
    return { allowed: true, reason: `开启：${entry.displayName}` };
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="xs" variant="ghost" onClick={onBack}>
          <Icon name="arrowLeft" size={13} />
          返回{returnTabLabel}
        </Button>

        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {isBuiltinFormat ? (
            <Badge variant="outline">平台进程内内置</Badge>
          ) : item.remoteCommitSha ? (
            <Badge
              variant="accent"
              dot
              title={
                item.remoteSyncedAt
                  ? `提交 ${item.remoteCommitSha.slice(0, 12)} · 同步于 ${item.remoteSyncedAt}`
                  : `提交 ${item.remoteCommitSha.slice(0, 12)}`
              }
            >
              远程仓库已同步
            </Badge>
          ) : (item.category !== "ui_theme" &&
              item.category !== "workbench_preset" &&
              item.isPlatformCustomCatalog) ||
            item.installedFromUrl ? (
            <Badge variant="ai" dot>
              自定义目录插件
            </Badge>
          ) : (
            <Badge variant="outline">内置版本化目录</Badge>
          )}
          <span className="font-mono">{inspection.normalizedSource}</span>
          {!isBuiltinFormat && <CopyValueButton value={inspection.sourceUrl} label="插件源 URL" />}
          {onRefreshRemotePlugin && (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={refreshingRemotePlugin}
              onClick={onRefreshRemotePlugin}
            >
              {refreshingRemotePlugin ? (
                <Spinner className="size-3" />
              ) : (
                <Icon name="refresh" size={12} />
              )}
              远程更新信息
            </Button>
          )}
        </div>
      </div>

      <section className="flex flex-col gap-3 border-b border-border pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="m-0 text-heading font-semibold text-foreground">{item.displayName}</h1>
              <span className="font-mono text-xs text-muted-foreground">v{item.version}</span>
              {statusBadge}
            </div>
            <p className="m-0 max-w-3xl text-sm text-body">{item.summary}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex h-(--sc-ctrl-h-sm) items-center gap-2 rounded-md border border-border bg-card px-(--sc-ctrl-px-sm)">
              <span className="text-xs text-muted-foreground">{powerSwitch.label}</span>
              <Switch
                size="sm"
                checked={powerSwitch.checked}
                disabled={powerSwitch.disabled}
                aria-label={`开关：${item.displayName}`}
                title={powerSwitch.title}
                onCheckedChange={powerSwitch.onToggle}
              />
            </div>

            {((item.category !== "ui_theme" &&
              item.category !== "workbench_preset" &&
              item.isPlatformCustomCatalog) ||
              item.installedFromUrl) &&
              onRemoveUrlPlugin && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => onRemoveUrlPlugin(item.catalogId)}
                >
                  <Icon name="trash" size={13} />
                  从目录移除
                </Button>
              )}
            {usageAction}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
          <span>分类：{CATEGORY_LABELS[item.category]}</span>
          <span>发布方：{item.publisher}</span>
          <span>
            许可证：<span className="font-mono text-foreground">{item.license}</span>
          </span>
          <span>
            执行模型：
            <span className="font-mono text-foreground">
              {isBuiltinPersonalNotif
                ? "builtin_personal"
                : isBuiltinFormat
                  ? "builtin"
                  : inspection.execution}
            </span>
            {isBuiltinPersonalNotif
              ? "（平台内置安全直发 · 零容器部署）"
              : isBuiltinFormat
                ? "（平台进程内内置 · 零容器部署）"
                : isNotif && !isSuperAdmin
                  ? "（组织网关后台投递）"
                  : inspection.needsApproval
                    ? "（需超管审批指纹）"
                    : "（纯数据零代码 · 免审批）"}
          </span>
          <span>
            作用域：
            {isPersonalFrontend
              ? "个人账号隔离生效"
              : isBuiltinPersonalNotif
                ? "个人免部署 · 即填即用"
                : isBuiltinFormat
                  ? "平台内置 · 全局导入导出可用"
                  : isNotif
                    ? "组织开通 · 个人自主订阅"
                    : "平台部署 · 项目按需启用"}
          </span>
        </div>

        {isBuiltinFormat && builtinRequiredBy.length > 0 && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 border-l-2 border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
          >
            <span className="font-medium">
              {builtinBlockerReason ?? "平台能力依赖此格式，不可停用"}
            </span>
            <span className="text-muted-foreground">
              依赖方：
              <span className="font-mono text-foreground">{builtinRequiredBy.join(", ")}</span>
            </span>
          </div>
        )}
      </section>

      <Tabs
        value={effectiveActiveTab}
        activation="manual"
        onValueChange={(next) => onTabChange(next as PluginDetailTab)}
      >
        <TabsList aria-label="插件详情标签页" className="mb-3">
          <TabsTrigger value="readme">
            <Icon name="book" size={13} />
            README 文档
          </TabsTrigger>
          {!isBuiltinFormat && (
            <TabsTrigger value="install">
              <Icon name="download" size={13} />
              安装文档
            </TabsTrigger>
          )}
          <TabsTrigger value="manifest">
            <Icon name="listChecks" size={13} />
            清单与文件检测
            <span className="text-xs tabular-nums text-muted-foreground">
              {validFilesCount}/{inspection.files.length}
            </span>
          </TabsTrigger>
          {isNotif && (
            <TabsTrigger value="subscribe">
              <Icon name="bell" size={13} />
              我的接收与订阅
            </TabsTrigger>
          )}
          {showSetupTab && (
            <TabsTrigger value="setup">
              <Icon name="slidersHorizontal" size={13} />
              {isBuiltinFormat ? "启停与状态" : isNotif ? "平台接入与部署" : "部署与启动"}
            </TabsTrigger>
          )}
        </TabsList>

        <TabsContent value="readme">
          {isBuiltinFormat && <BuiltinFormatVariants variants={backendMatch?.variants} />}
          <PluginDocPanel
            kind="readme"
            locales={inspection.readmeLocales}
            preferredLocale={docLocale}
            onLocaleChange={setDocLocale}
            commitSha={inspection.commitSha}
            homepage={item.homepage}
            hasRemoteCommit={Boolean(item.remoteCommitSha)}
            resolveHref={resolveDocHref}
            onLinkClick={handleDocLinkClick}
            onOpenSetup={() => onTabChange(showSetupTab ? "setup" : "subscribe")}
            onRefreshRemotePlugin={onRefreshRemotePlugin}
            refreshingRemotePlugin={refreshingRemotePlugin}
          />
        </TabsContent>

        {!isBuiltinFormat && (
          <TabsContent value="install">
            <PluginDocPanel
              kind="install"
              locales={inspection.installLocales}
              preferredLocale={docLocale}
              onLocaleChange={setDocLocale}
              commitSha={inspection.commitSha}
              homepage={item.homepage}
              hasRemoteCommit={Boolean(item.remoteCommitSha)}
              resolveHref={resolveDocHref}
              onLinkClick={handleDocLinkClick}
              onOpenSetup={() => onTabChange(showSetupTab ? "setup" : "subscribe")}
              onRefreshRemotePlugin={onRefreshRemotePlugin}
              refreshingRemotePlugin={refreshingRemotePlugin}
            />
          </TabsContent>
        )}

        <TabsContent value="manifest">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2 border-b border-border pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    离线包完整性与执行隔离核验
                  </span>
                  <Badge variant={inspection.needsApproval ? "warning" : "success"} dot>
                    {inspection.needsApproval
                      ? "需超管指纹审批"
                      : isBuiltinFormat
                        ? "平台内置免审批"
                        : "纯数据免审批"}
                  </Badge>
                </div>
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span>整包 SHA-256：</span>
                  <span className="font-mono text-foreground">
                    {inspection.contentHash.slice(0, 16)}…
                  </span>
                  <CopyValueButton value={inspection.contentHash} label="整包 SHA-256" />
                </div>
              </div>
              <p className="m-0 text-xs text-muted-foreground">{inspection.executionSummary}</p>
              <ul className="m-0 flex flex-col gap-1 pl-4 text-xs text-body">
                {inspection.grants.map((grant) => (
                  <li key={grant}>{grant}</li>
                ))}
              </ul>
            </div>

            <div className="flex flex-col gap-2">
              <h2 className="m-0 text-sm font-semibold text-foreground">检测文件清单</h2>
              <Table containerClassName={listStyles.surface}>
                <TableHeader>
                  <TableRow>
                    <TableHead>文件路径</TableHead>
                    <TableHead>检测角色</TableHead>
                    <TableHead>大小</TableHead>
                    <TableHead>校验状态</TableHead>
                    <TableHead>静态核验说明</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {inspection.files.map((file) => (
                    <TableRow key={file.path}>
                      <TableCell>
                        <span className="font-mono text-xs text-foreground">{file.path}</span>
                      </TableCell>
                      <TableCell className="text-xs text-body">
                        {file.roleLabel}
                        {file.required ? "（必需）" : ""}
                      </TableCell>
                      <TableCell className="text-xs tabular-nums text-muted-foreground">
                        {formatByteSize(file.sizeBytes)}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            file.status === "valid"
                              ? "success"
                              : file.status === "missing"
                                ? "danger"
                                : "warning"
                          }
                          dot
                        >
                          {file.status === "valid"
                            ? "核验通过"
                            : file.status === "missing"
                              ? "文件缺失"
                              : "格式错误"}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{file.detail}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-(--sc-pad-box-y)">
                <span className="font-mono text-xs font-medium text-foreground">manifest.json</span>
                <CopyValueButton value={inspection.rawManifestJson} label="清单 JSON" />
              </div>
              <pre className="m-0 overflow-x-auto p-(--sc-pad-panel) font-mono text-xs text-foreground">
                {inspection.rawManifestJson}
              </pre>
            </div>
          </div>
        </TabsContent>

        {isNotif && (
          <TabsContent value="subscribe">
            <div className="flex flex-col gap-4">
              {backendActive && userChannel && onSaveChannelBinding ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-0.5 border-b border-border pb-3">
                    <h2 className="m-0 text-sm font-semibold text-foreground">
                      个人接收地址与事件订阅
                    </h2>
                    <p className="m-0 text-xs text-muted-foreground">
                      绑定您的个人接收地址、发送测试验证消息，并一键开启常用业务提醒。
                    </p>
                  </div>
                  <div className="max-w-2xl">
                    <NotificationChannelSubscriptionPanel
                      channel={userChannel}
                      enablingRecommended={enablingRecommendedChannel}
                      onSaveBinding={onSaveChannelBinding}
                      onVerifyAddress={(id) => onVerifyChannelAddress?.(id)}
                      onUnbind={(id) => onUnbindChannel?.(id)}
                      onEnableRecommended={onEnableRecommendedChannelEvents}
                    />
                  </div>
                </div>
              ) : (
                <div className="flex flex-col items-start gap-3 border-t border-border px-(--sc-pad-empty-x) py-(--sc-pad-empty-y)">
                  <div className="flex flex-col gap-1">
                    <p className="m-0 text-sm font-medium text-foreground">
                      {isBuiltinPersonalNotif
                        ? isSuperAdmin
                          ? `「${item.displayName}」当前处于关闭状态`
                          : `「${item.displayName}」尚未由管理员开启`
                        : isSuperAdmin
                          ? `尚未开通「${item.displayName}」组织通知网关`
                          : `「${item.displayName}」尚未由管理员开通`}
                    </p>
                    <p className="m-0 text-xs text-muted-foreground">
                      {isBuiltinPersonalNotif
                        ? isSuperAdmin
                          ? "该通道为平台内置个人免部署驱动，无需部署容器。打开右上角或「平台接入与部署」中的平台开关后，全体成员即可直接粘贴个人凭据接收提醒。"
                          : "该个人免部署通道已内置于平台，仅需超级管理员一键开启开关（无需部署容器）。开启后您可在此直接填写个人 Webhook 或推送凭据。"
                        : isSuperAdmin
                          ? "请先在「平台接入与部署」完成企业应用网关接入并启用，之后包括您在内的全体成员均可在此绑定个人接收地址。"
                          : "该通知渠道需由超级管理员完成一次组织级应用接入。管理员开通后，您无需部署任何服务，直接在此绑定个人账号即可接收提醒。"}
                    </p>
                  </div>
                  {isSuperAdmin && (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={() => onTabChange("setup")}
                    >
                      <Icon name="slidersHorizontal" size={13} />
                      前往平台接入与部署
                    </Button>
                  )}
                </div>
              )}
            </div>
          </TabsContent>
        )}

        {showSetupTab && (
          <TabsContent value="setup">
            {item.category === "ui_theme" ? (
              contrastReport && (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-sm font-semibold text-foreground">
                        个人主题开关与 WCAG 2.2 对比度实测
                      </span>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        正文 {contrastReport.bodyRatio.toFixed(1)}:1 · 辅助字{" "}
                        {contrastReport.mutedRatio.toFixed(1)}:1 · 输入框边线{" "}
                        {contrastReport.inputBorderRatio.toFixed(1)}:1
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge variant={contrastReport.valid ? "success" : "danger"} dot>
                        {contrastReport.valid ? "WCAG AA 全部达标" : "对比度未达标"}
                      </Badge>
                      <Switch
                        size="sm"
                        checked={powerSwitch.checked}
                        aria-label={`详情页开关：${item.displayName}`}
                        onCheckedChange={powerSwitch.onToggle}
                      />
                    </div>
                  </div>
                  <Table containerClassName={listStyles.surface}>
                    <TableHeader>
                      <TableRow>
                        <TableHead>受控设计令牌</TableHead>
                        <TableHead>颜色预览与色值</TableHead>
                        <TableHead>作用范围</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {Object.entries(item.themePayload.tokens).map(([token, hex]) => (
                        <TableRow key={token}>
                          <TableCell>
                            <span className="font-mono text-xs text-foreground">{token}</span>
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              <ColorSwatch hex={hex} />
                              <span className="font-mono text-xs text-foreground">{hex}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            仅覆盖应用外壳与表单面板语义层，不改写标注画布数据色
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )
            ) : item.category === "workbench_preset" ? (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                  <span className="text-sm font-semibold text-foreground">
                    工作台快捷键覆盖明细与开关
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">{powerSwitch.label}</span>
                    <Switch
                      size="sm"
                      checked={powerSwitch.checked}
                      aria-label={`详情页开关：${item.displayName}`}
                      onCheckedChange={powerSwitch.onToggle}
                    />
                  </div>
                </div>
                <Table containerClassName={listStyles.surface}>
                  <TableHeader>
                    <TableRow>
                      <TableHead>动作标识</TableHead>
                      <TableHead>映射按键</TableHead>
                      <TableHead>生效范围</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {Object.entries(item.presetPayload.commonShortcuts).map(
                      ([action, bindings]) => (
                        <TableRow key={action}>
                          <TableCell>
                            <span className="font-mono text-xs text-foreground">{action}</span>
                          </TableCell>
                          <TableCell>
                            <span className="font-mono text-xs text-foreground">
                              {(bindings ?? [])
                                .map((b) => [...b.modifiers, b.key.toUpperCase()].join("+"))
                                .join(", ")}
                            </span>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            仅写入当前账号个人快捷键偏好，随时可一键关闭恢复默认
                          </TableCell>
                        </TableRow>
                      ),
                    )}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="flex flex-col gap-5">
                <section className="flex flex-col gap-3 border-b border-border pb-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <h2 className="m-0 text-sm font-semibold text-foreground">
                        {isBuiltinPersonalNotif || isBuiltinFormat
                          ? "平台开关控制"
                          : "已部署实例与启停控制"}
                      </h2>
                      <InfoHint
                        kind="help"
                        label="查看实例启停说明"
                        content={
                          isBuiltinPersonalNotif
                            ? "内置个人通道无需容器部署；开启开关后，全体成员即可在「我的接收与订阅」填入个人凭据。"
                            : isBuiltinFormat
                              ? "内置格式随平台进程加载，无需外部部署。停用后将从项目导入导出列表中隐藏；受训练能力依赖的格式不可停用。"
                              : "开关控制平台实例是否对外提供服务；开启后可通过右侧入口在项目或个人设置中使用。"
                        }
                      />
                    </div>
                    {isSuperAdmin && matchingAdminEntries.length > 0 && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => onOpenGovernance(item.backendBinding.extensionPoint)}
                      >
                        在治理总表查看全部
                      </Button>
                    )}
                  </div>

                  {isSuperAdmin ? (
                    matchingAdminEntries.length === 0 ? (
                      <p className="m-0 text-xs text-muted-foreground">
                        {isBuiltinFormat
                          ? "正在同步平台内置格式状态，请稍后刷新查看。"
                          : isBuiltinPersonalNotif
                            ? `当前平台尚未预置「${item.displayName}」的内置通道记录。请先对当前数据库执行最新迁移，之后即可在此一键开启，无需部署容器。`
                            : item.category === "format_adapter"
                              ? `当前尚未启用或安装「${item.displayName}」。官方格式插件支持一键启用，第三方格式插件请在下方安装插件包。`
                              : `当前尚未部署「${item.displayName}」的平台实例。请在下方选择容器部署或端点接入方式完成首次部署。`}
                      </p>
                    ) : (
                      <Table containerClassName={listStyles.surface}>
                        <TableHeader>
                          <TableRow>
                            <TableHead>实例</TableHead>
                            <TableHead>运行方式</TableHead>
                            <TableHead>状态与门禁</TableHead>
                            <TableHead>开关</TableHead>
                            <TableHead className="text-right">高级配置</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {matchingAdminEntries.map((entry) => {
                            const meta = STATUS_BADGE_META[entry.rawStatus];
                            const isActive =
                              entry.rawStatus === "active" || entry.rawStatus === "enabled";
                            const toggleCheck = canToggleAdminEntry(entry);
                            return (
                              <TableRow key={entry.uid}>
                                <TableCell>
                                  <div className="flex flex-col gap-0.5">
                                    <span className="text-sm font-medium text-foreground">
                                      {entry.displayName}
                                    </span>
                                    <span className="font-mono text-xs text-muted-foreground">
                                      {entry.pluginId} · v{entry.version} · r{entry.revision}
                                    </span>
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <Badge variant="default">
                                    {RUNTIME_KIND_LABELS[entry.runtimeKind]}
                                  </Badge>
                                </TableCell>
                                <TableCell>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge variant={meta.variant} dot={meta.dot}>
                                      {meta.label}
                                    </Badge>
                                    {entry.attentionBadge && (
                                      <Badge variant={entry.attentionBadge.variant}>
                                        {entry.attentionBadge.label}
                                      </Badge>
                                    )}
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <div className="inline-flex items-center gap-2">
                                    <Switch
                                      size="sm"
                                      checked={isActive}
                                      disabled={!toggleCheck.allowed}
                                      aria-label={`实例开关：${entry.displayName}`}
                                      title={toggleCheck.reason}
                                      onCheckedChange={(checked) =>
                                        onToggleAdminEntry?.(entry, checked)
                                      }
                                    />
                                    <span className="text-xs text-muted-foreground">
                                      {isActive &&
                                      entry.extensionPoint === "format_adapter" &&
                                      !entry.canDisable
                                        ? "不可停用"
                                        : isActive
                                          ? "已开启"
                                          : "已关闭"}
                                    </span>
                                  </div>
                                </TableCell>
                                <TableCell className="text-right">
                                  {onOpenEntryDetail && (
                                    <Button
                                      type="button"
                                      size="xs"
                                      variant="default"
                                      onClick={() => onOpenEntryDetail(entry)}
                                    >
                                      {entry.extensionPoint === "trainer" &&
                                      entry.rawStatus === "registered"
                                        ? "提交资格核验"
                                        : entry.runtimeKind === "builtin"
                                          ? "查看详情"
                                          : "核验与高级设置"}
                                    </Button>
                                  )}
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    )
                  ) : isManager ? (
                    matchingManageableInstances.length === 0 ? (
                      <p className="m-0 text-xs text-muted-foreground">
                        {isBuiltinFormat
                          ? "正在同步平台内置格式状态，请稍后刷新查看。"
                          : "平台尚未部署该插件实例，请联系超级管理员完成首次部署与安全核验。"}
                      </p>
                    ) : (
                      <Table containerClassName={listStyles.surface}>
                        <TableHeader>
                          <TableRow>
                            <TableHead>实例</TableHead>
                            <TableHead>运行方式</TableHead>
                            <TableHead>状态与启动条件</TableHead>
                            <TableHead className="text-right">开启 / 关闭</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {matchingManageableInstances.map((inst) => {
                            const meta = STATUS_BADGE_META[inst.status];
                            const isActive = inst.status === "active" || inst.status === "enabled";
                            const key = `${inst.extension_point}:${inst.instance_id}`;
                            const isStarting = startingInstanceKey === key;
                            return (
                              <TableRow key={key}>
                                <TableCell>
                                  <div className="flex flex-col gap-0.5">
                                    <span className="text-sm font-medium text-foreground">
                                      {inst.display_name}
                                    </span>
                                    <span className="font-mono text-xs text-muted-foreground">
                                      {inst.plugin_id} · v{inst.version} · r{inst.revision}
                                    </span>
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <Badge variant="default">
                                    {RUNTIME_KIND_LABELS[inst.execution_mode]}
                                  </Badge>
                                </TableCell>
                                <TableCell>
                                  <div className="flex flex-col gap-0.5">
                                    <Badge variant={meta.variant} dot={meta.dot}>
                                      {meta.label}
                                    </Badge>
                                    {inst.start_blocker_reason && (
                                      <span className="text-xs text-muted-foreground">
                                        {inst.start_blocker_reason}
                                      </span>
                                    )}
                                  </div>
                                </TableCell>
                                <TableCell className="text-right">
                                  <div className="inline-flex items-center justify-end gap-2">
                                    <span className="text-xs text-muted-foreground">
                                      {isStarting
                                        ? "启动中"
                                        : isActive && inst.can_disable === false
                                          ? "不可停用"
                                          : isActive
                                            ? "已开启"
                                            : "已关闭"}
                                    </span>
                                    <Switch
                                      size="sm"
                                      checked={isActive}
                                      disabled={!inst.can_start || startingInstanceKey !== null}
                                      aria-label={`实例开关：${inst.display_name}`}
                                      title={
                                        isActive
                                          ? inst.can_disable === false
                                            ? (inst.disable_blocker_reason ??
                                              "平台能力依赖此格式，不可停用")
                                            : "停用平台插件仅限超级管理员"
                                          : (inst.start_blocker_reason ??
                                            `开启：${inst.display_name}`)
                                      }
                                      onCheckedChange={(checked) => {
                                        if (checked && inst.can_start && onStartInstance) {
                                          onStartInstance(inst);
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
                    )
                  ) : (
                    <p className="m-0 text-xs text-muted-foreground">
                      {backendActive
                        ? "该平台插件已开启，可在对应业务页面直接使用。"
                        : "该平台插件尚未开启，请联系管理员启动后使用。"}
                    </p>
                  )}
                </section>

                {item.category === "inference" &&
                  isSuperAdmin &&
                  matchingAdminEntries.length > 0 && (
                    <PluginInferenceRuntimeSection
                      pluginName={item.displayName}
                      entries={matchingAdminEntries}
                      isSuperAdmin={isSuperAdmin}
                      onRefresh={() => onRefreshInferenceRuntime?.()}
                    />
                  )}

                {isSuperAdmin && (
                  <section className="flex flex-col gap-3 border-b border-border pb-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <h2 className="m-0 text-sm font-semibold text-foreground">
                          {isBuiltinPersonalNotif
                            ? "内置免部署通道说明"
                            : isBuiltinFormat
                              ? "进程内内置格式运行时说明"
                              : `部署或接入新实例（${EXTENSION_POINT_LABELS[item.backendBinding.extensionPoint]}）`}
                        </h2>
                        {!isBuiltinFormat && item.category !== "format_adapter" && (
                          <InfoHint
                            kind="help"
                            label="查看部署与接入说明"
                            content="容器拉起、端点探活、训练器清单登记与资格核验均在此页发起。"
                          />
                        )}
                      </div>
                      {!isBuiltinFormat && item.category !== "format_adapter" && (
                        <Link
                          to="/settings/system#plugin-egress-allowlists"
                          className="text-xs text-foreground underline underline-offset-2"
                        >
                          配置系统出网白名单
                        </Link>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {item.category === "inference" && (
                        <>
                          {onOpenDeploy && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                onClick={() =>
                                  onOpenDeploy({
                                    kind: "inference",
                                    catalogId: item.catalogId,
                                    name: item.catalogId.replace(/\./g, "-"),
                                    displayName: item.displayName,
                                    image: item.defaultArtifact,
                                    sourceTier:
                                      item.sourceTier === "builtin" ? "official" : item.sourceTier,
                                  })
                                }
                              >
                                <Icon name="box" size={13} />
                                宿主机容器部署
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="default"
                                onClick={() =>
                                  onOpenDeploy({
                                    kind: "build_image",
                                    catalogId: item.catalogId,
                                    displayName: item.displayName,
                                  })
                                }
                              >
                                <Hammer size={13} />
                                构建容器镜像
                              </Button>
                            </>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant={onOpenDeploy ? "default" : "primary"}
                            onClick={() =>
                              onOpenRegister(buildRegisterPrefillFromCatalogItem(item))
                            }
                          >
                            <Icon name="link" size={13} />
                            HTTP 直连端点接入
                          </Button>
                        </>
                      )}

                      {item.category === "trainer" && (
                        <>
                          {onOpenDeploy && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                onClick={() =>
                                  onOpenDeploy({
                                    kind: "trainer",
                                    catalogId: item.catalogId,
                                    displayName: item.displayName,
                                    image: item.defaultArtifact,
                                    sourceTier:
                                      item.sourceTier === "builtin" ? "official" : item.sourceTier,
                                  })
                                }
                              >
                                <Icon name="box" size={13} />
                                容器自动接入（含断网冒烟核验）
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="default"
                                onClick={() =>
                                  onOpenDeploy({
                                    kind: "build_image",
                                    catalogId: item.catalogId,
                                    displayName: item.displayName,
                                  })
                                }
                              >
                                <Hammer size={13} />
                                构建容器镜像
                              </Button>
                            </>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant={onOpenDeploy ? "default" : "primary"}
                            onClick={() =>
                              onOpenRegister(buildRegisterPrefillFromCatalogItem(item))
                            }
                          >
                            <Icon name="plus" size={13} />
                            手动登记训练器清单
                          </Button>
                        </>
                      )}

                      {item.category === "format_adapter" && isBuiltinFormat && (
                        <div className="flex flex-col gap-2 text-xs text-muted-foreground">
                          <p className="m-0">
                            该数据格式在 YOAO 进程内运行（
                            <span className="font-mono text-foreground">builtin</span>
                            ），无需部署外部容器或配置访问令牌。
                            {builtinMediaTypes.length > 0 && (
                              <>
                                {" "}
                                适用项目模态：
                                <FormatMediaBadges mediaTypes={builtinMediaTypes} />。
                              </>
                            )}
                          </p>
                          {builtinRequiredBy.length > 0 && (
                            <p className="m-0 text-status-caution">
                              {builtinBlockerReason ?? "平台能力依赖此格式，不可停用"}（依赖方：
                              <span className="font-mono">{builtinRequiredBy.join(", ")}</span>）
                            </p>
                          )}
                        </div>
                      )}

                      {item.category === "format_adapter" && !isBuiltinFormat && (
                        <>
                          {item.sourceTier === "official" &&
                            !backendActive &&
                            onEnableOfficialFormatAdapter && (
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={enablingOfficialFormat}
                                onClick={() => onEnableOfficialFormatAdapter(item)}
                              >
                                {enablingOfficialFormat ? (
                                  <Spinner className="size-3.5" />
                                ) : (
                                  <Icon name="play" size={13} />
                                )}
                                {enablingOfficialFormat ? "启用中…" : "一键启用"}
                              </Button>
                            )}
                          <Button
                            type="button"
                            size="sm"
                            variant={
                              item.sourceTier === "official" && !backendActive
                                ? "default"
                                : "primary"
                            }
                            onClick={() =>
                              onOpenRegister(buildRegisterPrefillFromCatalogItem(item))
                            }
                          >
                            <Icon name="upload" size={13} />
                            安装格式插件包
                          </Button>
                        </>
                      )}

                      {item.category === "notification_channel" && isBuiltinPersonalNotif && (
                        <div className="flex flex-col gap-2 text-xs text-muted-foreground">
                          <p className="m-0">
                            该通道使用平台内置的公网 HTTPS 安全直发驱动（
                            <span className="font-mono">builtin_personal</span>），
                            <strong>无需部署容器或外部服务</strong>
                            。只需在上方实例列表中一键开启开关，成员即可在「我的接收与订阅」填入个人凭据并使用。
                          </p>
                          {item.backendBinding.allowlistSettingHint && (
                            <p className="m-0">
                              自建域名或自定义 Webhook 需先在系统出网白名单中放行目标公网域名（
                              <span className="font-mono">
                                {item.backendBinding.allowlistSettingHint}
                              </span>
                              ）。
                            </p>
                          )}
                        </div>
                      )}

                      {item.category === "notification_channel" && !isBuiltinPersonalNotif && (
                        <>
                          {onOpenDeploy && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                onClick={() =>
                                  onOpenDeploy({
                                    kind: "notification_channel",
                                    catalogId: item.catalogId,
                                    channelId:
                                      extractNotificationChannelIdFromManifest(
                                        inspection.rawManifestJson,
                                      ) ??
                                      item.backendBinding.matchPluginIds.find(
                                        (id) => !id.startsWith("yoao-"),
                                      ) ??
                                      item.backendBinding.matchPluginIds[0] ??
                                      item.catalogId.replace(/[^a-z0-9_-]+/gi, "_").toLowerCase(),
                                    displayName: item.displayName,
                                    description: item.summary,
                                    homepage: item.homepage,
                                    image: item.defaultArtifact,
                                    sourceTier:
                                      item.sourceTier === "builtin" ? "official" : item.sourceTier,
                                    configFields:
                                      extractNotificationConfigFieldsFromManifest(
                                        inspection.rawManifestJson,
                                      ) ?? undefined,
                                  })
                                }
                              >
                                <Icon name="box" size={13} />
                                宿主机容器一键部署
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="default"
                                onClick={() =>
                                  onOpenDeploy({
                                    kind: "build_image",
                                    catalogId: item.catalogId,
                                    displayName: item.displayName,
                                  })
                                }
                              >
                                <Hammer size={13} />
                                构建容器镜像
                              </Button>
                            </>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant={onOpenDeploy ? "default" : "primary"}
                            onClick={() =>
                              onOpenRegister(buildRegisterPrefillFromCatalogItem(item))
                            }
                          >
                            <Icon name="link" size={13} />
                            HTTP 直连端点接入
                          </Button>
                        </>
                      )}
                    </div>
                    {item.category === "inference" && (
                      <ManualAndOfflineInstallPanel
                        pluginId={item.catalogId}
                        imageRef={item.defaultArtifact ?? null}
                        onOpenConnectExisting={() =>
                          onOpenRegister(buildRegisterPrefillFromCatalogItem(item))
                        }
                      />
                    )}
                  </section>
                )}

                {isSuperAdmin &&
                  (item.category === "inference" ||
                    item.category === "trainer" ||
                    item.category === "notification_channel") &&
                  recentDeployJobs.length > 0 &&
                  onOpenDeployJob &&
                  (() => {
                    const deletableJobs = recentDeployJobs.filter(
                      (job) =>
                        (job.status === "succeeded" ||
                          job.status === "failed" ||
                          job.status === "interrupted") &&
                        !job.requires_inspection,
                    );
                    const failedDeletableJobs = deletableJobs.filter(
                      (job) => job.status === "failed" || job.status === "interrupted",
                    );
                    const jobBusy = deletingDeployJobId !== null || pruningDeployJobs;
                    return (
                      <section className="flex flex-col gap-2.5 border-b border-border pb-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <h2 className="m-0 text-sm font-semibold text-foreground">
                              当前插件的容器部署与构建记录
                            </h2>
                            <InfoHint
                              kind="help"
                              label="查看部署记录说明"
                              content={`仅展示 ${item.displayName} 的部署与镜像构建记录，可回看实时日志或清理已结束记录。`}
                            />
                          </div>
                          {onPruneDeployJobs && deletableJobs.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {failedDeletableJobs.length > 0 && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="default"
                                  disabled={jobBusy}
                                  onClick={() => onPruneDeployJobs(failedDeletableJobs, "failed")}
                                >
                                  <Trash2 size={12} />
                                  清理失败记录 ({failedDeletableJobs.length})
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={jobBusy}
                                onClick={() => onPruneDeployJobs(deletableJobs, "all")}
                              >
                                清空已结束记录
                              </Button>
                            </div>
                          )}
                        </div>
                        <Table containerClassName={listStyles.surface}>
                          <TableHeader>
                            <TableRow>
                              <TableHead>目标节点</TableHead>
                              <TableHead>阶段 / 状态</TableHead>
                              <TableHead>更新时间</TableHead>
                              <TableHead className="text-right">操作</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {recentDeployJobs.slice(0, 20).map((job) => {
                              const canDelete =
                                (job.status === "succeeded" ||
                                  job.status === "failed" ||
                                  job.status === "interrupted") &&
                                !job.requires_inspection;
                              return (
                                <TableRow key={job.id}>
                                  <TableCell>
                                    <div className="flex flex-col gap-0.5">
                                      <span className="font-mono text-xs font-medium text-foreground">
                                        {job.deployment}
                                        {job.endpoint_host ? ` (${job.endpoint_host})` : ""}
                                      </span>
                                      <span className="font-mono text-xs text-muted-foreground">
                                        {job.id.slice(0, 8)} · {job.action}
                                      </span>
                                    </div>
                                  </TableCell>
                                  <TableCell>
                                    <Badge
                                      variant={
                                        job.status === "succeeded"
                                          ? "success"
                                          : job.status === "failed" || job.status === "interrupted"
                                            ? "danger"
                                            : "accent"
                                      }
                                      dot
                                    >
                                      {job.phase} · {job.status}
                                    </Badge>
                                  </TableCell>
                                  <TableCell className="font-mono text-xs tabular-nums text-muted-foreground">
                                    {(() => {
                                      const ms = Date.parse(job.updated_at);
                                      if (Number.isNaN(ms))
                                        return job.updated_at.slice(0, 19).replace("T", " ");
                                      const d = new Date(ms);
                                      const pad = (n: number) => String(n).padStart(2, "0");
                                      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
                                    })()}
                                  </TableCell>
                                  <TableCell className="text-right">
                                    <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                      {job.action === "build_plugin_image" &&
                                        job.status === "succeeded" &&
                                        typeof job.result?.image === "string" &&
                                        onDeployBuiltImage && (
                                          <Button
                                            type="button"
                                            size="xs"
                                            variant="primary"
                                            onClick={() =>
                                              onDeployBuiltImage(String(job.result!.image), job)
                                            }
                                          >
                                            <Rocket size={12} />
                                            立即部署
                                          </Button>
                                        )}
                                      {(job.status === "failed" || job.status === "interrupted") &&
                                        job.request_summary &&
                                        (job.action === "deploy_inference_container" ||
                                          job.action === "onboard_trainer_container" ||
                                          job.action === "deploy_notification_channel_container" ||
                                          job.action === "build_plugin_image") &&
                                        onRetryDeployJob && (
                                          <Button
                                            type="button"
                                            size="xs"
                                            variant="default"
                                            onClick={() => onRetryDeployJob(job)}
                                          >
                                            <RotateCcw size={12} />
                                            修改重试
                                          </Button>
                                        )}
                                      <Button
                                        type="button"
                                        size="xs"
                                        variant="default"
                                        onClick={() => onOpenDeployJob(job)}
                                      >
                                        查看进度与日志
                                      </Button>
                                      {onDeleteDeployJob && canDelete && (
                                        <Button
                                          type="button"
                                          size="xs"
                                          variant="ghost"
                                          disabled={jobBusy}
                                          aria-label={`删除记录 ${job.id.slice(0, 8)}`}
                                          onClick={() => onDeleteDeployJob(job)}
                                        >
                                          <Trash2 size={12} />
                                          {deletingDeployJobId === job.id ? "删除中" : "删除"}
                                        </Button>
                                      )}
                                    </div>
                                  </TableCell>
                                </TableRow>
                              );
                            })}
                          </TableBody>
                        </Table>
                      </section>
                    );
                  })()}

                {item.backendBinding.cliInstallCommand && (
                  <div className="overflow-hidden rounded-xl border border-border bg-card">
                    <div className="flex items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-(--sc-pad-box-y)">
                      <span className="text-xs font-medium text-foreground">
                        宿主机 CLI 部署命令参考
                      </span>
                      <CopyValueButton
                        value={item.backendBinding.cliInstallCommand}
                        label="CLI 部署命令"
                      />
                    </div>
                    <pre className="m-0 overflow-x-auto p-(--sc-pad-panel) font-mono text-xs text-foreground">
                      {item.backendBinding.cliInstallCommand}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
