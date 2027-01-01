import { useMemo, type ReactNode } from "react";
import { Link } from "react-router-dom";

import type { RemotePluginCatalogResponse } from "@/api/plugins";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { SearchInput } from "@/components/ui/SearchInput";

import { CatalogPluginCard } from "./CatalogPluginCard";
import { resolveBuiltinNotificationIconSrc } from "./officialPluginCatalog";
import { PluginBrandMark } from "./PluginBrandMark";
import type { PluginPowerSwitchState } from "./PluginDetailView";
import {
  formatSourceTierFilterLabel,
  type BackendExtensionPoint,
  type CatalogCategoryFilter,
  type PluginCatalogView as PluginCatalogViewMode,
  type PluginDetailTab,
  type PublicBackendPluginStatusItem,
  type SourceTierFilter,
  type StaticCatalogPluginManifest,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";
import type { CatalogPluginUpdateSummary } from "./pluginUpdateHelpers";

const CATALOG_GRID_CLASS =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,172px),1fr))] gap-3 @6xl:grid-cols-6 [&>article]:row-span-6";

export const CATEGORY_LABELS: Record<CatalogCategoryFilter, string> = {
  all: "全部类型",
  ui_theme: "外观主题",
  workbench_preset: "工作台预设",
  workbench: "工作台插件",
  notification_channel: "通知渠道",
  inference: "推理模型",
  trainer: "训练框架",
  format_adapter: "数据格式",
};

const CATEGORY_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部类型" },
  { value: "ui_theme", label: "外观主题" },
  { value: "workbench_preset", label: "工作台预设" },
  { value: "workbench", label: "工作台插件" },
  { value: "notification_channel", label: "通知渠道" },
  { value: "inference", label: "推理模型" },
  { value: "trainer", label: "训练框架" },
  { value: "format_adapter", label: "数据格式" },
];

const TIER_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部来源层级" },
  { value: "official", label: "官方认证" },
  { value: "third_party", label: "第三方 / 自建" },
];

type DomainGroupKey = "ai" | "formats" | "notifications" | "appearance";

interface DomainGroupMeta {
  key: DomainGroupKey;
  headingId: string;
  title: string;
  description: string;
  categories: readonly StaticCatalogPluginManifest["category"][];
}

const DOMAIN_GROUPS: Readonly<Record<DomainGroupKey, DomainGroupMeta>> = {
  ai: {
    key: "ai",
    headingId: "plugins-domain-ai",
    title: "AI 推理与训练",
    description: "预标注模型服务与在线学习训练框架扩展",
    categories: ["inference", "trainer"],
  },
  formats: {
    key: "formats",
    headingId: "plugins-domain-formats",
    title: "数据与格式扩展",
    description: "外部标注导入与导出格式适配器；内置格式请在系统高级设置中管理",
    categories: ["format_adapter"],
  },
  notifications: {
    key: "notifications",
    headingId: "plugins-domain-notifications",
    title: "通知与协作",
    description: "个人免部署推送与组织级消息通知渠道",
    categories: ["notification_channel"],
  },
  appearance: {
    key: "appearance",
    headingId: "plugins-domain-appearance",
    title: "外观与工作台预设",
    description: "仅对当前账号生效的声明式主题与快捷键预设",
    categories: ["ui_theme", "workbench_preset"],
  },
};

const MANAGER_DOMAIN_ORDER: readonly DomainGroupKey[] = [
  "ai",
  "formats",
  "notifications",
  "appearance",
];

const MEMBER_DOMAIN_ORDER: readonly DomainGroupKey[] = [
  "appearance",
  "notifications",
  "formats",
  "ai",
];

export interface PluginCatalogViewProps {
  pluginView: PluginCatalogViewMode;
  allCatalogCount: number;
  enabledPluginsCount: number;
  workbenchSection?: ReactNode;
  filteredCatalog: readonly StaticCatalogPluginManifest[];
  filteredOrphanBoundChannels: readonly UserNotificationChannelRecord[];
  cat: CatalogCategoryFilter;
  tier: SourceTierFilter;
  q: string;
  filterOpen: boolean;
  onFilterOpenChange: (open: boolean) => void;
  onViewChange: (view: PluginCatalogViewMode) => void;
  onCatChange: (cat: CatalogCategoryFilter) => void;
  onTierChange: (tier: SourceTierFilter) => void;
  onQueryChange: (q: string) => void;
  onClearFilters: () => void;
  isManager: boolean;
  isSuperAdmin: boolean;
  catalogStatusPending: boolean;
  catalogStatusError: boolean;
  catalogStatusErrorMessage: string | null;
  onRetryCatalogStatus: () => void;
  remoteCatalog: RemotePluginCatalogResponse | undefined;
  activeThemePlugin: string | null;
  installedFrontendPlugins: readonly string[];
  userChannels: readonly UserNotificationChannelRecord[];
  resolveBackendMatch: (item: StaticCatalogPluginManifest) => PublicBackendPluginStatusItem | null;
  resolvePowerSwitch: (item: StaticCatalogPluginManifest) => PluginPowerSwitchState;
  onOpenDetail: (catalogId: string, tab?: PluginDetailTab) => void;
  onOpenBind: (channelId: string) => void;
  onEnableOfficialFormatAdapter: (
    item: Extract<StaticCatalogPluginManifest, { category: BackendExtensionPoint }>,
  ) => void;
  enablingOfficialFormatId: string | null;
  onInstallFormatAdapter: (
    item?: Extract<StaticCatalogPluginManifest, { category: BackendExtensionPoint }>,
  ) => void;
  resolveUpdateSummary?: (item: StaticCatalogPluginManifest) => CatalogPluginUpdateSummary | null;
  updatingInstallationId?: string | null;
  onQuickUpdateInstallation?: (installationId: string, displayName: string) => void;
  onOpenUpdateInstallation?: (installationId: string) => void;
  safeReturnTo?: string | null;
}

export function PluginCatalogView({
  pluginView,
  allCatalogCount,
  enabledPluginsCount,
  workbenchSection,
  filteredCatalog,
  filteredOrphanBoundChannels,
  cat,
  tier,
  q,
  filterOpen,
  onFilterOpenChange,
  onViewChange,
  onCatChange,
  onTierChange,
  onQueryChange,
  onClearFilters,
  isManager,
  isSuperAdmin,
  catalogStatusPending,
  catalogStatusError,
  catalogStatusErrorMessage,
  onRetryCatalogStatus,
  remoteCatalog,
  activeThemePlugin,
  installedFrontendPlugins,
  userChannels,
  resolveBackendMatch,
  resolvePowerSwitch,
  onOpenDetail,
  onOpenBind,
  onEnableOfficialFormatAdapter,
  enablingOfficialFormatId,
  onInstallFormatAdapter,
  resolveUpdateSummary,
  updatingInstallationId = null,
  onQuickUpdateInstallation,
  onOpenUpdateInstallation,
  safeReturnTo,
}: PluginCatalogViewProps): ReactNode {
  const hasCatalogFilters = cat !== "all" || tier !== "all" || q.trim().length > 0;
  const catalogFilterCount = Number(cat !== "all") + Number(tier !== "all");

  const orderedDomainSections = useMemo(() => {
    const order = isManager ? MANAGER_DOMAIN_ORDER : MEMBER_DOMAIN_ORDER;
    return order
      .map((key) => {
        const meta = DOMAIN_GROUPS[key];
        const items = filteredCatalog.filter((item) => meta.categories.includes(item.category));
        const orphans = key === "notifications" ? filteredOrphanBoundChannels : [];
        const total = items.length + orphans.length;
        return { meta, items, orphans, total };
      })
      .filter((section) => {
        if (section.total > 0) return true;
        return (
          section.meta.key === "formats" &&
          isSuperAdmin &&
          cat === "format_adapter" &&
          pluginView === "catalog"
        );
      });
  }, [isManager, isSuperAdmin, filteredCatalog, filteredOrphanBoundChannels, cat, pluginView]);

  const totalVisibleItems = filteredCatalog.length + filteredOrphanBoundChannels.length;

  const renderCatalogCard = (item: StaticCatalogPluginManifest) => {
    const backendMatch = resolveBackendMatch(item);
    const powerSwitch = resolvePowerSwitch(item);
    const isThemeActive = item.category === "ui_theme" && activeThemePlugin === item.catalogId;
    const isPresetInstalled =
      item.category === "workbench_preset" && installedFrontendPlugins.includes(item.catalogId);
    const userChannel =
      item.category === "notification_channel"
        ? userChannels.find((ch) => item.backendBinding.matchPluginIds.includes(ch.channel_id))
        : undefined;
    const updateSummary = resolveUpdateSummary ? resolveUpdateSummary(item) : null;
    const updatingPlugin = Boolean(
      updatingInstallationId && updateSummary?.primaryInstallationId === updatingInstallationId,
    );
    const handleCardUpdate =
      updateSummary && updateSummary.primaryInstallationId
        ? () => {
            const instId = updateSummary.primaryInstallationId!;
            if (updateSummary.canDirectUpdateSingle && onQuickUpdateInstallation) {
              onQuickUpdateInstallation(instId, item.displayName);
            } else if (updateSummary.updatableCount > 1) {
              onOpenDetail(item.catalogId, "configure");
            } else if (onOpenUpdateInstallation) {
              onOpenUpdateInstallation(instId);
            } else {
              onOpenDetail(item.catalogId, "configure");
            }
          }
        : undefined;

    return (
      <CatalogPluginCard
        key={item.catalogId}
        item={item}
        categoryLabel={CATEGORY_LABELS[item.category]}
        isManager={isManager}
        isSuperAdmin={isSuperAdmin}
        backendMatch={backendMatch}
        powerSwitch={powerSwitch}
        isThemeActive={isThemeActive}
        isPresetInstalled={isPresetInstalled}
        userChannel={userChannel ?? null}
        onOpenDetail={(tab) => onOpenDetail(item.catalogId, tab)}
        onOpenBind={onOpenBind}
        onEnableOfficialFormatAdapter={(fmtItem) => onEnableOfficialFormatAdapter(fmtItem)}
        enablingOfficialFormat={enablingOfficialFormatId === item.catalogId}
        onInstallFormatAdapter={(fmtItem) => onInstallFormatAdapter(fmtItem)}
        updateSummary={updateSummary}
        updatingPlugin={updatingPlugin}
        onUpdatePlugin={handleCardUpdate}
      />
    );
  };

  const renderOrphanChannelCard = (ch: UserNotificationChannelRecord) => (
    <article
      key={ch.channel_id}
      className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-(--sc-pad-panel)"
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <PluginBrandMark
              category="notification_channel"
              iconSrc={resolveBuiltinNotificationIconSrc(ch.channel_id)}
              size="md"
            />
            <h3 className="m-0 truncate text-sm font-semibold text-foreground">
              {ch.display_name}
            </h3>
          </div>
          <Badge variant={ch.verified_at ? "success" : "warning"} dot>
            {ch.verified_at ? "已核验绑定" : "已绑定待核验"}
          </Badge>
        </div>
        <p className="m-0 text-xs text-muted-foreground">
          已开启 {ch.enabled_event_count} / {ch.total_event_count}{" "}
          类通知事件推送；绑定信息仅向本人投递。
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <Link
          to="/settings/notifications"
          className="text-xs text-foreground underline underline-offset-2"
        >
          按事件配置开关
        </Link>
        <Button
          type="button"
          size="xs"
          variant="default"
          aria-label={`管理接收地址：${ch.display_name}`}
          onClick={() => onOpenBind(ch.channel_id)}
        >
          管理接收地址
        </Button>
      </div>
    </article>
  );

  return (
    <div className="flex flex-col gap-3">
      {safeReturnTo && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2 text-xs text-muted-foreground">
          <span>完成格式插件启用或安装后，可直接返回刚才的项目页面。</span>
          <Link
            to={safeReturnTo}
            className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2 hover:text-primary"
          >
            <Icon name="arrowLeft" size={12} />
            返回原项目
          </Link>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="max-w-full overflow-x-auto">
            <SegmentedControl
              aria-label="插件视图"
              value={pluginView}
              onValueChange={(next) => {
                if (next === "catalog" || next === "enabled") {
                  onViewChange(next);
                }
              }}
            >
              <SegmentedControlItem value="catalog">
                插件目录
                <span className="font-sans text-xs tabular-nums text-muted-foreground">
                  {allCatalogCount}
                </span>
              </SegmentedControlItem>
              <SegmentedControlItem value="enabled">
                已启用
                <span className="font-sans text-xs tabular-nums text-muted-foreground">
                  {enabledPluginsCount}
                </span>
              </SegmentedControlItem>
            </SegmentedControl>
          </div>

          {remoteCatalog?.cached && remoteCatalog.commit_sha && (
            <Badge variant="accent" dot className="font-mono">
              YOAO-Plugins@{remoteCatalog.commit_sha.slice(0, 7)}
            </Badge>
          )}
        </div>

        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
          {isSuperAdmin && cat === "format_adapter" && (
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => onInstallFormatAdapter()}
            >
              <Icon name="upload" size={12} />
              安装格式插件包
            </Button>
          )}
          <SearchInput
            ariaLabel={pluginView === "enabled" ? "搜索已启用插件" : "搜索插件目录"}
            placeholder="搜索名称、能力或发布方"
            value={q}
            onChange={onQueryChange}
            width={240}
          />
          <FilterPanel
            open={filterOpen}
            onOpenChange={onFilterOpenChange}
            trigger={<FilterTrigger count={catalogFilterCount} />}
            title="筛选插件"
            className="w-72"
            footer={
              hasCatalogFilters ? (
                <div className="flex justify-end">
                  <Button type="button" size="sm" variant="ghost" onClick={onClearFilters}>
                    清除筛选条件
                  </Button>
                </div>
              ) : undefined
            }
          >
            <div className="flex flex-col gap-3">
              <FilterCombobox
                label="插件类型"
                placeholder="全部类型"
                options={CATEGORY_FILTER_OPTIONS}
                value={cat}
                emptyValue="all"
                onValueChange={(next) => onCatChange((next ?? "all") as CatalogCategoryFilter)}
                className="w-full"
              />
              <FilterCombobox
                label="来源层级"
                placeholder="全部来源层级"
                options={TIER_FILTER_OPTIONS}
                value={tier}
                emptyValue="all"
                onValueChange={(next) => onTierChange((next ?? "all") as SourceTierFilter)}
                className="w-full"
              />
            </div>
          </FilterPanel>
        </div>
      </div>

      {hasCatalogFilters && (
        <div className="flex flex-wrap items-center gap-1.5">
          {cat !== "all" && (
            <ActiveFilterChip
              label="类型"
              value={CATEGORY_LABELS[cat]}
              onClick={() => onFilterOpenChange(true)}
              onRemove={() => onCatChange("all")}
            />
          )}
          {tier !== "all" && (
            <ActiveFilterChip
              label="来源"
              value={formatSourceTierFilterLabel(tier)}
              onClick={() => onFilterOpenChange(true)}
              onRemove={() => onTierChange("all")}
            />
          )}
          {q.trim() && (
            <ActiveFilterChip label="关键词" value={q.trim()} onRemove={() => onQueryChange("")} />
          )}
          <Button type="button" size="xs" variant="ghost" onClick={onClearFilters}>
            清除筛选条件
          </Button>
        </div>
      )}

      {workbenchSection}
      {catalogStatusPending ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
        >
          <Spinner className="size-4" />
          正在读取插件市场与平台能力状态…
        </div>
      ) : catalogStatusError ? (
        <div
          role="alert"
          className="flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-status-danger"
        >
          <Icon name="warning" size={18} />
          <CopyableError message={catalogStatusErrorMessage ?? "无法读取平台插件启用摘要"} />
          <Button type="button" size="sm" variant="default" onClick={onRetryCatalogStatus}>
            <Icon name="refresh" size={12} />
            重试加载
          </Button>
        </div>
      ) : !workbenchSection && pluginView === "enabled" && enabledPluginsCount === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center gap-2.5 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon name="brush" size={24} className="text-muted-foreground" />
          <div className="text-sm font-medium text-foreground">尚未启用任何插件</div>
          <p className="m-0 max-w-md text-xs text-muted-foreground">
            可在插件目录开启主题、快捷键预设或绑定通知账号，或在详情页连接与启动平台扩展。
          </p>
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => {
              onCatChange("all");
              onViewChange("catalog");
            }}
          >
            浏览插件目录
          </Button>
        </div>
      ) : !workbenchSection && totalVisibleItems === 0 && orderedDomainSections.length === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon name="search" size={22} className="text-muted-foreground" />
          <div className="text-sm font-medium text-foreground">
            {q.trim()
              ? `没有匹配「${q.trim()}」的插件`
              : pluginView === "enabled"
                ? "当前筛选条件下没有匹配的已启用插件"
                : "当前筛选条件下没有匹配的插件"}
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            可尝试放宽类型与来源筛选，或清空搜索词查看全部插件。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {isSuperAdmin && cat === "format_adapter" && (
              <Button
                type="button"
                size="sm"
                variant="primary"
                onClick={() => onInstallFormatAdapter()}
              >
                <Icon name="upload" size={12} />
                安装格式插件包
              </Button>
            )}
            <Button type="button" size="sm" variant="default" onClick={onClearFilters}>
              清除筛选条件
            </Button>
          </div>
        </div>
      ) : (
        <div className="@container flex flex-col gap-6">
          {orderedDomainSections.map((section, idx) => (
            <section
              key={section.meta.key}
              aria-labelledby={section.meta.headingId}
              className={
                idx > 0 ? "flex flex-col gap-3 border-t border-border pt-6" : "flex flex-col gap-3"
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h2
                    id={section.meta.headingId}
                    className="m-0 text-sm font-semibold text-foreground"
                  >
                    {section.meta.title}
                  </h2>
                  <span className="font-sans text-xs tabular-nums text-muted-foreground">
                    {section.total}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="m-0 text-xs text-muted-foreground">{section.meta.description}</p>
                  {section.meta.key === "formats" && isSuperAdmin && (
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      onClick={() => onInstallFormatAdapter()}
                    >
                      <Icon name="upload" size={12} />
                      安装格式插件包
                    </Button>
                  )}
                </div>
              </div>

              {section.total > 0 ? (
                <div className={CATALOG_GRID_CLASS}>
                  {section.items.map(renderCatalogCard)}
                  {section.orphans.map(renderOrphanChannelCard)}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3 py-2 text-xs text-muted-foreground">
                  <span>当前筛选条件下暂无外部格式插件，可直接上传或从链接安装格式插件包。</span>
                </div>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
