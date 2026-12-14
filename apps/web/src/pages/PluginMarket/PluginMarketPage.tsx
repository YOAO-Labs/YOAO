import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  adminFormatAdaptersApi,
  type RegisterFormatAdapterRequest,
} from "@/api/adminFormatAdapters";
import { adminInferencePluginsApi } from "@/api/adminInferencePlugins";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { authApi, type CustomThemePluginPreference } from "@/api/auth";
import { ApiError } from "@/api/client";
import { notificationChannelsApi } from "@/api/notificationChannels";
import { pluginsApi } from "@/api/plugins";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { Page, PageHeader } from "@/components/layout/Page";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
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
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon, type IconName } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { ROLE_LABELS } from "@/constants/roles";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";

import { applyDeclarativeThemeStyle, customPrefToCatalogItem } from "./ActiveThemePluginHost";
import { OFFICIAL_PLUGIN_CATALOG } from "./officialPluginCatalog";
import { PluginDetailView } from "./PluginDetailView";
import { PluginCardCover } from "./PluginCardCover";
import {
  EXTENSION_POINT_LABELS,
  GovernanceConfirmDialog,
  GovernanceInstanceDetailModal,
  NotificationChannelBindModal,
  PartialSourceAlert,
  RUNTIME_KIND_LABELS,
  RegisterPlatformPluginModal,
  STATUS_BADGE_META,
  type GovernanceConfirmKind,
} from "./PluginMarketModals";
import {
  ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
  ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
  ADMIN_TRAINER_PLUGINS_QUERY_KEY,
  CUSTOM_URL_PLUGINS_QUERY_KEY,
  INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
  PERSONAL_PLUGIN_PREFS_QUERY_KEY,
  PLUGIN_CATALOG_STATUS_QUERY_KEY,
  PLUGIN_MARKET_URL_DEFAULTS,
  USER_NOTIFICATION_CHANNELS_QUERY_KEY,
  normalizeInstalledPlugins,
  pluginMarketUrlCodec,
  usePluginMarketActor,
  type BackendExtensionPoint,
  type CatalogCategoryFilter,
  type FormatAdapterPluginRecord,
  type GovernanceExtensionFilter,
  type InstalledPluginEntry,
  type LifecycleGroupFilter,
  type NotificationChannelAdminRecord,
  type PersonalPluginPreferencesState,
  type PluginCategory,
  type PluginDetailTab,
  type PluginMarketTab,
  type PublicBackendPluginStatusItem,
  type RuntimeModeFilter,
  type SourceTierFilter,
  type StaticCatalogPluginManifest,
  type TrainerPluginRecord,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";
import { UrlPluginInstallModal } from "./UrlPluginInstallModal";

const CATEGORY_LABELS: Record<CatalogCategoryFilter, string> = {
  all: "全部类型",
  ui_theme: "外观主题",
  workbench_preset: "工作台预设",
  notification_channel: "通知渠道",
  inference: "推理模型",
  trainer: "训练框架",
  format_adapter: "数据格式",
};

const CATEGORY_ICONS: Record<PluginCategory, IconName> = {
  ui_theme: "brush",
  workbench_preset: "slidersHorizontal",
  notification_channel: "bell",
  inference: "bot",
  trainer: "listStart",
  format_adapter: "layers",
};

const TIER_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部来源层级" },
  { value: "official", label: "官方认证" },
  { value: "third_party", label: "第三方 / 自建" },
];

const MODE_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部运行方式" },
  { value: "direct", label: "HTTP 直连" },
  { value: "container", label: "受管容器" },
  { value: "local_process", label: "本地隔离进程" },
];

const STATUS_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部生命周期状态" },
  { value: "active", label: "已启用" },
  { value: "pending_gate", label: "待门禁核验 / 已预留" },
  { value: "disabled", label: "已停用" },
];

const DEFAULT_PERSONAL_PREFS: PersonalPluginPreferencesState = {
  active_theme_plugin: null,
  installed_frontend_plugins: [],
};

export interface PluginMarketPageProps {
  showValidationDemoInRegister?: boolean;
}

export function PluginMarketPage({
  showValidationDemoInRegister = false,
}: PluginMarketPageProps = {}): ReactNode {
  const actor = usePluginMarketActor();
  const isSuperAdmin = actor.role === "super_admin";
  const isManager = isSuperAdmin || actor.role === "project_admin";
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const { state: url, patch: patchUrl } = useUrlFilterState({
    codec: pluginMarketUrlCodec,
    defaults: PLUGIN_MARKET_URL_DEFAULTS,
  });

  const activeTab: PluginMarketTab =
    !isSuperAdmin && url.tab === "governance" ? "catalog" : url.tab;

  useEffect(() => {
    if (!isSuperAdmin && url.tab === "governance") {
      patchUrl({ tab: "catalog" });
    }
  }, [isSuperAdmin, url.tab, patchUrl]);

  const [filterOpen, setFilterOpen] = useState(false);
  const [politeNotice, setPoliteNotice] = useState("");
  const [approvedAssetIds, setApprovedAssetIds] = useState<ReadonlySet<string>>(() => new Set());
  const [quiescedRevisions, setQuiescedRevisions] = useState<Record<string, number>>({});
  const [probingUid, setProbingUid] = useState<string | null>(null);
  const [probeMessages, setProbeMessages] = useState<Record<string, string>>({});
  const [confirmState, setConfirmState] = useState<{
    entry: InstalledPluginEntry;
    kind: GovernanceConfirmKind;
  } | null>(null);

  const catalogStatusQ = useQuery({
    queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY,
    queryFn: () => pluginsApi.getCatalogStatus() as Promise<PublicBackendPluginStatusItem[]>,
    staleTime: 60_000,
  });

  const personalPrefsKey = PERSONAL_PLUGIN_PREFS_QUERY_KEY(actor.userId);
  const personalPrefsQ = useQuery({
    queryKey: personalPrefsKey,
    queryFn: async (): Promise<PersonalPluginPreferencesState> => {
      const prefs = await authApi.getPreferences();
      return {
        active_theme_plugin: prefs.ui?.active_theme_plugin ?? null,
        installed_frontend_plugins: prefs.ui?.installed_frontend_plugins ?? [],
        custom_url_plugins: prefs.ui?.custom_url_plugins ?? [],
      };
    },
    staleTime: 60_000,
  });

  const customUrlPluginsKey = CUSTOM_URL_PLUGINS_QUERY_KEY(actor.userId);
  const customUrlPluginsQ = useQuery({
    queryKey: customUrlPluginsKey,
    queryFn: async (): Promise<StaticCatalogPluginManifest[]> => [],
    staleTime: 60_000,
  });

  const userChannelsKey = USER_NOTIFICATION_CHANNELS_QUERY_KEY(actor.userId);
  const userChannelsQ = useQuery({
    queryKey: userChannelsKey,
    queryFn: async (): Promise<UserNotificationChannelRecord[]> => {
      const items = await notificationChannelsApi.listUserChannels();
      return items.map((item) => ({
        channel_id: item.channel_id,
        display_name: item.display_name,
        description: item.description ?? null,
        homepage: item.homepage ?? null,
        source_tier: item.source_tier === "official" ? "official" : "third_party",
        status: item.status === "active" ? "active" : "disabled",
        capabilities: item.capabilities ?? [],
        address_schema:
          (item.address_schema as unknown as UserNotificationChannelRecord["address_schema"]) ?? {
            type: "object",
            properties: {},
            required: [],
          },
        bound: Boolean(item.bound),
        address: (item.address ?? null) as UserNotificationChannelRecord["address"],
        locale: item.locale ?? "zh-CN",
        verified_at: item.verified_at ?? null,
        updated_at: item.updated_at ?? null,
        enabled_event_count: 0,
        total_event_count: 0,
      }));
    },
    staleTime: 60_000,
  });

  const inferenceAdminQ = useQuery({
    queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
    queryFn: () => adminInferencePluginsApi.list(),
    staleTime: 60_000,
    enabled: isSuperAdmin,
  });

  const trainerAdminQ = useQuery({
    queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY,
    queryFn: async (): Promise<TrainerPluginRecord[]> => {
      const items = await adminTrainerPluginsApi.list(true);
      return items.map((item) => {
        const snapshot = (item.capabilities_snapshot ?? {}) as Record<string, unknown>;
        const tasks = Array.isArray(snapshot.supported_tasks)
          ? snapshot.supported_tasks.map(String)
          : [];
        const archs = Array.isArray(snapshot.architectures) ? snapshot.architectures.length : 0;
        return {
          ...(item as unknown as TrainerPluginRecord),
          supported_tasks: tasks,
          architectures_count: archs,
        };
      });
    },
    staleTime: 60_000,
    enabled: isSuperAdmin,
  });

  const formatAdminQ = useQuery({
    queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
    queryFn: async (): Promise<FormatAdapterPluginRecord[]> => {
      const items = await adminFormatAdaptersApi.list(true);
      return items.map((item) => ({
        ...(item as unknown as FormatAdapterPluginRecord),
        artifact: null,
      }));
    },
    staleTime: 60_000,
    enabled: isSuperAdmin,
  });

  const channelAdminQ = useQuery({
    queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
    queryFn: async (): Promise<NotificationChannelAdminRecord[]> => {
      const items = await notificationChannelsApi.listAdmin(true);
      return items as unknown as NotificationChannelAdminRecord[];
    },
    staleTime: 60_000,
    enabled: isSuperAdmin,
  });

  const personalPrefs = personalPrefsQ.data ?? DEFAULT_PERSONAL_PREFS;
  const persistedUrlThemes = useMemo(
    () => (personalPrefs.custom_url_plugins ?? []).map(customPrefToCatalogItem),
    [personalPrefs.custom_url_plugins],
  );
  const sessionUrlPlugins = useMemo(() => customUrlPluginsQ.data ?? [], [customUrlPluginsQ.data]);
  const allCatalogItems = useMemo(() => {
    const seen = new Set<string>();
    const combined: StaticCatalogPluginManifest[] = [];
    for (const item of [...persistedUrlThemes, ...sessionUrlPlugins, ...OFFICIAL_PLUGIN_CATALOG]) {
      if (!seen.has(item.catalogId)) {
        seen.add(item.catalogId);
        combined.push(item);
      }
    }
    return combined;
  }, [persistedUrlThemes, sessionUrlPlugins]);
  const userChannels = useMemo(() => userChannelsQ.data ?? [], [userChannelsQ.data]);
  const backendStatuses = useMemo(() => catalogStatusQ.data ?? [], [catalogStatusQ.data]);

  useEffect(() => {
    const activeThemeId = personalPrefs.active_theme_plugin;
    const themeManifest = allCatalogItems.find(
      (item): item is Extract<StaticCatalogPluginManifest, { category: "ui_theme" }> =>
        item.category === "ui_theme" && item.catalogId === activeThemeId,
    );
    applyDeclarativeThemeStyle(themeManifest?.themePayload ?? null);
  }, [personalPrefs.active_theme_plugin, allCatalogItems]);

  const installedEntries = useMemo(() => {
    if (!isSuperAdmin) return [];
    return normalizeInstalledPlugins({
      inference: inferenceAdminQ.data ?? [],
      trainers: trainerAdminQ.data ?? [],
      formats: formatAdminQ.data ?? [],
      channels: channelAdminQ.data ?? [],
      approvedInferenceAssetIds: approvedAssetIds,
      quiescedInferenceRevisions: quiescedRevisions,
    });
  }, [
    isSuperAdmin,
    inferenceAdminQ.data,
    trainerAdminQ.data,
    formatAdminQ.data,
    channelAdminQ.data,
    approvedAssetIds,
    quiescedRevisions,
  ]);

  const resolveBackendMatch = (
    item: StaticCatalogPluginManifest,
  ): PublicBackendPluginStatusItem | null => {
    if (item.category === "ui_theme" || item.category === "workbench_preset") return null;
    return (
      backendStatuses.find(
        (status) =>
          status.extension_point === item.backendBinding.extensionPoint &&
          item.backendBinding.matchPluginIds.includes(status.plugin_id),
      ) ?? null
    );
  };

  const persistPersonalPrefs = async (next: PersonalPluginPreferencesState, successMsg: string) => {
    const previous = queryClient.getQueryData<PersonalPluginPreferencesState>(personalPrefsKey);
    queryClient.setQueryData(personalPrefsKey, next);
    try {
      await authApi.updatePreferences({
        ui: {
          active_theme_plugin: next.active_theme_plugin,
          installed_frontend_plugins: [...next.installed_frontend_plugins],
          custom_url_plugins: [...(next.custom_url_plugins ?? [])],
        },
      });
      setPoliteNotice(successMsg);
      pushToast({ msg: successMsg, kind: "success" });
    } catch (err) {
      if (previous) queryClient.setQueryData(personalPrefsKey, previous);
      const errMsg = err instanceof Error ? err.message : "偏好保存失败，请重试";
      pushToast({ msg: errMsg, kind: "error" });
    }
  };

  const toggleThemePlugin = (catalogId: string) => {
    const manifest = allCatalogItems.find((item) => item.catalogId === catalogId);
    const disabling = personalPrefs.active_theme_plugin === catalogId;
    const nextInstalled = disabling
      ? personalPrefs.installed_frontend_plugins.filter((id) => id !== catalogId)
      : Array.from(new Set([...personalPrefs.installed_frontend_plugins, catalogId]));
    const next: PersonalPluginPreferencesState = {
      ...personalPrefs,
      active_theme_plugin: disabling ? null : catalogId,
      installed_frontend_plugins: nextInstalled,
    };
    const msg = disabling
      ? `已停用个人主题「${manifest?.displayName ?? catalogId}」，已恢复系统默认外观`
      : `已为当前账号启用主题「${manifest?.displayName ?? catalogId}」`;
    void persistPersonalPrefs(next, msg);
  };

  const togglePresetPlugin = (catalogId: string) => {
    const manifest = allCatalogItems.find((item) => item.catalogId === catalogId);
    const installed = personalPrefs.installed_frontend_plugins.includes(catalogId);
    const next: PersonalPluginPreferencesState = {
      ...personalPrefs,
      installed_frontend_plugins: installed
        ? personalPrefs.installed_frontend_plugins.filter((id) => id !== catalogId)
        : [...personalPrefs.installed_frontend_plugins, catalogId],
    };
    const msg = installed
      ? `已移除个人工作台预设「${manifest?.displayName ?? catalogId}」`
      : `已应用个人工作台预设「${manifest?.displayName ?? catalogId}」`;
    void persistPersonalPrefs(next, msg);
  };

  const upsertCustomUrlPlugin = (manifest: StaticCatalogPluginManifest) => {
    queryClient.setQueryData<StaticCatalogPluginManifest[]>(customUrlPluginsKey, (prev = []) => [
      manifest,
      ...prev.filter((item) => item.catalogId !== manifest.catalogId),
    ]);
  };

  const handleInstallUrlPersonalTheme = (pref: CustomThemePluginPreference) => {
    const existingCustom = personalPrefs.custom_url_plugins ?? [];
    const nextCustom = [pref, ...existingCustom.filter((c) => c.plugin_id !== pref.plugin_id)];
    const nextInstalled = Array.from(
      new Set([...personalPrefs.installed_frontend_plugins, pref.plugin_id]),
    );
    const next: PersonalPluginPreferencesState = {
      active_theme_plugin: pref.plugin_id,
      installed_frontend_plugins: nextInstalled,
      custom_url_plugins: nextCustom,
    };
    patchUrl({ installUrl: "", plugin: pref.plugin_id, pTab: "readme" }, { replace: false });
    void persistPersonalPrefs(next, `已从 URL 安装并启用个人主题「${pref.display_name}」`);
  };

  const handlePreviewUrlCatalogPlugin = (manifest: StaticCatalogPluginManifest) => {
    upsertCustomUrlPlugin(manifest);
    patchUrl({ installUrl: "", plugin: manifest.catalogId, pTab: "readme" }, { replace: false });
    const msg = `已载入插件「${manifest.displayName}」的清单与 README 预览`;
    setPoliteNotice(msg);
  };

  const handleRemoveUrlPlugin = (catalogId: string) => {
    const target = allCatalogItems.find((item) => item.catalogId === catalogId);
    queryClient.setQueryData<StaticCatalogPluginManifest[]>(customUrlPluginsKey, (prev = []) =>
      prev.filter((item) => item.catalogId !== catalogId),
    );
    const nextCustom = (personalPrefs.custom_url_plugins ?? []).filter(
      (item) => item.plugin_id !== catalogId,
    );
    const next: PersonalPluginPreferencesState = {
      active_theme_plugin:
        personalPrefs.active_theme_plugin === catalogId ? null : personalPrefs.active_theme_plugin,
      installed_frontend_plugins: personalPrefs.installed_frontend_plugins.filter(
        (id) => id !== catalogId,
      ),
      custom_url_plugins: nextCustom,
    };
    patchUrl({ plugin: "", pTab: "readme" });
    void persistPersonalPrefs(next, `已移除 URL 插件「${target?.displayName ?? catalogId}」`);
  };

  const handleSaveChannelBinding = async (
    channelId: string,
    address: Record<string, string | number | boolean>,
    locale: string,
  ) => {
    try {
      await notificationChannelsApi.upsertBinding(channelId, { address, locale });
      await queryClient.invalidateQueries({ queryKey: userChannelsKey });
      const msg = `已保存个人通知渠道「${channelId}」接收地址`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "保存接收地址失败，请检查字段格式",
        kind: "error",
      });
    }
  };

  const handleVerifyChannelAddress = async (channelId: string) => {
    try {
      const res = await notificationChannelsApi.verifyAddress(channelId);
      queryClient.setQueryData<UserNotificationChannelRecord[]>(userChannelsKey, (prev = []) =>
        prev.map((ch) =>
          ch.channel_id === channelId
            ? {
                ...ch,
                verified_at: res.verified_at ?? new Date().toISOString(),
                rate_limited_seconds: 0,
              }
            : ch,
        ),
      );
      const msg = `验证消息已投递，渠道「${channelId}」地址核验通过`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        queryClient.setQueryData<UserNotificationChannelRecord[]>(userChannelsKey, (prev = []) =>
          prev.map((ch) =>
            ch.channel_id === channelId ? { ...ch, rate_limited_seconds: 60 } : ch,
          ),
        );
        pushToast({ msg: "测试验证触发频率限制，请稍候倒计时结束后重试", kind: "warning" });
        return;
      }
      pushToast({
        msg: err instanceof Error ? err.message : "测试验证消息发送失败",
        kind: "error",
      });
    }
  };

  const handleUnbindChannel = async (channelId: string) => {
    try {
      await notificationChannelsApi.deleteBinding(channelId);
      await queryClient.invalidateQueries({ queryKey: userChannelsKey });
      patchUrl({ bind: "" });
      const msg = `已解除个人通知渠道「${channelId}」绑定`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "解除绑定失败，请稍后重试",
        kind: "error",
      });
    }
  };

  const mutateEntryStatus = async (
    entry: InstalledPluginEntry,
    action: "enable" | "disable" | "retire" | "cancel_prepared",
  ) => {
    try {
      if (entry.extensionPoint === "inference") {
        if (action === "enable") {
          await adminInferencePluginsApi.activateDirect(entry.primaryId, entry.revision);
        } else if (action === "disable") {
          await adminInferencePluginsApi.disable(entry.primaryId, entry.revision);
        } else if (action === "cancel_prepared") {
          await adminInferencePluginsApi.cancelPrepared(entry.primaryId, entry.revision);
        } else {
          await adminInferencePluginsApi.retire(entry.primaryId, entry.revision);
        }
        await queryClient.invalidateQueries({ queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY });
      } else if (entry.extensionPoint === "trainer") {
        if (action === "enable") {
          await adminTrainerPluginsApi.enable(entry.primaryId, entry.revision);
        } else if (action === "disable") {
          await adminTrainerPluginsApi.disable(entry.primaryId, entry.revision);
        } else {
          await adminTrainerPluginsApi.retire(entry.primaryId, entry.revision);
        }
        await queryClient.invalidateQueries({ queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY });
      } else if (entry.extensionPoint === "format_adapter") {
        if (action === "enable") {
          await adminFormatAdaptersApi.activate(entry.primaryId, entry.revision);
        } else if (action === "disable") {
          await adminFormatAdaptersApi.disable(entry.primaryId, entry.revision);
        } else {
          await adminFormatAdaptersApi.retire(entry.primaryId, entry.revision);
        }
        await queryClient.invalidateQueries({ queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY });
      } else {
        if (action === "enable") {
          await notificationChannelsApi.enableAdmin(entry.primaryId, entry.revision);
        } else if (action === "disable") {
          await notificationChannelsApi.disableAdmin(entry.primaryId, entry.revision);
        } else {
          await notificationChannelsApi.retireAdmin(entry.primaryId, entry.revision);
        }
        await queryClient.invalidateQueries({ queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY });
      }
      await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
      const msg =
        action === "enable"
          ? `已启用插件「${entry.displayName}」`
          : action === "disable"
            ? `已停用插件「${entry.displayName}」`
            : action === "cancel_prepared"
              ? `已取消预留安装「${entry.displayName}」`
              : `已永久退役插件「${entry.displayName}」，访问令牌密文已清除`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        refreshGovernance();
        pushToast({
          msg: "插件状态或修订版本已被其他操作更新，已自动刷新最新数据，请确认后重试。",
          kind: "warning",
        });
        return;
      }
      pushToast({
        msg: err instanceof Error ? err.message : "插件状态变更失败，请稍后重试",
        kind: "error",
      });
    }
  };

  const filteredCatalog = useMemo(() => {
    const query = url.q.trim().toLowerCase();
    return allCatalogItems.filter((item) => {
      if (url.cat !== "all" && item.category !== url.cat) return false;
      if (url.tier !== "all" && item.sourceTier !== url.tier) return false;
      if (query) {
        const hay = [
          item.displayName,
          item.catalogId,
          item.publisher,
          item.summary,
          ...item.capabilities,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }, [allCatalogItems, url.cat, url.tier, url.q]);

  const myEnabledItems = useMemo(() => {
    const personalCatalogItems = allCatalogItems.filter((item) => {
      if (item.category === "ui_theme") {
        return personalPrefs.active_theme_plugin === item.catalogId;
      }
      if (item.category === "workbench_preset") {
        return personalPrefs.installed_frontend_plugins.includes(item.catalogId);
      }
      return false;
    });
    const boundChannels = userChannels.filter((ch) => ch.bound);
    return { personalCatalogItems, boundChannels };
  }, [allCatalogItems, personalPrefs, userChannels]);

  const myEnabledCount =
    myEnabledItems.personalCatalogItems.length + myEnabledItems.boundChannels.length;

  const filteredGovernance = useMemo(() => {
    const query = url.q.trim().toLowerCase();
    return installedEntries.filter((entry) => {
      if (!url.retired && entry.lifecycleGroup === "retired") return false;
      if (url.ext !== "all" && entry.extensionPoint !== url.ext) return false;
      if (url.tier !== "all" && entry.sourceTier !== url.tier) return false;
      if (url.mode !== "all" && entry.runtimeKind !== url.mode) return false;
      if (url.status !== "all" && entry.lifecycleGroup !== url.status) return false;
      if (query) {
        const hay = [
          entry.displayName,
          entry.pluginId,
          entry.primaryId,
          entry.protocolVersion,
          entry.publisher,
          entry.gateSummary,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }, [installedEntries, url.retired, url.ext, url.tier, url.mode, url.status, url.q]);

  const nonRetiredGovernanceCount = useMemo(
    () => installedEntries.filter((entry) => entry.lifecycleGroup !== "retired").length,
    [installedEntries],
  );
  const governanceAttentionCount = useMemo(
    () =>
      installedEntries.filter((entry) => entry.lifecycleGroup !== "retired" && entry.needsAttention)
        .length,
    [installedEntries],
  );

  const failedAdminSources = useMemo(() => {
    if (!isSuperAdmin) return [];
    const out: { label: string; message: string }[] = [];
    if (inferenceAdminQ.isError) {
      out.push({
        label: "推理插件",
        message: (inferenceAdminQ.error as Error)?.message ?? "推理插件列表读取失败",
      });
    }
    if (trainerAdminQ.isError) {
      out.push({
        label: "训练器插件",
        message: (trainerAdminQ.error as Error)?.message ?? "训练器列表读取失败",
      });
    }
    if (formatAdminQ.isError) {
      out.push({
        label: "格式适配器",
        message: (formatAdminQ.error as Error)?.message ?? "格式适配器列表读取失败",
      });
    }
    if (channelAdminQ.isError) {
      out.push({
        label: "通知渠道",
        message: (channelAdminQ.error as Error)?.message ?? "通知渠道列表读取失败",
      });
    }
    return out;
  }, [
    isSuperAdmin,
    inferenceAdminQ.isError,
    inferenceAdminQ.error,
    trainerAdminQ.isError,
    trainerAdminQ.error,
    formatAdminQ.isError,
    formatAdminQ.error,
    channelAdminQ.isError,
    channelAdminQ.error,
  ]);

  const governanceAllLoading =
    isSuperAdmin &&
    inferenceAdminQ.isPending &&
    trainerAdminQ.isPending &&
    formatAdminQ.isPending &&
    channelAdminQ.isPending;

  const selectedPluginItem = useMemo(
    () =>
      url.plugin ? (allCatalogItems.find((item) => item.catalogId === url.plugin) ?? null) : null,
    [url.plugin, allCatalogItems],
  );

  const openPluginDetail = (catalogId: string, tab: PluginDetailTab = "readme") => {
    patchUrl({ plugin: catalogId, pTab: tab }, { replace: false });
  };

  const governanceDetailEntry = useMemo(
    () =>
      !url.detail.startsWith("catalog:") && url.detail
        ? (installedEntries.find((entry) => entry.uid === url.detail) ?? null)
        : null,
    [url.detail, installedEntries],
  );

  const bindChannelItem = useMemo(
    () => (url.bind ? (userChannels.find((ch) => ch.channel_id === url.bind) ?? null) : null),
    [url.bind, userChannels],
  );

  const hasCatalogFilters = url.cat !== "all" || url.tier !== "all" || url.q.trim().length > 0;
  const hasGovernanceFilters =
    url.ext !== "all" ||
    url.tier !== "all" ||
    url.mode !== "all" ||
    url.status !== "all" ||
    url.retired ||
    url.q.trim().length > 0;

  const clearCatalogFilters = () => patchUrl({ cat: "all", tier: "all", q: "" });
  const clearGovernanceFilters = () =>
    patchUrl({
      ext: "all",
      tier: "all",
      mode: "all",
      status: "all",
      retired: false,
      q: "",
    });

  const refreshGovernance = () => {
    void catalogStatusQ.refetch();
    if (isSuperAdmin) {
      void inferenceAdminQ.refetch();
      void trainerAdminQ.refetch();
      void formatAdminQ.refetch();
      void channelAdminQ.refetch();
    }
  };

  const isRefreshing =
    catalogStatusQ.isFetching ||
    (isSuperAdmin &&
      (inferenceAdminQ.isFetching ||
        trainerAdminQ.isFetching ||
        formatAdminQ.isFetching ||
        channelAdminQ.isFetching));

  return (
    <Page>
      <div role="status" aria-live="polite" className="sr-only">
        {politeNotice}
      </div>

      {selectedPluginItem ? (
        <PluginDetailView
          item={selectedPluginItem}
          activeTab={url.pTab}
          returnTabLabel={activeTab === "mine" ? "我的已启用" : "插件目录"}
          isManager={isManager}
          isSuperAdmin={isSuperAdmin}
          backendMatch={resolveBackendMatch(selectedPluginItem)}
          isThemeActive={
            selectedPluginItem.category === "ui_theme" &&
            personalPrefs.active_theme_plugin === selectedPluginItem.catalogId
          }
          isPresetInstalled={
            selectedPluginItem.category === "workbench_preset" &&
            personalPrefs.installed_frontend_plugins.includes(selectedPluginItem.catalogId)
          }
          userChannel={
            selectedPluginItem.category === "notification_channel"
              ? (userChannels.find((ch) =>
                  selectedPluginItem.backendBinding.matchPluginIds.includes(ch.channel_id),
                ) ?? null)
              : null
          }
          onBack={() => patchUrl({ plugin: "", pTab: "readme" })}
          onTabChange={(nextTab) => patchUrl({ pTab: nextTab })}
          onToggleTheme={() => toggleThemePlugin(selectedPluginItem.catalogId)}
          onTogglePreset={() => togglePresetPlugin(selectedPluginItem.catalogId)}
          onOpenBind={(channelId) => patchUrl({ bind: channelId })}
          onOpenGovernance={(ext) => patchUrl({ plugin: "", tab: "governance", ext, q: "" })}
          onOpenRegister={(ext) => patchUrl({ plugin: "", tab: "governance", ext, register: ext })}
          onRemoveUrlPlugin={handleRemoveUrlPlugin}
        />
      ) : (
        <>
          <PageHeader
            title="插件市场"
            headingRef={headingRef}
            meta={
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">{ROLE_LABELS[actor.role] ?? actor.role}视角</Badge>
                {isSuperAdmin && governanceAttentionCount > 0 && (
                  <Badge variant="warning" dot className="tabular-nums">
                    {governanceAttentionCount} 项门禁待处理
                  </Badge>
                )}
              </div>
            }
            description="自助启用个人护眼主题、快捷键预设与外部消息通知，支持通过仓库 URL 检出第三方插件清单，或按权限治理平台推理、训练与数据格式扩展。"
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => patchUrl({ installUrl: "1" })}
                >
                  <Icon name="link" size={12} />从 URL 安装
                </Button>
                {isSuperAdmin && activeTab === "governance" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      patchUrl({
                        register: url.ext === "all" ? "inference" : url.ext,
                      })
                    }
                  >
                    <Icon name="plus" size={12} />
                    {url.ext === "all"
                      ? "注册平台插件"
                      : `注册${EXTENSION_POINT_LABELS[url.ext]}插件`}
                  </Button>
                )}
              </div>
            }
          />

          <Tabs
            value={activeTab}
            activation="manual"
            onValueChange={(next) =>
              patchUrl({ tab: next as PluginMarketTab, q: "" }, { replace: false })
            }
          >
            <TabsList aria-label="插件市场视图" className="mb-3">
              <TabsTrigger value="catalog">
                <Icon name="grid" size={13} />
                插件目录
                <span className="text-xs tabular-nums text-muted-foreground">
                  {allCatalogItems.length}
                </span>
              </TabsTrigger>
              <TabsTrigger value="mine">
                <Icon name="user" size={13} />
                我的已启用
                <span className="text-xs tabular-nums text-muted-foreground">{myEnabledCount}</span>
              </TabsTrigger>
              {isSuperAdmin && (
                <TabsTrigger value="governance">
                  <Icon name="shield" size={13} />
                  平台实例治理
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {governanceAllLoading ? "…" : nonRetiredGovernanceCount}
                  </span>
                </TabsTrigger>
              )}
            </TabsList>

            <TabsContent value="catalog">
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="max-w-full overflow-x-auto">
                    <SegmentedControl
                      aria-label="按插件类型筛选目录"
                      value={url.cat}
                      onValueChange={(next) =>
                        patchUrl({ cat: (next ?? "all") as CatalogCategoryFilter })
                      }
                    >
                      <SegmentedControlItem value="all">全部</SegmentedControlItem>
                      <SegmentedControlItem value="ui_theme">外观主题</SegmentedControlItem>
                      <SegmentedControlItem value="workbench_preset">
                        工作台预设
                      </SegmentedControlItem>
                      <SegmentedControlItem value="notification_channel">
                        通知渠道
                      </SegmentedControlItem>
                      <SegmentedControlItem value="inference">推理模型</SegmentedControlItem>
                      <SegmentedControlItem value="trainer">训练框架</SegmentedControlItem>
                      <SegmentedControlItem value="format_adapter">数据格式</SegmentedControlItem>
                    </SegmentedControl>
                  </div>

                  <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
                    <SearchInput
                      ariaLabel="搜索插件目录"
                      placeholder="搜索名称、能力或发布方"
                      value={url.q}
                      onChange={(next) => patchUrl({ q: next })}
                      width={240}
                    />
                    <FilterPanel
                      open={filterOpen && activeTab === "catalog"}
                      onOpenChange={setFilterOpen}
                      trigger={<FilterTrigger count={url.tier !== "all" ? 1 : 0} />}
                      title="筛选目录插件"
                      className="w-72"
                    >
                      <FilterCombobox
                        label="来源层级"
                        placeholder="全部来源层级"
                        options={TIER_FILTER_OPTIONS}
                        value={url.tier}
                        emptyValue="all"
                        onValueChange={(next) =>
                          patchUrl({ tier: (next ?? "all") as SourceTierFilter })
                        }
                        className="w-full"
                      />
                    </FilterPanel>
                  </div>
                </div>

                {hasCatalogFilters && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {url.cat !== "all" && (
                      <ActiveFilterChip
                        label="分类"
                        value={CATEGORY_LABELS[url.cat]}
                        onRemove={() => patchUrl({ cat: "all" })}
                      />
                    )}
                    {url.tier !== "all" && (
                      <ActiveFilterChip
                        label="来源"
                        value={url.tier === "official" ? "官方认证" : "第三方 / 自建"}
                        onClick={() => setFilterOpen(true)}
                        onRemove={() => patchUrl({ tier: "all" })}
                      />
                    )}
                    {url.q.trim() && (
                      <ActiveFilterChip
                        label="关键词"
                        value={url.q.trim()}
                        onRemove={() => patchUrl({ q: "" })}
                      />
                    )}
                    <Button type="button" size="xs" variant="ghost" onClick={clearCatalogFilters}>
                      清除筛选条件
                    </Button>
                  </div>
                )}

                {catalogStatusQ.isPending ? (
                  <div
                    role="status"
                    className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
                  >
                    <Spinner className="size-4" />
                    正在读取插件市场与平台能力状态…
                  </div>
                ) : catalogStatusQ.isError ? (
                  <div
                    role="alert"
                    className="flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-status-danger"
                  >
                    <Icon name="warning" size={18} />
                    <CopyableError
                      message={
                        (catalogStatusQ.error as Error)?.message ?? "无法读取平台插件启用摘要"
                      }
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      onClick={() => void catalogStatusQ.refetch()}
                    >
                      <Icon name="refresh" size={12} />
                      重试加载
                    </Button>
                  </div>
                ) : filteredCatalog.length === 0 ? (
                  <div className="sc-empty-enter flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                    <Icon name="search" size={22} className="text-muted-foreground" />
                    <div className="text-sm font-medium text-foreground">
                      {url.q.trim()
                        ? `没有匹配「${url.q.trim()}」的插件`
                        : "当前筛选条件下没有匹配的插件"}
                    </div>
                    <p className="m-0 text-xs text-muted-foreground">
                      可尝试放宽类型与来源筛选，或清空搜索词查看全部内置与官方扩展。
                    </p>
                    <Button type="button" size="sm" variant="default" onClick={clearCatalogFilters}>
                      清除筛选条件
                    </Button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                    {filteredCatalog.map((item) => {
                      const backendMatch = resolveBackendMatch(item);
                      const isThemeActive =
                        item.category === "ui_theme" &&
                        personalPrefs.active_theme_plugin === item.catalogId;
                      const isPresetInstalled =
                        item.category === "workbench_preset" &&
                        personalPrefs.installed_frontend_plugins.includes(item.catalogId);
                      const userChannel =
                        item.category === "notification_channel"
                          ? userChannels.find((ch) =>
                              item.backendBinding.matchPluginIds.includes(ch.channel_id),
                            )
                          : undefined;

                      return (
                        <CatalogPluginCard
                          key={item.catalogId}
                          item={item}
                          role={actor.role}
                          isManager={isManager}
                          isSuperAdmin={isSuperAdmin}
                          backendMatch={backendMatch}
                          isThemeActive={isThemeActive}
                          isPresetInstalled={isPresetInstalled}
                          userChannel={userChannel ?? null}
                          onOpenDetail={() => openPluginDetail(item.catalogId)}
                          onToggleTheme={() => toggleThemePlugin(item.catalogId)}
                          onTogglePreset={() => togglePresetPlugin(item.catalogId)}
                          onOpenBind={(channelId) => patchUrl({ bind: channelId })}
                          onOpenGovernance={(ext) => patchUrl({ tab: "governance", ext, q: "" })}
                          onOpenRegister={(ext) =>
                            patchUrl({ tab: "governance", ext, register: ext })
                          }
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            </TabsContent>

            <TabsContent value="mine">
              {myEnabledCount === 0 ? (
                <div className="sc-empty-enter flex flex-col items-center gap-2.5 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                  <Icon name="brush" size={24} className="text-muted-foreground" />
                  <div className="text-sm font-medium text-foreground">尚未启用任何个人级扩展</div>
                  <p className="m-0 max-w-md text-xs text-muted-foreground">
                    您可以在插件目录中一键启用护眼或高对比度主题、工作台快捷键预设包，或绑定个人飞书通知账号。个人扩展仅对您的账号生效，不会影响团队其他成员。
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    onClick={() => patchUrl({ tab: "catalog", cat: "all" })}
                  >
                    浏览插件目录
                  </Button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {myEnabledItems.personalCatalogItems.map((item) => {
                    const isTheme = item.category === "ui_theme";
                    return (
                      <article
                        key={item.catalogId}
                        onClick={(event) => {
                          if ((event.target as HTMLElement).closest("button, a")) return;
                          openPluginDetail(item.catalogId);
                        }}
                        className="flex cursor-pointer flex-col justify-between gap-3 rounded-xl border border-border bg-card p-(--sc-pad-panel) transition-colors hover:border-strong"
                      >
                        <div className="flex flex-col gap-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <Icon
                                name={CATEGORY_ICONS[item.category]}
                                size={16}
                                className="shrink-0 text-foreground"
                              />
                              <button
                                type="button"
                                onClick={() => openPluginDetail(item.catalogId)}
                                className="min-w-0 truncate border-0 bg-transparent p-0 text-left text-sm font-semibold text-foreground hover:underline"
                              >
                                {item.displayName}
                              </button>
                            </div>
                            <Badge variant="success" dot className="shrink-0">
                              个人已启用
                            </Badge>
                          </div>
                          <p className="m-0 text-xs text-muted-foreground">{item.summary}</p>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                          <span className="font-mono text-xs text-muted-foreground">
                            v{item.version}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              aria-label={`README：${item.displayName}`}
                              onClick={() => openPluginDetail(item.catalogId)}
                            >
                              <Icon name="book" size={12} />
                              README
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="default"
                              aria-label={`停用：${item.displayName}`}
                              onClick={() =>
                                isTheme
                                  ? toggleThemePlugin(item.catalogId)
                                  : togglePresetPlugin(item.catalogId)
                              }
                            >
                              {isTheme ? "恢复默认主题" : "移除预设"}
                            </Button>
                          </div>
                        </div>
                      </article>
                    );
                  })}

                  {myEnabledItems.boundChannels.map((ch) => {
                    const matchedCatalog = allCatalogItems.find(
                      (item) =>
                        item.category === "notification_channel" &&
                        item.backendBinding.matchPluginIds.includes(ch.channel_id),
                    );
                    return (
                      <article
                        key={ch.channel_id}
                        onClick={(event) => {
                          if (
                            !matchedCatalog ||
                            (event.target as HTMLElement).closest("button, a")
                          ) {
                            return;
                          }
                          openPluginDetail(matchedCatalog.catalogId);
                        }}
                        className="flex cursor-pointer flex-col justify-between gap-3 rounded-xl border border-border bg-card p-(--sc-pad-panel) transition-colors hover:border-strong"
                      >
                        <div className="flex flex-col gap-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <Icon name="bell" size={16} className="shrink-0 text-foreground" />
                              {matchedCatalog ? (
                                <button
                                  type="button"
                                  onClick={() => openPluginDetail(matchedCatalog.catalogId)}
                                  className="min-w-0 truncate border-0 bg-transparent p-0 text-left text-sm font-semibold text-foreground hover:underline"
                                >
                                  {ch.display_name}
                                </button>
                              ) : (
                                <h2 className="m-0 truncate text-sm font-semibold text-foreground">
                                  {ch.display_name}
                                </h2>
                              )}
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
                            to="/settings?section=notifications"
                            className="text-xs text-foreground underline underline-offset-2"
                          >
                            按事件配置开关
                          </Link>
                          <Button
                            type="button"
                            size="xs"
                            variant="default"
                            aria-label={`管理接收地址：${ch.display_name}`}
                            onClick={() => patchUrl({ bind: ch.channel_id })}
                          >
                            管理接收地址
                          </Button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </TabsContent>

            {isSuperAdmin && (
              <TabsContent value="governance">
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="max-w-full overflow-x-auto">
                      <SegmentedControl
                        aria-label="按扩展点筛选平台实例"
                        value={url.ext}
                        onValueChange={(next) =>
                          patchUrl({ ext: (next ?? "all") as GovernanceExtensionFilter })
                        }
                      >
                        <SegmentedControlItem value="all">全部扩展点</SegmentedControlItem>
                        <SegmentedControlItem value="inference">推理服务</SegmentedControlItem>
                        <SegmentedControlItem value="trainer">训练器</SegmentedControlItem>
                        <SegmentedControlItem value="format_adapter">
                          格式适配器
                        </SegmentedControlItem>
                        <SegmentedControlItem value="notification_channel">
                          通知渠道
                        </SegmentedControlItem>
                      </SegmentedControl>
                    </div>

                    <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
                      <SearchInput
                        ariaLabel="搜索已安装插件实例"
                        placeholder="搜索名称、插件 ID 或协议"
                        value={url.q}
                        onChange={(next) => patchUrl({ q: next })}
                        width={240}
                      />
                      <FilterPanel
                        open={filterOpen && activeTab === "governance"}
                        onOpenChange={setFilterOpen}
                        trigger={
                          <FilterTrigger
                            count={
                              Number(url.tier !== "all") +
                              Number(url.mode !== "all") +
                              Number(url.status !== "all") +
                              Number(url.retired)
                            }
                          />
                        }
                        title="筛选平台插件实例"
                        className="w-72"
                        footer={
                          hasGovernanceFilters ? (
                            <div className="flex justify-end">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={clearGovernanceFilters}
                              >
                                清除筛选条件
                              </Button>
                            </div>
                          ) : undefined
                        }
                      >
                        <div className="flex flex-col gap-3">
                          <FilterCombobox
                            label="来源层级"
                            placeholder="全部来源层级"
                            options={TIER_FILTER_OPTIONS}
                            value={url.tier}
                            emptyValue="all"
                            onValueChange={(next) =>
                              patchUrl({ tier: (next ?? "all") as SourceTierFilter })
                            }
                            className="w-full"
                          />
                          <FilterCombobox
                            label="运行方式"
                            placeholder="全部运行方式"
                            options={MODE_FILTER_OPTIONS}
                            value={url.mode}
                            emptyValue="all"
                            onValueChange={(next) =>
                              patchUrl({ mode: (next ?? "all") as RuntimeModeFilter })
                            }
                            className="w-full"
                          />
                          <FilterCombobox
                            label="生命周期状态"
                            placeholder="全部生命周期状态"
                            options={STATUS_FILTER_OPTIONS}
                            value={url.status}
                            emptyValue="all"
                            onValueChange={(next) =>
                              patchUrl({ status: (next ?? "all") as LifecycleGroupFilter })
                            }
                            className="w-full"
                          />
                          <div className="flex items-center justify-between gap-2 pt-1">
                            <label
                              htmlFor="gov-show-retired"
                              className="cursor-pointer text-xs font-medium text-foreground"
                            >
                              显示已退役历史实例
                            </label>
                            <Switch
                              id="gov-show-retired"
                              size="sm"
                              checked={url.retired}
                              onCheckedChange={(checked) => patchUrl({ retired: checked })}
                            />
                          </div>
                        </div>
                      </FilterPanel>

                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={isRefreshing}
                        onClick={refreshGovernance}
                      >
                        {isRefreshing ? (
                          <Spinner className="size-3.5" />
                        ) : (
                          <Icon name="refresh" size={12} />
                        )}
                        刷新
                      </Button>
                    </div>
                  </div>

                  {hasGovernanceFilters && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {url.ext !== "all" && (
                        <ActiveFilterChip
                          label="扩展点"
                          value={EXTENSION_POINT_LABELS[url.ext]}
                          onRemove={() => patchUrl({ ext: "all" })}
                        />
                      )}
                      {url.tier !== "all" && (
                        <ActiveFilterChip
                          label="来源"
                          value={url.tier === "official" ? "官方认证" : "第三方 / 自建"}
                          onClick={() => setFilterOpen(true)}
                          onRemove={() => patchUrl({ tier: "all" })}
                        />
                      )}
                      {url.mode !== "all" && (
                        <ActiveFilterChip
                          label="运行方式"
                          value={RUNTIME_KIND_LABELS[url.mode]}
                          onClick={() => setFilterOpen(true)}
                          onRemove={() => patchUrl({ mode: "all" })}
                        />
                      )}
                      {url.status !== "all" && (
                        <ActiveFilterChip
                          label="状态"
                          value={
                            STATUS_FILTER_OPTIONS.find((o) => o.value === url.status)?.label ??
                            url.status
                          }
                          onClick={() => setFilterOpen(true)}
                          onRemove={() => patchUrl({ status: "all" })}
                        />
                      )}
                      {url.retired && (
                        <ActiveFilterChip
                          label="历史"
                          value="包含已退役"
                          onRemove={() => patchUrl({ retired: false })}
                        />
                      )}
                      {url.q.trim() && (
                        <ActiveFilterChip
                          label="关键词"
                          value={url.q.trim()}
                          onRemove={() => patchUrl({ q: "" })}
                        />
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={clearGovernanceFilters}
                      >
                        清除筛选条件
                      </Button>
                    </div>
                  )}

                  <PartialSourceAlert
                    failedSources={failedAdminSources}
                    onRetry={refreshGovernance}
                  />

                  {governanceAllLoading ? (
                    <div
                      role="status"
                      className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
                    >
                      <Spinner className="size-4" />
                      正在聚合推理、训练器、格式适配器与通知渠道注册表…
                    </div>
                  ) : installedEntries.length === 0 && failedAdminSources.length === 0 ? (
                    <div className="sc-empty-enter flex flex-col items-center gap-2.5 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                      <Icon name="box" size={24} className="text-muted-foreground" />
                      <div className="text-sm font-medium text-foreground">
                        尚无已登记的平台级插件实例
                      </div>
                      <p className="m-0 max-w-md text-xs text-muted-foreground">
                        可直接在页面注册 HTTP 直连推理、格式适配器或通知渠道服务，或在宿主机使用{" "}
                        <span className="font-mono text-foreground">yoao plugins install</span>{" "}
                        部署受管 OCI 容器插件。
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        onClick={() => patchUrl({ register: "inference" })}
                      >
                        <Icon name="plus" size={12} />
                        注册平台插件
                      </Button>
                    </div>
                  ) : filteredGovernance.length === 0 ? (
                    <div className="sc-empty-enter flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                      <Icon name="search" size={22} className="text-muted-foreground" />
                      <div className="text-sm font-medium text-foreground">
                        {url.q.trim()
                          ? `没有匹配「${url.q.trim()}」的插件实例`
                          : "当前筛选条件下没有匹配的插件实例"}
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        onClick={clearGovernanceFilters}
                      >
                        清除筛选条件
                      </Button>
                    </div>
                  ) : (
                    <Table containerClassName={listStyles.surface}>
                      <TableHeader>
                        <TableRow>
                          <TableHead>插件与身份</TableHead>
                          <TableHead>扩展点 / 协议</TableHead>
                          <TableHead>来源 / 运行方式</TableHead>
                          <TableHead>状态与门禁</TableHead>
                          <TableHead>能力与资源摘要</TableHead>
                          <TableHead className="text-right">操作</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredGovernance.map((entry) => (
                          <GovernanceTableRow
                            key={entry.uid}
                            entry={entry}
                            onOpenDetail={() => patchUrl({ detail: entry.uid })}
                            onEnable={() => void mutateEntryStatus(entry, "enable")}
                            onRequestConfirm={(kind) => setConfirmState({ entry, kind })}
                            onQuiesce={() => {
                              void (async () => {
                                try {
                                  await adminInferencePluginsApi.quiesce(
                                    entry.primaryId,
                                    entry.revision,
                                  );
                                  setQuiescedRevisions((prev) => ({
                                    ...prev,
                                    [entry.primaryId]: entry.revision,
                                  }));
                                  const msg = `插件「${entry.displayName}」已完成在途请求排空，现在可安全停止进程或永久退役`;
                                  setPoliteNotice(msg);
                                  pushToast({ msg, kind: "success" });
                                } catch (err) {
                                  pushToast({
                                    msg:
                                      err instanceof Error
                                        ? err.message
                                        : "排空操作失败，请稍后重试",
                                    kind: "error",
                                  });
                                }
                              })();
                            }}
                          />
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </div>
              </TabsContent>
            )}
          </Tabs>
        </>
      )}

      <UrlPluginInstallModal
        open={Boolean(url.installUrl)}
        initialSlugOrUrl={url.installUrl}
        isSuperAdmin={isSuperAdmin}
        onClose={() => patchUrl({ installUrl: "" })}
        onInstallPersonalTheme={handleInstallUrlPersonalTheme}
        onPreviewCatalogPlugin={handlePreviewUrlCatalogPlugin}
        onOpenPlatformRegister={(ext) =>
          patchUrl({ installUrl: "", plugin: "", tab: "governance", ext, register: ext })
        }
      />

      <NotificationChannelBindModal
        channel={bindChannelItem}
        open={bindChannelItem !== null}
        onClose={() => patchUrl({ bind: "" })}
        onSaveBinding={(id, addr, loc) => void handleSaveChannelBinding(id, addr, loc)}
        onVerifyAddress={(id) => void handleVerifyChannelAddress(id)}
        onUnbind={(id) => void handleUnbindChannel(id)}
      />

      <RegisterPlatformPluginModal
        open={Boolean(url.register)}
        initialExt={url.register || "inference"}
        showInitialValidationDemo={showValidationDemoInRegister}
        onClose={() => patchUrl({ register: "" })}
        onRegistered={async (created) => {
          if (created.extensionPoint === "inference") {
            const registered = await adminInferencePluginsApi.registerDirect({
              name: created.displayName,
              url: created.endpointUrl,
              auth_token: created.authToken,
              source_tier: created.sourceTier,
              display_name: created.displayName,
            });
            if (created.activateImmediately && registered.installation.installation_id) {
              await adminInferencePluginsApi.activateDirect(
                registered.installation.installation_id,
                registered.installation.revision,
              );
            }
            await queryClient.invalidateQueries({
              queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
            });
          } else if (created.extensionPoint === "format_adapter") {
            const payload: RegisterFormatAdapterRequest = {
              endpoint_url: created.endpointUrl,
              auth_token: created.authToken,
              mode: "direct",
              source_tier: created.sourceTier,
              activate: created.activateImmediately,
              display_name: created.displayName,
            };
            await adminFormatAdaptersApi.register(payload);
            await queryClient.invalidateQueries({ queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY });
          } else if (created.extensionPoint === "notification_channel") {
            await notificationChannelsApi.registerAdmin({
              endpoint_url: created.endpointUrl,
              auth_token: created.authToken,
              mode: "direct",
              source_tier: created.sourceTier,
              display_name: created.displayName,
              rate_limit_per_minute: created.rateLimitPerMinute,
            });
            await queryClient.invalidateQueries({
              queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
            });
          } else {
            const parsed = JSON.parse(created.manifestJson);
            await adminTrainerPluginsApi.register(parsed);
            await queryClient.invalidateQueries({ queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY });
          }
          await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
          patchUrl({ register: "" });
          const msg = `已登记${EXTENSION_POINT_LABELS[created.extensionPoint]}插件「${created.displayName}」`;
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
        }}
      />

      <GovernanceInstanceDetailModal
        entry={governanceDetailEntry}
        open={governanceDetailEntry !== null}
        onClose={() => patchUrl({ detail: "" })}
        onQualifyTrainer={(pluginId, sha256) => {
          const target = installedEntries.find(
            (e) => e.extensionPoint === "trainer" && e.primaryId === pluginId,
          );
          if (!target) return;
          void (async () => {
            try {
              await adminTrainerPluginsApi.qualify(pluginId, {
                expected_revision: target.revision,
                qualification_report_sha256: sha256,
                qualification_report: {},
              });
              await queryClient.invalidateQueries({ queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY });
              await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
              const msg = `训练器「${pluginId}」隔离冒烟报告核验通过，状态晋升为已核验待启用`;
              setPoliteNotice(msg);
              pushToast({ msg, kind: "success" });
            } catch (err) {
              pushToast({
                msg: err instanceof Error ? err.message : "资格核验提交失败",
                kind: "error",
              });
            }
          })();
        }}
        onApproveInferenceAssets={(installationId) => {
          const target = installedEntries.find(
            (e) => e.extensionPoint === "inference" && e.primaryId === installationId,
          );
          void (async () => {
            try {
              const state = await adminInferencePluginsApi.getAssets(installationId);
              if (!state.decision) {
                pushToast({
                  msg: "当前推理插件暂无待审批的权重资产清单",
                  kind: "",
                });
                return;
              }
              await adminInferencePluginsApi.setAssets(installationId, {
                descriptor: state.decision.descriptor,
                descriptor_sha256: state.decision.descriptor_sha256,
                inventory: state.decision.inventory,
                approved: state.decision.descriptor.selections.map((sel) => ({
                  model_id: sel.model_id,
                  variants: sel.variants,
                })),
                expected_installation_revision:
                  target?.revision ?? state.decision.expected_installation_revision,
                expected_revision: state.revision,
              });
              setApprovedAssetIds((prev) => new Set(prev).add(installationId));
              await queryClient.invalidateQueries({
                queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
              });
              const msg = "推理容器权重资产清单已批准";
              setPoliteNotice(msg);
              pushToast({ msg, kind: "success" });
            } catch (err) {
              pushToast({
                msg: err instanceof Error ? err.message : "资产清单审批失败",
                kind: "error",
              });
            }
          })();
        }}
        onUpdateChannelRateLimit={(channelId, rateLimit) => {
          const target = installedEntries.find(
            (e) => e.extensionPoint === "notification_channel" && e.primaryId === channelId,
          );
          if (!target) return;
          void (async () => {
            try {
              await notificationChannelsApi.updateAdmin(channelId, {
                expected_revision: target.revision,
                rate_limit_per_minute: rateLimit,
              });
              await queryClient.invalidateQueries({
                queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
              });
              const msg = `通知渠道「${channelId}」限流配额已更新为 ${rateLimit} 次/分钟`;
              setPoliteNotice(msg);
              pushToast({ msg, kind: "success" });
            } catch (err) {
              pushToast({
                msg: err instanceof Error ? err.message : "限流更新失败",
                kind: "error",
              });
            }
          })();
        }}
        onProbe={(uid) => {
          const target = installedEntries.find((e) => e.uid === uid);
          if (!target) return;
          setProbingUid(uid);
          void (async () => {
            try {
              let message = "实时探活通过：端点 /health 与 /setup 响应正常。";
              if (target.extensionPoint === "inference") {
                const res = await adminInferencePluginsApi.probe(target.primaryId);
                message =
                  res.healthy && res.matches_manifest
                    ? "实时探活通过：端点 /health 正常，/setup 声明与已冻结安装清单完全一致。"
                    : `探活发现异常或契约差异：${res.mismatch_reason || "请检查 /health 与 /setup 声明"}`;
              } else if (target.extensionPoint === "format_adapter") {
                const res = await adminFormatAdaptersApi.probe(target.primaryId);
                message =
                  res.healthy && res.setup_ok
                    ? `实时探活通过：${res.protocol_version ?? "yoao-format-adapter/v1"} 响应正常。`
                    : `探活异常：${res.detail ?? "端点未通过健康检查"}`;
              } else if (target.extensionPoint === "notification_channel") {
                const res = await notificationChannelsApi.probeAdmin(target.primaryId);
                message =
                  res.healthy && res.setup_ok
                    ? `实时探活通过：通道 ${res.channel_id ?? target.primaryId} 响应正常。`
                    : `探活异常：${res.error ?? "端点未通过健康检查"}`;
              }
              setProbeMessages((prev) => ({ ...prev, [uid]: message }));
              setPoliteNotice(message);
            } catch (err) {
              const message = `探活失败：${err instanceof Error ? err.message : "网络或端点异常"}`;
              setProbeMessages((prev) => ({ ...prev, [uid]: message }));
              setPoliteNotice(message);
            } finally {
              setProbingUid(null);
            }
          })();
        }}
        probing={probingUid === governanceDetailEntry?.uid}
        probeMessage={
          governanceDetailEntry ? (probeMessages[governanceDetailEntry.uid] ?? null) : null
        }
      />

      <GovernanceConfirmDialog
        target={confirmState?.entry ?? null}
        kind={confirmState?.kind ?? null}
        onClose={() => setConfirmState(null)}
        onQuiesceFirst={(installationId) => {
          const rev = confirmState?.entry.revision ?? 1;
          void (async () => {
            try {
              await adminInferencePluginsApi.quiesce(installationId, rev);
              setQuiescedRevisions((prev) => ({
                ...prev,
                [installationId]: rev,
              }));
              const msg = "在途排空已完成，现在可点击永久退役抹除运行态凭据";
              setPoliteNotice(msg);
              pushToast({ msg, kind: "success" });
            } catch (err) {
              pushToast({
                msg: err instanceof Error ? err.message : "排空操作失败",
                kind: "error",
              });
            }
          })();
        }}
        onConfirm={(entry, kind) => {
          setConfirmState(null);
          void mutateEntryStatus(entry, kind);
        }}
      />
    </Page>
  );
}

function CatalogPluginCard({
  item,
  isManager,
  isSuperAdmin,
  backendMatch,
  isThemeActive,
  isPresetInstalled,
  userChannel,
  onOpenDetail,
  onToggleTheme,
  onTogglePreset,
  onOpenBind,
  onOpenGovernance,
  onOpenRegister,
}: {
  item: StaticCatalogPluginManifest;
  role: string;
  isManager: boolean;
  isSuperAdmin: boolean;
  backendMatch: PublicBackendPluginStatusItem | null;
  isThemeActive: boolean;
  isPresetInstalled: boolean;
  userChannel: UserNotificationChannelRecord | null;
  onOpenDetail: () => void;
  onToggleTheme: () => void;
  onTogglePreset: () => void;
  onOpenBind: (channelId: string) => void;
  onOpenGovernance: (ext: BackendExtensionPoint) => void;
  onOpenRegister: (ext: BackendExtensionPoint) => void;
}): ReactNode {
  const isPersonalFrontend = item.category === "ui_theme" || item.category === "workbench_preset";
  const isNotif = item.category === "notification_channel";
  const backendActive = backendMatch?.status === "active" || backendMatch?.status === "enabled";

  let statusBadge: ReactNode;
  if (item.category === "ui_theme") {
    statusBadge = isThemeActive ? (
      <Badge variant="success" dot>
        个人已启用
      </Badge>
    ) : (
      <Badge variant="outline">个人即装即用</Badge>
    );
  } else if (item.category === "workbench_preset") {
    statusBadge = isPresetInstalled ? (
      <Badge variant="success" dot>
        已应用到工作台
      </Badge>
    ) : (
      <Badge variant="outline">个人即装即用</Badge>
    );
  } else if (isNotif && userChannel?.bound) {
    statusBadge = (
      <Badge variant={userChannel.verified_at ? "success" : "warning"} dot>
        {userChannel.verified_at ? "我已绑定" : "待核验地址"}
      </Badge>
    );
  } else if (backendMatch) {
    const meta = STATUS_BADGE_META[backendMatch.status];
    statusBadge = (
      <Badge variant={meta.variant} dot={meta.dot}>
        平台{meta.label}
      </Badge>
    );
  } else {
    statusBadge = <Badge variant="default">平台未部署</Badge>;
  }

  let primaryAction: ReactNode = null;
  if (item.category === "ui_theme") {
    primaryAction = (
      <Button
        type="button"
        size="xs"
        variant={isThemeActive ? "default" : "primary"}
        aria-label={`${isThemeActive ? "恢复默认主题" : "启用主题"}：${item.displayName}`}
        onClick={onToggleTheme}
      >
        {isThemeActive ? "恢复默认主题" : "启用主题"}
      </Button>
    );
  } else if (item.category === "workbench_preset") {
    primaryAction = (
      <Button
        type="button"
        size="xs"
        variant={isPresetInstalled ? "default" : "primary"}
        aria-label={`${isPresetInstalled ? "移除预设" : "应用预设"}：${item.displayName}`}
        onClick={onTogglePreset}
      >
        {isPresetInstalled ? "移除预设" : "应用预设"}
      </Button>
    );
  } else if (isNotif) {
    if (backendActive && backendMatch) {
      primaryAction = (
        <Button
          type="button"
          size="xs"
          variant={userChannel?.bound ? "default" : "primary"}
          aria-label={`${userChannel?.bound ? "管理个人绑定" : "绑定我的账号"}：${item.displayName}`}
          onClick={() => onOpenBind(backendMatch.plugin_id)}
        >
          {userChannel?.bound ? "管理个人绑定" : "绑定我的账号"}
        </Button>
      );
    } else if (isSuperAdmin) {
      primaryAction = (
        <Button
          type="button"
          size="xs"
          variant="default"
          aria-label={`部署渠道服务：${item.displayName}`}
          onClick={() => onOpenRegister("notification_channel")}
        >
          部署渠道服务
        </Button>
      );
    }
  } else if (isSuperAdmin) {
    primaryAction = backendMatch ? (
      <Button
        type="button"
        size="xs"
        variant="default"
        aria-label={`治理实例：${item.displayName}`}
        onClick={() => onOpenGovernance(item.backendBinding.extensionPoint)}
      >
        治理实例
      </Button>
    ) : item.backendBinding.supportsWebDirectRegistration ? (
      <Button
        type="button"
        size="xs"
        variant="default"
        aria-label={`直连注册：${item.displayName}`}
        onClick={() => onOpenRegister(item.backendBinding.extensionPoint)}
      >
        直连注册
      </Button>
    ) : null;
  } else if (
    isManager &&
    backendActive &&
    item.backendBinding.projectActionHref &&
    item.backendBinding.projectActionLabel
  ) {
    primaryAction = (
      <Link
        to={item.backendBinding.projectActionHref}
        className="inline-flex h-(--sc-ctrl-h-xs) items-center justify-center rounded-md border border-border bg-card px-(--sc-ctrl-px-xs) text-xs leading-none font-medium text-foreground no-underline hover:bg-accent"
      >
        {item.backendBinding.projectActionLabel}
      </Link>
    );
  }

  return (
    <article
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button, a")) return;
        onOpenDetail();
      }}
      className="group flex min-h-96 cursor-pointer flex-col overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-strong"
    >
      <PluginCardCover
        item={item}
        topLeft={<Badge variant="default">{CATEGORY_LABELS[item.category]}</Badge>}
        topRight={statusBadge}
      />

      <div className="flex flex-1 flex-col justify-between gap-3 p-(--sc-pad-panel)">
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              onClick={onOpenDetail}
              className="min-w-0 truncate border-0 bg-transparent p-0 text-left text-sm font-semibold text-foreground hover:underline"
            >
              {item.displayName}
            </button>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>{item.publisher}</span>
              <span>·</span>
              <span>
                {item.installedFromUrl
                  ? "URL 第三方"
                  : item.sourceTier === "official"
                    ? "官方"
                    : "第三方"}
              </span>
              <span>·</span>
              <span>{isPersonalFrontend || isNotif ? "个人作用域" : "项目与平台能力"}</span>
            </div>
          </div>

          <p className="m-0 line-clamp-3 text-xs text-muted-foreground">{item.summary}</p>

          <div className="flex flex-wrap gap-1 pt-0.5">
            {item.capabilities.slice(0, 3).map((cap) => (
              <Badge key={cap} variant="default">
                {cap}
              </Badge>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <span className="font-mono text-xs text-muted-foreground">v{item.version}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`README：${item.displayName}`}
              onClick={onOpenDetail}
            >
              <Icon name="book" size={12} />
              README
            </Button>
            {primaryAction}
          </div>
        </div>
      </div>
    </article>
  );
}

function GovernanceTableRow({
  entry,
  onOpenDetail,
  onEnable,
  onRequestConfirm,
  onQuiesce,
}: {
  entry: InstalledPluginEntry;
  onOpenDetail: () => void;
  onEnable: () => void;
  onRequestConfirm: (kind: GovernanceConfirmKind) => void;
  onQuiesce: () => void;
}): ReactNode {
  const statusMeta = STATUS_BADGE_META[entry.rawStatus];
  const isRetired = entry.rawStatus === "retired";
  const isActive = entry.rawStatus === "active" || entry.rawStatus === "enabled";
  const isInferenceContainer =
    entry.extensionPoint === "inference" && entry.runtimeKind === "container";

  const canEnableInWeb =
    !isRetired &&
    !isActive &&
    !isInferenceContainer &&
    (entry.extensionPoint !== "trainer" ||
      entry.rawStatus === "qualified" ||
      entry.rawStatus === "disabled");

  const needsTrainerQualify =
    entry.extensionPoint === "trainer" && entry.rawStatus === "registered";

  const cliCommand = isInferenceContainer ? `yoao plugins status ${entry.primaryId}` : null;

  return (
    <TableRow>
      <TableCell>
        <div className="flex min-w-0 max-w-[280px] flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onOpenDetail}
              className="min-w-0 truncate border-0 bg-transparent p-0 text-left text-sm font-medium text-foreground hover:underline"
            >
              {entry.displayName}
            </button>
            <CopyValueButton
              value={entry.primaryId}
              kind="id"
              label={`复制实例主键：${entry.displayName}`}
            />
          </div>
          <div className="min-w-0 break-all font-mono text-xs text-muted-foreground">
            {entry.pluginId} · v{entry.version} · r{entry.revision}
          </div>
        </div>
      </TableCell>

      <TableCell>
        <div className="flex flex-col gap-0.5">
          <span className="text-sm text-foreground">
            {EXTENSION_POINT_LABELS[entry.extensionPoint]}
          </span>
          <span className="font-mono text-xs text-muted-foreground">{entry.protocolVersion}</span>
        </div>
      </TableCell>

      <TableCell>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={entry.sourceTier === "official" ? "accent" : "outline"}>
            {entry.sourceTier === "official" ? "官方" : "第三方"}
          </Badge>
          <Badge variant="default">{RUNTIME_KIND_LABELS[entry.runtimeKind]}</Badge>
        </div>
      </TableCell>

      <TableCell>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={statusMeta.variant} dot={statusMeta.dot}>
            {statusMeta.label}
          </Badge>
          {entry.attentionBadge && (
            <Badge variant={entry.attentionBadge.variant}>{entry.attentionBadge.label}</Badge>
          )}
        </div>
      </TableCell>

      <TableCell>
        <div className="flex flex-col gap-1">
          <span className="text-xs tabular-nums text-foreground">{entry.gateSummary}</span>
          {cliCommand && !isActive && !isRetired && (
            <div className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <span>容器激活请执行 CLI</span>
              <CopyValueButton
                value={cliCommand}
                kind="id"
                label={`复制容器运维命令：${entry.displayName}`}
              />
            </div>
          )}
        </div>
      </TableCell>

      <TableCell className="text-right">
        <div className="flex items-center justify-end gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={`详情：${entry.displayName}`}
            onClick={onOpenDetail}
          >
            详情
          </Button>

          {needsTrainerQualify && (
            <Button
              type="button"
              size="xs"
              variant="default"
              aria-label={`核验资格：${entry.displayName}`}
              onClick={onOpenDetail}
            >
              核验资格
            </Button>
          )}

          {canEnableInWeb && (
            <Button
              type="button"
              size="xs"
              variant="default"
              aria-label={`启用：${entry.displayName}`}
              onClick={onEnable}
            >
              启用
            </Button>
          )}

          {!isRetired && (
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={`更多操作：${entry.displayName}`}
                className="inline-flex size-6 items-center justify-center rounded-md border border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Icon name="more" size={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={onOpenDetail}>查看清单与只读探活</DropdownMenuItem>
                {isActive && (
                  <DropdownMenuItem onClick={() => onRequestConfirm("disable")}>
                    停用插件
                  </DropdownMenuItem>
                )}
                {entry.extensionPoint === "inference" &&
                  entry.runtimeKind === "direct" &&
                  entry.rawStatus === "disabled" && (
                    <DropdownMenuItem onClick={onQuiesce}>执行在途请求排空</DropdownMenuItem>
                  )}
                <DropdownMenuSeparator />
                {entry.rawStatus === "prepared" ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onRequestConfirm("cancel_prepared")}
                  >
                    取消预留占位
                  </DropdownMenuItem>
                ) : !isActive && !isInferenceContainer ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onRequestConfirm("retire")}
                  >
                    永久退役并清除凭据
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}
