import { createContext, useContext } from "react";

import type { FormatAdapterPluginRecord as ApiFormatAdapterPluginRecord } from "@/api/adminFormatAdapters";
import {
  INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
  resolveInferencePluginSummary,
  type ManagedModelCompatibility,
  type PluginDesiredState,
  type PluginInstallationResponse,
} from "@/api/adminInferencePlugins";
import type {
  PluginDeployerStatusOut,
  PluginDeployJobOut,
  RunnerObservedContainerOut,
} from "@/api/adminPluginDeployments";
import type { BuiltinFormatVariant } from "@yoao/api-types";
import type {
  CustomThemePluginPreference,
  ShortcutOverrideBucket,
  UserPreferences,
} from "@/api/auth";
import { usePermissions } from "@/hooks/usePermissions";
import type { UrlStateCodec } from "@/hooks/useUrlFilterState";
import { useAuthStore } from "@/stores/authStore";
import type { PlatformRole } from "@/types";

import { resolveBuiltinNotificationIconSrc } from "./officialPluginCatalog";

export { INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY };

export const PLUGIN_CATALOG_STATUS_QUERY_KEY = ["plugins", "catalog-status"] as const;
export const PLUGIN_REMOTE_CATALOG_QUERY_KEY = ["plugins", "remote-catalog"] as const;
export const PLUGIN_CUSTOM_CATALOG_QUERY_KEY = ["plugins", "custom-catalog"] as const;
export const WORKBENCH_INSTALLATIONS_QUERY_KEY = ["workbench-plugins", "installations"] as const;
export const MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY = ["plugins", "instances"] as const;
export const CUSTOM_URL_PLUGINS_QUERY_KEY = (userId: string | null) =>
  ["plugins", "custom-url-installed", userId] as const;
export const USER_NOTIFICATION_CHANNELS_QUERY_KEY = (userId: string | null) =>
  ["notification-channels", "user", userId] as const;
export const ADMIN_TRAINER_PLUGINS_QUERY_KEY = ["admin", "trainer-plugins"] as const;
export const ADMIN_FORMAT_ADAPTERS_QUERY_KEY = ["admin", "format-adapters"] as const;
export const ADMIN_NOTIFICATION_CHANNELS_QUERY_KEY = ["admin", "notification-channels"] as const;

export type BackendExtensionPoint =
  | "inference"
  | "trainer"
  | "format_adapter"
  | "notification_channel";

export type PluginCategory =
  | "ui_theme"
  | "workbench_preset"
  | "notification_channel"
  | "inference"
  | "trainer"
  | "format_adapter";

export type PluginScopeTier = "personal" | "project" | "platform";

export type ExternalPluginSourceTier = "official" | "third_party";

export type PluginSourceTier = "builtin" | ExternalPluginSourceTier;

export type PluginRuntimeKind =
  | "frontend"
  | "direct"
  | "container"
  | "uv_venv"
  | "local_process"
  | "builtin_org"
  | "builtin_personal"
  | "builtin"
  | "stdio";

export type NormalizedLifecycleGroup = "active" | "pending_gate" | "disabled" | "retired";

export type RawBackendPluginStatus =
  | "prepared"
  | "registered"
  | "qualified"
  | "active"
  | "enabled"
  | "disabled"
  | "needs_reauth"
  | "retired";

export interface PublicBackendPluginStatusItem {
  extension_point: BackendExtensionPoint;
  plugin_id: string;
  version: string;
  display_name: string;
  description: string | null;
  homepage: string | null;
  icon_url?: string | null;
  source_tier: PluginSourceTier;
  status: RawBackendPluginStatus;
  capabilities: readonly string[];
  media_types?: readonly string[];
  variants?: readonly BuiltinFormatVariant[];
  required_by?: readonly string[];
  can_disable?: boolean;
  disable_blocker_reason?: string | null;
  project_route_hint?: string | null;
}

export interface TrainerPluginRecord {
  id: string;
  plugin_id: string;
  version: string;
  extension_point: "trainer";
  framework_id: string;
  display_name: string;
  description: string | null;
  homepage: string | null;
  icon_url?: string | null;
  publisher: string | null;
  license: string | null;
  source_tier: ExternalPluginSourceTier;
  execution_mode: "container" | "local_process";
  status: "registered" | "qualified" | "enabled" | "disabled" | "retired";
  revision: number;
  protocol_version: string;
  artifact: string | null;
  approved_artifact?: Readonly<Record<string, unknown>> | null;
  entrypoint: readonly string[];
  resource?: Readonly<Record<string, unknown>>;
  capabilities: readonly string[];
  supported_tasks: readonly string[];
  architectures_count: number;
  capabilities_digest: string;
  qualification_report_sha256: string | null;
  qualified_at: string | null;
  enabled_at: string | null;
  updated_at: string;
}

export interface FormatAdapterOptionProperty {
  type: "string" | "integer" | "boolean";
  title?: string;
  description?: string;
  default?: string | number | boolean;
  enum?: readonly (string | number)[];
}

export interface FormatAdapterOptionSchema {
  type?: "object";
  title?: string;
  description?: string;
  required?: readonly string[];
  properties?: Readonly<Record<string, FormatAdapterOptionProperty>>;
}

export type FormatAdapterPluginRecord = ApiFormatAdapterPluginRecord;

function readOptionPropertyRecord(
  container: Record<string, unknown> | null | undefined,
): Record<string, FormatAdapterOptionProperty> {
  if (!container) return {};
  const maybeOptions =
    "options" in container &&
    container.options &&
    typeof container.options === "object" &&
    !Array.isArray(container.options)
      ? (container.options as Record<string, unknown>)
      : container;
  const props = maybeOptions.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) {
    return {};
  }
  return props as Record<string, FormatAdapterOptionProperty>;
}

export function extractFormatAdapterSpecDetails(record: FormatAdapterPluginRecord): {
  importAccept: string[];
  importOptions: Record<string, FormatAdapterOptionProperty>;
  exportOptions: Record<string, FormatAdapterOptionProperty>;
  fallbackOptions: Record<string, FormatAdapterOptionProperty>;
} {
  const rawAccept = record.import_spec?.accept;
  const importAccept = Array.isArray(rawAccept) ? rawAccept.map(String).filter(Boolean) : [];
  return {
    importAccept,
    importOptions: readOptionPropertyRecord(record.import_spec),
    exportOptions: readOptionPropertyRecord(record.export_spec),
    fallbackOptions: readOptionPropertyRecord(record.option_schema),
  };
}

export interface NotificationAddressProperty {
  type: "string" | "integer" | "boolean";
  title: string;
  description?: string;
  placeholder?: string;
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
}

export interface NotificationAddressSchema {
  type: "object";
  required?: readonly string[];
  properties: Readonly<Record<string, NotificationAddressProperty>>;
}

export interface NotificationConfigProperty {
  type?: string;
  title: string;
  description?: string;
  placeholder?: string;
  secret?: boolean;
  minLength?: number;
  maxLength?: number;
}

export interface NotificationConfigSchema {
  type?: "object";
  required?: readonly string[];
  properties: Readonly<Record<string, NotificationConfigProperty>>;
}

export interface NotificationChannelAdminRecord {
  id: string;
  channel_id: string;
  display_name: string;
  description: string | null;
  homepage: string | null;
  source_tier: ExternalPluginSourceTier;
  mode: "builtin_org" | "builtin_personal" | "retired_legacy";
  builtin_driver?: string | null;
  status: "active" | "disabled" | "retired";
  revision: number;
  protocol_version: string;
  capabilities: readonly string[];
  address_schema: NotificationAddressSchema;
  config_schema?: NotificationConfigSchema | null;
  has_config?: boolean;
  config_hint?: string | null;
  needs_reauth?: boolean;
  rate_limit_per_minute: number;
  consecutive_auth_errors: number;
  updated_at: string;
}

export interface UserNotificationChannelRecord {
  channel_id: string;
  display_name: string;
  description: string | null;
  homepage: string | null;
  source_tier: ExternalPluginSourceTier;
  mode?: "builtin_org" | "builtin_personal";
  builtin_driver?: string | null;
  status: "active" | "disabled";
  capabilities: readonly string[];
  address_schema: NotificationAddressSchema;
  secret_schema?: NotificationAddressSchema | null;
  bound: boolean;
  address: Readonly<Record<string, string | number | boolean>> | null;
  has_secret?: boolean;
  secret_hint?: string | null;
  locale: string;
  verified_at: string | null;
  updated_at: string | null;
  enabled_event_count: number;
  total_event_count: number;
  rate_limited_seconds?: number;
}

export interface PersonalPluginPreferencesState {
  active_theme_plugin: string | null;
  installed_frontend_plugins: readonly string[];
  custom_url_plugins?: readonly CustomThemePluginPreference[];
}

export function selectPersonalPluginPreferences(
  prefs: UserPreferences,
): PersonalPluginPreferencesState {
  return {
    active_theme_plugin: prefs.ui?.active_theme_plugin ?? null,
    installed_frontend_plugins: prefs.ui?.installed_frontend_plugins ?? [],
    custom_url_plugins: prefs.ui?.custom_url_plugins ?? [],
  };
}

export function mergePersonalPluginPreferences(
  previous: UserPreferences | undefined,
  next: PersonalPluginPreferencesState,
): UserPreferences {
  return {
    ...previous,
    ui: {
      ...previous?.ui,
      active_theme_plugin: next.active_theme_plugin,
      installed_frontend_plugins: [...next.installed_frontend_plugins],
      custom_url_plugins: [...(next.custom_url_plugins ?? [])],
    },
  } as UserPreferences;
}

export type CustomThemeCatalogItem = Extract<StaticCatalogPluginManifest, { category: "ui_theme" }>;

export type ThemeTokenPalette = Readonly<{
  "--sc-background": string;
  "--sc-card": string;
  "--sc-popover": string;
  "--sc-foreground": string;
  "--sc-body": string;
  "--sc-secondary": string;
  "--sc-muted-foreground": string;
  "--sc-accent": string;
  "--sc-border": string;
  "--sc-border-strong": string;
  "--sc-input": string;
  "--sc-ring": string;
  "--sc-primary"?: string;
  "--sc-primary-foreground"?: string;
  "--sc-primary-hover"?: string;
  "--sc-positive"?: string;
  "--sc-caution"?: string;
  "--sc-danger"?: string;
}>;

export interface DeclarativeThemePayload {
  baseAppearance: "light" | "dark";
  tokens: ThemeTokenPalette;
  modes?: Readonly<{
    light?: ThemeTokenPalette;
    dark?: ThemeTokenPalette;
  }>;
  contrastSummary: string;
}

export interface WorkbenchPresetPayload {
  highlights: readonly string[];
  commonShortcuts: ShortcutOverrideBucket;
}

export type PluginDocLocale = "zh-CN" | "en";

export interface LocalizedPluginMarkdown {
  zhCn?: string;
  en?: string;
}

export type StaticCatalogPluginManifest =
  | {
      catalogId: string;
      category: "ui_theme";
      scopeTier: "personal";
      displayName: string;
      version: string;
      publisher: string;
      license: string;
      sourceTier: PluginSourceTier;
      summary: string;
      capabilities: readonly string[];
      homepage?: string;
      brandIconSrc?: string;
      installedFromUrl?: string;
      customReadmeMarkdown?: string;
      customReadmeLocales?: LocalizedPluginMarkdown;
      customInstallLocales?: LocalizedPluginMarkdown;
      customContentHash?: string;
      customRawManifestJson?: string;
      isPlatformCustomCatalog?: boolean;
      customCatalogRevision?: number;
      customCatalogSourceType?: "url" | "manual";
      customManifestPluginId?: string;
      customRuntimeFormatId?: string;
      hasValidManifest?: boolean;
      installEligible?: boolean;
      remoteSourceUrl?: string;
      remoteCommitSha?: string;
      remoteSyncedAt?: string;
      remoteFiles?: readonly DetectedPluginFile[];
      themePayload: DeclarativeThemePayload;
    }
  | {
      catalogId: string;
      category: "workbench_preset";
      scopeTier: "personal";
      displayName: string;
      version: string;
      publisher: string;
      license: string;
      sourceTier: PluginSourceTier;
      summary: string;
      capabilities: readonly string[];
      homepage?: string;
      brandIconSrc?: string;
      installedFromUrl?: string;
      customReadmeMarkdown?: string;
      customReadmeLocales?: LocalizedPluginMarkdown;
      customInstallLocales?: LocalizedPluginMarkdown;
      customContentHash?: string;
      customRawManifestJson?: string;
      isPlatformCustomCatalog?: boolean;
      customCatalogRevision?: number;
      customCatalogSourceType?: "url" | "manual";
      customManifestPluginId?: string;
      customRuntimeFormatId?: string;
      hasValidManifest?: boolean;
      installEligible?: boolean;
      remoteSourceUrl?: string;
      remoteCommitSha?: string;
      remoteSyncedAt?: string;
      remoteFiles?: readonly DetectedPluginFile[];
      presetPayload: WorkbenchPresetPayload;
    }
  | {
      catalogId: string;
      category: BackendExtensionPoint;
      scopeTier: "personal" | "project" | "platform";
      displayName: string;
      version: string;
      publisher: string;
      license: string;
      sourceTier: PluginSourceTier;
      summary: string;
      capabilities: readonly string[];
      homepage?: string;
      brandIconSrc?: string;
      installedFromUrl?: string;
      customReadmeMarkdown?: string;
      customReadmeLocales?: LocalizedPluginMarkdown;
      customInstallLocales?: LocalizedPluginMarkdown;
      customContentHash?: string;
      customRawManifestJson?: string;
      isPlatformCustomCatalog?: boolean;
      customCatalogRevision?: number;
      customCatalogSourceType?: "url" | "manual";
      customManifestPluginId?: string;
      customRuntimeFormatId?: string;
      hasValidManifest?: boolean;
      installEligible?: boolean;
      remoteSourceUrl?: string;
      remoteCommitSha?: string;
      remoteSyncedAt?: string;
      remoteFiles?: readonly DetectedPluginFile[];
      defaultArtifact?: string;
      backendBinding: {
        extensionPoint: BackendExtensionPoint;
        matchPluginIds: readonly string[];
        supportsWebDirectRegistration: boolean;
        builtinOrgChannel?: boolean;
        builtinPersonalChannel?: boolean;
        builtinFormat?: boolean;
        requiredBy?: readonly string[];
        canDisable?: boolean;
        disableBlockerReason?: string | null;
        mediaTypes?: readonly string[];
        cliInstallCommand?: string;
        projectActionLabel?: string;
        projectActionHref?: string;
      };
    };

export type PluginExecutionProfile =
  | "data"
  | "container"
  | "direct"
  | "local_process"
  | "builtin"
  | "stdio";

export const BUILTIN_MEDIA_TYPE_LABELS: Readonly<Record<string, string>> = {
  image: "图像",
  video: "视频",
  lidar: "3D 点云",
};

export const BUILTIN_CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  import: "导入",
  export: "导出",
};

export function formatSourceTierBadgeLabel(tier: PluginSourceTier): string {
  switch (tier) {
    case "builtin":
      return "内置";
    case "official":
      return "官方";
    case "third_party":
      return "第三方";
    default: {
      const _exhaustive: never = tier;
      return _exhaustive;
    }
  }
}

export function formatSourceTierFilterLabel(tier: ExternalPluginSourceTier): string {
  switch (tier) {
    case "official":
      return "官方认证";
    case "third_party":
      return "第三方 / 自建";
    default: {
      const _exhaustive: never = tier;
      return _exhaustive;
    }
  }
}

export interface InferenceRecoveryPresentation {
  desiredState: PluginDesiredState;
  desiredLabel: string;
  intentRevision: number;
  actualLabel: string;
  actualVariant: "success" | "warning" | "danger" | "default" | "accent";
  recoveryLabel: string | null;
  recoveryDetail: string | null;
  recoveryVariant: "success" | "warning" | "danger" | "default" | "accent";
  recoveryJob: PluginDeployJobOut | null;
  observedContainer: RunnerObservedContainerOut | null;
  needsLegacyTakeover: boolean;
}

const DEPENDENCY_LABELS: Readonly<Record<string, string>> = {
  docker: "Docker 守护进程",
  nvidia_gpu: "NVIDIA 驱动与 GPU",
  host_boot_id: "宿主机启动标识",
  platform_api: "平台控制面 API",
  token_expiry_high_water: "旧令牌有效期围栏",
};

const BLOCKER_LABELS: Readonly<Record<string, string>> = {
  legacy_missing_host_boot_id: "缺少历史宿主机启动 ID，需超管一次性接管",
  evidence_conflict: "离线终止或镜像证据冲突，需人工核查",
  max_attempts_exceeded: "15 分钟内重试已达上限（5 次），已转人工核查",
  owner_node_mismatch: "实例归属节点与当前部署节点不一致",
  container_still_running: "旧容器仍在运行，拒绝离线接管",
  same_boot_exit: "同一次开机内容器异常退出，暂不在自动恢复范围内",
};

export function formatRecoveryDependencyLabel(dep: string): string {
  return DEPENDENCY_LABELS[dep] ?? dep;
}

export function formatRecoveryBlockerLabel(code: string | null | undefined): string | null {
  if (!code) return null;
  return BLOCKER_LABELS[code] ?? code;
}

export function resolveInferenceRecoveryPresentation(
  entry: InstalledPluginEntry,
  deployerStatus?: PluginDeployerStatusOut | null,
): InferenceRecoveryPresentation | null {
  if (entry.extensionPoint !== "inference" || entry.runtimeKind !== "container") return null;
  const inst = entry.raw.installation;
  const installationId = inst.installation_id;
  const desiredState: PluginDesiredState =
    inst.desired_state ?? (inst.status === "active" ? "running" : "stopped");
  const intentRevision = inst.intent_revision ?? 1;
  const desiredLabel = desiredState === "running" ? "期望运行" : "期望停止";

  let observedContainer: RunnerObservedContainerOut | null = null;
  for (const node of deployerStatus?.nodes ?? []) {
    if (!node.online || (inst.owner_node_id && node.node_id !== inst.owner_node_id)) continue;
    const observed = node.observed_containers?.find(
      (item) => item.installation_id === installationId,
    );
    if (observed) {
      observedContainer = observed;
      break;
    }
  }
  const recoveryJob =
    deployerStatus?.jobs.find(
      (job) =>
        job.action === "recover_inference_container" &&
        job.request_summary?.installation_id === installationId,
    ) ?? null;

  let actualLabel =
    inst.status === "active"
      ? "运行中"
      : inst.status === "disabled"
        ? "已停用"
        : inst.status === "prepared"
          ? "已预留"
          : "已退役";
  let actualVariant: InferenceRecoveryPresentation["actualVariant"] =
    inst.status === "active"
      ? "success"
      : inst.status === "disabled"
        ? "warning"
        : inst.status === "prepared"
          ? "accent"
          : "default";

  if (observedContainer && !observedContainer.running && inst.status !== "retired") {
    actualLabel =
      observedContainer.exit_code != null
        ? `容器已退出 (${observedContainer.exit_code})`
        : "容器已离线";
    actualVariant = desiredState === "running" ? "danger" : "warning";
  }

  const needsLegacyTakeover = Boolean(
    desiredState === "running" &&
    inst.status !== "retired" &&
    ((observedContainer &&
      !observedContainer.running &&
      !observedContainer.recorded_host_boot_id) ||
      recoveryJob?.blocker_code === "legacy_missing_host_boot_id"),
  );

  let recoveryLabel: string | null = null;
  let recoveryDetail: string | null = null;
  let recoveryVariant: InferenceRecoveryPresentation["recoveryVariant"] = "default";
  const waitingFor = recoveryJob?.waiting_for ?? [];

  if (needsLegacyTakeover) {
    recoveryLabel = "阻塞：缺少启动 ID";
    recoveryDetail = BLOCKER_LABELS.legacy_missing_host_boot_id;
    recoveryVariant = "warning";
  } else if (recoveryJob) {
    if (recoveryJob.requires_inspection) {
      recoveryLabel = "阻塞：需人工核查";
      recoveryDetail =
        formatRecoveryBlockerLabel(recoveryJob.blocker_code) ?? recoveryJob.error ?? null;
      recoveryVariant = "danger";
    } else if (recoveryJob.status === "queued" && waitingFor.length > 0) {
      recoveryLabel = "等待依赖就绪";
      recoveryDetail = `等待：${waitingFor.map(formatRecoveryDependencyLabel).join("、")}`;
      recoveryVariant = "accent";
    } else if (recoveryJob.status === "queued" && recoveryJob.next_attempt_at) {
      const attempts = recoveryJob.attempt_count ?? 0;
      const maxAttempts = recoveryJob.max_attempts ?? 5;
      recoveryLabel = `退避等待（${attempts}/${maxAttempts}）`;
      recoveryDetail = recoveryJob.error ?? "将于下次重试窗口自动继续恢复";
      recoveryVariant = "warning";
    } else if (recoveryJob.status === "queued" || recoveryJob.status === "running") {
      recoveryLabel = "自动恢复中";
      recoveryDetail =
        recoveryJob.events[recoveryJob.events.length - 1]?.message ?? "正在执行离线终止与容器重建";
      recoveryVariant = "accent";
    } else if (recoveryJob.status === "succeeded") {
      recoveryLabel = "最近已自动恢复";
      recoveryDetail = null;
      recoveryVariant = "success";
    }
  } else if (desiredState === "stopped" && inst.status !== "active" && inst.status !== "retired") {
    recoveryLabel = "主动停止（不自动恢复）";
    recoveryDetail = null;
    recoveryVariant = "default";
  }

  return {
    desiredState,
    desiredLabel,
    intentRevision,
    actualLabel,
    actualVariant,
    recoveryLabel,
    recoveryDetail,
    recoveryVariant,
    recoveryJob,
    observedContainer,
    needsLegacyTakeover,
  };
}

export interface DetectedPluginFile {
  path: string;
  roleLabel: string;
  required: boolean;
  status: "valid" | "missing" | "invalid";
  sizeBytes: number;
  detail: string;
}

export interface PluginPackageInspection {
  sourceUrl: string;
  normalizedSource: string;
  pinnedRef: string;
  commitSha: string;
  contentHash: string;
  execution: PluginExecutionProfile;
  needsApproval: boolean;
  approvalFingerprint: string | null;
  executionSummary: string;
  grants: readonly string[];
  files: readonly DetectedPluginFile[];
  rawManifestJson: string;
  readmeMarkdown: string;
  readmeLocales: LocalizedPluginMarkdown;
  installLocales: LocalizedPluginMarkdown;
}

export type UrlPluginInspectionOutcome =
  | {
      ok: true;
      manifest: StaticCatalogPluginManifest;
      inspection: PluginPackageInspection;
    }
  | {
      ok: false;
      errorCode: string;
      title: string;
      message: string;
      recoveryHint: string;
      files: readonly DetectedPluginFile[];
    };

export interface InstalledPluginBase {
  uid: string;
  extensionPoint: BackendExtensionPoint;
  primaryId: string;
  pluginId: string;
  version: string;
  displayName: string;
  description: string | null;
  homepage: string | null;
  iconUrl: string | null;
  publisher: string;
  license: string;
  sourceTier: PluginSourceTier;
  runtimeKind: Exclude<PluginRuntimeKind, "frontend">;
  rawStatus: RawBackendPluginStatus;
  lifecycleGroup: NormalizedLifecycleGroup;
  revision: number;
  protocolVersion: string;
  capabilities: readonly string[];
  artifact: string | null;
  gateSummary: string;
  needsAttention: boolean;
  attentionBadge: { label: string; variant: "warning" | "danger" } | null;
}

export type InstalledPluginEntry =
  | (InstalledPluginBase & {
      extensionPoint: "inference";
      assetApproved: boolean;
      quiescedAtCurrentRevision: boolean;
      raw: PluginInstallationResponse;
    })
  | (InstalledPluginBase & {
      extensionPoint: "trainer";
      raw: TrainerPluginRecord;
    })
  | (InstalledPluginBase & {
      extensionPoint: "format_adapter";
      canDisable: boolean;
      requiredBy: readonly string[];
      disableBlockerReason: string | null;
      raw: FormatAdapterPluginRecord;
    })
  | (InstalledPluginBase & {
      extensionPoint: "notification_channel";
      raw: NotificationChannelAdminRecord;
    });

export interface PlatformRegisterPrefill {
  extensionPoint: BackendExtensionPoint;
  sourceUrl?: string;
  name?: string;
  displayName?: string;
  description?: string;
  homepage?: string;
  publisher?: string;
  license?: string;
  artifact?: string;
  rawManifestJson?: string;
  sourceTier?: ExternalPluginSourceTier;
}

export function buildRegisterPrefillFromCatalogItem(
  item: Extract<StaticCatalogPluginManifest, { category: BackendExtensionPoint }>,
): PlatformRegisterPrefill {
  return {
    extensionPoint: item.backendBinding.extensionPoint,
    sourceUrl: item.installedFromUrl,
    name: item.catalogId,
    displayName: item.displayName,
    description: item.summary,
    homepage: item.homepage,
    publisher: item.publisher,
    license: item.license,
    artifact: item.defaultArtifact,
    rawManifestJson: item.customRawManifestJson,
    sourceTier: item.sourceTier === "builtin" ? undefined : item.sourceTier,
  };
}

export type RegisterableExtensionPoint = Exclude<
  BackendExtensionPoint,
  "notification_channel" | "trainer"
>;

export type PlatformPluginRegistrationPayload = {
  extensionPoint: "inference";
  name: string;
  displayName: string;
  endpointUrl: string;
  authToken: string;
  sourceTier: ExternalPluginSourceTier;
  description?: string;
  homepage?: string;
  publisher?: string;
  license?: string;
  assetManifestSha256?: string;
  approvedManagedModelCompatibility: ManagedModelCompatibility[];
  approvedManagedEvaluation: boolean;
  observationToken?: string;
};

export type DirectInferenceRegistrationPayload = PlatformPluginRegistrationPayload;

export function toLifecycleGroup(status: RawBackendPluginStatus): NormalizedLifecycleGroup {
  switch (status) {
    case "active":
    case "enabled":
      return "active";
    case "prepared":
    case "registered":
    case "qualified":
    case "needs_reauth":
      return "pending_gate";
    case "disabled":
      return "disabled";
    case "retired":
      return "retired";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

export function normalizeInstalledPlugins(input: {
  inference: readonly PluginInstallationResponse[];
  trainers: readonly TrainerPluginRecord[];
  formats: readonly FormatAdapterPluginRecord[];
  channels: readonly NotificationChannelAdminRecord[];
  approvedInferenceAssetIds?: ReadonlySet<string>;
  quiescedInferenceRevisions?: Readonly<Record<string, number>>;
}): InstalledPluginEntry[] {
  const entries: InstalledPluginEntry[] = [];

  for (const item of input.inference) {
    const summary = resolveInferencePluginSummary(item);
    const inst = item.installation;
    const runtimeKind: PluginRuntimeKind =
      summary.execution_mode === "direct"
        ? "direct"
        : summary.execution_mode === "uv_venv"
          ? "uv_venv"
          : "container";
    const requiresAssetApproval = Boolean(inst.manifest.asset_manifest_sha256);
    const assetApproved = requiresAssetApproval
      ? summary.status === "active" ||
        Boolean(input.approvedInferenceAssetIds?.has(inst.installation_id))
      : true;
    const quiesced = input.quiescedInferenceRevisions?.[inst.installation_id] === inst.revision;
    const compatCount = inst.manifest.managed_model_compatibility?.length ?? 0;
    const pendingAssetGate =
      !assetApproved &&
      summary.status !== "retired" &&
      !(runtimeKind === "uv_venv" && inst.manifest.weight_plan);

    entries.push({
      uid: `inference:${inst.installation_id}`,
      extensionPoint: "inference",
      primaryId: inst.installation_id,
      pluginId: summary.plugin_id,
      version: summary.version,
      displayName: summary.display_name ?? summary.plugin_id,
      description: summary.description ?? null,
      homepage: summary.homepage ?? null,
      iconUrl: summary.icon_url ?? inst.icon_url ?? null,
      publisher: inst.manifest.publisher,
      license: inst.manifest.license,
      sourceTier: summary.source_tier,
      runtimeKind,
      rawStatus: summary.status,
      lifecycleGroup: toLifecycleGroup(summary.status),
      revision: inst.revision,
      protocolVersion: inst.manifest.protocol_version ?? "yoao-inference/v2",
      capabilities: inst.manifest.capabilities,
      artifact: inst.manifest.artifact ?? null,
      gateSummary: `${summary.device.toUpperCase()} · ${
        summary.locally_arbitrated_gpu ? "本机仲裁" : "非本机仲裁"
      } · ${inst.manifest.models.length} 个模型${
        compatCount > 0 ? ` · ${compatCount} 项受控回流` : ""
      }`,
      needsAttention: summary.status === "needs_reauth" || pendingAssetGate,
      attentionBadge:
        summary.status === "needs_reauth"
          ? { label: "需重授权", variant: "warning" }
          : pendingAssetGate
            ? { label: "待资产审批", variant: "warning" }
            : null,
      assetApproved,
      quiescedAtCurrentRevision: quiesced,
      raw: item,
    });
  }

  for (const trainer of input.trainers) {
    entries.push({
      uid: `trainer:${trainer.plugin_id}`,
      extensionPoint: "trainer",
      primaryId: trainer.plugin_id,
      pluginId: trainer.plugin_id,
      version: trainer.version,
      displayName: trainer.display_name,
      description: trainer.description,
      homepage: trainer.homepage,
      iconUrl: trainer.icon_url ?? null,
      publisher: trainer.publisher ?? "unspecified",
      license: trainer.license ?? "unspecified",
      sourceTier: trainer.source_tier,
      runtimeKind: trainer.execution_mode,
      rawStatus: trainer.status,
      lifecycleGroup: toLifecycleGroup(trainer.status),
      revision: trainer.revision,
      protocolVersion: trainer.protocol_version,
      capabilities: trainer.capabilities,
      artifact: trainer.artifact,
      gateSummary: `${trainer.framework_id} · ${trainer.supported_tasks.join("/")} · ${
        trainer.architectures_count
      } 种架构`,
      needsAttention: trainer.status === "registered",
      attentionBadge: null,
      raw: trainer,
    });
  }

  for (const fmt of input.formats) {
    if (fmt.source_tier === "builtin") {
      continue;
    }
    const capText = fmt.capabilities.map((cap) => (cap === "import" ? "导入" : "导出")).join("/");
    const requiredBy = fmt.required_by ?? [];
    const canDisable = fmt.can_disable ?? requiredBy.length === 0;
    const disableBlockerReason = fmt.disable_blocker_reason ?? null;
    const specDetails = extractFormatAdapterSpecDetails(fmt);
    const optionCount =
      fmt.import_spec || fmt.export_spec
        ? Object.keys(specDetails.importOptions).length +
          Object.keys(specDetails.exportOptions).length
        : Object.keys(specDetails.fallbackOptions).length;
    const sourceTier: PluginSourceTier = fmt.source_tier ?? "third_party";
    entries.push({
      uid: `format_adapter:${fmt.format_id}`,
      extensionPoint: "format_adapter",
      primaryId: fmt.format_id,
      pluginId: fmt.format_id,
      version: fmt.adapter_version,
      displayName: fmt.display_name,
      description: fmt.description ?? null,
      homepage: fmt.homepage ?? null,
      iconUrl: fmt.icon_url ?? null,
      publisher: sourceTier === "official" ? "YOAO Labs" : "第三方团队",
      license: "Apache-2.0",
      sourceTier,
      runtimeKind: "stdio",
      rawStatus: fmt.status,
      lifecycleGroup: toLifecycleGroup(fmt.status),
      revision: fmt.revision,
      protocolVersion: fmt.protocol_version,
      capabilities: fmt.capabilities,
      artifact: fmt.artifact_sha256 ?? null,
      gateSummary: `${fmt.media_types.join("/")} · ${capText} · ${optionCount} 项配置参数`,
      needsAttention: false,
      attentionBadge: null,
      canDisable,
      requiredBy,
      disableBlockerReason,
      raw: fmt,
    });
  }

  for (const ch of input.channels) {
    const isPersonalBuiltin = ch.mode === "builtin_personal";
    const isOrgBuiltin = ch.mode === "builtin_org";
    const notRetired = ch.status !== "retired";
    const attentionBadge: { label: string; variant: "warning" | "danger" } | null =
      notRetired && ch.needs_reauth
        ? { label: "需重新授权", variant: "danger" }
        : notRetired && ch.consecutive_auth_errors > 0
          ? {
              label: `连续鉴权失败 ${ch.consecutive_auth_errors} 次`,
              variant: ch.consecutive_auth_errors >= 3 ? "danger" : "warning",
            }
          : notRetired && isOrgBuiltin && !ch.has_config
            ? { label: "待配置凭据", variant: "warning" }
            : null;
    entries.push({
      uid: `notification_channel:${ch.channel_id}`,
      extensionPoint: "notification_channel",
      primaryId: ch.channel_id,
      pluginId: ch.channel_id,
      version: "1.0.0",
      displayName: ch.display_name,
      description: ch.description,
      homepage: ch.homepage,
      iconUrl: resolveBuiltinNotificationIconSrc(ch.channel_id) ?? null,
      publisher: ch.source_tier === "official" ? "YOAO Labs" : "企业自建集成",
      license: "MIT",
      sourceTier: ch.source_tier,
      runtimeKind: isPersonalBuiltin ? "builtin_personal" : isOrgBuiltin ? "builtin_org" : "direct",
      rawStatus: ch.status,
      lifecycleGroup: toLifecycleGroup(ch.status),
      revision: ch.revision,
      protocolVersion: ch.protocol_version,
      capabilities: ch.capabilities,
      artifact: null,
      gateSummary: isPersonalBuiltin
        ? `个人免部署 · 每用户限流 ${Math.min(ch.rate_limit_per_minute, 20)} 次/分 · 仅公网 HTTPS`
        : isOrgBuiltin
          ? `${ch.has_config ? (ch.config_hint ? `已配置（${ch.config_hint}）` : "已配置组织凭据") : "待配置组织凭据"} · 限流 ${ch.rate_limit_per_minute} 次/分`
          : `已退役旧版通道 · 限流 ${ch.rate_limit_per_minute} 次/分`,
      needsAttention: attentionBadge !== null,
      attentionBadge,
      raw: ch,
    });
  }

  return entries;
}

function srgbChannelToLinear(channel: number): number {
  const normalized = channel / 255;
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const cleaned = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) return null;
  return [
    Number.parseInt(cleaned.slice(0, 2), 16),
    Number.parseInt(cleaned.slice(2, 4), 16),
    Number.parseInt(cleaned.slice(4, 6), 16),
  ];
}

export function measureHexContrastRatio(fgHex: string, bgHex: string): number | null {
  const fg = parseHexRgb(fgHex);
  const bg = parseHexRgb(bgHex);
  if (!fg || !bg) return null;
  const lumFg =
    0.2126 * srgbChannelToLinear(fg[0]) +
    0.7152 * srgbChannelToLinear(fg[1]) +
    0.0722 * srgbChannelToLinear(fg[2]);
  const lumBg =
    0.2126 * srgbChannelToLinear(bg[0]) +
    0.7152 * srgbChannelToLinear(bg[1]) +
    0.0722 * srgbChannelToLinear(bg[2]);
  const lighter = Math.max(lumFg, lumBg);
  const darker = Math.min(lumFg, lumBg);
  return (lighter + 0.05) / (darker + 0.05);
}

export function validateThemeContrast(payload: DeclarativeThemePayload): {
  valid: boolean;
  bodyRatio: number;
  mutedRatio: number;
  inputBorderRatio: number;
} {
  const card = payload.tokens["--sc-card"];
  const bodyRatio = measureHexContrastRatio(payload.tokens["--sc-foreground"], card) ?? 0;
  const mutedRatio = measureHexContrastRatio(payload.tokens["--sc-muted-foreground"], card) ?? 0;
  const inputBorderRatio = measureHexContrastRatio(payload.tokens["--sc-input"], card) ?? 0;
  return {
    valid: bodyRatio >= 4.5 && mutedRatio >= 4.5 && inputBorderRatio >= 3,
    bodyRatio,
    mutedRatio,
    inputBorderRatio,
  };
}

export type PluginMarketTab = "catalog" | "mine" | "instances" | "governance";
export type PluginCatalogView = "catalog" | "enabled";
export type PluginDetailTab = "overview" | "configure";
export type CatalogCategoryFilter = "all" | "workbench" | PluginCategory;
export type GovernanceExtensionFilter = "all" | BackendExtensionPoint;
export type SourceTierFilter = "all" | ExternalPluginSourceTier;
export type RuntimeModeFilter =
  | "all"
  | "direct"
  | "container"
  | "local_process"
  | "builtin_org"
  | "builtin_personal"
  | "stdio";
export type LifecycleGroupFilter = "all" | "active" | "pending_gate" | "disabled";

export interface PluginMarketUrlState {
  tab: PluginMarketTab;
  view: PluginCatalogView;
  cat: CatalogCategoryFilter;
  ext: GovernanceExtensionFilter;
  q: string;
  tier: SourceTierFilter;
  mode: RuntimeModeFilter;
  status: LifecycleGroupFilter;
  retired: boolean;
  plugin: string;
  pTab: PluginDetailTab;
  installUrl: string;
  detail: string;
  bind: string;
  register: "" | RegisterableExtensionPoint;
}

export const PLUGIN_MARKET_URL_DEFAULTS: PluginMarketUrlState = {
  tab: "catalog",
  view: "catalog",
  cat: "all",
  ext: "all",
  q: "",
  tier: "all",
  mode: "all",
  status: "all",
  retired: false,
  plugin: "",
  pTab: "overview",
  installUrl: "",
  detail: "",
  bind: "",
  register: "",
};

const VALID_TABS: readonly PluginMarketTab[] = ["catalog", "mine", "instances", "governance"];
const VALID_CATALOG_VIEWS: readonly PluginCatalogView[] = ["catalog", "enabled"];

export function normalizeDetailTab(raw: string | null | undefined): PluginDetailTab {
  switch (raw?.trim()) {
    case "configure":
    case "install":
    case "setup":
    case "subscribe":
      return "configure";
    case "overview":
    case "readme":
    case "manifest":
    default:
      return "overview";
  }
}
const VALID_CATS: readonly CatalogCategoryFilter[] = [
  "all",
  "workbench",
  "ui_theme",
  "workbench_preset",
  "notification_channel",
  "inference",
  "trainer",
  "format_adapter",
];
const VALID_EXTS: readonly GovernanceExtensionFilter[] = [
  "all",
  "inference",
  "trainer",
  "format_adapter",
  "notification_channel",
];
const VALID_TIERS: readonly SourceTierFilter[] = ["all", "official", "third_party"];
const VALID_MODES: readonly RuntimeModeFilter[] = [
  "all",
  "direct",
  "container",
  "local_process",
  "builtin_org",
  "builtin_personal",
  "stdio",
];
const VALID_STATUSES: readonly LifecycleGroupFilter[] = [
  "all",
  "active",
  "pending_gate",
  "disabled",
];
const VALID_REGISTERS: readonly RegisterableExtensionPoint[] = ["inference", "format_adapter"];

function pickEnum<T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T {
  if (raw && (allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  return fallback;
}

export const pluginMarketUrlCodec: UrlStateCodec<PluginMarketUrlState> = {
  parse: (search) => {
    const params = new URLSearchParams(typeof search === "string" ? search : search.toString());
    const rawRegister = params.get("register")?.trim() ?? "";
    const register = (VALID_REGISTERS as readonly string[]).includes(rawRegister)
      ? (rawRegister as RegisterableExtensionPoint)
      : "";
    const rawTab = params.get("tab");
    const parsedTab = pickEnum(rawTab, VALID_TABS, "catalog");
    const tab: PluginMarketTab = parsedTab === "mine" ? "catalog" : parsedTab;
    const view: PluginCatalogView =
      parsedTab === "mine"
        ? "enabled"
        : pickEnum(params.get("view"), VALID_CATALOG_VIEWS, "catalog");
    return {
      state: {
        tab,
        view,
        cat: pickEnum(params.get("cat"), VALID_CATS, "all"),
        ext: pickEnum(params.get("ext"), VALID_EXTS, "all"),
        q: params.get("q") ?? "",
        tier: pickEnum(params.get("tier"), VALID_TIERS, "all"),
        mode: pickEnum(params.get("mode"), VALID_MODES, "all"),
        status: pickEnum(params.get("status"), VALID_STATUSES, "all"),
        retired: params.get("retired") === "1",
        plugin: (params.get("plugin")?.trim() ?? "").startsWith("builtin.format.")
          ? ""
          : (params.get("plugin")?.trim() ?? ""),
        pTab: normalizeDetailTab(params.get("pTab")),
        installUrl: params.get("installUrl")?.trim() ?? "",
        detail: params.get("detail")?.trim() ?? "",
        bind: params.get("bind")?.trim() ?? "",
        register,
      },
      issues: [],
    };
  },
  encode: (current, state) => {
    const next = new URLSearchParams(current);
    const syncKey = (key: string, val: string, fallback: string) => {
      if (val === fallback) next.delete(key);
      else next.set(key, val);
    };
    syncKey("tab", state.tab, PLUGIN_MARKET_URL_DEFAULTS.tab);
    syncKey("view", state.view, PLUGIN_MARKET_URL_DEFAULTS.view);
    syncKey("cat", state.cat, PLUGIN_MARKET_URL_DEFAULTS.cat);
    syncKey("ext", state.ext, PLUGIN_MARKET_URL_DEFAULTS.ext);
    syncKey("q", state.q, PLUGIN_MARKET_URL_DEFAULTS.q);
    syncKey("tier", state.tier, PLUGIN_MARKET_URL_DEFAULTS.tier);
    syncKey("mode", state.mode, PLUGIN_MARKET_URL_DEFAULTS.mode);
    syncKey("status", state.status, PLUGIN_MARKET_URL_DEFAULTS.status);
    syncKey("retired", state.retired ? "1" : "", "");
    syncKey("plugin", state.plugin, "");
    syncKey("pTab", state.plugin ? state.pTab : "overview", "overview");
    syncKey("installUrl", state.installUrl, "");
    syncKey("detail", state.detail, "");
    syncKey("bind", state.bind, "");
    syncKey("register", state.register, "");
    return next;
  },
};

export const RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS: readonly {
  type: string;
  label: string;
}[] = [
  { type: "task.rejected", label: "任务被退回" },
  { type: "batch.rejected", label: "批次被驳回" },
  { type: "feedback.comment_mentioned", label: "任务留言 @ 提及" },
  { type: "annotation.comment_mentioned", label: "标注评论 @ 提及" },
  { type: "export.ready", label: "导出完成" },
  { type: "export.failed", label: "导出失败" },
];

export interface PluginMarketActor {
  role: PlatformRole;
  userId: string | null;
  userName: string;
  edition?: "team" | "personal";
}

export const PluginMarketActorContext = createContext<PluginMarketActor | null>(null);

export function usePluginMarketActor(): PluginMarketActor {
  const override = useContext(PluginMarketActorContext);
  const { role } = usePermissions();
  const user = useAuthStore((state) => state.user);
  if (override) return override;
  return {
    role,
    userId: user?.id ?? null,
    userName: user?.name ?? "当前账号",
    edition: user?.edition ?? "team",
  };
}
