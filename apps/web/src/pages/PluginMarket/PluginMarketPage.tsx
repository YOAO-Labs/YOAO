import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { adminFormatAdaptersApi } from "@/api/adminFormatAdapters";
import {
  adminInferencePluginsApi,
  PLUGIN_REMOVAL_JOBS_QUERY_KEY,
  type PluginRemovalJobOut,
} from "@/api/adminInferencePlugins";
import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
  resolveDeployerNodes,
  type PluginDeployerNodeOut,
  type PluginDeployJobOut,
  type PluginDeployJobSummaryOut,
  type PluginInstallationUpdateStatusOut,
  type PluginSshTargetOut,
  type PluginUpdatesStatusListOut,
  type SshManageOperation,
} from "@/api/adminPluginDeployments";
import {
  adminRemoteNodesApi,
  adminRemoteNodesListQueryKey,
  findPairedRemoteNodeForTarget,
} from "@/api/adminRemoteNodes";
import { adminTrainerPluginsApi } from "@/api/adminTrainerPlugins";
import { authApi, type CustomThemePluginPreference, type UserPreferences } from "@/api/auth";
import { ApiError } from "@/api/client";
import {
  notificationChannelsApi,
  type NotificationChannelUpdateIn,
} from "@/api/notificationChannels";
import { notificationsApi } from "@/api/notifications";
import {
  pluginsApi,
  type CustomCatalogExtensionPoint,
  type CustomPluginCatalogEntryOut,
  type CustomPluginCatalogUpsertRequest,
  type ManageablePluginInstanceOut,
  type RemotePluginCatalogResponse,
  type RemotePluginCatalogSyncResponse,
} from "@/api/plugins";
import {
  workbenchPluginsApi,
  type WorkbenchPluginInstallationOut,
  type WorkbenchPluginSource,
} from "@/api/workbenchPlugins";
import { Page, PageHeader } from "@/components/layout/Page";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/shadcn/ui/sheet";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { getPluginMarketNavigation } from "@/components/shell/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { DesktopRemoteComputeSection } from "@/components/desktop/DesktopRemoteComputeSection";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";
import { userPreferencesQueryKey } from "@/pages/Workbench/state/useUserPreferences";

import { customPrefToCatalogItem } from "./ActiveThemePluginHost";
import type { OrgChannelProbeFeedback } from "./NotificationChannelOrgConfigPanel";
import { OFFICIAL_PLUGIN_CATALOG } from "./officialPluginCatalog";
import {
  canOneClickUpdateDirectly,
  isInferenceGpuEntry,
  isPluginUpdateJobActive,
  PLUGIN_UPDATES_STATUS_QUERY_KEY,
  resolveEffectiveCutoverStrategy,
  summarizeCatalogPluginUpdates,
  type CatalogPluginUpdateSummary,
} from "./pluginUpdateHelpers";
import { PluginCatalogView } from "./PluginCatalogView";
import { DeployJobDeleteDialog } from "./DeployJobDeleteDialog";
import { refreshDeployJobs } from "./deployJobActions";
import type { PluginContainerDeployTarget, PluginDeployModalState } from "./PluginDeployJobViews";
import type { PluginPowerSwitchState } from "./PluginDetailView";
import type { ManagedContainerActionKind } from "./PluginGovernanceTable";
import { EXTENSION_POINT_LABELS, type GovernanceConfirmKind } from "./PluginMarketModals";
import { PluginMarketModalHost } from "./PluginMarketModalHost";
import { WorkbenchPluginCatalog } from "./WorkbenchPluginCatalog";
import { WorkbenchPluginInstallModal } from "./WorkbenchPluginInstallModal";
import {
  ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
  ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
  ADMIN_TRAINER_PLUGINS_QUERY_KEY,
  INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
  MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY,
  PLUGIN_CATALOG_STATUS_QUERY_KEY,
  PLUGIN_CUSTOM_CATALOG_QUERY_KEY,
  PLUGIN_MARKET_URL_DEFAULTS,
  PLUGIN_REMOTE_CATALOG_QUERY_KEY,
  RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS,
  USER_NOTIFICATION_CHANNELS_QUERY_KEY,
  WORKBENCH_INSTALLATIONS_QUERY_KEY,
  buildRegisterPrefillFromCatalogItem,
  mergePersonalPluginPreferences,
  normalizeInstalledPlugins,
  pluginMarketUrlCodec,
  selectPersonalPluginPreferences,
  usePluginMarketActor,
  type BackendExtensionPoint,
  type FormatAdapterPluginRecord,
  type InstalledPluginEntry,
  type NotificationChannelAdminRecord,
  type PersonalPluginPreferencesState,
  type PlatformRegisterPrefill,
  type PluginCatalogView as PluginCatalogViewMode,
  type PluginDetailTab,
  type PublicBackendPluginStatusItem,
  type RegisterableExtensionPoint,
  type StaticCatalogPluginManifest,
  type TrainerPluginRecord,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";
import type { TrackedStartJobBanner } from "./ProjectAdminInstancesTab";
import { customCatalogEntryToManifest, mergeRemoteAndStaticCatalog } from "./remoteCatalogMerge";
import { toCustomThemePreference } from "./UrlPluginInstallModal";

const PluginDetailView = lazy(() =>
  import("./PluginDetailView").then((m) => ({ default: m.PluginDetailView })),
);
const PluginGovernanceTable = lazy(() =>
  import("./PluginGovernanceTable").then((m) => ({ default: m.PluginGovernanceTable })),
);
const ProjectAdminInstancesTab = lazy(() =>
  import("./ProjectAdminInstancesTab").then((m) => ({ default: m.ProjectAdminInstancesTab })),
);

const DEFAULT_PERSONAL_PREFS: PersonalPluginPreferencesState = {
  active_theme_plugin: null,
  installed_frontend_plugins: [],
};

type RefreshableThirdPartyTarget =
  | {
      store: "theme_pref";
      item: StaticCatalogPluginManifest;
      sourceUrl: string;
    }
  | {
      store: "platform_catalog";
      item: Pick<StaticCatalogPluginManifest, "catalogId" | "displayName">;
      extensionPoint: CustomPluginCatalogEntryOut["extension_point"];
      sourceUrl: string;
      expectedRevision: number;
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
      entry: CustomPluginCatalogEntryOut;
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
    if (target.store === "platform_catalog") {
      const res = await pluginsApi.upsertCustomCatalog({
        source_type: "url",
        source_url: target.sourceUrl,
        catalog_id: target.item.catalogId,
        extension_point: target.extensionPoint,
        expected_revision: target.expectedRevision,
      });
      return {
        kind: "updated_catalog",
        oldId: target.item.catalogId,
        displayName: res.entry.display_name,
        entry: res.entry,
      };
    }
    const res = await pluginsApi.inspectUrl(target.sourceUrl);
    if (!res.ok || !res.manifest) {
      return {
        kind: "failed",
        displayName: target.item.displayName,
        reason: res.message ?? res.title ?? "远程更新插件信息失败",
      };
    }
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
  } catch (err) {
    return {
      kind: "failed",
      displayName: target.item.displayName,
      reason: err instanceof Error ? err.message : "远程更新插件信息失败",
    };
  }
}

function fetchTrainerRecords(): Promise<TrainerPluginRecord[]> {
  return adminTrainerPluginsApi.list(true).then((items) =>
    items.map((item) => {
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
    }),
  );
}

function fetchFormatRecords(): Promise<FormatAdapterPluginRecord[]> {
  return adminFormatAdaptersApi.list(true);
}

function fetchChannelRecords(): Promise<NotificationChannelAdminRecord[]> {
  return notificationChannelsApi
    .listAdmin(true)
    .then((items) => items as unknown as NotificationChannelAdminRecord[]);
}

function resolveSafeReturnTo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  if (trimmed.startsWith("/plugins")) return null;
  return trimmed;
}

export interface PluginMarketPageProps {
  showValidationDemoInRegister?: boolean;
}

export function PluginMarketPage(_props: PluginMarketPageProps = {}): ReactNode {
  const actor = usePluginMarketActor();
  const isSuperAdmin = actor.role === "super_admin";
  const isProjectAdmin = actor.role === "project_admin";
  const isManager = isSuperAdmin || isProjectAdmin;
  const canInstallWorkbenchBundle =
    isSuperAdmin || (actor.edition === "personal" && isProjectAdmin);
  const [workbenchInstall, setWorkbenchInstall] = useState<{
    userId: string | null;
    source?: WorkbenchPluginSource;
    upgradeTarget?: WorkbenchPluginInstallationOut;
  } | null>(null);
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const location = useLocation();
  const { search } = location;
  const pluginNav = getPluginMarketNavigation(actor.role, search);

  const sourceProjectId = useMemo(() => {
    const params = new URLSearchParams(search);
    return params.get("project_id") ?? params.get("project");
  }, [search]);

  const safeReturnTo = useMemo(() => {
    const stateObj =
      location.state && typeof location.state === "object"
        ? (location.state as { returnTo?: unknown })
        : null;
    const fromState = resolveSafeReturnTo(stateObj?.returnTo);
    if (fromState) return fromState;
    const params = new URLSearchParams(search);
    return resolveSafeReturnTo(params.get("return_to") ?? params.get("returnTo"));
  }, [location.state, search]);

  const { state: url, patch: patchUrl } = useUrlFilterState({
    codec: pluginMarketUrlCodec,
    defaults: PLUGIN_MARKET_URL_DEFAULTS,
  });

  const topView = pluginNav.selected.key;
  const pluginView: PluginCatalogViewMode = url.view;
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

  useEffect(() => {
    const params = new URLSearchParams(search);
    const hasLegacyBuiltin =
      params.get("tier") === "builtin" ||
      params.get("mode") === "builtin" ||
      (params.get("plugin")?.trim() ?? "").startsWith("builtin.format.");
    if (hasLegacyBuiltin) {
      patchUrl({}, { replace: true });
    }
  }, [search, patchUrl]);

  const [filterOpen, setFilterOpen] = useState(false);
  const [politeNotice, setPoliteNotice] = useState("");
  const [startingInstanceKey, setStartingInstanceKey] = useState<string | null>(null);
  const [togglingCatalogId, setTogglingCatalogId] = useState<string | null>(null);
  const [trackedStartJob, setTrackedStartJob] = useState<{
    jobId: string;
    instanceName: string;
  } | null>(null);
  const [deployModalState, setDeployModalState] = useState<PluginDeployModalState>({
    kind: "closed",
  });
  const [approvedAssetIds, setApprovedAssetIds] = useState<ReadonlySet<string>>(() => new Set());
  const [quiescedRevisions, setQuiescedRevisions] = useState<Record<string, number>>({});
  const [probingUid, setProbingUid] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, OrgChannelProbeFeedback>>({});
  const [confirmState, setConfirmState] = useState<{
    entry: InstalledPluginEntry;
    kind: GovernanceConfirmKind;
  } | null>(null);
  const [registerPrefill, setRegisterPrefill] = useState<PlatformRegisterPrefill | null>(null);
  const [enablingOfficialFormatId, setEnablingOfficialFormatId] = useState<string | null>(null);
  const [syncingRemoteCatalog, setSyncingRemoteCatalog] = useState(false);
  const [refreshingCustomPluginId, setRefreshingCustomPluginId] = useState<string | null>(null);
  const [enablingRecommendedChannel, setEnablingRecommendedChannel] = useState(false);

  const openRegisterModal = (prefill: PlatformRegisterPrefill | RegisterableExtensionPoint) => {
    if (typeof prefill === "string") {
      setRegisterPrefill(null);
      patchUrl({ installUrl: "", ext: prefill, register: prefill });
      return;
    }
    if (prefill.extensionPoint === "notification_channel" || prefill.extensionPoint === "trainer") {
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

  const personalPrefsKey = userPreferencesQueryKey(actor.userId);
  const personalPrefsQ = useQuery({
    queryKey: personalPrefsKey,
    queryFn: () => authApi.getPreferences(),
    select: selectPersonalPluginPreferences,
    enabled: Boolean(actor.userId),
    staleTime: 5 * 60_000,
  });

  const customCatalogQ = useQuery({
    queryKey: PLUGIN_CUSTOM_CATALOG_QUERY_KEY,
    queryFn: () => pluginsApi.listCustomCatalog(),
    staleTime: 60_000,
  });

  const workbenchQuery = useQuery({
    queryKey: [...WORKBENCH_INSTALLATIONS_QUERY_KEY, actor.userId, actor.role, actor.edition],
    queryFn: workbenchPluginsApi.listInstallations,
    enabled: isManager && topView === "plugins",
    retry: false,
  });

  const openWorkbenchSource = canInstallWorkbenchBundle
    ? (source: WorkbenchPluginSource) => {
        patchUrl({ installUrl: "" });
        setWorkbenchInstall({ userId: actor.userId, source });
      }
    : undefined;

  const [catalogDeleteTarget, setCatalogDeleteTarget] = useState<{
    catalogId: string;
    displayName: string;
    isPersonalTheme?: boolean;
  } | null>(null);
  const [recheckingRemovalId, setRecheckingRemovalId] = useState<string | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingInstallationId, setUpdatingInstallationId] = useState<string | null>(null);
  const [focusUpdateSection, setFocusUpdateSection] = useState(false);

  const pluginUpdatesStatusQ = useQuery({
    queryKey: PLUGIN_UPDATES_STATUS_QUERY_KEY,
    queryFn: () => adminPluginDeploymentsApi.getUpdateStatuses(),
    enabled: isSuperAdmin,
    staleTime: 60_000,
    retry: false,
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some((item) => isPluginUpdateJobActive(item)) ? 2500 : false;
    },
  });

  const updateStatusByInstallationId = useMemo(() => {
    const map = new Map<string, PluginInstallationUpdateStatusOut>();
    for (const item of pluginUpdatesStatusQ.data?.items ?? []) {
      if (!item.superseded_by_installation_id) {
        map.set(item.installation_id, item);
      }
    }
    return map;
  }, [pluginUpdatesStatusQ.data]);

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
        mode: item.mode === "builtin_org" ? "builtin_org" : "builtin_personal",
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

  const personalPrefs = personalPrefsQ.data ?? DEFAULT_PERSONAL_PREFS;
  const userChannels = useMemo(() => userChannelsQ.data ?? [], [userChannelsQ.data]);
  const backendStatuses = useMemo(
    () =>
      (catalogStatusQ.data ?? []).filter(
        (status) =>
          !(status.extension_point === "format_adapter" && status.source_tier === "builtin"),
      ),
    [catalogStatusQ.data],
  );
  const persistedUrlThemes = useMemo(
    () => (personalPrefs.custom_url_plugins ?? []).map(customPrefToCatalogItem),
    [personalPrefs.custom_url_plugins],
  );
  const platformCustomCatalogEntries = useMemo(
    () => customCatalogQ.data ?? [],
    [customCatalogQ.data],
  );
  const platformCustomCatalogItems = useMemo(
    () =>
      platformCustomCatalogEntries
        .filter((entry) => entry.extension_point !== "workbench")
        .map(customCatalogEntryToManifest),
    [platformCustomCatalogEntries],
  );
  const workbenchSources = useMemo(
    () => platformCustomCatalogEntries.filter((entry) => entry.extension_point === "workbench"),
    [platformCustomCatalogEntries],
  );
  const officialCatalogItems = useMemo(
    () => mergeRemoteAndStaticCatalog(remoteCatalogQ.data, OFFICIAL_PLUGIN_CATALOG),
    [remoteCatalogQ.data],
  );
  const allCatalogItems = useMemo(() => {
    const seen = new Set<string>();
    const combined: StaticCatalogPluginManifest[] = [];
    for (const item of [
      ...officialCatalogItems,
      ...persistedUrlThemes,
      ...platformCustomCatalogItems,
    ]) {
      const normalizedId = item.catalogId.toLowerCase();
      if (!seen.has(normalizedId)) {
        seen.add(normalizedId);
        combined.push(item);
      }
    }
    return combined;
  }, [officialCatalogItems, persistedUrlThemes, platformCustomCatalogItems]);

  const selectedPluginItem = useMemo(
    () =>
      url.plugin ? (allCatalogItems.find((item) => item.catalogId === url.plugin) ?? null) : null,
    [url.plugin, allCatalogItems],
  );

  const inGovernanceView = isSuperAdmin && topView === "instances";
  const inSetupTab = Boolean(selectedPluginItem && url.pTab === "configure");

  const needInferenceAdmin =
    isSuperAdmin &&
    (inGovernanceView ||
      url.detail.startsWith("inference:") ||
      (inSetupTab && selectedPluginItem?.category === "inference") ||
      deployModalState.kind === "inference");

  const needTrainerAdmin =
    isSuperAdmin &&
    (inGovernanceView ||
      url.detail.startsWith("trainer:") ||
      (inSetupTab && selectedPluginItem?.category === "trainer") ||
      deployModalState.kind === "trainer");

  const needFormatAdmin =
    isSuperAdmin &&
    (inGovernanceView ||
      url.detail.startsWith("format_adapter:") ||
      url.register === "format_adapter" ||
      (inSetupTab && selectedPluginItem?.category === "format_adapter"));

  const needChannelAdmin =
    isSuperAdmin &&
    (inGovernanceView ||
      url.detail.startsWith("notification_channel:") ||
      (inSetupTab && selectedPluginItem?.category === "notification_channel"));

  const needDeployerStatus =
    isSuperAdmin &&
    (inGovernanceView ||
      Boolean(url.detail) ||
      (inSetupTab &&
        (selectedPluginItem?.category === "inference" ||
          selectedPluginItem?.category === "trainer")) ||
      deployModalState.kind !== "closed");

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
    enabled: needDeployerStatus,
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

  const inferenceAdminQ = useQuery({
    queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
    queryFn: () => adminInferencePluginsApi.list(),
    staleTime: 60_000,
    enabled: needInferenceAdmin,
  });

  const removalJobsQ = useQuery({
    queryKey: PLUGIN_REMOVAL_JOBS_QUERY_KEY,
    queryFn: () => adminInferencePluginsApi.listRemovalJobs(),
    staleTime: 10_000,
    enabled: needInferenceAdmin,
    retry: false,
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      const hasInFlight = items.some(
        (job) => job.status === "queued" || job.status === "draining" || job.status === "removing",
      );
      return hasInFlight ? 2000 : false;
    },
  });

  const removalJobsByInstallation = useMemo(() => {
    const map = new Map<string, PluginRemovalJobOut>();
    for (const job of removalJobsQ.data?.items ?? []) {
      if (job.status === "succeeded") continue;
      if (!map.has(job.installation_id)) {
        map.set(job.installation_id, job);
      }
    }
    return map;
  }, [removalJobsQ.data]);

  const trainerAdminQ = useQuery({
    queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY,
    queryFn: fetchTrainerRecords,
    staleTime: 60_000,
    enabled: needTrainerAdmin,
  });

  const formatAdminQ = useQuery({
    queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
    queryFn: fetchFormatRecords,
    staleTime: 60_000,
    enabled: needFormatAdmin,
  });

  const channelAdminQ = useQuery({
    queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
    queryFn: fetchChannelRecords,
    staleTime: 60_000,
    enabled: needChannelAdmin,
  });

  const manageableInstances = useMemo(
    () =>
      (manageableInstancesQ.data ?? []).filter(
        (inst) =>
          !(
            inst.extension_point === "format_adapter" &&
            (inst.source_tier === "builtin" || inst.execution_mode === "builtin")
          ),
      ),
    [manageableInstancesQ.data],
  );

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

  const handleInstallUrlPersonalTheme = (pref: CustomThemePluginPreference) => {
    const existingCustom = personalPrefs.custom_url_plugins ?? [];
    const nextCustom = [pref, ...existingCustom.filter((c) => c.plugin_id !== pref.plugin_id)];
    const next: PersonalPluginPreferencesState = {
      active_theme_plugin: personalPrefs.active_theme_plugin,
      installed_frontend_plugins: [...personalPrefs.installed_frontend_plugins],
      custom_url_plugins: nextCustom,
    };
    patchUrl({ installUrl: "", plugin: pref.plugin_id, pTab: "configure" }, { replace: false });
    void persistPersonalPrefs(
      next,
      `已将主题「${pref.display_name}」添加到目录，可通过开关按需开启`,
    );
  };

  const handleAddCatalogPlugin = async (request: CustomPluginCatalogUpsertRequest) => {
    const res = await pluginsApi.upsertCustomCatalog(request);
    await queryClient.invalidateQueries({ queryKey: PLUGIN_CUSTOM_CATALOG_QUERY_KEY });
    await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
    const entry = res.entry;
    if (entry.extension_point === "workbench") {
      patchUrl({
        installUrl: "",
        tab: "catalog",
        view: "catalog",
        cat: "workbench",
        tier: "all",
        q: "",
        plugin: "",
      });
      const msg = `已将「${entry.display_name}」添加到目录，安装前仍需核验签名与权限。`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
      return;
    }
    const isFormat = entry.extension_point === "format_adapter";
    patchUrl(
      { installUrl: "", plugin: entry.catalog_id, pTab: isFormat ? "overview" : "configure" },
      { replace: false },
    );
    const msg =
      res.outcome === "unchanged"
        ? `平台目录已存在相同版本的「${entry.display_name}」`
        : isFormat
          ? `已将格式插件「${entry.display_name}」添加到平台目录，可直接点击「安装格式插件包」完成安装`
          : `已将插件「${entry.display_name}」添加到平台目录，可在详情页「部署与启动」中完成部署`;
    setPoliteNotice(msg);
    pushToast({ msg, kind: "success" });
  };

  const handleRequestRemoveUrlPlugin = (catalogId: string) => {
    const target = allCatalogItems.find((item) => item.catalogId === catalogId);
    if (!target) return;
    setCatalogDeleteTarget({
      catalogId: target.catalogId,
      displayName: target.displayName,
      isPersonalTheme: target.category === "ui_theme",
    });
  };

  const handleConfirmRemoveUrlPlugin = (catalogId: string) => {
    setCatalogDeleteTarget(null);
    const target = allCatalogItems.find((item) => item.catalogId === catalogId);
    const platformEntry = platformCustomCatalogEntries.find(
      (entry) => entry.catalog_id === catalogId,
    );
    if (platformEntry && !catalogDeleteTarget?.isPersonalTheme) {
      if (!isSuperAdmin) return;
      void (async () => {
        try {
          await pluginsApi.deleteCustomCatalog(catalogId, platformEntry.revision);
          await queryClient.invalidateQueries({ queryKey: PLUGIN_CUSTOM_CATALOG_QUERY_KEY });
          patchUrl({ plugin: "", pTab: "overview" });
          const msg = `已从自定义目录删除「${platformEntry.display_name}」（已运行的插件实例不受影响）`;
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            await queryClient.invalidateQueries({ queryKey: PLUGIN_CUSTOM_CATALOG_QUERY_KEY });
            pushToast({
              msg: "目录条目修订号已变更，已刷新最新目录，请重试。",
              kind: "warning",
            });
            return;
          }
          pushToast({
            msg: err instanceof Error ? err.message : "删除自定义目录项失败，请稍后重试",
            kind: "error",
          });
        }
      })();
      return;
    }

    if (!catalogDeleteTarget?.isPersonalTheme) return;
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
    patchUrl({ plugin: "", pTab: "overview" });
    void persistPersonalPrefs(next, `已删除个人主题「${target?.displayName ?? catalogId}」`);
  };

  const handleUpdateAllPlugins = async () => {
    if (syncingRemoteCatalog) return;
    setSyncingRemoteCatalog(true);
    if (isManager)
      void queryClient.invalidateQueries({ queryKey: WORKBENCH_INSTALLATIONS_QUERY_KEY });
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
      if (isSuperAdmin) {
        for (const entry of platformCustomCatalogEntries) {
          if (entry.source_type !== "url" || !entry.source_url || seenIds.has(entry.catalog_id))
            continue;
          seenIds.add(entry.catalog_id);
          thirdPartyTargets.push({
            store: "platform_catalog",
            item: { catalogId: entry.catalog_id, displayName: entry.display_name },
            extensionPoint: entry.extension_point,
            sourceUrl: entry.source_url,
            expectedRevision: entry.revision,
          });
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: PLUGIN_CUSTOM_CATALOG_QUERY_KEY });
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
        await queryClient.invalidateQueries({ queryKey: PLUGIN_CUSTOM_CATALOG_QUERY_KEY });
      }

      const thirdTotal = thirdPartyTargets.length;
      const failureSummary =
        failedThirdParty.length > 0
          ? failedThirdParty.map((item) => `${item.displayName}：${item.reason}`).join("；")
          : undefined;

      if (officialOutcome.kind === "synced") {
        const synced = officialOutcome.data;
        let updatableInstanceCount: number | null = null;
        if (isSuperAdmin) {
          try {
            const checked = await adminPluginDeploymentsApi.checkUpstreamUpdates({
              sync_catalog: false,
            });
            queryClient.setQueryData<PluginUpdatesStatusListOut>(
              PLUGIN_UPDATES_STATUS_QUERY_KEY,
              checked,
            );
            updatableInstanceCount = checked.items.filter(
              (item) => !item.superseded_by_installation_id && item.update_available,
            ).length;
          } catch {
            void queryClient.invalidateQueries({ queryKey: PLUGIN_UPDATES_STATUS_QUERY_KEY });
          }
        }
        const shortSha = synced.commit_sha ? synced.commit_sha.slice(0, 7) : synced.ref;
        const warningText =
          synced.warnings.length > 0 ? `告警：${synced.warnings.join("；")}` : undefined;
        const instanceUpdateSuffix =
          updatableInstanceCount !== null && updatableInstanceCount > 0
            ? ` · 发现 ${updatableInstanceCount} 个运行实例可更新`
            : "";
        if (thirdTotal === 0) {
          const summaryParts = [
            `已同步官方插件仓库（${shortSha}），共 ${synced.items.length} 个插件`,
            `新增 ${synced.added_ids.length}`,
            `更新 ${synced.updated_ids.length}`,
          ];
          if (synced.removed_ids.length > 0) {
            summaryParts.push(`移除 ${synced.removed_ids.length}`);
          }
          const msg = `${summaryParts.join(" · ")}${instanceUpdateSuffix}`;
          setPoliteNotice(msg);
          pushToast({
            msg,
            sub: warningText,
            kind: synced.warnings.length > 0 ? "warning" : "success",
          });
        } else if (failedThirdParty.length === 0) {
          const msg = `已更新官方插件仓库（${shortSha}，新增 ${synced.added_ids.length} / 更新 ${synced.updated_ids.length}）与 ${succeededThirdPartyCount} 个第三方插件${instanceUpdateSuffix}`;
          setPoliteNotice(msg);
          pushToast({
            msg,
            sub: warningText,
            kind: synced.warnings.length > 0 ? "warning" : "success",
          });
        } else {
          const msg = `官方插件仓库已更新（${shortSha}），第三方插件更新 ${succeededThirdPartyCount}/${thirdTotal}（${failedThirdParty.length} 个失败）${instanceUpdateSuffix}`;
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
    if (
      item.category !== "ui_theme" &&
      (!isSuperAdmin ||
        item.category === "workbench_preset" ||
        item.category === "notification_channel")
    ) {
      return;
    }
    setRefreshingCustomPluginId(item.catalogId);
    try {
      const outcome = await inspectThirdPartyTarget(
        item.category === "ui_theme"
          ? {
              store: "theme_pref",
              item,
              sourceUrl: item.installedFromUrl,
            }
          : {
              store: "platform_catalog",
              item,
              extensionPoint: item.category as CustomCatalogExtensionPoint,
              sourceUrl: item.installedFromUrl,
              expectedRevision: item.customCatalogRevision ?? 1,
            },
      );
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

      await queryClient.invalidateQueries({ queryKey: PLUGIN_CUSTOM_CATALOG_QUERY_KEY });
      const hashSuffix = outcome.entry.content_hash
        ? `（${outcome.entry.content_hash.slice(0, 12)}）`
        : "";
      const msg = `已更新平台目录插件「${outcome.entry.display_name}」至 v${outcome.entry.version}${hashSuffix}`;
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

  const refreshGovernance = useCallback(() => {
    void catalogStatusQ.refetch();
    if (isSuperAdmin) {
      void queryClient.invalidateQueries({ queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY });
      void refreshDeployJobs(queryClient);
    }
  }, [catalogStatusQ, isSuperAdmin, queryClient]);

  const handleRecheckRemoval = async (jobId: string) => {
    if (recheckingRemovalId === jobId) return;
    setRecheckingRemovalId(jobId);
    try {
      const updated = await adminInferencePluginsApi.recheckRemovalJob(jobId);
      await queryClient.invalidateQueries({ queryKey: PLUGIN_REMOVAL_JOBS_QUERY_KEY });
      await queryClient.invalidateQueries({ queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY });
      await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
      const msg =
        updated.status === "succeeded"
          ? "核对完成，实例已完成移除。"
          : updated.status === "uncertain"
            ? updated.error_message || "暂未确认完成，可稍后继续核对。"
            : `当前移除状态：${updated.status}`;
      setPoliteNotice(msg);
      pushToast({
        msg,
        kind: updated.status === "succeeded" ? "success" : "warning",
      });
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "核对移除状态失败，请稍后重试",
        kind: "error",
      });
    } finally {
      setRecheckingRemovalId(null);
    }
  };

  const mutateEntryStatus = async (
    entry: InstalledPluginEntry,
    action: "enable" | "disable" | "retire" | "cancel_prepared" | "uninstall" | "disconnect",
  ) => {
    try {
      if (entry.extensionPoint === "inference") {
        if (action === "uninstall" || action === "disconnect") {
          const removalJob = await adminInferencePluginsApi.removeInstallation(entry.primaryId);
          await queryClient.invalidateQueries({ queryKey: PLUGIN_REMOVAL_JOBS_QUERY_KEY });
          await queryClient.invalidateQueries({
            queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
          });
          await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
          const verb = action === "disconnect" ? "断开" : "卸载";
          const msg =
            removalJob.status === "succeeded"
              ? `已完成${verb}「${entry.displayName}」`
              : `已发起${verb}「${entry.displayName}」，正在后台移除`;
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
          return;
        }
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
        const expectedInstallationId = entry.raw.installation_id ?? undefined;
        if (action === "enable") {
          await adminFormatAdaptersApi.activate(
            entry.primaryId,
            entry.revision,
            expectedInstallationId,
          );
        } else if (action === "disable") {
          await adminFormatAdaptersApi.disable(
            entry.primaryId,
            entry.revision,
            expectedInstallationId,
          );
        } else {
          await adminFormatAdaptersApi.retire(
            entry.primaryId,
            entry.revision,
            expectedInstallationId,
          );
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
          return;
        }
        await queryClient.invalidateQueries({ queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY });
        await queryClient.invalidateQueries({ queryKey: userChannelsKey });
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

  const installations =
    isManager && workbenchQuery.isSuccess ? workbenchQuery.data.installations : [];
  const enabledPluginsCount =
    enabledCatalogItems.length +
    orphanBoundChannels.length +
    installations.filter((item) => item.status === "active").length;
  const showWorkbench = url.cat === "workbench" || url.cat === "all";
  const keyword = url.q.trim().toLowerCase();
  const visibleInstallations = installations.filter(
    (item) =>
      (pluginView === "catalog" || item.status === "active") &&
      (url.tier === "all" || url.tier === item.source_tier) &&
      (!keyword ||
        [
          item.display_name,
          item.plugin_id,
          item.publisher,
          item.installation_id,
          "工作台插件 workbench_panel",
        ]
          .join(" ")
          .toLowerCase()
          .includes(keyword)),
  );
  const visibleSources =
    pluginView === "catalog" && url.tier !== "official"
      ? workbenchSources.filter(
          (item) =>
            !keyword ||
            [
              item.display_name,
              item.catalog_id,
              item.publisher,
              item.summary,
              ...item.capabilities,
              "工作台插件",
            ]
              .join(" ")
              .toLowerCase()
              .includes(keyword),
        )
      : [];
  const workbenchSection =
    showWorkbench &&
    (visibleInstallations.length ||
      visibleSources.length ||
      (isManager &&
        (workbenchQuery.isError || (url.cat === "workbench" && workbenchQuery.isPending)))) ? (
      <>
        {isManager && workbenchQuery.isError && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 text-xs text-status-danger"
          >
            无法读取工作台插件：{workbenchQuery.error.message}
            <Button size="xs" onClick={() => void workbenchQuery.refetch()}>
              重试
            </Button>
          </div>
        )}
        {isManager && workbenchQuery.isPending && <p role="status">正在读取工作台插件…</p>}
        {Boolean(visibleInstallations.length || visibleSources.length) && (
          <WorkbenchPluginCatalog
            key={`${actor.userId}:${actor.role}:${sourceProjectId}`}
            actor={actor}
            installations={visibleInstallations}
            sources={visibleSources}
            projectId={sourceProjectId}
            onInstall={openWorkbenchSource}
            onUpgrade={
              canInstallWorkbenchBundle
                ? (upgradeTarget) => setWorkbenchInstall({ userId: actor.userId, upgradeTarget })
                : undefined
            }
            onRemoveSource={
              isSuperAdmin
                ? (entry) =>
                    setCatalogDeleteTarget({
                      catalogId: entry.catalog_id,
                      displayName: entry.display_name,
                    })
                : undefined
            }
          />
        )}
      </>
    ) : null;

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

  const failedAdminSources = useMemo(() => {
    if (!inGovernanceView) return [];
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
    inGovernanceView,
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
    inGovernanceView &&
    inferenceAdminQ.isPending &&
    trainerAdminQ.isPending &&
    formatAdminQ.isPending &&
    channelAdminQ.isPending;

  const openPluginDetail = (catalogId: string, tab: PluginDetailTab = "overview") => {
    patchUrl({ plugin: catalogId, pTab: tab }, { replace: false });
  };

  const governanceDetailEntry = useMemo(
    () =>
      !url.detail.startsWith("catalog:") && url.detail
        ? (installedEntries.find((entry) => entry.uid === url.detail) ?? null)
        : null,
    [url.detail, installedEntries],
  );
  const inferenceDetailId =
    isSuperAdmin && url.detail.startsWith("inference:")
      ? url.detail.slice("inference:".length)
      : "";
  const pendingInference =
    inferenceDetailId &&
    (!governanceDetailEntry || inferenceAdminQ.isFetching || inferenceAdminQ.isError)
      ? { installationId: inferenceDetailId, loading: inferenceAdminQ.isFetching }
      : null;
  const refreshInferenceCaches = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
    void refreshDeployJobs(queryClient);
  }, [queryClient]);
  const followInferenceSuccessor = useCallback(
    (installationId: string) => {
      patchUrl({ detail: `inference:${installationId}` });
      refreshInferenceCaches();
    },
    [patchUrl, refreshInferenceCaches],
  );

  const trackedUpdateJobIds = useRef(new Set<string>());
  useEffect(() => {
    const finished = trackedUpdateJobIds.current;
    const active = new Set<string>();
    for (const status of updateStatusByInstallationId.values()) {
      if (!status.active_job || !isPluginUpdateJobActive(status)) continue;
      active.add(status.active_job.id);
      finished.delete(status.active_job.id);
    }
    trackedUpdateJobIds.current = active;
    if (finished.size > 0) refreshInferenceCaches();
  }, [refreshInferenceCaches, updateStatusByInstallationId]);

  const bindChannelItem = useMemo(
    () => (url.bind ? (userChannels.find((ch) => ch.channel_id === url.bind) ?? null) : null),
    [url.bind, userChannels],
  );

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
        const pending = target.pending_start_job_id;
        const matches =
          pending &&
          deployerStatusQ.data?.jobs.some((job) => {
            if (
              !job.requires_inspection ||
              job.id !== pending ||
              job.deployment !== node.deployment
            )
              return false;
            const summary = job.request_summary;
            if (
              summary?.ssh_host !== target.ssh_host ||
              summary.ssh_port !== target.ssh_port ||
              summary.runtime_mode !== target.runtime_mode ||
              summary.expected_host_key_fingerprint !== target.expected_host_key_fingerprint
            )
              return false;
            return job.action === "deploy_inference_ssh"
              ? summary.host_port === target.host_port &&
                  (job.result?.installation_id == null ||
                    job.result.installation_id === target.installation_id)
              : job.action === "manage_inference_ssh" &&
                  summary.operation === "restart" &&
                  summary.installation_id === target.installation_id;
          });
        map.set(target.installation_id, {
          target: pending && !matches ? { ...target, pending_start_job_id: null } : target,
          node,
        });
      }
    }
    return map;
  }, [deployerNodes, deployerStatusQ.data?.jobs]);

  const pendingSshJobId =
    governanceDetailEntry?.extensionPoint === "inference" &&
    governanceDetailEntry.rawStatus !== "retired" &&
    !removalJobsByInstallation.has(governanceDetailEntry.primaryId) &&
    !deployerStatusQ.isError
      ? sshTargetMap.get(governanceDetailEntry.primaryId)?.target.pending_start_job_id
      : null;

  const handleSshManageAction = async (
    entry: InstalledPluginEntry,
    operation: SshManageOperation,
  ) => {
    const sshRecord = sshTargetMap.get(entry.primaryId);
    if (!sshRecord) {
      pushToast({
        msg: "未找到该 SSH 远端受管实例的部署节点定位信息，请刷新部署器状态后重试。",
        kind: "error",
      });
      return;
    }
    const { node, target } = sshRecord;
    const pendingStart = target.pending_start_job_id;
    const canManage =
      node.online &&
      !node.active_job_id &&
      (pendingStart
        ? node.requires_inspection && operation !== "restart"
        : node.available && !node.requires_inspection && operation !== "recover");
    if (!canManage) {
      pushToast({
        msg: node.reason ?? "节点或实例状态已变化，当前无法执行此操作，请刷新后重试。",
        kind: "error",
      });
      return;
    }

    let remoteNodeId = target.remote_node_id ?? null;
    if (!remoteNodeId) {
      try {
        const list = await queryClient.fetchQuery({
          queryKey: adminRemoteNodesListQueryKey(false),
          queryFn: ({ signal }) => adminRemoteNodesApi.listNodes(false, signal),
          staleTime: 10_000,
        });
        remoteNodeId = findPairedRemoteNodeForTarget(list.items, target)?.id ?? null;
      } catch (err) {
        pushToast({
          msg: err instanceof Error ? err.message : "读取已配对远端节点失败",
          kind: "error",
        });
        return;
      }
    }
    if (!remoteNodeId) {
      pushToast({
        msg: "该远端实例对应的节点未配对或指纹已变化，请先重新配对后再操作。",
        kind: "error",
      });
      return;
    }

    const actionLabels: Record<SshManageOperation, string> = {
      logs: "查看运行日志",
      restart: entry.rawStatus === "active" ? "重启远程实例" : "启动远程实例",
      recover: "恢复并启用远程实例",
      stop: "停止远程实例",
      uninstall: "卸载远程实例并退役",
    };

    try {
      const created = await adminPluginDeploymentsApi.submitJob({
        action: "manage_inference_ssh",
        expected_deployment: node.deployment,
        expected_runner_id: node.runner_id,
        manage_ssh: {
          installation_id: entry.primaryId,
          expected_revision: entry.revision,
          ...(operation === "recover" && pendingStart ? { reconcile_job_id: pendingStart } : {}),
          remote_node_id: remoteNodeId,
          runtime_mode:
            target.runtime_mode === "uv_venv" || entry.runtimeKind === "uv_venv"
              ? "uv_venv"
              : "container",
          operation,
          tail: 120,
        },
      });
      setDeployModalState({
        kind: "job",
        jobId: created.id,
        title: `${actionLabels[operation]} · ${entry.displayName}`,
      });
      void deployerStatusQ.refetch();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) refreshInferenceCaches();
      pushToast({
        msg: err instanceof Error ? err.message : "提交远程 SSH 受管操作失败",
        kind: "error",
      });
    }
  };

  const openDeployModal = (target: PluginContainerDeployTarget) => {
    if (target.kind === "inference") {
      const { kind: _kind, ...prefill } = target;
      const item = allCatalogItems.find((entry) => entry.catalogId === target.catalogId);
      if (item && "backendBinding" in item) {
        prefill.matchPluginIds = item.backendBinding.matchPluginIds;
      }
      setDeployModalState({ kind: "inference", prefill });
    } else if (target.kind === "trainer") {
      const { kind: _kind, ...prefill } = target;
      setDeployModalState({ kind: "trainer", prefill });
    } else {
      const { kind: _kind, ...prefill } = target;
      setDeployModalState({ kind: "build_image", prefill });
    }
  };

  const [deleteJobTarget, setDeleteJobTarget] = useState<Pick<
    PluginDeployJobOut,
    "id" | "deployment"
  > | null>(null);

  const handleRetryDeployJob = (job: PluginDeployJobOut | PluginDeployJobSummaryOut) => {
    const summary = job.request_summary ?? {};
    if (
      job.action === "deploy_inference_container" ||
      job.action === "deploy_inference_uv" ||
      job.action === "deploy_inference_ssh"
    ) {
      setDeployModalState({
        kind: "inference",
        prefill: { displayName: selectedPluginItem?.displayName, retryJob: job },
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

  const handleDeployBuiltImage = (
    imageRef: string,
    job: PluginDeployJobOut | PluginDeployJobSummaryOut,
  ) => {
    const resultPluginId =
      "plugin_id" in job && typeof job.plugin_id === "string"
        ? job.plugin_id
        : "result" in job && job.result && typeof job.result.plugin_id === "string"
          ? job.result.plugin_id
          : "";
    const resultRepo =
      "result" in job && job.result && typeof job.result.repository === "string"
        ? job.result.repository
        : "";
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
    action: ManagedContainerActionKind,
  ) => {
    const status = deployerStatusQ.data;
    const ownerNode = ownedContainerNodeMap.get(entry.primaryId);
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
            : isUvManaged
              ? "查看受管进程日志"
              : "查看容器日志";
    try {
      const created = await adminPluginDeploymentsApi.submitJob({
        action,
        expected_deployment: ownerNode.deployment,
        expected_runner_id: ownerNode.runner_id,
        manage_inference: {
          installation_id: entry.primaryId,
          expected_revision: entry.revision,
          ...(action === "logs_inference_container" ? { tail: 120 } : {}),
        },
      });
      setDeployModalState({
        kind: "job",
        jobId: created.id,
        title: `${actionLabel} · ${entry.displayName}`,
      });
      void deployerStatusQ.refetch();
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : `提交「${actionLabel}」操作失败`,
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
    const runnerOwnsInf =
      isInfContainer &&
      Boolean(deployerStatusQ.data?.available) &&
      ownedContainerIds.has(entry.primaryId);
    const sshOwned = sshTargetMap.get(entry.primaryId);
    if (nextChecked) {
      if (isInfContainer && sshOwned) {
        void handleSshManageAction(entry, "restart");
      } else if (isInfContainer && runnerOwnsInf) {
        void handleManagedContainerAction(entry, "start_inference_container");
      } else {
        void mutateEntryStatus(entry, "enable");
      }
      return;
    }
    if (isInfContainer && sshOwned) {
      void handleSshManageAction(entry, "stop");
      return;
    }
    if (isInfContainer && runnerOwnsInf) {
      void handleManagedContainerAction(entry, "stop_inference_container");
      return;
    }
    setConfirmState({ entry, kind: "disable" });
  };

  const handleLazyCatalogToggle = async (
    item: Extract<StaticCatalogPluginManifest, { category: BackendExtensionPoint }>,
    nextChecked: boolean,
  ) => {
    setTogglingCatalogId(item.catalogId);
    try {
      const ext = item.backendBinding.extensionPoint;
      let loadedEntries: InstalledPluginEntry[] = [];
      if (ext === "inference") {
        const [infs, depStatus] = await Promise.all([
          queryClient.fetchQuery({
            queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
            queryFn: () => adminInferencePluginsApi.list(),
          }),
          queryClient
            .fetchQuery({
              queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
              queryFn: () => adminPluginDeploymentsApi.getStatus(),
            })
            .catch(() => null),
        ]);
        loadedEntries = normalizeInstalledPlugins({
          inference: infs,
          trainers: [],
          formats: [],
          channels: [],
          approvedInferenceAssetIds: approvedAssetIds,
          quiescedInferenceRevisions: quiescedRevisions,
        });
        const matched = loadedEntries.filter(
          (e) =>
            e.lifecycleGroup !== "retired" &&
            item.backendBinding.matchPluginIds.includes(e.pluginId),
        );
        const target =
          matched.find((e) => e.rawStatus === "active" || e.rawStatus === "enabled") ??
          matched[0] ??
          null;
        if (!target) {
          pushToast({ msg: "未找到可操作的推理实例，请前往详情页部署", kind: "warning" });
          return;
        }
        const isContainer = target.runtimeKind === "container" || target.runtimeKind === "uv_venv";
        const nodes = resolveDeployerNodes(depStatus);
        const owned = nodes.some(
          (n) => n.online && n.owned_installations.includes(target.primaryId),
        );
        if (isContainer && !owned) {
          pushToast({
            msg: "宿主机部署器未在线或未纳管该受管推理实例，请进入详情页查看操作指引",
            kind: "warning",
          });
          return;
        }
        handleToggleAdminEntry(target, nextChecked);
        return;
      }

      if (ext === "trainer") {
        const trainers = await queryClient.fetchQuery({
          queryKey: ADMIN_TRAINER_PLUGINS_QUERY_KEY,
          queryFn: fetchTrainerRecords,
        });
        loadedEntries = normalizeInstalledPlugins({
          inference: [],
          trainers,
          formats: [],
          channels: [],
        });
      } else if (ext === "format_adapter") {
        const formats = await queryClient.fetchQuery({
          queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
          queryFn: fetchFormatRecords,
        });
        loadedEntries = normalizeInstalledPlugins({
          inference: [],
          trainers: [],
          formats,
          channels: [],
        });
      } else {
        const channels = await queryClient.fetchQuery({
          queryKey: ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY,
          queryFn: fetchChannelRecords,
        });
        loadedEntries = normalizeInstalledPlugins({
          inference: [],
          trainers: [],
          formats: [],
          channels,
        });
      }

      const matched = loadedEntries.filter(
        (e) =>
          e.lifecycleGroup !== "retired" &&
          (item.backendBinding.matchPluginIds.includes(e.pluginId) ||
            (e.extensionPoint === "format_adapter" &&
              Boolean(e.raw.plugin_id) &&
              item.backendBinding.matchPluginIds.includes(e.raw.plugin_id!))),
      );
      const target =
        matched.find((e) => e.rawStatus === "active" || e.rawStatus === "enabled") ??
        matched[0] ??
        null;
      if (!target) {
        pushToast({ msg: "未找到对应的已部署插件实例", kind: "warning" });
        return;
      }
      handleToggleAdminEntry(target, nextChecked);
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "读取插件实例状态失败，请稍后重试",
        kind: "error",
      });
    } finally {
      setTogglingCatalogId(null);
    }
  };

  const invalidateFormatAdapterQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY }),
      queryClient.invalidateQueries({
        predicate: (q) => q.queryKey.includes("formats"),
      }),
    ]);
  };

  const handleEnableOfficialFormatAdapter = async (
    item: Extract<StaticCatalogPluginManifest, { category: BackendExtensionPoint }>,
  ) => {
    if (!isSuperAdmin || enablingOfficialFormatId !== null) return;
    setEnablingOfficialFormatId(item.catalogId);
    try {
      const backendMatch = resolveBackendMatch(item);
      let saved: FormatAdapterPluginRecord;
      if (
        backendMatch &&
        (backendMatch.status === "disabled" || backendMatch.status === "prepared")
      ) {
        const records =
          formatAdminQ.data ??
          (await queryClient.fetchQuery({
            queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
            queryFn: fetchFormatRecords,
          })) ??
          [];
        const existing = records.find(
          (record) =>
            record.status !== "retired" &&
            (item.backendBinding.matchPluginIds.includes(record.format_id) ||
              (Boolean(record.plugin_id) &&
                item.backendBinding.matchPluginIds.includes(record.plugin_id!))),
        );
        saved = existing
          ? await adminFormatAdaptersApi.activate(
              existing.format_id,
              existing.revision,
              existing.installation_id ?? undefined,
            )
          : await adminFormatAdaptersApi.enableOfficial(item.catalogId);
      } else {
        saved = await adminFormatAdaptersApi.enableOfficial(item.catalogId);
      }
      await invalidateFormatAdapterQueries();
      const msg = `已启用格式插件「${saved.display_name || item.displayName}」`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "启用官方格式插件失败，请稍后重试",
        kind: "error",
      });
    } finally {
      setEnablingOfficialFormatId(null);
    }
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
        (item.backendBinding.matchPluginIds.includes(entry.pluginId) ||
          (entry.extensionPoint === "format_adapter" &&
            Boolean(entry.raw.plugin_id) &&
            item.backendBinding.matchPluginIds.includes(entry.raw.plugin_id!))),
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

    if (isSuperAdmin) {
      const entries = resolveMatchingAdminEntries(item);
      const activeEntry = entries.find(
        (e) => e.rawStatus === "active" || e.rawStatus === "enabled",
      );
      const targetEntry = activeEntry ?? entries[0] ?? null;
      if (!targetEntry) {
        if (!backendMatch) {
          if (item.category === "format_adapter" && item.sourceTier === "official") {
            const isEnabling = enablingOfficialFormatId === item.catalogId;
            return {
              checked: false,
              disabled: enablingOfficialFormatId !== null,
              label: isEnabling ? "启用中" : "未启用",
              title: `一键启用：${item.displayName}`,
              onToggle: (next) => {
                if (next) void handleEnableOfficialFormatAdapter(item);
              },
            };
          }
          return {
            checked: false,
            disabled: true,
            label:
              item.backendBinding.builtinPersonalChannel || item.backendBinding.builtinOrgChannel
                ? "未开通"
                : item.category === "format_adapter"
                  ? "未安装"
                  : "未部署",
            title: item.backendBinding.builtinOrgChannel
              ? "请进入详情页「组织凭据与启停」填写应用凭据并启用"
              : item.backendBinding.builtinPersonalChannel
                ? "尚未在当前数据库预置该内置通道，完成最新数据库迁移后即可一键开启"
                : item.category === "format_adapter"
                  ? "尚未安装该格式插件包，请点击「安装格式插件包」上传或从链接安装"
                  : "尚未部署实例，请进入插件详情「部署与启动」完成部署",
            onToggle: () => {},
          };
        }
        if (item.category === "trainer" && backendMatch.status === "registered") {
          return {
            checked: false,
            disabled: true,
            label: "待核验",
            title: "训练器需先在详情页完成执行器自动试训核验",
            onToggle: () => {},
          };
        }
        const isBusy = togglingCatalogId === item.catalogId;
        return {
          checked: backendActive,
          disabled: isBusy,
          label: isBusy ? "处理中" : backendActive ? "已开启" : "已关闭",
          title: backendActive ? `关闭：${item.displayName}` : `开启：${item.displayName}`,
          onToggle: (next) => {
            if (!isBusy) void handleLazyCatalogToggle(item, next);
          },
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
          title: "训练器需先在详情页完成执行器自动试训核验",
          onToggle: () => {},
        };
      }
      if (
        targetEntry.extensionPoint === "notification_channel" &&
        targetEntry.raw.mode === "builtin_org" &&
        (!targetEntry.raw.has_config || Boolean(targetEntry.raw.needs_reauth))
      ) {
        return {
          checked: false,
          disabled: true,
          label: targetEntry.raw.needs_reauth ? "需重授权" : "待配置",
          title: targetEntry.raw.needs_reauth
            ? "组织应用凭据需重新授权，请进入详情更新并验证"
            : "请先进入详情填写并保存组织应用凭据",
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
          label: "已开启",
          title: "停用平台插件仅限超级管理员",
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
          : item.backendBinding.builtinPersonalChannel || item.backendBinding.builtinOrgChannel
            ? "未开通"
            : item.category === "format_adapter"
              ? item.sourceTier === "official"
                ? "未启用"
                : "未安装"
              : "未部署",
        title: match?.start_blocker_reason ?? "等待超级管理员部署与安全核验",
        onToggle: () => {},
      };
    }

    return {
      checked: backendActive,
      disabled: true,
      label: backendActive
        ? "已开启"
        : backendMatch
          ? "已关闭"
          : item.backendBinding.builtinPersonalChannel || item.backendBinding.builtinOrgChannel
            ? "未开通"
            : item.category === "format_adapter"
              ? item.sourceTier === "official"
                ? "未启用"
                : "未安装"
              : "未部署",
      title: "平台级插件开关由管理员控制",
      onToggle: () => {},
    };
  };

  const handleUpdateNotificationChannel = async (
    channelId: string,
    patch: Omit<NotificationChannelUpdateIn, "expected_revision">,
  ) => {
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
      await queryClient.invalidateQueries({ queryKey: userChannelsKey });
      await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
      const msg = patch.config
        ? `组织通知渠道「${target.displayName}」应用凭据已加密保存`
        : `通知渠道「${target.displayName}」配置已更新`;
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
  };

  const handleProbeEntry = (uid: string) => {
    const target = installedEntries.find((e) => e.uid === uid);
    if (!target || target.extensionPoint === "format_adapter") return;
    setProbingUid(uid);
    void (async () => {
      try {
        let feedback: OrgChannelProbeFeedback = {
          ok: true,
          message: "实时探活通过：端点 /health 与 /setup 响应正常。",
        };
        if (target.extensionPoint === "inference") {
          const res = await adminInferencePluginsApi.probe(target.primaryId);
          const ok = Boolean(res.healthy && res.matches_manifest);
          feedback = {
            ok,
            message: ok
              ? "实时探活通过：端点 /health 正常，/setup 声明与已冻结安装清单完全一致。"
              : `探活发现异常或契约差异：${res.mismatch_reason || "请检查 /health 与 /setup 声明"}`,
          };
        } else if (target.extensionPoint === "notification_channel") {
          const res = await notificationChannelsApi.probeAdmin(target.primaryId);
          const ok = Boolean(res.healthy && res.setup_ok);
          feedback = {
            ok,
            message: ok
              ? `凭据验证通过：通道 ${res.display_name ?? res.channel_id ?? target.primaryId} 连通正常。`
              : `探活异常：${res.error ?? "通道未通过连通性校验"}`,
          };
        }
        setProbeResults((prev) => ({ ...prev, [uid]: feedback }));
        setPoliteNotice(feedback.message);
      } catch (err) {
        const message = `探活失败：${err instanceof Error ? err.message : "网络或端点异常"}`;
        setProbeResults((prev) => ({ ...prev, [uid]: { ok: false, message } }));
        setPoliteNotice(message);
      } finally {
        setProbingUid(null);
      }
    })();
  };

  const isRefreshing =
    catalogStatusQ.isFetching ||
    (inGovernanceView &&
      (inferenceAdminQ.isFetching ||
        trainerAdminQ.isFetching ||
        formatAdminQ.isFetching ||
        channelAdminQ.isFetching));

  const hasOverlayModalOpen =
    deleteJobTarget !== null ||
    Boolean(url.installUrl) ||
    catalogDeleteTarget !== null ||
    bindChannelItem !== null ||
    Boolean(url.register) ||
    Boolean(governanceDetailEntry || pendingInference) ||
    confirmState !== null ||
    deployModalState.kind !== "closed";

  const openUpdateDetailByUid = (uid: string) => {
    setFocusUpdateSection(true);
    patchUrl({ detail: uid });
  };

  const handleCheckAllInstanceUpdates = async () => {
    if (!isSuperAdmin || checkingUpdates) return;
    setCheckingUpdates(true);
    try {
      const checked = await adminPluginDeploymentsApi.checkUpstreamUpdates({
        sync_catalog: true,
      });
      queryClient.setQueryData<PluginUpdatesStatusListOut>(
        PLUGIN_UPDATES_STATUS_QUERY_KEY,
        checked,
      );
      void queryClient.invalidateQueries({ queryKey: PLUGIN_REMOTE_CATALOG_QUERY_KEY });
      const activeItems = checked.items.filter((item) => !item.superseded_by_installation_id);
      const failed = activeItems.filter((item) => item.offline || item.last_check_error).length;
      const updatable = activeItems.filter(
        (item) => !item.offline && !item.last_check_error && item.update_available,
      ).length;
      const msg =
        failed > 0
          ? `有 ${failed} 个实例检查失败，另有 ${updatable} 个实例可更新`
          : updatable > 0
            ? `已完成上游更新检查：发现 ${updatable} 个实例可更新`
            : activeItems.length > 0
              ? `已完成上游更新检查：全部 ${activeItems.length} 个推理实例均为最新`
              : "已完成上游更新检查：当前暂无已部署推理实例";
      setPoliteNotice(msg);
      pushToast({ msg, kind: failed > 0 ? "warning" : "success" });
    } catch (err) {
      pushToast({
        msg: "检查上游更新失败",
        sub: err instanceof Error ? err.message : "请确认网络或宿主机服务状态后重试",
        kind: "error",
      });
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleQuickUpdateInstallation = async (installationId: string, displayName: string) => {
    if (!isSuperAdmin) return;
    const status = updateStatusByInstallationId.get(installationId) ?? null;
    const matchedEntry = installedEntries.find(
      (entry) => entry.extensionPoint === "inference" && entry.primaryId === installationId,
    );
    const isGpu = matchedEntry
      ? isInferenceGpuEntry(matchedEntry)
      : status?.recommended_strategy === "drain_and_replace";
    const uid = matchedEntry?.uid ?? `inference:${installationId}`;
    if (!status || !canOneClickUpdateDirectly(status, isGpu)) {
      openUpdateDetailByUid(uid);
      return;
    }
    setUpdatingInstallationId(installationId);
    try {
      const job = await adminPluginDeploymentsApi.applyUpdate(installationId, {
        ...(status.execution_mode === "uv_venv" ? { checked_at: status.last_checked_at } : {}),
        cutover_strategy: resolveEffectiveCutoverStrategy(status, isGpu),
        confirm_interruption: false,
        confirm_permission_expansion: false,
        allow_incompatible: false,
        confirm_strict_approval: false,
        defer_when_busy: true,
      });
      trackedUpdateJobIds.current.add(job.id);
      queryClient.setQueryData<PluginUpdatesStatusListOut>(
        PLUGIN_UPDATES_STATUS_QUERY_KEY,
        (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            items: prev.items.map((item) =>
              item.installation_id === installationId
                ? {
                    ...item,
                    active_job: {
                      id: job.id,
                      status: job.status,
                      phase: job.phase,
                      trigger: "manual",
                      created_at: job.created_at,
                    },
                  }
                : item,
            ),
          };
        },
      );
      void queryClient.invalidateQueries({ queryKey: PLUGIN_UPDATES_STATUS_QUERY_KEY });
      const msg = `已提交「${displayName}」受控更新任务，试跑通过后将自动切流，失败自动回滚`;
      setPoliteNotice(msg);
      pushToast({ msg, kind: "success" });
    } catch (err) {
      pushToast({
        msg: `「${displayName}」一键更新未能直接提交`,
        sub: err instanceof Error ? err.message : "请在实例详情中核对更新条件后重试",
        kind: "warning",
      });
      openUpdateDetailByUid(uid);
    } finally {
      setUpdatingInstallationId(null);
    }
  };

  const handleQuickUpdateEntry = async (entry: InstalledPluginEntry) => {
    if (entry.extensionPoint !== "inference") return;
    await handleQuickUpdateInstallation(entry.primaryId, entry.displayName);
  };

  const installedInferenceById = useMemo(() => {
    const map = new Map<string, InstalledPluginEntry>();
    for (const entry of installedEntries) {
      if (entry.extensionPoint === "inference") {
        map.set(entry.primaryId, entry);
      }
    }
    return map;
  }, [installedEntries]);

  const resolveCatalogUpdateSummary = (
    item: StaticCatalogPluginManifest,
  ): CatalogPluginUpdateSummary | null => {
    if (!isSuperAdmin || item.category !== "inference") return null;
    return summarizeCatalogPluginUpdates(
      item,
      updateStatusByInstallationId,
      installedInferenceById,
    );
  };

  return (
    <Page>
      <div role="status" aria-live="polite" className="sr-only">
        {politeNotice}
      </div>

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
              "官方格式插件支持一键启用，第三方格式插件可上传或从链接安装；内置格式请在「系统设置 > 高级设置 > 数据导入与格式」管理。",
            ],
          },
        ]}
        meta={
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{pluginNav.selected.label}</Badge>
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
            {canInstallWorkbenchBundle && (
              <Button
                type="button"
                size="sm"
                variant="default"
                onClick={() => setWorkbenchInstall({ userId: actor.userId })}
                data-testid="open-workbench-plugin-install"
              >
                <Icon name="plus" size={12} />
                安装纯前端插件
              </Button>
            )}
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

      <DesktopRemoteComputeSection scope="inference" compact />

      {isManager && topView === "instances" ? (
        <Suspense
          fallback={
            <div
              role="status"
              className="flex items-center justify-center gap-2 py-(--sc-pad-empty-y) text-sm text-muted-foreground"
            >
              <Spinner className="size-4" />
              正在加载插件实例列表…
            </div>
          }
        >
          {isProjectAdmin ? (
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
            <PluginGovernanceTable
              installedEntries={installedEntries}
              filteredGovernance={filteredGovernance}
              failedAdminSources={failedAdminSources}
              governanceAllLoading={governanceAllLoading}
              isRefreshing={isRefreshing}
              ext={url.ext}
              tier={url.tier}
              mode={url.mode}
              status={url.status}
              retired={url.retired}
              q={url.q}
              filterOpen={filterOpen && topView === "instances"}
              deployerStatus={deployerStatusQ.data ?? null}
              ownedContainerIds={ownedContainerIds}
              sshTargetMap={sshTargetMap}
              removalJobsByInstallation={removalJobsByInstallation}
              recheckingRemovalId={recheckingRemovalId}
              onRecheckRemoval={(jobId) => void handleRecheckRemoval(jobId)}
              updateStatusByInstallationId={updateStatusByInstallationId}
              checkingUpdates={checkingUpdates}
              updatingInstallationId={updatingInstallationId}
              onCheckAllUpdates={() => void handleCheckAllInstanceUpdates()}
              onQuickUpdateEntry={(entry) => void handleQuickUpdateEntry(entry)}
              onOpenUpdateDetail={openUpdateDetailByUid}
              onFilterOpenChange={setFilterOpen}
              onExtChange={(ext) => patchUrl({ ext })}
              onTierChange={(tier) => patchUrl({ tier })}
              onModeChange={(mode) => patchUrl({ mode })}
              onStatusChange={(status) => patchUrl({ status })}
              onRetiredChange={(retired) => patchUrl({ retired })}
              onQueryChange={(q) => patchUrl({ q })}
              onClearFilters={clearGovernanceFilters}
              onRefresh={refreshGovernance}
              onOpenCatalog={() => patchUrl({ tab: "catalog" })}
              onOpenInstallUrl={() => patchUrl({ installUrl: "1" })}
              onOpenDetail={(uid) => {
                setFocusUpdateSection(false);
                patchUrl({ detail: uid });
              }}
              onToggleEntry={handleToggleAdminEntry}
              onContainerAction={(entry, action) =>
                void handleManagedContainerAction(entry, action)
              }
              onSshManageAction={(entry, op) => void handleSshManageAction(entry, op)}
              onRequestConfirm={(entry, kind) => setConfirmState({ entry, kind })}
              onQuiesce={(entry) => {
                void (async () => {
                  try {
                    await adminInferencePluginsApi.quiesce(entry.primaryId, entry.revision);
                    setQuiescedRevisions((prev) => ({
                      ...prev,
                      [entry.primaryId]: entry.revision,
                    }));
                    const msg = `插件「${entry.displayName}」已完成在途请求排空，现在可安全停止进程或永久退役`;
                    setPoliteNotice(msg);
                    pushToast({ msg, kind: "success" });
                  } catch (err) {
                    pushToast({
                      msg: err instanceof Error ? err.message : "排空操作失败，请稍后重试",
                      kind: "error",
                    });
                  }
                })();
              }}
            />
          )}
        </Suspense>
      ) : (
        <PluginCatalogView
          pluginView={pluginView}
          allCatalogCount={allCatalogItems.length + installations.length + workbenchSources.length}
          workbenchSection={workbenchSection}
          enabledPluginsCount={enabledPluginsCount}
          filteredCatalog={filteredCatalog}
          filteredOrphanBoundChannels={filteredOrphanBoundChannels}
          cat={url.cat}
          tier={url.tier}
          q={url.q}
          filterOpen={filterOpen && topView === "plugins"}
          onFilterOpenChange={setFilterOpen}
          onViewChange={(view) => patchUrl({ view }, { replace: false })}
          onCatChange={(cat) => patchUrl({ cat })}
          onTierChange={(tier) => patchUrl({ tier })}
          onQueryChange={(q) => patchUrl({ q })}
          onClearFilters={clearCatalogFilters}
          isManager={isManager}
          isSuperAdmin={isSuperAdmin}
          catalogStatusPending={catalogStatusQ.isPending}
          catalogStatusError={catalogStatusQ.isError}
          catalogStatusErrorMessage={
            catalogStatusQ.error instanceof Error ? catalogStatusQ.error.message : null
          }
          onRetryCatalogStatus={() => void catalogStatusQ.refetch()}
          remoteCatalog={remoteCatalogQ.data}
          activeThemePlugin={personalPrefs.active_theme_plugin}
          installedFrontendPlugins={personalPrefs.installed_frontend_plugins}
          userChannels={userChannels}
          resolveBackendMatch={resolveBackendMatch}
          resolvePowerSwitch={resolveCatalogPowerSwitch}
          onOpenDetail={openPluginDetail}
          onOpenBind={(channelId) => patchUrl({ bind: channelId })}
          onEnableOfficialFormatAdapter={(fmtItem) =>
            void handleEnableOfficialFormatAdapter(fmtItem)
          }
          enablingOfficialFormatId={enablingOfficialFormatId}
          onInstallFormatAdapter={(fmtItem) =>
            fmtItem
              ? openRegisterModal(buildRegisterPrefillFromCatalogItem(fmtItem))
              : openRegisterModal("format_adapter")
          }
          resolveUpdateSummary={resolveCatalogUpdateSummary}
          updatingInstallationId={updatingInstallationId}
          onQuickUpdateInstallation={(instId, name) =>
            void handleQuickUpdateInstallation(instId, name)
          }
          onOpenUpdateInstallation={(instId) => openUpdateDetailByUid(`inference:${instId}`)}
          safeReturnTo={safeReturnTo}
        />
      )}

      <Sheet
        open={Boolean(selectedPluginItem)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !hasOverlayModalOpen) {
            patchUrl({ plugin: "", pTab: "overview" });
          }
        }}
      >
        <SheetContent
          showCloseButton={false}
          className="h-full w-full overflow-y-auto overscroll-contain p-(--sc-pad-panel) sm:max-w-3xl lg:max-w-4xl"
        >
          {selectedPluginItem && (
            <>
              <SheetTitle className="sr-only">{selectedPluginItem.displayName}</SheetTitle>
              <SheetDescription className="sr-only">{selectedPluginItem.summary}</SheetDescription>
              <Suspense
                fallback={
                  <div
                    role="status"
                    className="flex items-center justify-center gap-2 py-(--sc-pad-empty-y) text-sm text-muted-foreground"
                  >
                    <Spinner className="size-4" />
                    正在加载插件详情…
                  </div>
                }
              >
                <PluginDetailView
                  item={selectedPluginItem}
                  activeTab={url.pTab}
                  returnTabLabel={
                    topView === "instances"
                      ? "实例"
                      : pluginView === "enabled"
                        ? "已启用"
                        : "插件目录"
                  }
                  isManager={isManager}
                  isSuperAdmin={isSuperAdmin}
                  backendMatch={resolveBackendMatch(selectedPluginItem)}
                  powerSwitch={resolveCatalogPowerSwitch(selectedPluginItem)}
                  matchingAdminEntries={resolveMatchingAdminEntries(selectedPluginItem)}
                  matchingManageableInstances={resolveMatchingManageableInstances(
                    selectedPluginItem,
                  )}
                  removalJobsByInstallation={removalJobsByInstallation}
                  recheckingRemovalId={recheckingRemovalId}
                  sourceProjectId={sourceProjectId}
                  startingInstanceKey={startingInstanceKey}
                  deployerStatus={deployerStatusQ.data ?? null}
                  ownedContainerIds={ownedContainerIds}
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
                  onDeleteDeployJob={isSuperAdmin ? setDeleteJobTarget : undefined}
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
                  onBack={() => patchUrl({ plugin: "", pTab: "overview" })}
                  onTabChange={(nextTab) => patchUrl({ pTab: nextTab })}
                  onOpenBind={(channelId) => patchUrl({ bind: channelId })}
                  onSaveChannelBinding={(id, addr, loc, enableRec, secs) =>
                    void handleSaveChannelBinding(id, addr, loc, enableRec, secs)
                  }
                  onVerifyChannelAddress={(id) => void handleVerifyChannelAddress(id)}
                  onUnbindChannel={(id) => void handleUnbindChannel(id)}
                  onEnableRecommendedChannelEvents={(id) =>
                    void handleEnableRecommendedChannelEvents(id)
                  }
                  enablingRecommendedChannel={enablingRecommendedChannel}
                  onSaveOrgChannelConfig={
                    isSuperAdmin
                      ? (channelId, config) =>
                          handleUpdateNotificationChannel(channelId, { config })
                      : undefined
                  }
                  onProbeOrgChannel={
                    isSuperAdmin
                      ? (channelId) => handleProbeEntry(`notification_channel:${channelId}`)
                      : undefined
                  }
                  probingOrgChannelId={
                    probingUid?.startsWith("notification_channel:")
                      ? probingUid.slice("notification_channel:".length)
                      : null
                  }
                  orgChannelProbeFeedback={
                    selectedPluginItem.category === "notification_channel"
                      ? (() => {
                          const orgEntry = resolveMatchingAdminEntries(selectedPluginItem).find(
                            (entry) =>
                              entry.extensionPoint === "notification_channel" &&
                              entry.raw.mode === "builtin_org",
                          );
                          return orgEntry ? (probeResults[orgEntry.uid] ?? null) : null;
                        })()
                      : null
                  }
                  onOpenGovernance={(ext) =>
                    patchUrl({ plugin: "", tab: "governance", ext, q: "" })
                  }
                  onOpenEntryDetail={(entry) => {
                    setFocusUpdateSection(false);
                    patchUrl({ detail: entry.uid });
                  }}
                  updateSummary={resolveCatalogUpdateSummary(selectedPluginItem)}
                  updateStatusByInstallationId={updateStatusByInstallationId}
                  updatingInstallationId={updatingInstallationId}
                  onQuickUpdateEntry={(entry) => void handleQuickUpdateEntry(entry)}
                  onQuickUpdateInstallation={(instId, name) =>
                    void handleQuickUpdateInstallation(instId, name)
                  }
                  onOpenUpdateDetail={(entry) => openUpdateDetailByUid(entry.uid)}
                  onOpenUpdateInstallation={(instId) =>
                    openUpdateDetailByUid(`inference:${instId}`)
                  }
                  onToggleAdminEntry={handleToggleAdminEntry}
                  onStartInstance={(inst) => void handleStartManageableInstance(inst)}
                  onOpenRegister={openRegisterModal}
                  onEnableOfficialFormatAdapter={
                    isSuperAdmin
                      ? (fmtItem) => void handleEnableOfficialFormatAdapter(fmtItem)
                      : undefined
                  }
                  enablingOfficialFormat={enablingOfficialFormatId === selectedPluginItem.catalogId}
                  onOpenDeploy={isSuperAdmin ? openDeployModal : undefined}
                  onRequestRemoval={
                    isSuperAdmin
                      ? (entry) =>
                          setConfirmState({
                            entry,
                            kind: entry.runtimeKind === "direct" ? "disconnect" : "uninstall",
                          })
                      : undefined
                  }
                  onRecheckRemoval={
                    isSuperAdmin ? (jobId) => void handleRecheckRemoval(jobId) : undefined
                  }
                  onRemoveUrlPlugin={
                    selectedPluginItem.category === "ui_theme" ||
                    (isSuperAdmin &&
                      selectedPluginItem.category !== "workbench_preset" &&
                      selectedPluginItem.isPlatformCustomCatalog)
                      ? handleRequestRemoveUrlPlugin
                      : undefined
                  }
                  onRefreshInferenceRuntime={refreshInferenceCaches}
                  onRefreshRemotePlugin={
                    selectedPluginItem.category === "ui_theme" &&
                    selectedPluginItem.installedFromUrl &&
                    !selectedPluginItem.installedFromUrl.startsWith("manual://")
                      ? () => void handleRefreshCustomUrlPlugin(selectedPluginItem)
                      : isSuperAdmin &&
                          selectedPluginItem.category !== "ui_theme" &&
                          selectedPluginItem.category !== "workbench_preset" &&
                          selectedPluginItem.isPlatformCustomCatalog &&
                          selectedPluginItem.customCatalogSourceType === "url" &&
                          selectedPluginItem.installedFromUrl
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
              </Suspense>
            </>
          )}
        </SheetContent>
      </Sheet>

      {canInstallWorkbenchBundle &&
        workbenchInstall &&
        workbenchInstall.userId === actor.userId && (
          <WorkbenchPluginInstallModal
            open
            initialSource={workbenchInstall.source}
            upgradeTarget={workbenchInstall.upgradeTarget}
            onClose={() => setWorkbenchInstall(null)}
            onInstalled={(saved) => {
              setWorkbenchInstall(null);
              void queryClient.invalidateQueries({ queryKey: WORKBENCH_INSTALLATIONS_QUERY_KEY });
              if (!workbenchInstall.upgradeTarget) {
                patchUrl({
                  tab: "catalog",
                  view: "catalog",
                  cat: "workbench",
                  tier: "all",
                  q: "",
                  plugin: "",
                  installUrl: "",
                });
              }
              const msg = workbenchInstall.upgradeTarget
                ? `已将「${saved.display_name || saved.plugin_id}」更新至 v${saved.version}`
                : `已安装「${saved.display_name || saved.plugin_id}」，请选择项目并启用。`;
              setPoliteNotice(msg);
              pushToast({ msg, kind: "success" });
            }}
          />
        )}

      <PluginMarketModalHost
        isSuperAdmin={isSuperAdmin}
        edition={actor.edition}
        installUrl={url.installUrl}
        onCloseInstallUrl={() => patchUrl({ installUrl: "" })}
        onInstallPersonalTheme={handleInstallUrlPersonalTheme}
        onInstallWorkbench={openWorkbenchSource}
        onAddCatalogPlugin={handleAddCatalogPlugin}
        catalogDeleteTarget={catalogDeleteTarget}
        onCloseCatalogDelete={() => setCatalogDeleteTarget(null)}
        onConfirmCatalogDelete={handleConfirmRemoveUrlPlugin}
        bindChannelItem={bindChannelItem}
        enablingRecommendedChannel={enablingRecommendedChannel}
        onCloseBind={() => patchUrl({ bind: "" })}
        onSaveChannelBinding={(id, addr, loc, enableRec, secs) =>
          void handleSaveChannelBinding(id, addr, loc, enableRec, secs)
        }
        onVerifyChannelAddress={(id) => void handleVerifyChannelAddress(id)}
        onUnbindChannel={(id) => void handleUnbindChannel(id)}
        onEnableRecommendedChannelEvents={(id) => void handleEnableRecommendedChannelEvents(id)}
        registerExtensionPoint={url.register}
        registerPrefill={registerPrefill}
        existingFormatRecords={formatAdminQ.data ?? []}
        defaultProjectId={sourceProjectId}
        onCloseRegister={() => {
          setRegisterPrefill(null);
          patchUrl({ register: "" });
        }}
        onInferenceConnected={(connected) => {
          setPoliteNotice(`已连接推理服务「${connected.name}」`);
        }}
        onFormatAdapterInstalled={async (saved) => {
          await invalidateFormatAdapterQueries();
          setRegisterPrefill(null);
          patchUrl({ register: "" });
          const msg = `已安装${EXTENSION_POINT_LABELS.format_adapter}插件「${saved.display_name || saved.format_id}」`;
          setPoliteNotice(msg);
          pushToast({ msg, kind: "success" });
        }}
        governanceDetailEntry={governanceDetailEntry}
        pendingSshStart={
          governanceDetailEntry && pendingSshJobId
            ? {
                jobId: pendingSshJobId,
                manage: (operation) => handleSshManageAction(governanceDetailEntry, operation),
              }
            : undefined
        }
        pendingInference={pendingInference}
        probingUid={probingUid}
        probeMessage={
          governanceDetailEntry ? (probeResults[governanceDetailEntry.uid]?.message ?? null) : null
        }
        probeFeedback={
          governanceDetailEntry ? (probeResults[governanceDetailEntry.uid] ?? null) : null
        }
        onCloseGovernanceDetail={() => {
          setFocusUpdateSection(false);
          patchUrl({ detail: "" });
        }}
        onSupersededInference={followInferenceSuccessor}
        onRefreshInferenceDetail={refreshInferenceCaches}
        focusUpdateSection={focusUpdateSection}
        onUpdateStatusChanged={() => {
          void queryClient.invalidateQueries({ queryKey: PLUGIN_UPDATES_STATUS_QUERY_KEY });
        }}
        onViewContainerLogs={(entry) => {
          if (sshTargetMap.has(entry.primaryId)) {
            void handleSshManageAction(entry, "logs");
          } else {
            void handleManagedContainerAction(entry, "logs_inference_container");
          }
        }}
        onApproveInferenceAssets={async (installationId, selectedKeys, state) => {
          if (
            !state.decision ||
            governanceDetailEntry?.extensionPoint !== "inference" ||
            governanceDetailEntry.raw.installation.manifest.weight_plan ||
            governanceDetailEntry.primaryId !== installationId
          )
            return;
          try {
            await adminInferencePluginsApi.setAssets(installationId, {
              descriptor: state.decision.descriptor,
              descriptor_sha256: state.decision.descriptor_sha256,
              inventory: state.decision.inventory,
              approved: selectedKeys,
              container_id: state.decision.container_id,
              image_id: state.decision.image_id,
              runtime_instance_id: state.decision.runtime_instance_id,
              expected_installation_revision: governanceDetailEntry.revision,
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
        onUpdateChannel={handleUpdateNotificationChannel}
        onEnableEntry={async (entry) => {
          await mutateEntryStatus(entry, "enable");
        }}
        onToggleEntry={handleToggleAdminEntry}
        onOpenBindChannel={(channelId) => patchUrl({ bind: channelId })}
        onProbeEntry={handleProbeEntry}
        confirmState={confirmState}
        onCloseConfirm={() => setConfirmState(null)}
        onQuiesceBeforeRetire={(installationId) => {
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
        onConfirmGovernanceAction={(entry, kind) => {
          setConfirmState(null);
          void mutateEntryStatus(entry, kind);
        }}
        deployModalState={deployModalState}
        deployerStatus={deployerStatusQ.isError ? null : (deployerStatusQ.data ?? null)}
        deployerStatusLoading={deployerStatusQ.isFetching}
        onRefreshDeployerStatus={deployerStatusQ.refetch}
        onCloseDeployModal={() => {
          setDeployModalState({ kind: "closed" });
        }}
        onDeployJobCompleted={(message, refetchUserChannels) => {
          refreshGovernance();
          if (refetchUserChannels) {
            void userChannelsQ.refetch();
          }
          setPoliteNotice(message);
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
        onDeployBuiltImage={handleDeployBuiltImage}
        onRetryDeployJob={handleRetryDeployJob}
        onDeleteDeployJob={setDeleteJobTarget}
      />
      {isSuperAdmin && deleteJobTarget && (
        <DeployJobDeleteDialog
          target={deleteJobTarget}
          onClose={() => setDeleteJobTarget(null)}
          onDeleted={() => {
            if (deployModalState.kind === "job" && deployModalState.jobId === deleteJobTarget.id) {
              setDeployModalState({ kind: "closed" });
            }
          }}
        />
      )}
    </Page>
  );
}
