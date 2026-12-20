import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  adminFormatAdaptersApi,
  type RegisterFormatAdapterRequest,
} from "@/api/adminFormatAdapters";
import { adminInferencePluginsApi } from "@/api/adminInferencePlugins";
import { adminMlIntegrationsApi } from "@/api/adminMlIntegrations";
import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
  resolveDeployerNodes,
  type PluginDeployerNodeOut,
  type PluginDeployJobOut,
  type PluginSshTargetOut,
  type SshManageOperation,
} from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { authApi, type CustomThemePluginPreference, type UserPreferences } from "@/api/auth";
import { ApiError } from "@/api/client";
import { notificationChannelsApi } from "@/api/notificationChannels";
import { notificationsApi } from "@/api/notifications";
import {
  PLUGIN_SETTINGS_QUERY_KEY,
  pluginSettingsApi,
  type PluginAllowlistKey,
} from "@/api/pluginSettings";
import {
  pluginsApi,
  type ManageablePluginInstanceOut,
  type RemotePluginCatalogResponse,
  type RemotePluginCatalogSyncResponse,
} from "@/api/plugins";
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
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { getPluginMarketNavigation } from "@/components/shell/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { ROLE_LABELS } from "@/constants/roles";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";

import { collectDiagnostics, mergeTopologyAndSnapshot } from "../ModelMarket/runtimeTopology";
import { applyDeclarativeThemeStyle, customPrefToCatalogItem } from "./ActiveThemePluginHost";
import { CatalogPluginCard } from "./CatalogPluginCard";
import { OFFICIAL_PLUGIN_CATALOG } from "./officialPluginCatalog";
import {
  PluginDetailView,
  type PluginInferenceRuntimeContext,
  type PluginPowerSwitchState,
} from "./PluginDetailView";
import { ConnectInferenceServiceModal } from "./ConnectInferenceServiceModal";
import { FormatAdapterConnectModal } from "./FormatAdapterConnectModal";
import { userPreferencesQueryKey } from "@/pages/Workbench/state/useUserPreferences";
import {
  InferenceContainerDeployModal,
  type SshManageTargetPrefill,
} from "./InferenceContainerDeployModal";
import { InferenceDataChannelPanel } from "./InferenceDataChannelPanel";
import { NotificationChannelConnectModal } from "./NotificationChannelConnectModal";
import { NotificationChannelDeployModal } from "./NotificationChannelDeployModal";
import {
  PluginDeployJobProgressModal,
  type PluginContainerDeployTarget,
  type PluginDeployModalState,
} from "./PluginDeployJobViews";
import { PluginImageBuildModal } from "./PluginImageBuildModal";
import {
  EXTENSION_POINT_LABELS,
  GovernanceConfirmDialog,
  GovernanceInstanceDetailModal,
  NotificationChannelBindModal,
  PartialSourceAlert,
  RUNTIME_KIND_LABELS,
  STATUS_BADGE_META,
  type GovernanceConfirmKind,
} from "./PluginMarketModals";
import {
  ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
  ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
  ADMIN_TRAINER_PLUGINS_QUERY_KEY,
  CUSTOM_URL_PLUGINS_QUERY_KEY,
  INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
  MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY,
  PLUGIN_CATALOG_STATUS_QUERY_KEY,
  PLUGIN_MARKET_URL_DEFAULTS,
  PLUGIN_REMOTE_CATALOG_QUERY_KEY,
  RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS,
  USER_NOTIFICATION_CHANNELS_QUERY_KEY,
  builtinFormatStatusToCatalogItem,
  formatSourceTierBadgeLabel,
  formatSourceTierFilterLabel,
  mergePersonalPluginPreferences,
  normalizeInstalledPlugins,
  pluginMarketUrlCodec,
  selectPersonalPluginPreferences,
  usePluginMarketActor,
  type BackendExtensionPoint,
  type CatalogCategoryFilter,
  type FormatAdapterPluginRecord,
  type GovernanceExtensionFilter,
  type InstalledPluginEntry,
  type LifecycleGroupFilter,
  type NotificationChannelAdminRecord,
  type PersonalPluginPreferencesState,
  type PlatformRegisterPrefill,
  type PluginCatalogView,
  type PluginDetailTab,
  type PublicBackendPluginStatusItem,
  type RuntimeModeFilter,
  type SourceTierFilter,
  type StaticCatalogPluginManifest,
  type TrainerPluginRecord,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";
import { ProjectAdminInstancesTab, type TrackedStartJobBanner } from "./ProjectAdminInstancesTab";
import { mergeRemoteAndStaticCatalog } from "./remoteCatalogMerge";
import { TrainerContainerOnboardModal } from "./TrainerContainerOnboardModal";
import { TrainerRegisterModal } from "./TrainerRegisterModal";
import {
  UrlPluginInstallModal,
  toCatalogManifestFromUrl,
  toCustomThemePreference,
} from "./UrlPluginInstallModal";

const CATALOG_GRID_CLASS =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,172px),1fr))] gap-3 @6xl:grid-cols-6 [&>article]:row-span-6";

const CATEGORY_LABELS: Record<CatalogCategoryFilter, string> = {
  all: "全部类型",
  ui_theme: "外观主题",
  workbench_preset: "工作台预设",
  notification_channel: "通知渠道",
  inference: "推理模型",
  trainer: "训练框架",
  format_adapter: "数据格式",
};

const CATEGORY_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部类型" },
  { value: "ui_theme", label: "外观主题" },
  { value: "workbench_preset", label: "工作台预设" },
  { value: "notification_channel", label: "通知渠道" },
  { value: "inference", label: "推理模型" },
  { value: "trainer", label: "训练框架" },
  { value: "format_adapter", label: "数据格式" },
];

const TIER_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部来源层级" },
  { value: "official", label: "官方认证" },
  { value: "builtin", label: "平台内置" },
  { value: "third_party", label: "第三方 / 自建" },
];

const MODE_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部运行方式" },
  { value: "builtin", label: "进程内内置" },
  { value: "builtin_personal", label: "个人免部署" },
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

const CUSTOM_CATALOG_STORAGE_KEY = "yoao:plugin-market:custom-catalog:v1";

function loadStoredCustomCatalogPlugins(): StaticCatalogPluginManifest[] {
  try {
    const raw = window.localStorage.getItem(CUSTOM_CATALOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StaticCatalogPluginManifest[]) : [];
  } catch {
    return [];
  }
}

function saveStoredCustomCatalogPlugins(items: StaticCatalogPluginManifest[]): void {
  try {
    window.localStorage.setItem(CUSTOM_CATALOG_STORAGE_KEY, JSON.stringify(items));
  } catch {
    return;
  }
}

type RefreshableThirdPartyTarget = {
  store: "theme_pref" | "session_catalog";
  item: StaticCatalogPluginManifest;
  sourceUrl: string;
};

type ThirdPartyRefreshOutcome =
  | {
      kind: "updated_theme";
      oldId: string;
      displayName: string;
      pref: CustomThemePluginPreference;
    }
  | {
      kind: "updated_catalog";
      oldId: string;
      displayName: string;
      manifest: StaticCatalogPluginManifest;
    }
  | {
      kind: "failed";
      displayName: string;
      reason: string;
    };

type OfficialUpdateOutcome =
  | { kind: "synced"; data: RemotePluginCatalogSyncResponse }
  | { kind: "refetched"; data: RemotePluginCatalogResponse }
  | { kind: "failed"; reason: string };

async function inspectThirdPartyTarget(
  target: RefreshableThirdPartyTarget,
): Promise<ThirdPartyRefreshOutcome> {
  try {
    const res = await pluginsApi.inspectUrl(target.sourceUrl);
    if (!res.ok || !res.manifest) {
      return {
        kind: "failed",
        displayName: target.item.displayName,
        reason: res.message ?? res.title ?? "远程更新插件信息失败",
      };
    }
    if (target.store === "theme_pref") {
      const pref = toCustomThemePreference(res);
      if (!pref) {
        return {
          kind: "failed",
          displayName: target.item.displayName,
          reason: "远端清单不再包含有效的声明式主题色板",
        };
      }
      return {
        kind: "updated_theme",
        oldId: target.item.catalogId,
        displayName: pref.display_name,
        pref,
      };
    }
    const manifest = toCatalogManifestFromUrl(res);
    if (!manifest) {
      return {
        kind: "failed",
        displayName: target.item.displayName,
        reason: "远端清单类型与当前插件不兼容",
      };
    }
    return {
      kind: "updated_catalog",
      oldId: target.item.catalogId,
      displayName: manifest.displayName,
      manifest,
    };
  } catch (err) {
    return {
      kind: "failed",
      displayName: target.item.displayName,
      reason: err instanceof Error ? err.message : "远程更新插件信息失败",
    };
  }
}

function getWorkspaceScrollContainer(): HTMLElement | null {
  return typeof document !== "undefined" ? document.getElementById("workspace-content") : null;
}

export interface PluginMarketPageProps {
  showValidationDemoInRegister?: boolean;
}

export function PluginMarketPage({
  showValidationDemoInRegister = false,
}: PluginMarketPageProps = {}): ReactNode {
  const actor = usePluginMarketActor();
  const isSuperAdmin = actor.role === "super_admin";
  const isProjectAdmin = actor.role === "project_admin";
  const isManager = isSuperAdmin || isProjectAdmin;
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const savedListScrollTopRef = useRef<number | null>(null);

  const { search } = useLocation();
  const pluginNav = getPluginMarketNavigation(actor.role, search);

  const { state: url, patch: patchUrl } = useUrlFilterState({
    codec: pluginMarketUrlCodec,
    defaults: PLUGIN_MARKET_URL_DEFAULTS,
  });

  const topView = pluginNav.selected.key;
  const pluginView: PluginCatalogView = url.view;
  const prevTopViewRef = useRef(topView);

  useEffect(() => {
    if (prevTopViewRef.current === topView) return;
    prevTopViewRef.current = topView;
    headingRef.current?.focus();
  }, [topView]);

  useEffect(() => {
    if (!isSuperAdmin && url.tab === "governance") {
      patchUrl({ tab: "catalog" });
    } else if (!isProjectAdmin && url.tab === "instances") {
      patchUrl({ tab: isSuperAdmin ? "governance" : "catalog" });
    }
  }, [isSuperAdmin, isProjectAdmin, url.tab, patchUrl]);

  const [filterOpen, setFilterOpen] = useState(false);
  const [politeNotice, setPoliteNotice] = useState("");
  const [startingInstanceKey, setStartingInstanceKey] = useState<string | null>(null);
  const [trackedStartJob, setTrackedStartJob] = useState<{
    jobId: string;
    instanceName: string;
  } | null>(null);
  const [deployModalState, setDeployModalState] = useState<PluginDeployModalState>({
    kind: "closed",
  });
  const [sshManageTarget, setSshManageTarget] = useState<SshManageTargetPrefill | null>(null);
  const [approvedAssetIds, setApprovedAssetIds] = useState<ReadonlySet<string>>(() => new Set());
  const [quiescedRevisions, setQuiescedRevisions] = useState<Record<string, number>>({});
  const [probingUid, setProbingUid] = useState<string | null>(null);
  const [probeMessages, setProbeMessages] = useState<Record<string, string>>({});
  const [confirmState, setConfirmState] = useState<{
    entry: InstalledPluginEntry;
    kind: GovernanceConfirmKind;
  } | null>(null);
  const [registerPrefill, setRegisterPrefill] = useState<PlatformRegisterPrefill | null>(null);
  const [syncingRemoteCatalog, setSyncingRemoteCatalog] = useState(false);
  const [refreshingCustomPluginId, setRefreshingCustomPluginId] = useState<string | null>(null);
  const [enablingRecommendedChannel, setEnablingRecommendedChannel] = useState(false);

  const openRegisterModal = (prefill: PlatformRegisterPrefill | BackendExtensionPoint) => {
    if (typeof prefill === "string") {
      setRegisterPrefill(null);
      patchUrl({ installUrl: "", ext: prefill, register: prefill });
      return;
    }
    setRegisterPrefill(prefill);
    patchUrl({
      installUrl: "",
      ext: prefill.extensionPoint,
      register: prefill.extensionPoint,
    });
  };

  const catalogStatusQ = useQuery({
    queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY,
    queryFn: () => pluginsApi.getCatalogStatus() as Promise<PublicBackendPluginStatusItem[]>,
    staleTime: 60_000,
  });

  const remoteCatalogQ = useQuery({
    queryKey: PLUGIN_REMOTE_CATALOG_QUERY_KEY,
    queryFn: () => pluginsApi.getRemoteCatalog(),
    retry: false,
    staleTime: 5 * 60_000,
  });

  const manageableInstancesQ = useQuery({
    queryKey: MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY,
    queryFn: () => pluginsApi.listManageableInstances(),
    staleTime: 30_000,
    enabled: isProjectAdmin,
  });

  const deployerStatusQ = useQuery({
    queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
    queryFn: () => adminPluginDeploymentsApi.getStatus(),
    staleTime: 15_000,
    enabled: isSuperAdmin,
    retry: false,
  });

  const trackedStartJobQ = useQuery({
    queryKey: ["plugin-start-job", trackedStartJob?.jobId],
    queryFn: () => adminPluginDeploymentsApi.readJob(trackedStartJob!.jobId),
    enabled: Boolean(isProjectAdmin && trackedStartJob?.jobId),
    refetchInterval: (query) => {
      const st = query.state.data?.status;
      if (!st || st === "queued" || st === "running") return 2000;
      return false;
    },
  });

  useEffect(() => {
    const job = trackedStartJobQ.data;
    if (!job || !trackedStartJob) return;
    if (job.status === "succeeded") {
      void queryClient.invalidateQueries({ queryKey: MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
      setPoliteNotice(`推理容器「${trackedStartJob.instanceName}」已启动并激活`);
    }
  }, [trackedStartJobQ.data, trackedStartJob, queryClient]);

  const personalPrefsKey = userPreferencesQueryKey(actor.userId);
  const personalPrefsQ = useQuery({
    queryKey: personalPrefsKey,
    queryFn: () => authApi.getPreferences(),
    select: selectPersonalPluginPreferences,
    enabled: Boolean(actor.userId),
    staleTime: 5 * 60_000,
  });

  const customUrlPluginsKey = CUSTOM_URL_PLUGINS_QUERY_KEY(actor.userId);
  const customUrlPluginsQ = useQuery({
    queryKey: customUrlPluginsKey,
    queryFn: async (): Promise<StaticCatalogPluginManifest[]> => loadStoredCustomCatalogPlugins(),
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
        mode: item.mode ?? "direct",
        builtin_driver: item.builtin_driver ?? null,
        status: item.status === "active" ? "active" : "disabled",
        capabilities: item.capabilities ?? [],
        address_schema:
          (item.address_schema as unknown as UserNotificationChannelRecord["address_schema"]) ?? {
            type: "object",
            properties: {},
            required: [],
          },
        secret_schema:
          (item.secret_schema as unknown as UserNotificationChannelRecord["secret_schema"]) ?? null,
        bound: Boolean(item.bound),
        address: (item.address ?? null) as UserNotificationChannelRecord["address"],
        has_secret: Boolean(item.has_secret),
        secret_hint: item.secret_hint ?? null,
        locale: item.locale ?? "zh-CN",
        verified_at: item.verified_at ?? null,
        updated_at: item.updated_at ?? null,
        enabled_event_count: item.enabled_event_count ?? 0,
        total_event_count: item.total_event_count ?? 0,
      }));
    },
    staleTime: 60_000,
  });

  const pluginSettingsQ = useQuery({
    queryKey: PLUGIN_SETTINGS_QUERY_KEY,
    queryFn: () => pluginSettingsApi.get(),
    staleTime: 60_000,
    enabled: isSuperAdmin,
    retry: false,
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
  const userChannels = useMemo(() => userChannelsQ.data ?? [], [userChannelsQ.data]);
  const backendStatuses = useMemo(() => catalogStatusQ.data ?? [], [catalogStatusQ.data]);
  const manageableInstances = useMemo(
    () => manageableInstancesQ.data ?? [],
    [manageableInstancesQ.data],
  );
  const persistedUrlThemes = useMemo(
    () => (personalPrefs.custom_url_plugins ?? []).map(customPrefToCatalogItem),
    [personalPrefs.custom_url_plugins],
  );
  const sessionUrlPlugins = useMemo(() => customUrlPluginsQ.data ?? [], [customUrlPluginsQ.data]);
  const officialCatalogItems = useMemo(
    () => mergeRemoteAndStaticCatalog(remoteCatalogQ.data, OFFICIAL_PLUGIN_CATALOG),
    [remoteCatalogQ.data],
  );
  const builtinFormatCatalogItems = useMemo(
    () =>
      backendStatuses
        .filter(
          (status) =>
            status.extension_point === "format_adapter" && status.source_tier === "builtin",
        )
        .map(builtinFormatStatusToCatalogItem),
    [backendStatuses],
  );
  const allCatalogItems = useMemo(() => {
    const seen = new Set<string>();
    const combined: StaticCatalogPluginManifest[] = [];
    for (const item of [
      ...persistedUrlThemes,
      ...sessionUrlPlugins,
      ...officialCatalogItems,
      ...builtinFormatCatalogItems,
    ]) {
      if (!seen.has(item.catalogId)) {
        seen.add(item.catalogId);
        combined.push(item);
      }
    }
    return combined;
  }, [persistedUrlThemes, sessionUrlPlugins, officialCatalogItems, builtinFormatCatalogItems]);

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

  const resolveManageableMatch = (
    item: StaticCatalogPluginManifest,
  ): ManageablePluginInstanceOut | null => {
    if (!isProjectAdmin) return null;
    if (item.category === "ui_theme" || item.category === "workbench_preset") return null;
    const matches = manageableInstances.filter(
      (inst) =>
        inst.extension_point === item.backendBinding.extensionPoint &&
        item.backendBinding.matchPluginIds.includes(inst.plugin_id),
    );
    return matches.find((inst) => inst.can_start) ?? matches[0] ?? null;
  };

  const handleStartManageableInstance = async (instance: ManageablePluginInstanceOut) => {
    const key = `${instance.extension_point}:${instance.instance_id}`;
    setStartingInstanceKey(key);
    try {
      const res = await pluginsApi.startInstance(
        instance.extension_point,
        instance.instance_id,
        instance.revision,
      );
      await queryClient.invalidateQueries({ queryKey: MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY });
      await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
      if (instance.extension_point === "notification_channel") {
        await queryClient.invalidateQueries({ queryKey: userChannelsKey });
      }
      if (instance.extension_point === "format_adapter") {
        await queryClient.invalidateQueries({
          predicate: (q) => q.queryKey.includes("formats"),
        });
      }
      if (res.status === "queued" && res.job_id) {
        setTrackedStartJob({ jobId: res.job_id, instanceName: instance.display_name });
      }
      const msg =
        res.status === "queued"
          ? `已提交「${instance.display_name}」容器启动任务，请等待健康检查完成`
          : `已启动插件「${instance.display_name}」`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        await queryClient.invalidateQueries({ queryKey: MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY });
        await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
        pushToast({
          msg: "插件状态或版本已被更新，已自动刷新最新列表，请确认后重试。",
          kind: "warning",
        });
        return;
      }
      pushToast({
        msg: err instanceof Error ? err.message : "启动插件失败，请稍后重试",
        kind: "error",
      });
    } finally {
      setStartingInstanceKey(null);
    }
  };

  const persistPersonalPrefs = async (next: PersonalPluginPreferencesState, successMsg: string) => {
    const previous = queryClient.getQueryData<UserPreferences>(personalPrefsKey);
    queryClient.setQueryData<UserPreferences>(personalPrefsKey, (prev) =>
      mergePersonalPluginPreferences(prev, next),
    );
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
      else queryClient.removeQueries({ queryKey: personalPrefsKey, exact: true });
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
    queryClient.setQueryData<StaticCatalogPluginManifest[]>(customUrlPluginsKey, (prev = []) => {
      const next = [manifest, ...prev.filter((item) => item.catalogId !== manifest.catalogId)];
      saveStoredCustomCatalogPlugins(next);
      return next;
    });
  };

  const handleInstallUrlPersonalTheme = (pref: CustomThemePluginPreference) => {
    const existingCustom = personalPrefs.custom_url_plugins ?? [];
    const nextCustom = [pref, ...existingCustom.filter((c) => c.plugin_id !== pref.plugin_id)];
    const next: PersonalPluginPreferencesState = {
      active_theme_plugin: personalPrefs.active_theme_plugin,
      installed_frontend_plugins: [...personalPrefs.installed_frontend_plugins],
      custom_url_plugins: nextCustom,
    };
    patchUrl({ installUrl: "", plugin: pref.plugin_id, pTab: "setup" }, { replace: false });
    void persistPersonalPrefs(
      next,
      `已将主题「${pref.display_name}」添加到目录，可通过开关按需开启`,
    );
  };

  const handleAddCatalogPlugin = (manifest: StaticCatalogPluginManifest) => {
    upsertCustomUrlPlugin(manifest);
    patchUrl({ installUrl: "", plugin: manifest.catalogId, pTab: "setup" }, { replace: false });
    const msg = `已将插件「${manifest.displayName}」添加到目录，可在详情页「部署与启动」中完成部署`;
    setPoliteNotice(msg);
    pushToast({ msg, kind: "success" });
  };

  const handleRemoveUrlPlugin = (catalogId: string) => {
    const target = allCatalogItems.find((item) => item.catalogId === catalogId);
    queryClient.setQueryData<StaticCatalogPluginManifest[]>(customUrlPluginsKey, (prev = []) => {
      const next = prev.filter((item) => item.catalogId !== catalogId);
      saveStoredCustomCatalogPlugins(next);
      return next;
    });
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

  const handleUpdateAllPlugins = async () => {
    if (syncingRemoteCatalog) return;
    setSyncingRemoteCatalog(true);
    try {
      const seenIds = new Set<string>();
      const thirdPartyTargets: RefreshableThirdPartyTarget[] = [];
      for (const item of persistedUrlThemes) {
        if (
          item.installedFromUrl &&
          !item.installedFromUrl.startsWith("manual://") &&
          !seenIds.has(item.catalogId)
        ) {
          seenIds.add(item.catalogId);
          thirdPartyTargets.push({ store: "theme_pref", item, sourceUrl: item.installedFromUrl });
        }
      }
      for (const item of sessionUrlPlugins) {
        if (
          item.installedFromUrl &&
          !item.installedFromUrl.startsWith("manual://") &&
          !seenIds.has(item.catalogId)
        ) {
          seenIds.add(item.catalogId);
          thirdPartyTargets.push({
            store: "session_catalog",
            item,
            sourceUrl: item.installedFromUrl,
          });
        }
      }

      const officialPromise: Promise<OfficialUpdateOutcome> = isManager
        ? pluginsApi
            .syncRemoteCatalog()
            .then(async (synced): Promise<OfficialUpdateOutcome> => {
              await queryClient.cancelQueries({ queryKey: PLUGIN_REMOTE_CATALOG_QUERY_KEY });
              queryClient.setQueryData<RemotePluginCatalogResponse>(
                PLUGIN_REMOTE_CATALOG_QUERY_KEY,
                synced,
              );
              void queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
              return { kind: "synced", data: synced };
            })
            .catch(
              (err): OfficialUpdateOutcome => ({
                kind: "failed",
                reason: err instanceof Error ? err.message : "官方插件仓库同步失败",
              }),
            )
        : pluginsApi
            .getRemoteCatalog()
            .then(async (catalog): Promise<OfficialUpdateOutcome> => {
              await queryClient.cancelQueries({ queryKey: PLUGIN_REMOTE_CATALOG_QUERY_KEY });
              queryClient.setQueryData<RemotePluginCatalogResponse>(
                PLUGIN_REMOTE_CATALOG_QUERY_KEY,
                catalog,
              );
              void queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
              return { kind: "refetched", data: catalog };
            })
            .catch(
              (err): OfficialUpdateOutcome => ({
                kind: "failed",
                reason: err instanceof Error ? err.message : "官方插件目录刷新失败",
              }),
            );

      const [officialOutcome, thirdPartyOutcomes] = await Promise.all([
        officialPromise,
        Promise.all(thirdPartyTargets.map(inspectThirdPartyTarget)),
      ]);

      const updatedThemes = thirdPartyOutcomes.filter(
        (outcome): outcome is Extract<ThirdPartyRefreshOutcome, { kind: "updated_theme" }> =>
          outcome.kind === "updated_theme",
      );
      const updatedCatalogs = thirdPartyOutcomes.filter(
        (outcome): outcome is Extract<ThirdPartyRefreshOutcome, { kind: "updated_catalog" }> =>
          outcome.kind === "updated_catalog",
      );
      const failedThirdParty = thirdPartyOutcomes
        .filter(
          (outcome): outcome is Extract<ThirdPartyRefreshOutcome, { kind: "failed" }> =>
            outcome.kind === "failed",
        )
        .map((outcome) => ({ displayName: outcome.displayName, reason: outcome.reason }));

      let succeededThirdPartyCount = updatedThemes.length + updatedCatalogs.length;

      if (updatedThemes.length > 0) {
        const previousPrefs = queryClient.getQueryData<UserPreferences>(personalPrefsKey);
        const currentPrefs = previousPrefs
          ? selectPersonalPluginPreferences(previousPrefs)
          : personalPrefs;
        const replacedOldIds = new Set(updatedThemes.map((entry) => entry.oldId));
        const newIds = new Set(updatedThemes.map((entry) => entry.pref.plugin_id));
        const remaining = (currentPrefs.custom_url_plugins ?? []).filter(
          (entry) => !replacedOldIds.has(entry.plugin_id) && !newIds.has(entry.plugin_id),
        );
        let nextActiveTheme = currentPrefs.active_theme_plugin;
        const nextInstalled = new Set(currentPrefs.installed_frontend_plugins);
        for (const entry of updatedThemes) {
          if (nextActiveTheme === entry.oldId) {
            nextActiveTheme = entry.pref.plugin_id;
          }
          if (nextInstalled.has(entry.oldId)) {
            nextInstalled.delete(entry.oldId);
            nextInstalled.add(entry.pref.plugin_id);
          }
        }
        const nextPrefs: PersonalPluginPreferencesState = {
          active_theme_plugin: nextActiveTheme,
          installed_frontend_plugins: Array.from(nextInstalled),
          custom_url_plugins: [...updatedThemes.map((entry) => entry.pref), ...remaining],
        };
        queryClient.setQueryData<UserPreferences>(personalPrefsKey, (prev) =>
          mergePersonalPluginPreferences(prev, nextPrefs),
        );
        try {
          await authApi.updatePreferences({
            ui: {
              active_theme_plugin: nextPrefs.active_theme_plugin,
              installed_frontend_plugins: [...nextPrefs.installed_frontend_plugins],
              custom_url_plugins: [...(nextPrefs.custom_url_plugins ?? [])],
            },
          });
        } catch (err) {
          if (previousPrefs) queryClient.setQueryData(personalPrefsKey, previousPrefs);
          else queryClient.removeQueries({ queryKey: personalPrefsKey, exact: true });
          const reason = err instanceof Error ? err.message : "第三方主题偏好保存失败";
          for (const entry of updatedThemes) {
            failedThirdParty.push({ displayName: entry.displayName, reason });
          }
          succeededThirdPartyCount -= updatedThemes.length;
        }
      }

      if (updatedCatalogs.length > 0) {
        const replacedOldIds = new Set(updatedCatalogs.map((entry) => entry.oldId));
        const newIds = new Set(updatedCatalogs.map((entry) => entry.manifest.catalogId));
        queryClient.setQueryData<StaticCatalogPluginManifest[]>(
          customUrlPluginsKey,
          (prev = []) => {
            const next = [
              ...updatedCatalogs.map((entry) => entry.manifest),
              ...prev.filter(
                (entry) => !replacedOldIds.has(entry.catalogId) && !newIds.has(entry.catalogId),
              ),
            ];
            saveStoredCustomCatalogPlugins(next);
            return next;
          },
        );
      }

      const thirdTotal = thirdPartyTargets.length;
      const failureSummary =
        failedThirdParty.length > 0
          ? failedThirdParty.map((item) => `${item.displayName}：${item.reason}`).join("；")
          : undefined;

      if (officialOutcome.kind === "synced") {
        const synced = officialOutcome.data;
        const shortSha = synced.commit_sha ? synced.commit_sha.slice(0, 7) : synced.ref;
        const warningText =
          synced.warnings.length > 0 ? `告警：${synced.warnings.join("；")}` : undefined;
        if (thirdTotal === 0) {
          const summaryParts = [
            `已同步官方插件仓库（${shortSha}），共 ${synced.items.length} 个插件`,
            `新增 ${synced.added_ids.length}`,
            `更新 ${synced.updated_ids.length}`,
          ];
          if (synced.removed_ids.length > 0) {
            summaryParts.push(`移除 ${synced.removed_ids.length}`);
          }
          const msg = summaryParts.join(" · ");
          setPoliteNotice(msg);
          pushToast({
            msg,
            sub: warningText,
            kind: synced.warnings.length > 0 ? "warning" : "success",
          });
        } else if (failedThirdParty.length === 0) {
          const msg = `已更新官方插件仓库（${shortSha}，新增 ${synced.added_ids.length} / 更新 ${synced.updated_ids.length}）与 ${succeededThirdPartyCount} 个第三方插件`;
          setPoliteNotice(msg);
          pushToast({
            msg,
            sub: warningText,
            kind: synced.warnings.length > 0 ? "warning" : "success",
          });
        } else {
          const msg = `官方插件仓库已更新（${shortSha}），第三方插件更新 ${succeededThirdPartyCount}/${thirdTotal}（${failedThirdParty.length} 个失败）`;
          const sub = [failureSummary, warningText].filter(Boolean).join("；") || undefined;
          setPoliteNotice(msg);
          pushToast({ msg, sub, kind: "warning" });
        }
        return;
      }

      if (officialOutcome.kind === "refetched") {
        if (thirdTotal === 0) {
          const msg = "已刷新官方插件目录";
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
        } else if (failedThirdParty.length === 0) {
          const msg = `已刷新官方插件目录并更新 ${succeededThirdPartyCount} 个第三方插件`;
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
        } else {
          const msg = `已刷新官方插件目录，第三方插件更新 ${succeededThirdPartyCount}/${thirdTotal}（${failedThirdParty.length} 个失败）`;
          setPoliteNotice(msg);
          pushToast({ msg, sub: failureSummary, kind: "warning" });
        }
        return;
      }

      const combinedErrors = [officialOutcome.reason, failureSummary].filter(Boolean).join("；");
      if (succeededThirdPartyCount > 0) {
        const msg = `官方插件目录更新失败，已更新 ${succeededThirdPartyCount}/${thirdTotal} 个第三方插件`;
        setPoliteNotice(msg);
        pushToast({ msg, sub: combinedErrors || undefined, kind: "warning" });
      } else {
        const msg = "更新插件目录失败";
        setPoliteNotice(msg);
        pushToast({ msg, sub: combinedErrors || undefined, kind: "error" });
      }
    } finally {
      setSyncingRemoteCatalog(false);
    }
  };

  const handleSyncRemoteCatalog = async () => {
    setSyncingRemoteCatalog(true);
    try {
      const synced = await pluginsApi.syncRemoteCatalog();
      await queryClient.cancelQueries({ queryKey: PLUGIN_REMOTE_CATALOG_QUERY_KEY });
      queryClient.setQueryData<RemotePluginCatalogResponse>(
        PLUGIN_REMOTE_CATALOG_QUERY_KEY,
        synced,
      );
      const shortSha = synced.commit_sha ? synced.commit_sha.slice(0, 7) : synced.ref;
      const summaryParts = [
        `已同步官方插件仓库（${shortSha}），共 ${synced.items.length} 个插件`,
        `新增 ${synced.added_ids.length}`,
        `更新 ${synced.updated_ids.length}`,
      ];
      if (synced.removed_ids.length > 0) {
        summaryParts.push(`移除 ${synced.removed_ids.length}`);
      }
      const msg = summaryParts.join(" · ");
      const sub = synced.warnings.length > 0 ? `告警：${synced.warnings.join("；")}` : undefined;
      setPoliteNotice(msg);
      pushToast({
        msg,
        sub,
        kind: synced.warnings.length > 0 ? "warning" : "success",
      });
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "从官方仓库同步插件目录失败，请稍后重试",
        kind: "error",
      });
    } finally {
      setSyncingRemoteCatalog(false);
    }
  };

  const handleRefreshCustomUrlPlugin = async (item: StaticCatalogPluginManifest) => {
    if (!item.installedFromUrl || item.installedFromUrl.startsWith("manual://")) return;
    setRefreshingCustomPluginId(item.catalogId);
    try {
      const outcome = await inspectThirdPartyTarget({
        store: item.category === "ui_theme" ? "theme_pref" : "session_catalog",
        item,
        sourceUrl: item.installedFromUrl,
      });
      if (outcome.kind === "failed") {
        pushToast({ msg: outcome.reason, kind: "error" });
        return;
      }
      if (outcome.kind === "updated_theme") {
        const existingCustom = personalPrefs.custom_url_plugins ?? [];
        const nextCustom = [
          outcome.pref,
          ...existingCustom.filter(
            (c) => c.plugin_id !== item.catalogId && c.plugin_id !== outcome.pref.plugin_id,
          ),
        ];
        const nextPrefs: PersonalPluginPreferencesState = {
          ...personalPrefs,
          custom_url_plugins: nextCustom,
        };
        const shortHash = outcome.pref.content_hash.slice(0, 12);
        await persistPersonalPrefs(
          nextPrefs,
          `已更新主题「${outcome.pref.display_name}」至 v${outcome.pref.version}（${shortHash}）`,
        );
        if (outcome.pref.plugin_id !== item.catalogId) {
          patchUrl({ plugin: outcome.pref.plugin_id });
        }
        return;
      }

      queryClient.setQueryData<StaticCatalogPluginManifest[]>(customUrlPluginsKey, (prev = []) => {
        const next = [
          outcome.manifest,
          ...prev.filter(
            (p) => p.catalogId !== item.catalogId && p.catalogId !== outcome.manifest.catalogId,
          ),
        ];
        saveStoredCustomCatalogPlugins(next);
        return next;
      });
      if (outcome.manifest.catalogId !== item.catalogId) {
        patchUrl({ plugin: outcome.manifest.catalogId });
      }
      const hashSuffix = outcome.manifest.customContentHash
        ? `（${outcome.manifest.customContentHash.slice(0, 12)}）`
        : "";
      const msg = `已更新插件「${outcome.manifest.displayName}」至 v${outcome.manifest.version}${hashSuffix}`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
    } finally {
      setRefreshingCustomPluginId(null);
    }
  };

  const enableRecommendedEventsForChannel = async (channelId: string): Promise<number> => {
    setEnablingRecommendedChannel(true);
    try {
      const results = await Promise.allSettled(
        RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS.map((item) =>
          notificationsApi.updatePreference(item.type, {
            external_channels: { [channelId]: true },
          }),
        ),
      );
      const okCount = results.filter((res) => res.status === "fulfilled").length;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: userChannelsKey }),
        queryClient.invalidateQueries({ queryKey: ["notifications", "preferences"] }),
      ]);
      return okCount;
    } finally {
      setEnablingRecommendedChannel(false);
    }
  };

  const handleEnableRecommendedChannelEvents = async (channelId: string) => {
    try {
      const okCount = await enableRecommendedEventsForChannel(channelId);
      const total = RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS.length;
      if (okCount === total) {
        const msg = `已为渠道「${channelId}」开启 ${okCount} 项常用提醒`;
        setPoliteNotice(msg);
        pushToast({ msg, kind: "success" });
      } else if (okCount > 0) {
        pushToast({ msg: `已开启 ${okCount}/${total} 项常用提醒，部分保存失败`, kind: "warning" });
      } else {
        pushToast({ msg: "开启常用提醒失败，请稍后重试", kind: "error" });
      }
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "开启常用提醒失败，请稍后重试",
        kind: "error",
      });
    }
  };

  const handleSaveChannelBinding = async (
    channelId: string,
    address: Record<string, string | number | boolean>,
    locale: string,
    enableRecommended = false,
    secrets?: Record<string, string>,
  ) => {
    try {
      await notificationChannelsApi.upsertBinding(channelId, {
        address,
        locale,
        ...(secrets && Object.keys(secrets).length > 0 ? { secrets } : {}),
      });
      if (enableRecommended) {
        const okCount = await enableRecommendedEventsForChannel(channelId);
        const msg = `已保存接收地址并开启 ${okCount} 项常用提醒`;
        setPoliteNotice(msg);
        pushToast({ msg, kind: "success" });
        return;
      }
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

  const handleAllowlistNotificationHost = async (host: string, allowInsecureHttp: boolean) => {
    const current = pluginSettingsQ.data ?? (await pluginSettingsApi.get());
    const findEntries = (key: PluginAllowlistKey) =>
      current.allowlists.find((item) => item.key === key)?.entries ?? [];
    const nextHosts = Array.from(
      new Set([...findEntries("notification_channel_host_allowlist"), host]),
    );
    const allowlistsPatch: Partial<Record<PluginAllowlistKey, string[]>> = {
      notification_channel_host_allowlist: nextHosts,
    };
    if (allowInsecureHttp) {
      allowlistsPatch.notification_channel_allow_insecure_http_hosts = Array.from(
        new Set([...findEntries("notification_channel_allow_insecure_http_hosts"), host]),
      );
    }
    const updated = await pluginSettingsApi.updateAllowlists({
      expected_version: current.version,
      allowlists: allowlistsPatch,
    });
    queryClient.setQueryData(PLUGIN_SETTINGS_QUERY_KEY, updated);
    const msg = `已将 ${host} 加入通知渠道出网白名单`;
    setPoliteNotice(msg);
    pushToast({ msg, kind: "success" });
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
        await queryClient.invalidateQueries({ queryKey: MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY });
        await queryClient.invalidateQueries({
          predicate: (q) => q.queryKey.includes("formats"),
        });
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
        const detailObj =
          err.detailRaw && typeof err.detailRaw === "object"
            ? (err.detailRaw as { error_code?: unknown; message?: unknown })
            : null;
        if (detailObj?.error_code === "builtin_format_required") {
          pushToast({
            msg:
              typeof detailObj.message === "string" && detailObj.message
                ? detailObj.message
                : "平台能力依赖此内置格式，不可停用。",
            kind: "warning",
          });
          return;
        }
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

  const enabledCatalogItems = useMemo(() => {
    return allCatalogItems.filter((item) => {
      if (item.category === "ui_theme") {
        return personalPrefs.active_theme_plugin === item.catalogId;
      }
      if (item.category === "workbench_preset") {
        return personalPrefs.installed_frontend_plugins.includes(item.catalogId);
      }
      if (
        item.category === "notification_channel" &&
        userChannels.some(
          (ch) => ch.bound && item.backendBinding.matchPluginIds.includes(ch.channel_id),
        )
      ) {
        return true;
      }
      const backendMatch = backendStatuses.find(
        (status) =>
          status.extension_point === item.backendBinding.extensionPoint &&
          item.backendBinding.matchPluginIds.includes(status.plugin_id),
      );
      if (backendMatch?.status === "active" || backendMatch?.status === "enabled") {
        return true;
      }
      if (isSuperAdmin) {
        return installedEntries.some(
          (entry) =>
            entry.lifecycleGroup !== "retired" &&
            entry.extensionPoint === item.backendBinding.extensionPoint &&
            item.backendBinding.matchPluginIds.includes(entry.pluginId) &&
            (entry.rawStatus === "active" || entry.rawStatus === "enabled"),
        );
      }
      return false;
    });
  }, [
    allCatalogItems,
    personalPrefs,
    userChannels,
    backendStatuses,
    isSuperAdmin,
    installedEntries,
  ]);

  const orphanBoundChannels = useMemo(
    () =>
      userChannels.filter(
        (ch) =>
          ch.bound &&
          !allCatalogItems.some(
            (item) =>
              item.category === "notification_channel" &&
              item.backendBinding.matchPluginIds.includes(ch.channel_id),
          ),
      ),
    [userChannels, allCatalogItems],
  );

  const enabledPluginsCount = enabledCatalogItems.length + orphanBoundChannels.length;

  const filteredCatalog = useMemo(() => {
    const source = pluginView === "enabled" ? enabledCatalogItems : allCatalogItems;
    const query = url.q.trim().toLowerCase();
    return source.filter((item) => {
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
  }, [pluginView, enabledCatalogItems, allCatalogItems, url.cat, url.tier, url.q]);

  const officialCatalog = useMemo(
    () => filteredCatalog.filter((item) => item.sourceTier === "official"),
    [filteredCatalog],
  );
  const builtinCatalog = useMemo(
    () => filteredCatalog.filter((item) => item.sourceTier === "builtin"),
    [filteredCatalog],
  );
  const thirdPartyCatalog = useMemo(
    () => filteredCatalog.filter((item) => item.sourceTier === "third_party"),
    [filteredCatalog],
  );
  const filteredOrphanBoundChannels = useMemo(() => {
    if (pluginView !== "enabled") return [];
    const query = url.q.trim().toLowerCase();
    return orphanBoundChannels.filter((ch) => {
      if (url.cat !== "all" && url.cat !== "notification_channel") return false;
      if (url.tier !== "all" && ch.source_tier !== url.tier) return false;
      if (query) {
        const hay = [ch.display_name, ch.channel_id, ch.description ?? "", ...ch.capabilities]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }, [pluginView, orphanBoundChannels, url.cat, url.tier, url.q]);

  const filteredGovernance = useMemo(() => {
    const query = url.q.trim().toLowerCase();
    return installedEntries.filter((entry) => {
      if (!url.retired && entry.lifecycleGroup === "retired") return false;
      if (url.ext !== "all" && entry.extensionPoint !== url.ext) return false;
      if (url.tier !== "all" && entry.sourceTier !== url.tier) return false;
      if (
        url.mode !== "all" &&
        (url.mode === "local_process"
          ? entry.runtimeKind !== "local_process" && entry.runtimeKind !== "uv_venv"
          : entry.runtimeKind !== url.mode)
      ) {
        return false;
      }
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

  const loadInferenceRuntime = Boolean(
    isSuperAdmin && selectedPluginItem?.category === "inference",
  );

  const mlTopologyQ = useQuery({
    queryKey: ["admin", "ml-integrations", "topology"],
    queryFn: () => adminMlIntegrationsApi.topology(),
    staleTime: 60_000,
    enabled: loadInferenceRuntime,
    retry: false,
  });

  const mlBackendsAllQ = useQuery({
    queryKey: ["admin", "ml-integrations", "all"],
    queryFn: () => adminMlIntegrationsApi.listAll(),
    staleTime: 60_000,
    enabled: loadInferenceRuntime,
    retry: false,
  });

  const mlGpuResourcesQ = useQuery({
    queryKey: ["admin", "ml-integrations", "gpu-resources"],
    queryFn: () => adminMlIntegrationsApi.gpuResources(),
    staleTime: 60_000,
    enabled: loadInferenceRuntime,
    retry: false,
  });

  const mlOverviewQ = useQuery({
    queryKey: ["admin", "ml-integrations", "overview"],
    queryFn: () => adminMlIntegrationsApi.overview(),
    staleTime: 60_000,
    enabled: loadInferenceRuntime,
    retry: false,
  });

  const mlRuntimeSnapshotQ = useQuery({
    queryKey: ["admin", "ml-integrations", "runtime-snapshot"],
    queryFn: () => adminMlIntegrationsApi.runtimeSnapshot(),
    staleTime: 30_000,
    enabled: loadInferenceRuntime,
    retry: false,
  });

  const mlTopologyData = mlTopologyQ.data ?? null;
  const mlSnapshotData = mlRuntimeSnapshotQ.data ?? null;
  const mlBackendsData = mlBackendsAllQ.data?.items;
  const mlGpuResourcesData = mlGpuResourcesQ.data?.resources ?? null;
  const mlOverviewData = mlOverviewQ.data ?? null;
  const mlRuntimeLoading =
    mlTopologyQ.isFetching ||
    mlBackendsAllQ.isFetching ||
    mlGpuResourcesQ.isFetching ||
    mlOverviewQ.isFetching ||
    mlRuntimeSnapshotQ.isFetching;
  const refetchMlTopology = mlTopologyQ.refetch;
  const refetchMlBackends = mlBackendsAllQ.refetch;
  const refetchMlGpuResources = mlGpuResourcesQ.refetch;
  const refetchMlOverview = mlOverviewQ.refetch;
  const refetchMlSnapshot = mlRuntimeSnapshotQ.refetch;

  const inferenceRuntimeContext = useMemo<PluginInferenceRuntimeContext | null>(() => {
    if (!loadInferenceRuntime) return null;
    const vm = mlTopologyData ? mergeTopologyAndSnapshot(mlTopologyData, mlSnapshotData) : null;
    const diagnostics = mlTopologyData
      ? collectDiagnostics(mlTopologyData, mlSnapshotData, mlGpuResourcesData)
      : [];
    return {
      backends: mlBackendsData ?? [],
      vm,
      gpuResources: mlGpuResourcesData,
      overview: mlOverviewData,
      diagnostics,
      loading: mlRuntimeLoading,
      onRefresh: () => {
        void refetchMlTopology();
        void refetchMlBackends();
        void refetchMlGpuResources();
        void refetchMlOverview();
        void refetchMlSnapshot();
      },
    };
  }, [
    loadInferenceRuntime,
    mlTopologyData,
    mlSnapshotData,
    mlBackendsData,
    mlGpuResourcesData,
    mlOverviewData,
    mlRuntimeLoading,
    refetchMlTopology,
    refetchMlBackends,
    refetchMlGpuResources,
    refetchMlOverview,
    refetchMlSnapshot,
  ]);

  const selectedPluginId = selectedPluginItem?.catalogId ?? null;

  useLayoutEffect(() => {
    const scrollContainer = getWorkspaceScrollContainer();
    if (selectedPluginId) {
      if (scrollContainer) {
        scrollContainer.scrollTop = 0;
      }
      if (typeof window !== "undefined" && window.scrollY !== 0) {
        window.scrollTo({ top: 0, behavior: "instant" });
      }
      return;
    }
    if (savedListScrollTopRef.current !== null && scrollContainer) {
      scrollContainer.scrollTop = savedListScrollTopRef.current;
      savedListScrollTopRef.current = null;
    }
  }, [selectedPluginId]);

  const openPluginDetail = (catalogId: string, tab: PluginDetailTab = "readme") => {
    const scrollContainer = getWorkspaceScrollContainer();
    if (scrollContainer && !selectedPluginId) {
      savedListScrollTopRef.current = scrollContainer.scrollTop;
    }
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

  const deployerNodes = useMemo(
    () => resolveDeployerNodes(deployerStatusQ.data),
    [deployerStatusQ.data],
  );

  const ownedContainerNodeMap = useMemo(() => {
    const map = new Map<string, PluginDeployerNodeOut>();
    for (const node of deployerNodes) {
      if (!node.online) continue;
      for (const id of node.owned_installations) {
        map.set(id, node);
      }
    }
    return map;
  }, [deployerNodes]);

  const ownedContainerIds = useMemo(
    () => new Set(ownedContainerNodeMap.keys()),
    [ownedContainerNodeMap],
  );

  const sshTargetMap = useMemo(() => {
    const map = new Map<string, { target: PluginSshTargetOut; node: PluginDeployerNodeOut }>();
    for (const node of deployerNodes) {
      if (!node.online) continue;
      for (const target of node.ssh_targets ?? []) {
        map.set(target.installation_id, { target, node });
      }
    }
    return map;
  }, [deployerNodes]);

  const openSshManageModal = (entry: InstalledPluginEntry, operation: SshManageOperation) => {
    const sshRecord = sshTargetMap.get(entry.primaryId);
    if (!sshRecord) {
      pushToast({
        msg: "未找到该 SSH 远端受管实例的部署节点定位信息，请刷新部署器状态后重试。",
        kind: "error",
      });
      return;
    }
    let reconcileJobId: string | null = null;
    if (entry.rawStatus === "prepared" || entry.rawStatus === "disabled") {
      const lockedNodeJobs = (deployerStatusQ.data?.jobs ?? []).filter(
        (job) =>
          job.deployment === sshRecord.node.deployment &&
          job.requires_inspection &&
          (job.action === "deploy_inference_ssh" || job.action === "manage_inference_ssh"),
      );
      const exactMatch = lockedNodeJobs.find((job) => {
        const summary = job.request_summary ?? {};
        if (
          typeof summary.installation_id === "string" &&
          summary.installation_id === entry.primaryId
        ) {
          return true;
        }
        return (
          summary.ssh_host === sshRecord.target.ssh_host &&
          summary.host_port === sshRecord.target.host_port
        );
      });
      reconcileJobId = (exactMatch ?? lockedNodeJobs[0])?.id ?? null;
    }
    setDeployModalState({ kind: "closed" });
    setSshManageTarget({
      installationId: entry.primaryId,
      displayName: entry.displayName,
      expectedRevision: entry.revision,
      deployment: sshRecord.node.deployment,
      sshHost: sshRecord.target.ssh_host,
      sshPort: sshRecord.target.ssh_port || 22,
      sshUsername: sshRecord.target.ssh_username,
      expectedHostKeyFingerprint: sshRecord.target.expected_host_key_fingerprint,
      authMethod: sshRecord.target.auth_method ?? "password",
      runtimeMode:
        sshRecord.target.runtime_mode === "uv_venv" || entry.runtimeKind === "uv_venv"
          ? "uv_venv"
          : "container",
      hostPort: sshRecord.target.host_port,
      operation,
      reconcileJobId,
    });
  };

  const openDeployModal = (target: PluginContainerDeployTarget) => {
    if (target.kind === "inference") {
      const { kind: _kind, ...prefill } = target;
      setDeployModalState({ kind: "inference", prefill });
    } else if (target.kind === "trainer") {
      const { kind: _kind, ...prefill } = target;
      setDeployModalState({ kind: "trainer", prefill });
    } else if (target.kind === "notification_channel") {
      const { kind: _kind, ...prefill } = target;
      setDeployModalState({ kind: "notification_channel", prefill });
    } else {
      const { kind: _kind, ...prefill } = target;
      setDeployModalState({ kind: "build_image", prefill });
    }
  };

  const [deletingDeployJobId, setDeletingDeployJobId] = useState<string | null>(null);
  const [pruningDeployJobs, setPruningDeployJobs] = useState(false);

  const handleDeleteDeployJob = async (job: PluginDeployJobOut) => {
    setDeletingDeployJobId(job.id);
    try {
      await adminPluginDeploymentsApi.deleteJob(job.id);
      pushToast({ msg: `已删除任务记录 ${job.id.slice(0, 8)}`, kind: "success" });
      void deployerStatusQ.refetch();
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "删除任务记录失败",
        kind: "error",
      });
    } finally {
      setDeletingDeployJobId(null);
    }
  };

  const handlePruneDeployJobs = async (
    jobs: readonly PluginDeployJobOut[],
    scope: "failed" | "all",
  ) => {
    if (jobs.length === 0) return;
    setPruningDeployJobs(true);
    try {
      const res = await adminPluginDeploymentsApi.pruneJobs({
        statuses:
          scope === "failed" ? ["failed", "interrupted"] : ["succeeded", "failed", "interrupted"],
        job_ids: jobs.map((j) => j.id),
      });
      pushToast({
        msg:
          res.deleted_count > 0
            ? `已清理 ${res.deleted_count} 条历史任务记录`
            : "没有可清理的已结束任务记录",
        kind: "success",
      });
      void deployerStatusQ.refetch();
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "批量清理任务记录失败",
        kind: "error",
      });
    } finally {
      setPruningDeployJobs(false);
    }
  };

  const handleRetryDeployJob = (job: PluginDeployJobOut) => {
    const targetNode = deployerNodes.find((n) => n.deployment === job.deployment);
    if (job.requires_inspection || targetNode?.requires_inspection) {
      pushToast({
        msg: "该中断任务存在待核查的宿主机或远端实例状态，请先完成对账或受管卸载解除锁定后再重试。",
        kind: "error",
      });
      return;
    }
    const summary = job.request_summary ?? {};
    if (
      job.action === "deploy_inference_container" ||
      job.action === "deploy_inference_uv" ||
      job.action === "deploy_inference_ssh"
    ) {
      const catId =
        typeof summary.catalog_id === "string" ? summary.catalog_id : selectedPluginItem?.catalogId;
      if (job.action === "deploy_inference_ssh") {
        try {
          window.sessionStorage.setItem(
            `yoao:plugin-deploy-draft:v1:${catId || "default"}`,
            JSON.stringify({
              deployment: job.deployment,
              name: typeof summary.name === "string" ? summary.name : "",
              hostPort: typeof summary.host_port === "number" ? String(summary.host_port) : "",
              installLocation: "ssh",
              sshHost: typeof summary.ssh_host === "string" ? summary.ssh_host : "",
              sshPort: typeof summary.ssh_port === "number" ? String(summary.ssh_port) : "22",
              sshUsername: typeof summary.ssh_username === "string" ? summary.ssh_username : "",
              sshAuthMethod: summary.auth_method === "private_key" ? "private_key" : "password",
              sshRuntimeMode: summary.runtime_mode === "uv_venv" ? "uv_venv" : "container",
              sshTargetPort:
                typeof summary.host_port === "number" ? String(summary.host_port) : "8005",
              sshGpuUuid: typeof summary.gpu_uuid === "string" ? summary.gpu_uuid : "",
              expectedHostKeyFingerprint:
                typeof summary.expected_host_key_fingerprint === "string"
                  ? summary.expected_host_key_fingerprint
                  : "",
              uvPackagePath: typeof summary.package_path === "string" ? summary.package_path : "",
            }),
          );
        } catch {
          void 0;
        }
      } else if (job.action === "deploy_inference_uv") {
        try {
          window.sessionStorage.setItem(
            `yoao:plugin-deploy-draft:v1:${catId || "default"}`,
            JSON.stringify({
              deployment: job.deployment,
              name: typeof summary.name === "string" ? summary.name : "",
              hostPort: typeof summary.host_port === "number" ? String(summary.host_port) : "",
              gpuChoice:
                typeof summary.gpu_resource_id === "string" ? summary.gpu_resource_id : "cpu",
              installLocation: "local",
              installRuntimeMode: "uv_venv",
              uvPackagePath: typeof summary.package_path === "string" ? summary.package_path : "",
            }),
          );
        } catch {
          void 0;
        }
      } else {
        try {
          window.sessionStorage.setItem(
            `yoao:plugin-deploy-draft:v1:${catId || "default"}`,
            JSON.stringify({
              deployment: job.deployment,
              name: typeof summary.name === "string" ? summary.name : "",
              hostPort: typeof summary.host_port === "number" ? String(summary.host_port) : "",
              installLocation: "local",
              installRuntimeMode: "container",
            }),
          );
        } catch {
          void 0;
        }
      }
      setDeployModalState({
        kind: "inference",
        prefill: {
          catalogId: catId,
          displayName: selectedPluginItem?.displayName,
          name: typeof summary.name === "string" ? summary.name : undefined,
          image: typeof summary.image === "string" ? summary.image : undefined,
          deployment: job.deployment,
          hostPort: typeof summary.host_port === "number" ? summary.host_port : undefined,
          cpus: typeof summary.cpus === "number" ? summary.cpus : undefined,
          gpuResourceId:
            typeof summary.gpu_resource_id === "string" ? summary.gpu_resource_id : null,
          prepareAssets:
            typeof summary.prepare_assets === "boolean" ? summary.prepare_assets : undefined,
          runQualify: typeof summary.run_qualify === "boolean" ? summary.run_qualify : undefined,
          sourceTier:
            summary.source_tier === "official" || summary.source_tier === "third_party"
              ? summary.source_tier
              : job.action === "deploy_inference_uv" || summary.runtime_mode === "uv_venv"
                ? "official"
                : undefined,
          isRetry: true,
        },
      });
      return;
    }
    if (job.action === "onboard_trainer_container") {
      setDeployModalState({
        kind: "trainer",
        prefill: {
          catalogId: selectedPluginItem?.catalogId,
          displayName: selectedPluginItem?.displayName,
          image: typeof summary.image === "string" ? summary.image : undefined,
          deployment: job.deployment,
          sourceTier:
            summary.source_tier === "official" || summary.source_tier === "third_party"
              ? summary.source_tier
              : undefined,
          autoEnable: typeof summary.auto_enable === "boolean" ? summary.auto_enable : undefined,
          isRetry: true,
        },
      });
      return;
    }
    if (job.action === "deploy_notification_channel_container") {
      setDeployModalState({
        kind: "notification_channel",
        prefill: {
          catalogId:
            typeof summary.catalog_id === "string"
              ? summary.catalog_id
              : selectedPluginItem?.catalogId,
          channelId: typeof summary.channel_id === "string" ? summary.channel_id : undefined,
          displayName:
            typeof summary.display_name === "string"
              ? summary.display_name
              : selectedPluginItem?.displayName,
          image: typeof summary.image === "string" ? summary.image : undefined,
          deployment: job.deployment,
          hostPort: typeof summary.host_port === "number" ? summary.host_port : undefined,
          rateLimitPerMinute:
            typeof summary.rate_limit_per_minute === "number"
              ? summary.rate_limit_per_minute
              : undefined,
          sourceTier:
            summary.source_tier === "official" || summary.source_tier === "third_party"
              ? summary.source_tier
              : undefined,
          isRetry: true,
        },
      });
      return;
    }
    if (job.action === "build_plugin_image") {
      setDeployModalState({
        kind: "build_image",
        prefill: {
          catalogId:
            typeof summary.catalog_id === "string"
              ? summary.catalog_id
              : selectedPluginItem?.catalogId,
          displayName: selectedPluginItem?.displayName,
          deployment: job.deployment,
          sourceMode:
            summary.source_mode === "official_catalog" ||
            summary.source_mode === "local_source" ||
            summary.source_mode === "git_url"
              ? summary.source_mode
              : undefined,
          sourcePath: typeof summary.source_path === "string" ? summary.source_path : undefined,
          gitUrl: typeof summary.git_url === "string" ? summary.git_url : undefined,
          gitRef: typeof summary.git_ref === "string" ? summary.git_ref : undefined,
          subdir: typeof summary.subdir === "string" ? summary.subdir : undefined,
          dockerfile: typeof summary.dockerfile === "string" ? summary.dockerfile : undefined,
          targetRegistry:
            typeof summary.target_registry === "string" ? summary.target_registry : undefined,
          imageRepo: typeof summary.image_repo === "string" ? summary.image_repo : undefined,
          imageTag: typeof summary.image_tag === "string" ? summary.image_tag : undefined,
          device:
            summary.device === "cuda" || summary.device === "cpu" ? summary.device : undefined,
          baseImage: typeof summary.base_image === "string" ? summary.base_image : undefined,
          push: typeof summary.push === "boolean" ? summary.push : undefined,
          injectSdk: typeof summary.inject_sdk === "boolean" ? summary.inject_sdk : undefined,
        },
      });
    }
  };

  const handleDeployBuiltImage = (imageRef: string, job: PluginDeployJobOut) => {
    const resultPluginId =
      job.result && typeof job.result.plugin_id === "string" ? job.result.plugin_id : "";
    const resultRepo =
      job.result && typeof job.result.repository === "string" ? job.result.repository : "";
    const isTrainer =
      selectedPluginItem?.category === "trainer" ||
      resultPluginId.includes("trainer") ||
      resultRepo.includes("trainer");
    if (isTrainer) {
      setDeployModalState({
        kind: "trainer",
        prefill: {
          catalogId: selectedPluginItem?.catalogId,
          displayName: selectedPluginItem?.displayName,
          image: imageRef,
          sourceTier: selectedPluginItem?.sourceTier === "third_party" ? "third_party" : "official",
        },
      });
      return;
    }
    const isNotif =
      selectedPluginItem?.category === "notification_channel" ||
      resultPluginId.includes("dm") ||
      resultRepo.includes("notification") ||
      resultRepo.includes("feishu") ||
      resultRepo.includes("dingtalk") ||
      resultRepo.includes("wecom");
    if (isNotif && !isTrainer) {
      const matchedChannelId =
        selectedPluginItem?.category === "notification_channel"
          ? selectedPluginItem.backendBinding.matchPluginIds[0]
          : undefined;
      setDeployModalState({
        kind: "notification_channel",
        prefill: {
          catalogId: selectedPluginItem?.catalogId,
          channelId: matchedChannelId,
          displayName: selectedPluginItem?.displayName,
          description: selectedPluginItem?.summary,
          homepage: selectedPluginItem?.homepage,
          image: imageRef,
          sourceTier: selectedPluginItem?.sourceTier === "third_party" ? "third_party" : "official",
        },
      });
      return;
    }
    const baseName = (
      (job.request_summary && typeof job.request_summary.catalog_id === "string"
        ? job.request_summary.catalog_id
        : null) ??
      selectedPluginItem?.catalogId ??
      resultPluginId ??
      "plugin"
    ).replace(/\./g, "-");
    setDeployModalState({
      kind: "inference",
      prefill: {
        catalogId: selectedPluginItem?.catalogId ?? (resultPluginId || undefined),
        displayName: selectedPluginItem?.displayName,
        name: baseName,
        image: imageRef,
        sourceTier: selectedPluginItem?.sourceTier === "third_party" ? "third_party" : "official",
      },
    });
  };

  const handleManagedContainerAction = async (
    entry: InstalledPluginEntry,
    action:
      | "start_inference_container"
      | "stop_inference_container"
      | "retire_inference_container"
      | "logs_inference_container"
      | "start_notification_channel_container"
      | "stop_notification_channel_container"
      | "retire_notification_channel_container",
  ) => {
    const isNotifAction = action.endsWith("_notification_channel_container");
    const status = deployerStatusQ.data;
    const ownerNode = ownedContainerNodeMap.get(isNotifAction ? entry.uid : entry.primaryId);
    if (!ownerNode || !ownerNode.available) {
      pushToast({
        msg:
          ownerNode?.reason ??
          status?.reason ??
          "纳管该受管实例的部署节点当前不可用，请检查 Runner 状态。",
        kind: "error",
      });
      return;
    }
    const isUvManaged = entry.runtimeKind === "uv_venv";
    const entryIsActive = entry.rawStatus === "active" || entry.rawStatus === "enabled";
    const actionLabel =
      action === "start_inference_container"
        ? isUvManaged
          ? entryIsActive
            ? "重启受管推理进程"
            : "启动受管推理进程"
          : entryIsActive
            ? "重启推理容器"
            : "启动推理容器"
        : action === "stop_inference_container"
          ? isUvManaged
            ? "停止受管推理进程"
            : "停止推理容器"
          : action === "retire_inference_container"
            ? isUvManaged
              ? "卸载受管推理实例"
              : "卸载推理容器"
            : action === "logs_inference_container"
              ? isUvManaged
                ? "查看受管进程日志"
                : "查看容器日志"
              : action === "start_notification_channel_container"
                ? "启动通知渠道容器"
                : action === "stop_notification_channel_container"
                  ? "停止通知渠道容器"
                  : "退役通知渠道容器";
    try {
      const created = await adminPluginDeploymentsApi.submitJob({
        action,
        expected_deployment: ownerNode.deployment,
        expected_runner_id: ownerNode.runner_id,
        ...(isNotifAction
          ? {
              manage_notification_channel: {
                channel_id: entry.primaryId,
                expected_revision: entry.revision,
              },
            }
          : {
              manage_inference: {
                installation_id: entry.primaryId,
                expected_revision: entry.revision,
                ...(action === "logs_inference_container" ? { tail: 120 } : {}),
              },
            }),
      });
      setDeployModalState({
        kind: "job",
        jobId: created.id,
        title: `${actionLabel} · ${entry.displayName}`,
      });
      void deployerStatusQ.refetch();
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "提交宿主机容器操作失败",
        kind: "error",
      });
    }
  };

  const trackedJobBanner: TrackedStartJobBanner | null = useMemo(() => {
    if (!trackedStartJob) return null;
    const job = trackedStartJobQ.data;
    const lastEvent = job?.events[job.events.length - 1];
    return {
      jobId: trackedStartJob.jobId,
      instanceName: trackedStartJob.instanceName,
      status: job?.status ?? "queued",
      phase: job?.phase ?? "queued",
      latestMessage: lastEvent?.message ?? null,
      error: job?.error ?? null,
    };
  }, [trackedStartJob, trackedStartJobQ.data]);

  const handleToggleAdminEntry = (entry: InstalledPluginEntry, nextChecked: boolean) => {
    const isInfContainer =
      entry.extensionPoint === "inference" &&
      (entry.runtimeKind === "container" || entry.runtimeKind === "uv_venv");
    const isNotifContainer =
      entry.extensionPoint === "notification_channel" && entry.runtimeKind === "container";
    const runnerOwnsInf =
      isInfContainer &&
      Boolean(deployerStatusQ.data?.available) &&
      ownedContainerIds.has(entry.primaryId);
    const runnerOwnsNotif =
      isNotifContainer &&
      Boolean(deployerStatusQ.data?.available) &&
      ownedContainerIds.has(entry.uid);
    const sshOwned = sshTargetMap.get(entry.primaryId);
    if (nextChecked) {
      if (isInfContainer && sshOwned) {
        openSshManageModal(entry, "restart");
      } else if (isInfContainer && runnerOwnsInf) {
        void handleManagedContainerAction(entry, "start_inference_container");
      } else if (isNotifContainer && runnerOwnsNotif) {
        void handleManagedContainerAction(entry, "start_notification_channel_container");
      } else {
        void mutateEntryStatus(entry, "enable");
      }
      return;
    }
    if (isInfContainer && sshOwned) {
      openSshManageModal(entry, "stop");
      return;
    }
    if (isInfContainer && runnerOwnsInf) {
      void handleManagedContainerAction(entry, "stop_inference_container");
      return;
    }
    if (isNotifContainer && runnerOwnsNotif) {
      void handleManagedContainerAction(entry, "stop_notification_channel_container");
      return;
    }
    setConfirmState({ entry, kind: "disable" });
  };

  const filterDeployJobsForItem = (
    item: StaticCatalogPluginManifest,
    jobs: readonly PluginDeployJobOut[],
  ): PluginDeployJobOut[] => {
    if (
      item.category !== "inference" &&
      item.category !== "trainer" &&
      item.category !== "notification_channel"
    ) {
      return [];
    }
    const tokens = new Set<string>(
      [item.catalogId, item.catalogId.replace(/\./g, "-"), ...item.backendBinding.matchPluginIds]
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean),
    );
    const matchingInstallIds = new Set<string>();
    const otherInstallIds = new Set<string>();
    for (const entry of installedEntries) {
      if (
        entry.extensionPoint === item.backendBinding.extensionPoint &&
        item.backendBinding.matchPluginIds.includes(entry.pluginId)
      ) {
        matchingInstallIds.add(entry.primaryId);
      } else {
        otherInstallIds.add(entry.primaryId);
      }
    }
    const matchesTokenText = (raw: unknown): boolean => {
      if (typeof raw !== "string" || !raw.trim()) return false;
      const lower = raw.trim().toLowerCase();
      for (const token of tokens) {
        if (lower === token) return true;
        const segments = lower.split(/[/@:._-]+/).filter(Boolean);
        if (segments.includes(token)) return true;
      }
      return false;
    };
    const isTrainerAction = (action: PluginDeployJobOut["action"]) =>
      action === "onboard_trainer_container";
    const isInferenceAction = (action: PluginDeployJobOut["action"]) =>
      action === "deploy_inference_container" ||
      action === "deploy_inference_uv" ||
      action === "deploy_inference_ssh" ||
      action === "manage_inference_ssh" ||
      action === "update_inference_plugin" ||
      action === "start_inference_container" ||
      action === "stop_inference_container" ||
      action === "retire_inference_container" ||
      action === "logs_inference_container";
    const isNotifAction = (action: PluginDeployJobOut["action"]) =>
      action === "deploy_notification_channel_container" ||
      action === "start_notification_channel_container" ||
      action === "stop_notification_channel_container" ||
      action === "retire_notification_channel_container";

    return jobs.filter((job) => {
      if (
        item.category === "inference" &&
        (isTrainerAction(job.action) || isNotifAction(job.action))
      )
        return false;
      if (
        item.category === "trainer" &&
        (isInferenceAction(job.action) || isNotifAction(job.action))
      )
        return false;
      if (
        item.category === "notification_channel" &&
        (isInferenceAction(job.action) || isTrainerAction(job.action))
      )
        return false;

      const summary = job.request_summary ?? {};
      const result = job.result ?? {};
      const channelId =
        typeof summary.channel_id === "string"
          ? summary.channel_id.trim().toLowerCase()
          : typeof result.channel_id === "string"
            ? result.channel_id.trim().toLowerCase()
            : null;
      if (channelId && item.category === "notification_channel") {
        if (tokens.has(channelId)) return true;
      }
      const installId =
        typeof summary.installation_id === "string"
          ? summary.installation_id
          : typeof result.installation_id === "string"
            ? result.installation_id
            : null;
      if (installId) {
        if (matchingInstallIds.has(installId)) return true;
        if (otherInstallIds.has(installId)) return false;
      }

      const explicitCatalog =
        typeof summary.catalog_id === "string" && summary.catalog_id.trim()
          ? summary.catalog_id.trim().toLowerCase()
          : null;
      if (explicitCatalog) {
        return tokens.has(explicitCatalog);
      }

      const resultPlugin =
        typeof result.plugin_id === "string" && result.plugin_id.trim()
          ? result.plugin_id.trim().toLowerCase()
          : null;
      if (resultPlugin) {
        return tokens.has(resultPlugin);
      }

      return (
        matchesTokenText(summary.name) ||
        matchesTokenText(summary.image_repo) ||
        matchesTokenText(summary.image) ||
        matchesTokenText(summary.package_path) ||
        matchesTokenText(summary.source_path) ||
        matchesTokenText(result.image)
      );
    });
  };

  const resolveMatchingAdminEntries = (
    item: StaticCatalogPluginManifest,
  ): InstalledPluginEntry[] => {
    if (!isSuperAdmin) return [];
    if (item.category === "ui_theme" || item.category === "workbench_preset") return [];
    return installedEntries.filter(
      (entry) =>
        entry.lifecycleGroup !== "retired" &&
        entry.extensionPoint === item.backendBinding.extensionPoint &&
        item.backendBinding.matchPluginIds.includes(entry.pluginId),
    );
  };

  const resolveMatchingManageableInstances = (
    item: StaticCatalogPluginManifest,
  ): ManageablePluginInstanceOut[] => {
    if (!isProjectAdmin) return [];
    if (item.category === "ui_theme" || item.category === "workbench_preset") return [];
    return manageableInstances.filter(
      (inst) =>
        inst.extension_point === item.backendBinding.extensionPoint &&
        item.backendBinding.matchPluginIds.includes(inst.plugin_id),
    );
  };

  const resolveCatalogPowerSwitch = (item: StaticCatalogPluginManifest): PluginPowerSwitchState => {
    if (item.category === "ui_theme") {
      const checked = personalPrefs.active_theme_plugin === item.catalogId;
      return {
        checked,
        disabled: false,
        label: checked ? "已开启" : "已关闭",
        title: checked ? `关闭主题：${item.displayName}` : `开启主题：${item.displayName}`,
        onToggle: () => toggleThemePlugin(item.catalogId),
      };
    }
    if (item.category === "workbench_preset") {
      const checked = personalPrefs.installed_frontend_plugins.includes(item.catalogId);
      return {
        checked,
        disabled: false,
        label: checked ? "已开启" : "已关闭",
        title: checked ? `关闭预设：${item.displayName}` : `开启预设：${item.displayName}`,
        onToggle: () => togglePresetPlugin(item.catalogId),
      };
    }

    const backendMatch = resolveBackendMatch(item);
    const backendActive = backendMatch?.status === "active" || backendMatch?.status === "enabled";
    const isBuiltinFormat =
      item.category === "format_adapter" && Boolean(item.backendBinding.builtinFormat);
    const requiredFormatBlocker =
      backendMatch?.can_disable === false
        ? (backendMatch.disable_blocker_reason ?? "平台能力依赖此格式，不可停用")
        : item.backendBinding.canDisable === false
          ? (item.backendBinding.disableBlockerReason ?? "平台能力依赖此格式，不可停用")
          : null;

    if (isSuperAdmin) {
      const entries = resolveMatchingAdminEntries(item);
      const activeEntry = entries.find(
        (e) => e.rawStatus === "active" || e.rawStatus === "enabled",
      );
      const targetEntry = activeEntry ?? entries[0] ?? null;
      if (!targetEntry) {
        if (isBuiltinFormat) {
          return {
            checked: backendActive,
            disabled: true,
            label:
              backendActive && requiredFormatBlocker
                ? "不可停用"
                : backendActive
                  ? "已开启"
                  : "已关闭",
            title: requiredFormatBlocker ?? "正在同步内置格式治理状态",
            onToggle: () => {},
          };
        }
        return {
          checked: false,
          disabled: true,
          label: item.backendBinding.builtinPersonalChannel ? "未开通" : "未部署",
          title: item.backendBinding.builtinPersonalChannel
            ? "尚未在当前数据库预置该内置通道，完成最新数据库迁移后即可一键开启"
            : "尚未部署实例，请进入插件详情「部署与启动」完成部署",
          onToggle: () => {},
        };
      }
      const isActive = targetEntry.rawStatus === "active" || targetEntry.rawStatus === "enabled";
      const isInfContainer =
        targetEntry.extensionPoint === "inference" &&
        (targetEntry.runtimeKind === "container" || targetEntry.runtimeKind === "uv_venv");
      const isUvTarget = targetEntry.runtimeKind === "uv_venv";
      const runnerOwns =
        isInfContainer &&
        Boolean(deployerStatusQ.data?.available) &&
        ownedContainerIds.has(targetEntry.primaryId);

      if (isActive) {
        if (targetEntry.extensionPoint === "format_adapter" && !targetEntry.canDisable) {
          return {
            checked: true,
            disabled: true,
            label: "不可停用",
            title: targetEntry.disableBlockerReason ?? "平台能力依赖此格式，不可停用",
            onToggle: () => {},
          };
        }
        const disabled = isInfContainer && !runnerOwns;
        return {
          checked: true,
          disabled,
          label: "已开启",
          title: disabled
            ? isUvTarget
              ? "宿主机部署器未在线，请连接部署器停止该受管推理进程"
              : "宿主机部署器未在线，请连接部署器或使用 CLI 停止该容器"
            : `关闭：${item.displayName}`,
          onToggle: (next) => {
            if (!next) handleToggleAdminEntry(targetEntry, false);
          },
        };
      }

      if (targetEntry.extensionPoint === "trainer" && targetEntry.rawStatus === "registered") {
        return {
          checked: false,
          disabled: true,
          label: "待核验",
          title: "训练器需先在详情页提交隔离冒烟资格核验报告（qualify）",
          onToggle: () => {},
        };
      }
      if (isInfContainer) {
        const assetReady = isUvTarget || Boolean(targetEntry.assetApproved);
        const canStart = targetEntry.rawStatus === "disabled" && assetReady && runnerOwns;
        return {
          checked: false,
          disabled: !canStart,
          label: "已关闭",
          title: canStart
            ? isUvTarget
              ? `开启受管推理进程：${item.displayName}`
              : `开启推理容器：${item.displayName}`
            : !assetReady
              ? "需先审批模型权重资产清单"
              : isUvTarget
                ? "宿主机部署器未在线或未纳管该受管推理进程"
                : "宿主机部署器未在线或未纳管该推理容器",
          onToggle: (next) => {
            if (next && canStart) handleToggleAdminEntry(targetEntry, true);
          },
        };
      }
      return {
        checked: false,
        disabled: false,
        label: "已关闭",
        title: `开启：${item.displayName}`,
        onToggle: (next) => {
          if (next) handleToggleAdminEntry(targetEntry, true);
        },
      };
    }

    if (isProjectAdmin) {
      const match = resolveManageableMatch(item);
      if (backendActive) {
        return {
          checked: true,
          disabled: true,
          label: requiredFormatBlocker ? "不可停用" : "已开启",
          title: requiredFormatBlocker ?? "停用平台插件仅限超级管理员",
          onToggle: () => {},
        };
      }
      if (match?.can_start) {
        const key = `${match.extension_point}:${match.instance_id}`;
        const busy = startingInstanceKey !== null;
        return {
          checked: false,
          disabled: busy,
          label: startingInstanceKey === key ? "启动中" : "已关闭",
          title: `开启：${item.displayName}`,
          onToggle: (next) => {
            if (next && !busy) void handleStartManageableInstance(match);
          },
        };
      }
      return {
        checked: false,
        disabled: true,
        label: match
          ? "不可开启"
          : item.backendBinding.builtinPersonalChannel
            ? "未开通"
            : "未部署",
        title: match?.start_blocker_reason ?? "等待超级管理员部署与安全核验",
        onToggle: () => {},
      };
    }

    return {
      checked: backendActive,
      disabled: true,
      label:
        backendActive && requiredFormatBlocker
          ? "不可停用"
          : backendActive
            ? "已开启"
            : backendMatch
              ? "已关闭"
              : item.backendBinding.builtinPersonalChannel
                ? "未开通"
                : "未部署",
      title:
        backendActive && requiredFormatBlocker
          ? requiredFormatBlocker
          : "平台级插件开关由管理员控制",
      onToggle: () => {},
    };
  };

  const refreshGovernance = () => {
    void catalogStatusQ.refetch();
    if (isSuperAdmin) {
      void inferenceAdminQ.refetch();
      void trainerAdminQ.refetch();
      void formatAdminQ.refetch();
      void channelAdminQ.refetch();
      void deployerStatusQ.refetch();
    }
  };

  const isRefreshing =
    catalogStatusQ.isFetching ||
    (isSuperAdmin &&
      (inferenceAdminQ.isFetching ||
        trainerAdminQ.isFetching ||
        formatAdminQ.isFetching ||
        channelAdminQ.isFetching));

  const renderCatalogCard = (item: StaticCatalogPluginManifest) => {
    const backendMatch = resolveBackendMatch(item);
    const powerSwitch = resolveCatalogPowerSwitch(item);
    const isThemeActive =
      item.category === "ui_theme" && personalPrefs.active_theme_plugin === item.catalogId;
    const isPresetInstalled =
      item.category === "workbench_preset" &&
      personalPrefs.installed_frontend_plugins.includes(item.catalogId);
    const userChannel =
      item.category === "notification_channel"
        ? userChannels.find((ch) => item.backendBinding.matchPluginIds.includes(ch.channel_id))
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
        onOpenDetail={(tab) => openPluginDetail(item.catalogId, tab)}
        onOpenBind={(channelId) => patchUrl({ bind: channelId })}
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
            <Icon name="bell" size={16} className="shrink-0 text-foreground" />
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
          onClick={() => patchUrl({ bind: ch.channel_id })}
        >
          管理接收地址
        </Button>
      </div>
    </article>
  );

  const officialOrphanChannels = filteredOrphanBoundChannels.filter(
    (ch) => ch.source_tier === "official",
  );
  const thirdPartyOrphanChannels = filteredOrphanBoundChannels.filter(
    (ch) => ch.source_tier !== "official",
  );
  const officialTotalInView = officialCatalog.length + officialOrphanChannels.length;
  const builtinTotalInView = builtinCatalog.length;
  const thirdPartyTotalInView = thirdPartyCatalog.length + thirdPartyOrphanChannels.length;
  const showOfficialSection =
    (url.tier === "all" || url.tier === "official") &&
    (officialTotalInView > 0 || (pluginView === "catalog" && !hasCatalogFilters));
  const showBuiltinSection =
    (url.tier === "all" || url.tier === "builtin") && builtinTotalInView > 0;
  const showThirdPartySection =
    (url.tier === "all" || url.tier === "third_party") &&
    (thirdPartyTotalInView > 0 || (pluginView === "catalog" && !hasCatalogFilters));
  const catalogFilterCount = Number(url.cat !== "all") + Number(url.tier !== "all");

  const pluginsPanelContent = (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="max-w-full overflow-x-auto">
          <SegmentedControl
            aria-label="插件视图"
            value={pluginView}
            onValueChange={(next) => {
              if (next === "catalog" || next === "enabled") {
                patchUrl({ view: next }, { replace: false });
              }
            }}
          >
            <SegmentedControlItem value="catalog">
              插件目录
              <span className="font-sans text-xs tabular-nums text-muted-foreground">
                {allCatalogItems.length}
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

        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
          <SearchInput
            ariaLabel={pluginView === "enabled" ? "搜索已启用插件" : "搜索插件目录"}
            placeholder="搜索名称、能力或发布方"
            value={url.q}
            onChange={(next) => patchUrl({ q: next })}
            width={240}
          />
          <FilterPanel
            open={filterOpen && topView === "plugins"}
            onOpenChange={setFilterOpen}
            trigger={<FilterTrigger count={catalogFilterCount} />}
            title="筛选插件"
            className="w-72"
            footer={
              hasCatalogFilters ? (
                <div className="flex justify-end">
                  <Button type="button" size="sm" variant="ghost" onClick={clearCatalogFilters}>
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
                value={url.cat}
                emptyValue="all"
                onValueChange={(next) =>
                  patchUrl({ cat: (next ?? "all") as CatalogCategoryFilter })
                }
                className="w-full"
              />
              <FilterCombobox
                label="来源层级"
                placeholder="全部来源层级"
                options={TIER_FILTER_OPTIONS}
                value={url.tier}
                emptyValue="all"
                onValueChange={(next) => patchUrl({ tier: (next ?? "all") as SourceTierFilter })}
                className="w-full"
              />
            </div>
          </FilterPanel>
        </div>
      </div>

      {hasCatalogFilters && (
        <div className="flex flex-wrap items-center gap-1.5">
          {url.cat !== "all" && (
            <ActiveFilterChip
              label="类型"
              value={CATEGORY_LABELS[url.cat]}
              onClick={() => setFilterOpen(true)}
              onRemove={() => patchUrl({ cat: "all" })}
            />
          )}
          {url.tier !== "all" && (
            <ActiveFilterChip
              label="来源"
              value={formatSourceTierFilterLabel(url.tier)}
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
            message={(catalogStatusQ.error as Error)?.message ?? "无法读取平台插件启用摘要"}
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
      ) : pluginView === "enabled" && enabledPluginsCount === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center gap-2.5 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon name="brush" size={24} className="text-muted-foreground" />
          <div className="text-sm font-medium text-foreground">尚未启用任何插件</div>
          <p className="m-0 max-w-md text-xs text-muted-foreground">
            可在插件目录开启主题、快捷键预设或绑定通知账号，或在详情页启动平台扩展。
          </p>
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => patchUrl({ view: "catalog", cat: "all" })}
          >
            浏览插件目录
          </Button>
        </div>
      ) : officialTotalInView === 0 && builtinTotalInView === 0 && thirdPartyTotalInView === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon name="search" size={22} className="text-muted-foreground" />
          <div className="text-sm font-medium text-foreground">
            {url.q.trim()
              ? `没有匹配「${url.q.trim()}」的插件`
              : pluginView === "enabled"
                ? "当前筛选条件下没有匹配的已启用插件"
                : "当前筛选条件下没有匹配的插件"}
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            可尝试放宽类型与来源筛选，或清空搜索词查看全部插件。
          </p>
          <Button type="button" size="sm" variant="default" onClick={clearCatalogFilters}>
            清除筛选条件
          </Button>
        </div>
      ) : (
        <div className="@container flex flex-col gap-6">
          {showOfficialSection && (
            <section aria-labelledby="plugins-section-official" className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2
                    id="plugins-section-official"
                    className="m-0 text-sm font-semibold text-foreground"
                  >
                    官方插件
                  </h2>
                  <span className="font-sans text-xs tabular-nums text-muted-foreground">
                    {officialTotalInView}
                  </span>
                  {remoteCatalogQ.data?.cached && remoteCatalogQ.data.commit_sha && (
                    <Badge variant="accent" dot className="font-mono">
                      YOAO-Plugins@{remoteCatalogQ.data.commit_sha.slice(0, 7)}
                    </Badge>
                  )}
                </div>
                <p className="m-0 text-xs text-muted-foreground">来自 YOAO 官方仓库与内置扩展</p>
              </div>
              {officialTotalInView > 0 ? (
                <div className={CATALOG_GRID_CLASS}>
                  {officialCatalog.map(renderCatalogCard)}
                  {officialOrphanChannels.map(renderOrphanChannelCard)}
                </div>
              ) : (
                <p className="m-0 py-2 text-xs text-muted-foreground">
                  暂无官方插件，可点击右上角「更新」同步官方目录。
                </p>
              )}
            </section>
          )}

          {showBuiltinSection && (
            <section
              aria-labelledby="plugins-section-builtin"
              className={
                showOfficialSection
                  ? "flex flex-col gap-3 border-t border-border pt-6"
                  : "flex flex-col gap-3"
              }
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <h2
                    id="plugins-section-builtin"
                    className="m-0 text-sm font-semibold text-foreground"
                  >
                    内置格式
                  </h2>
                  <span className="font-sans text-xs tabular-nums text-muted-foreground">
                    {builtinTotalInView}
                  </span>
                </div>
                <p className="m-0 text-xs text-muted-foreground">
                  进程内内置数据格式，可按需停用；受训练等平台能力依赖的格式不可停用
                </p>
              </div>
              <div className={CATALOG_GRID_CLASS}>{builtinCatalog.map(renderCatalogCard)}</div>
            </section>
          )}

          {showThirdPartySection && (
            <section
              aria-labelledby="plugins-section-third-party"
              className={
                showOfficialSection || showBuiltinSection
                  ? "flex flex-col gap-3 border-t border-border pt-6"
                  : "flex flex-col gap-3"
              }
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <h2
                    id="plugins-section-third-party"
                    className="m-0 text-sm font-semibold text-foreground"
                  >
                    第三方插件
                  </h2>
                  <span className="font-sans text-xs tabular-nums text-muted-foreground">
                    {thirdPartyTotalInView}
                  </span>
                </div>
                <p className="m-0 text-xs text-muted-foreground">
                  通过 Git 仓库、清单 URL 或手动录入添加的外部与自建扩展
                </p>
              </div>
              {thirdPartyTotalInView > 0 ? (
                <div className={CATALOG_GRID_CLASS}>
                  {thirdPartyCatalog.map(renderCatalogCard)}
                  {thirdPartyOrphanChannels.map(renderOrphanChannelCard)}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3 py-2 text-xs text-muted-foreground">
                  <span>
                    尚未添加第三方或自建插件，可通过 Git 仓库链接、manifest URL 或手动录入扩展目录。
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    onClick={() => patchUrl({ installUrl: "1" })}
                  >
                    <Icon name="plus" size={12} />
                    添加第三方插件
                  </Button>
                </div>
              )}
            </section>
          )}
        </div>
      )}
      {isSuperAdmin && <InferenceDataChannelPanel />}
    </div>
  );

  return (
    <Page>
      <div role="status" aria-live="polite" className="sr-only">
        {politeNotice}
      </div>

      {selectedPluginItem ? (
        <PluginDetailView
          item={selectedPluginItem}
          activeTab={url.pTab}
          returnTabLabel={
            topView === "instances" ? "实例" : pluginView === "enabled" ? "已启用" : "插件目录"
          }
          isManager={isManager}
          isSuperAdmin={isSuperAdmin}
          backendMatch={resolveBackendMatch(selectedPluginItem)}
          powerSwitch={resolveCatalogPowerSwitch(selectedPluginItem)}
          matchingAdminEntries={resolveMatchingAdminEntries(selectedPluginItem)}
          matchingManageableInstances={resolveMatchingManageableInstances(selectedPluginItem)}
          startingInstanceKey={startingInstanceKey}
          deployerAvailable={Boolean(deployerStatusQ.data?.available)}
          ownedContainerIds={ownedContainerIds}
          recentDeployJobs={filterDeployJobsForItem(
            selectedPluginItem,
            deployerStatusQ.data?.jobs ?? [],
          )}
          deletingDeployJobId={deletingDeployJobId}
          pruningDeployJobs={pruningDeployJobs}
          onOpenDeployJob={
            isSuperAdmin
              ? (job) =>
                  setDeployModalState({
                    kind: "job",
                    jobId: job.id,
                    title: `容器任务进度与日志 · ${job.deployment}`,
                  })
              : undefined
          }
          onRetryDeployJob={isSuperAdmin ? handleRetryDeployJob : undefined}
          onDeployBuiltImage={isSuperAdmin ? handleDeployBuiltImage : undefined}
          onDeleteDeployJob={isSuperAdmin ? (job) => void handleDeleteDeployJob(job) : undefined}
          onPruneDeployJobs={
            isSuperAdmin ? (jobs, scope) => void handlePruneDeployJobs(jobs, scope) : undefined
          }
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
          onOpenBind={(channelId) => patchUrl({ bind: channelId })}
          onSaveChannelBinding={(id, addr, loc, enableRec, secs) =>
            void handleSaveChannelBinding(id, addr, loc, enableRec, secs)
          }
          onVerifyChannelAddress={(id) => void handleVerifyChannelAddress(id)}
          onUnbindChannel={(id) => void handleUnbindChannel(id)}
          onEnableRecommendedChannelEvents={(id) => void handleEnableRecommendedChannelEvents(id)}
          enablingRecommendedChannel={enablingRecommendedChannel}
          onOpenGovernance={(ext) => patchUrl({ plugin: "", tab: "governance", ext, q: "" })}
          onOpenEntryDetail={(entry) => patchUrl({ detail: entry.uid })}
          onToggleAdminEntry={handleToggleAdminEntry}
          onStartInstance={(inst) => void handleStartManageableInstance(inst)}
          onOpenRegister={openRegisterModal}
          onOpenDeploy={isSuperAdmin ? openDeployModal : undefined}
          onRemoveUrlPlugin={handleRemoveUrlPlugin}
          inferenceRuntimeContext={inferenceRuntimeContext}
          onRefreshRemotePlugin={
            selectedPluginItem.installedFromUrl &&
            !selectedPluginItem.installedFromUrl.startsWith("manual://")
              ? () => void handleRefreshCustomUrlPlugin(selectedPluginItem)
              : !selectedPluginItem.installedFromUrl &&
                  selectedPluginItem.sourceTier === "official" &&
                  isManager
                ? () => void handleSyncRemoteCatalog()
                : undefined
          }
          refreshingRemotePlugin={
            selectedPluginItem.installedFromUrl
              ? refreshingCustomPluginId === selectedPluginItem.catalogId
              : syncingRemoteCatalog
          }
        />
      ) : (
        <>
          <PageHeader
            title={pluginNav.label}
            headingRef={headingRef}
            hints={[
              {
                kind: "help",
                label: "查看插件管理说明",
                title: "插件目录与实例",
                items: [
                  "个人扩展（主题、快捷键预设、通知绑定）启用后仅对当前账号生效。",
                  "平台级插件请在对应插件详情页完成部署、安全核验与启停，再前往业务入口使用。",
                ],
              },
            ]}
            meta={
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">{pluginNav.selected.label}</Badge>
                <Badge variant="outline">{ROLE_LABELS[actor.role] ?? actor.role}视角</Badge>
                {isSuperAdmin && governanceAttentionCount > 0 && (
                  <Badge variant="warning" dot className="tabular-nums">
                    {governanceAttentionCount} 项门禁待处理
                  </Badge>
                )}
              </div>
            }
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={syncingRemoteCatalog}
                  onClick={() => void handleUpdateAllPlugins()}
                >
                  {syncingRemoteCatalog ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <Icon name="refresh" size={12} />
                  )}
                  更新
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => patchUrl({ installUrl: "1" })}
                >
                  <Icon name="plus" size={12} />
                  添加插件到目录
                </Button>
              </div>
            }
          />

          {isManager && topView === "instances" ? (
            isProjectAdmin ? (
              <ProjectAdminInstancesTab
                instances={manageableInstances}
                isLoading={manageableInstancesQ.isPending}
                isError={manageableInstancesQ.isError}
                errorMessage={
                  manageableInstancesQ.error instanceof Error
                    ? manageableInstancesQ.error.message
                    : null
                }
                isFetching={manageableInstancesQ.isFetching}
                extFilter={url.ext}
                searchQuery={url.q}
                startingKey={startingInstanceKey}
                trackedJobBanner={trackedJobBanner}
                onDismissTrackedJob={() => setTrackedStartJob(null)}
                onExtChange={(ext) => patchUrl({ ext })}
                onSearchChange={(q) => patchUrl({ q })}
                onRefresh={() => {
                  void manageableInstancesQ.refetch();
                  void catalogStatusQ.refetch();
                }}
                onStartInstance={(inst) => void handleStartManageableInstance(inst)}
              />
            ) : (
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
                      <SegmentedControlItem value="format_adapter">格式适配器</SegmentedControlItem>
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
                      open={filterOpen && topView === "instances"}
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
                        value={formatSourceTierFilterLabel(url.tier)}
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
                    <Icon name="puzzle" size={24} className="text-muted-foreground" />
                    <div className="text-sm font-medium text-foreground">
                      尚无已登记的平台级插件实例
                    </div>
                    <p className="m-0 max-w-md text-xs text-muted-foreground">
                      请在「插件目录」中选择目标插件（或点击顶部「添加插件到目录」导入第三方清单），进入对应插件详情页的「部署与启动」标签完成容器部署或端点接入。
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        onClick={() => patchUrl({ tab: "catalog" })}
                      >
                        <Icon name="puzzle" size={12} />
                        前往插件目录部署
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        onClick={() => patchUrl({ installUrl: "1" })}
                      >
                        <Icon name="plus" size={12} />
                        添加插件到目录
                      </Button>
                    </div>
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
                        <TableHead>开关</TableHead>
                        <TableHead className="text-right">操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredGovernance.map((entry) => (
                        <GovernanceTableRow
                          key={entry.uid}
                          entry={entry}
                          sshTarget={sshTargetMap.get(entry.primaryId)?.target ?? null}
                          runnerOwnsContainer={
                            (entry.extensionPoint === "inference" &&
                              (entry.runtimeKind === "container" ||
                                entry.runtimeKind === "uv_venv") &&
                              sshTargetMap.has(entry.primaryId)) ||
                            (Boolean(deployerStatusQ.data?.available) &&
                              ((entry.extensionPoint === "inference" &&
                                (entry.runtimeKind === "container" ||
                                  entry.runtimeKind === "uv_venv") &&
                                ownedContainerIds.has(entry.primaryId)) ||
                                (entry.extensionPoint === "notification_channel" &&
                                  entry.runtimeKind === "container" &&
                                  ownedContainerIds.has(entry.uid))))
                          }
                          onOpenDetail={() => patchUrl({ detail: entry.uid })}
                          onToggle={(checked) => handleToggleAdminEntry(entry, checked)}
                          onContainerAction={(action) =>
                            void handleManagedContainerAction(entry, action)
                          }
                          onSshManageAction={(op) => openSshManageModal(entry, op)}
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
                                    err instanceof Error ? err.message : "排空操作失败，请稍后重试",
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
            )
          ) : (
            pluginsPanelContent
          )}
        </>
      )}

      <UrlPluginInstallModal
        open={Boolean(url.installUrl)}
        initialSlugOrUrl={url.installUrl}
        isSuperAdmin={isSuperAdmin}
        onClose={() => patchUrl({ installUrl: "" })}
        onInstallPersonalTheme={handleInstallUrlPersonalTheme}
        onAddCatalogPlugin={handleAddCatalogPlugin}
      />

      <NotificationChannelBindModal
        channel={bindChannelItem}
        open={bindChannelItem !== null}
        enablingRecommended={enablingRecommendedChannel}
        onClose={() => patchUrl({ bind: "" })}
        onSaveBinding={(id, addr, loc, enableRec, secs) =>
          void handleSaveChannelBinding(id, addr, loc, enableRec, secs)
        }
        onVerifyAddress={(id) => void handleVerifyChannelAddress(id)}
        onUnbind={(id) => void handleUnbindChannel(id)}
        onEnableRecommended={(id) => void handleEnableRecommendedChannelEvents(id)}
      />

      <ConnectInferenceServiceModal
        open={url.register === "inference"}
        prefill={registerPrefill?.extensionPoint === "inference" ? registerPrefill : null}
        defaultProjectId={
          new URLSearchParams(search).get("project_id") ??
          new URLSearchParams(search).get("project")
        }
        onClose={() => {
          setRegisterPrefill(null);
          patchUrl({ register: "" });
        }}
        onConnected={(connected) => {
          setPoliteNotice(`已连接推理服务「${connected.name}」`);
        }}
      />

      <TrainerRegisterModal
        open={url.register === "trainer"}
        prefill={registerPrefill?.extensionPoint === "trainer" ? registerPrefill : null}
        onClose={() => {
          setRegisterPrefill(null);
          patchUrl({ register: "" });
        }}
        onSubmit={async (created) => {
          await adminTrainerPluginsApi.register(created.request);
          await queryClient.invalidateQueries({ queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY });
          await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
          setRegisterPrefill(null);
          patchUrl({ register: "" });
          const msg = `已登记${EXTENSION_POINT_LABELS.trainer}插件「${created.displayName}」`;
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
        }}
      />

      <FormatAdapterConnectModal
        open={url.register === "format_adapter"}
        prefill={registerPrefill?.extensionPoint === "format_adapter" ? registerPrefill : null}
        onClose={() => {
          setRegisterPrefill(null);
          patchUrl({ register: "" });
        }}
        onSubmit={async (created) => {
          const payload: RegisterFormatAdapterRequest = {
            endpoint_url: created.endpointUrl,
            auth_token: created.authToken,
            mode: created.mode,
            source_tier: created.sourceTier,
            activate: created.activateImmediately,
            display_name: created.displayName,
            description: created.description,
            homepage: created.homepage,
            manifest: created.manifest,
          };
          await adminFormatAdaptersApi.register(payload);
          await queryClient.invalidateQueries({ queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY });
          await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
          setRegisterPrefill(null);
          patchUrl({ register: "" });
          const msg = `已接入${EXTENSION_POINT_LABELS.format_adapter}插件「${created.displayName}」`;
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
        }}
      />

      <NotificationChannelConnectModal
        open={url.register === "notification_channel"}
        prefill={
          registerPrefill?.extensionPoint === "notification_channel" ? registerPrefill : null
        }
        pluginSettings={pluginSettingsQ.data ?? null}
        onAllowlistHost={handleAllowlistNotificationHost}
        onClose={() => {
          setRegisterPrefill(null);
          patchUrl({ register: "" });
        }}
        onSubmit={async (created) => {
          await notificationChannelsApi.registerAdmin({
            endpoint_url: created.endpointUrl,
            auth_token: created.authToken,
            mode: "direct",
            status: created.activateImmediately ? "active" : "prepared",
            source_tier: created.sourceTier,
            display_name: created.displayName,
            description: created.description,
            homepage: created.homepage,
            rate_limit_per_minute: created.rateLimitPerMinute,
          });
          await queryClient.invalidateQueries({
            queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
          });
          await queryClient.invalidateQueries({ queryKey: userChannelsKey });
          await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
          setRegisterPrefill(null);
          patchUrl({ register: "" });
          const msg = `已接入${EXTENSION_POINT_LABELS.notification_channel}插件「${created.displayName}」`;
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
        }}
      />

      <GovernanceInstanceDetailModal
        entry={governanceDetailEntry}
        open={governanceDetailEntry !== null}
        onClose={() => patchUrl({ detail: "" })}
        onQualifyTrainer={async (pluginId, { sha256, report }) => {
          const target = installedEntries.find(
            (e) => e.extensionPoint === "trainer" && e.primaryId === pluginId,
          );
          if (!target) return;
          try {
            await adminTrainerPluginsApi.qualify(pluginId, {
              expected_revision: target.revision,
              qualification_report_sha256: sha256,
              qualification_report: report,
            });
            await queryClient.invalidateQueries({ queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY });
            await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
            const msg = `训练器「${pluginId}」隔离冒烟报告核验通过，状态晋升为已核验待启用`;
            setPoliteNotice(msg);
            pushToast({ msg, kind: "success" });
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              refreshGovernance();
            }
            pushToast({
              msg: err instanceof Error ? err.message : "资格核验提交失败",
              kind: "error",
            });
            throw err;
          }
        }}
        onApproveInferenceAssets={async (installationId, selectedKeys, state) => {
          const target = installedEntries.find(
            (e) => e.extensionPoint === "inference" && e.primaryId === installationId,
          );
          if (!state.decision) return;
          try {
            await adminInferencePluginsApi.setAssets(installationId, {
              descriptor: state.decision.descriptor,
              descriptor_sha256: state.decision.descriptor_sha256,
              inventory: state.decision.inventory,
              approved: selectedKeys,
              container_id: state.decision.container_id,
              image_id: state.decision.image_id,
              runtime_instance_id: state.decision.runtime_instance_id,
              expected_installation_revision:
                target?.revision ?? state.decision.expected_installation_revision,
              expected_revision: state.revision,
            });
            setApprovedAssetIds((prev) => new Set(prev).add(installationId));
            await queryClient.invalidateQueries({
              queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
            });
            const msg = `推理容器权重资产清单已批准（${selectedKeys.length} 项模型组合）`;
            setPoliteNotice(msg);
            pushToast({ msg, kind: "success" });
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              refreshGovernance();
            }
            pushToast({
              msg: err instanceof Error ? err.message : "资产清单审批失败",
              kind: "error",
            });
            throw err;
          }
        }}
        onUpdateChannel={async (channelId, patch) => {
          const target = installedEntries.find(
            (e) => e.extensionPoint === "notification_channel" && e.primaryId === channelId,
          );
          if (!target) return;
          try {
            await notificationChannelsApi.updateAdmin(channelId, {
              expected_revision: target.revision,
              ...patch,
            });
            await queryClient.invalidateQueries({
              queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
            });
            await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
            const msg = patch.auth_token
              ? `通知渠道「${channelId}」访问令牌与配置已更新`
              : `通知渠道「${channelId}」配置已更新`;
            setPoliteNotice(msg);
            pushToast({ msg, kind: "success" });
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              refreshGovernance();
            }
            pushToast({
              msg: err instanceof Error ? err.message : "渠道配置更新失败",
              kind: "error",
            });
            throw err;
          }
        }}
        onEnableEntry={async (entry) => {
          await mutateEntryStatus(entry, "enable");
        }}
        onOpenBindChannel={(channelId) => patchUrl({ bind: channelId })}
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

      {isSuperAdmin && (
        <>
          <InferenceContainerDeployModal
            open={deployModalState.kind === "inference" || sshManageTarget !== null}
            prefill={deployModalState.kind === "inference" ? deployModalState.prefill : null}
            sshManageTarget={sshManageTarget}
            deployerStatus={deployerStatusQ.data ?? null}
            statusLoading={deployerStatusQ.isPending}
            onRefreshStatus={() => void deployerStatusQ.refetch()}
            onClose={() => {
              setSshManageTarget(null);
              setDeployModalState({ kind: "closed" });
            }}
            onJobCompleted={() => {
              refreshGovernance();
              setPoliteNotice("推理容器部署或远程受管任务已完成，插件状态已同步刷新");
            }}
            onOpenInstallationDetail={(installationId) =>
              patchUrl({ tab: "governance", detail: `inference:${installationId}` })
            }
            onOpenBuildImage={(catalogId, displayName) =>
              setDeployModalState({
                kind: "build_image",
                prefill: { catalogId, displayName },
              })
            }
          />

          <PluginImageBuildModal
            open={deployModalState.kind === "build_image"}
            prefill={deployModalState.kind === "build_image" ? deployModalState.prefill : null}
            deployerStatus={deployerStatusQ.data ?? null}
            statusLoading={deployerStatusQ.isPending}
            onRefreshStatus={() => void deployerStatusQ.refetch()}
            onClose={() => setDeployModalState({ kind: "closed" })}
            onJobCompleted={() => {
              void deployerStatusQ.refetch();
              setPoliteNotice("插件容器镜像已构建并推送，可直接用于跨节点部署");
            }}
            onDeployBuiltImage={handleDeployBuiltImage}
          />

          <TrainerContainerOnboardModal
            open={deployModalState.kind === "trainer"}
            prefill={deployModalState.kind === "trainer" ? deployModalState.prefill : null}
            deployerStatus={deployerStatusQ.data ?? null}
            statusLoading={deployerStatusQ.isPending}
            onRefreshStatus={() => void deployerStatusQ.refetch()}
            onClose={() => setDeployModalState({ kind: "closed" })}
            onJobCompleted={() => {
              refreshGovernance();
              setPoliteNotice("训练器容器自动接入已完成，插件状态已同步刷新");
            }}
          />

          <NotificationChannelDeployModal
            open={deployModalState.kind === "notification_channel"}
            prefill={
              deployModalState.kind === "notification_channel" ? deployModalState.prefill : null
            }
            deployerStatus={deployerStatusQ.data ?? null}
            statusLoading={deployerStatusQ.isPending}
            encryptionKeyConfigured={
              pluginSettingsQ.data?.readiness.notification_channel_encryption_key_configured ?? true
            }
            onRefreshStatus={() => void deployerStatusQ.refetch()}
            onClose={() => setDeployModalState({ kind: "closed" })}
            onJobCompleted={() => {
              refreshGovernance();
              void userChannelsQ.refetch();
              setPoliteNotice("通知渠道容器部署与注册已完成，全体成员现在可绑定个人接收地址");
            }}
            onOpenBuildImage={(catalogId, displayName) =>
              setDeployModalState({
                kind: "build_image",
                prefill: { catalogId, displayName },
              })
            }
          />

          <PluginDeployJobProgressModal
            open={deployModalState.kind === "job"}
            jobId={deployModalState.kind === "job" ? deployModalState.jobId : null}
            title={deployModalState.kind === "job" ? deployModalState.title : undefined}
            deployerStatus={deployerStatusQ.data ?? null}
            statusLoading={deployerStatusQ.isPending}
            onRefreshStatus={() => void deployerStatusQ.refetch()}
            onClose={() => setDeployModalState({ kind: "closed" })}
            onJobCompleted={() => {
              refreshGovernance();
              setPoliteNotice("宿主机容器任务已完成，插件状态已同步刷新");
            }}
            onOpenInstallationDetail={(installationId) =>
              patchUrl({ tab: "governance", detail: `inference:${installationId}` })
            }
            onRetryJob={handleRetryDeployJob}
            onDeployBuiltImage={handleDeployBuiltImage}
            onDeleteJob={(job) => void handleDeleteDeployJob(job)}
          />
        </>
      )}
    </Page>
  );
}

function GovernanceTableRow({
  entry,
  sshTarget,
  runnerOwnsContainer,
  onOpenDetail,
  onToggle,
  onContainerAction,
  onSshManageAction,
  onRequestConfirm,
  onQuiesce,
}: {
  entry: InstalledPluginEntry;
  sshTarget: PluginSshTargetOut | null;
  runnerOwnsContainer: boolean;
  onOpenDetail: () => void;
  onToggle: (checked: boolean) => void;
  onContainerAction: (
    action:
      | "start_inference_container"
      | "stop_inference_container"
      | "retire_inference_container"
      | "logs_inference_container"
      | "start_notification_channel_container"
      | "stop_notification_channel_container"
      | "retire_notification_channel_container",
  ) => void;
  onSshManageAction: (operation: SshManageOperation) => void;
  onRequestConfirm: (kind: GovernanceConfirmKind) => void;
  onQuiesce: () => void;
}): ReactNode {
  const statusMeta = STATUS_BADGE_META[entry.rawStatus];
  const isRetired = entry.rawStatus === "retired";
  const isActive = entry.rawStatus === "active" || entry.rawStatus === "enabled";
  const isInferenceContainer =
    entry.extensionPoint === "inference" &&
    (entry.runtimeKind === "container" || entry.runtimeKind === "uv_venv");
  const isUvManaged = entry.runtimeKind === "uv_venv";
  const isBuiltinFormat =
    entry.extensionPoint === "format_adapter" && entry.runtimeKind === "builtin";
  const blockedByRequiredDep =
    isActive && entry.extensionPoint === "format_adapter" && !entry.canDisable;

  const canEnableInWeb =
    !isRetired &&
    !isActive &&
    !isInferenceContainer &&
    (entry.extensionPoint !== "trainer" ||
      entry.rawStatus === "qualified" ||
      entry.rawStatus === "disabled");

  const assetGateReady =
    isUvManaged || (entry.extensionPoint === "inference" && Boolean(entry.assetApproved));

  const canEnableContainer =
    isInferenceContainer && runnerOwnsContainer && entry.rawStatus === "disabled" && assetGateReady;

  const canRestartManaged =
    isInferenceContainer &&
    runnerOwnsContainer &&
    (isActive || (entry.rawStatus === "disabled" && assetGateReady));

  const canTurnOff =
    isActive && !blockedByRequiredDep && (!isInferenceContainer || runnerOwnsContainer);
  const canTurnOn = canEnableInWeb || canEnableContainer;
  const switchDisabled = isRetired || (isActive ? !canTurnOff : !canTurnOn);

  const switchTitle = isRetired
    ? "已退役实例不可开关"
    : isActive
      ? blockedByRequiredDep
        ? (entry.disableBlockerReason ?? "平台能力依赖此格式，不可停用")
        : canTurnOff
          ? `关闭：${entry.displayName}`
          : isUvManaged
            ? "请连接宿主机部署器停止该受管推理进程"
            : "请连接宿主机部署器或使用 CLI 停止该推理容器"
      : canTurnOn
        ? `开启：${entry.displayName}`
        : entry.extensionPoint === "trainer" && entry.rawStatus === "registered"
          ? "需先提交隔离冒烟资格核验报告（qualify）"
          : isInferenceContainer && !assetGateReady
            ? "需先审批模型权重资产清单"
            : isUvManaged
              ? "宿主机部署器未在线或未纳管该受管推理进程"
              : "宿主机部署器未在线或未纳管该推理容器";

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
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={entry.sourceTier === "official" ? "accent" : "outline"}>
              {formatSourceTierBadgeLabel(entry.sourceTier)}
            </Badge>
            <Badge variant="default">{RUNTIME_KIND_LABELS[entry.runtimeKind]}</Badge>
            {sshTarget && <Badge variant="outline">SSH 远程受管</Badge>}
          </div>
          {sshTarget && (
            <span className="font-mono text-xs text-muted-foreground">
              {sshTarget.ssh_host}:{sshTarget.host_port}
            </span>
          )}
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
          {entry.extensionPoint === "format_adapter" &&
            !entry.canDisable &&
            entry.disableBlockerReason && (
              <span className="text-xs text-muted-foreground">{entry.disableBlockerReason}</span>
            )}
          {cliCommand && !isActive && !isRetired && !runnerOwnsContainer && (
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

      <TableCell>
        <div className="inline-flex items-center gap-2">
          <Switch
            size="sm"
            checked={isActive}
            disabled={switchDisabled}
            aria-label={`开关：${entry.displayName}`}
            title={switchTitle}
            onCheckedChange={onToggle}
          />
          <span className="text-xs text-muted-foreground">
            {blockedByRequiredDep ? "不可停用" : isActive ? "已开启" : "已关闭"}
          </span>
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

          {!isRetired && !isBuiltinFormat && (
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={`更多操作：${entry.displayName}`}
                className="inline-flex size-6 items-center justify-center rounded-md border border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Icon name="more" size={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={onOpenDetail}>查看清单与只读探活</DropdownMenuItem>
                {isInferenceContainer && runnerOwnsContainer && sshTarget ? (
                  <>
                    <DropdownMenuItem onClick={() => onSshManageAction("logs")}>
                      查看日志（SSH 重新授权）
                    </DropdownMenuItem>
                    {canRestartManaged && (
                      <DropdownMenuItem onClick={() => onSshManageAction("restart")}>
                        {isActive ? "重启远程实例（SSH 重新授权）" : "启动远程实例（SSH 重新授权）"}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onClick={() => onSshManageAction("reauth_preflight")}>
                      更新预授权核验（SSH 重新授权）
                    </DropdownMenuItem>
                  </>
                ) : (
                  <>
                    {isInferenceContainer && runnerOwnsContainer && (
                      <DropdownMenuItem
                        onClick={() => onContainerAction("logs_inference_container")}
                      >
                        {isUvManaged ? "查看运行日志" : "查看容器日志"}
                      </DropdownMenuItem>
                    )}
                    {canRestartManaged && (
                      <DropdownMenuItem
                        onClick={() => onContainerAction("start_inference_container")}
                      >
                        {isActive
                          ? isUvManaged
                            ? "重启受管进程"
                            : "重启受管容器"
                          : isUvManaged
                            ? "启动受管进程"
                            : "启动受管容器"}
                      </DropdownMenuItem>
                    )}
                  </>
                )}
                {entry.extensionPoint === "inference" &&
                  entry.runtimeKind === "direct" &&
                  entry.rawStatus === "disabled" && (
                    <DropdownMenuItem onClick={onQuiesce}>执行在途请求排空</DropdownMenuItem>
                  )}
                <DropdownMenuSeparator />
                {isInferenceContainer && runnerOwnsContainer && sshTarget ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onSshManageAction("uninstall")}
                  >
                    卸载远程实例（SSH 重新授权）
                  </DropdownMenuItem>
                ) : entry.rawStatus === "prepared" ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onRequestConfirm("cancel_prepared")}
                  >
                    取消预留占位
                  </DropdownMenuItem>
                ) : isInferenceContainer && runnerOwnsContainer ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onContainerAction("retire_inference_container")}
                  >
                    {isUvManaged ? "卸载并清理受管实例" : "卸载并清理容器"}
                  </DropdownMenuItem>
                ) : !isActive &&
                  entry.extensionPoint === "notification_channel" &&
                  entry.runtimeKind === "container" &&
                  runnerOwnsContainer ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onContainerAction("retire_notification_channel_container")}
                  >
                    退役并清理容器与密钥
                  </DropdownMenuItem>
                ) : !isActive &&
                  !isInferenceContainer &&
                  entry.runtimeKind !== "builtin_personal" ? (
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
