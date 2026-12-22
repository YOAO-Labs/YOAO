import { lazy, Suspense, type ReactNode } from "react";

import type { PluginAssetApprovalState } from "@/api/adminInferencePlugins";
import type { PluginDeployerStatusOut, PluginDeployJobOut } from "@/api/adminPluginDeployments";
import type { CustomThemePluginPreference } from "@/api/auth";
import type { NotificationChannelUpdateIn } from "@/api/notificationChannels";
import type { CustomPluginCatalogEntryOut, CustomPluginCatalogUpsertRequest } from "@/api/plugins";
import type { PluginSettingsResponse } from "@/api/pluginSettings";

import type { SshManageTargetPrefill } from "./InferenceContainerDeployModal";
import type { LegacyCustomCatalogCandidate } from "./legacyCustomCatalogMigration";
import type { PluginDeployModalState } from "./PluginDeployJobViews";
import type { GovernanceConfirmKind } from "./PluginMarketModals";
import type {
  BackendExtensionPoint,
  FormatAdapterPluginRecord,
  FormatAdapterRegistrationPayload,
  InstalledPluginEntry,
  NotificationChannelRegistrationPayload,
  PlatformRegisterPrefill,
  TrainerRegistrationPayload,
  UserNotificationChannelRecord,
} from "./pluginMarketTypes";

const UrlPluginInstallModal = lazy(() =>
  import("./UrlPluginInstallModal").then((m) => ({ default: m.UrlPluginInstallModal })),
);
const LegacyCustomCatalogMigrationModal = lazy(() =>
  import("./LegacyCustomCatalogMigrationModal").then((m) => ({
    default: m.LegacyCustomCatalogMigrationModal,
  })),
);
const NotificationChannelBindModal = lazy(() =>
  import("./PluginMarketModals").then((m) => ({ default: m.NotificationChannelBindModal })),
);
const GovernanceInstanceDetailModal = lazy(() =>
  import("./PluginMarketModals").then((m) => ({ default: m.GovernanceInstanceDetailModal })),
);
const GovernanceConfirmDialog = lazy(() =>
  import("./PluginMarketModals").then((m) => ({ default: m.GovernanceConfirmDialog })),
);
const ConnectInferenceServiceModal = lazy(() =>
  import("./ConnectInferenceServiceModal").then((m) => ({
    default: m.ConnectInferenceServiceModal,
  })),
);
const TrainerRegisterModal = lazy(() =>
  import("./TrainerRegisterModal").then((m) => ({ default: m.TrainerRegisterModal })),
);
const FormatAdapterConnectModal = lazy(() =>
  import("./FormatAdapterConnectModal").then((m) => ({ default: m.FormatAdapterConnectModal })),
);
const NotificationChannelConnectModal = lazy(() =>
  import("./NotificationChannelConnectModal").then((m) => ({
    default: m.NotificationChannelConnectModal,
  })),
);
const InferenceContainerDeployModal = lazy(() =>
  import("./InferenceContainerDeployModal").then((m) => ({
    default: m.InferenceContainerDeployModal,
  })),
);
const PluginImageBuildModal = lazy(() =>
  import("./PluginImageBuildModal").then((m) => ({ default: m.PluginImageBuildModal })),
);
const TrainerContainerOnboardModal = lazy(() =>
  import("./TrainerContainerOnboardModal").then((m) => ({
    default: m.TrainerContainerOnboardModal,
  })),
);
const NotificationChannelDeployModal = lazy(() =>
  import("./NotificationChannelDeployModal").then((m) => ({
    default: m.NotificationChannelDeployModal,
  })),
);
const PluginDeployJobProgressModal = lazy(() =>
  import("./PluginDeployJobViews").then((m) => ({ default: m.PluginDeployJobProgressModal })),
);

export interface PluginMarketModalHostProps {
  isSuperAdmin: boolean;
  installUrl: string;
  onCloseInstallUrl: () => void;
  onInstallPersonalTheme: (pref: CustomThemePluginPreference) => void;
  onAddCatalogPlugin: (request: CustomPluginCatalogUpsertRequest) => Promise<void>;

  legacyMigrationOpen: boolean;
  legacyCandidates: readonly LegacyCustomCatalogCandidate[];
  existingCustomCatalog: readonly CustomPluginCatalogEntryOut[];
  onCloseLegacyMigration: () => void;
  onLegacyRemainingChanged: (remaining: LegacyCustomCatalogCandidate[]) => void;
  onLegacyPublished: (count: number) => Promise<void> | void;

  bindChannelItem: UserNotificationChannelRecord | null;
  enablingRecommendedChannel: boolean;
  onCloseBind: () => void;
  onSaveChannelBinding: (
    channelId: string,
    address: Record<string, string | number | boolean>,
    locale: string,
    enableRecommended: boolean,
    secrets?: Record<string, string>,
  ) => void;
  onVerifyChannelAddress: (channelId: string) => void;
  onUnbindChannel: (channelId: string) => void;
  onEnableRecommendedChannelEvents: (channelId: string) => void;

  registerExtensionPoint: "" | BackendExtensionPoint;
  registerPrefill: PlatformRegisterPrefill | null;
  editingFormatEntry?: FormatAdapterPluginRecord | null;
  defaultProjectId: string | null;
  pluginSettings: PluginSettingsResponse | null;
  onCloseRegister: () => void;
  onInferenceConnected: (connected: { name: string }) => void;
  onSubmitTrainer: (payload: TrainerRegistrationPayload) => Promise<void>;
  onSubmitFormatAdapter: (payload: FormatAdapterRegistrationPayload) => Promise<void>;
  onSubmitNotificationChannel: (payload: NotificationChannelRegistrationPayload) => Promise<void>;
  onAllowlistNotificationHost: (host: string, allowInsecureHttp: boolean) => Promise<void>;

  governanceDetailEntry: InstalledPluginEntry | null;
  pendingInference: { installationId: string; loading: boolean } | null;
  probingUid: string | null;
  probeMessage: string | null;
  onCloseGovernanceDetail: () => void;
  onSupersededInference: (installationId: string) => void;
  onRefreshInferenceDetail: () => void;
  onQualifyTrainer: (
    pluginId: string,
    payload: { sha256: string; report: Record<string, unknown> },
  ) => Promise<void>;
  onApproveInferenceAssets: (
    installationId: string,
    selectedKeys: Array<{ model_id: string; variants: Record<string, string> }>,
    state: PluginAssetApprovalState,
  ) => Promise<void>;
  onUpdateChannel: (
    channelId: string,
    patch: Omit<NotificationChannelUpdateIn, "expected_revision">,
  ) => Promise<void>;
  onEnableEntry: (entry: InstalledPluginEntry) => Promise<void>;
  onOpenBindChannel: (channelId: string) => void;
  onEditFormatConnection?: (record: FormatAdapterPluginRecord) => void;
  onProbeEntry: (uid: string) => void;

  confirmState: { entry: InstalledPluginEntry; kind: GovernanceConfirmKind } | null;
  onCloseConfirm: () => void;
  onQuiesceBeforeRetire: (installationId: string) => void;
  onConfirmGovernanceAction: (entry: InstalledPluginEntry, kind: GovernanceConfirmKind) => void;

  deployModalState: PluginDeployModalState;
  sshManageTarget: SshManageTargetPrefill | null;
  deployerStatus: PluginDeployerStatusOut | null;
  deployerStatusLoading: boolean;
  onRefreshDeployerStatus: () => void;
  onCloseDeployModal: () => void;
  onDeployJobCompleted: (message: string, refetchUserChannels?: boolean) => void;
  onOpenInstallationDetail: (installationId: string) => void;
  onOpenBuildImage: (catalogId?: string, displayName?: string) => void;
  onDeployBuiltImage: (imageRef: string, job: PluginDeployJobOut) => void;
  onRetryDeployJob: (job: PluginDeployJobOut) => void;
  onDeleteDeployJob: (job: PluginDeployJobOut) => void;
}

export function PluginMarketModalHost(props: PluginMarketModalHostProps): ReactNode {
  const {
    isSuperAdmin,
    installUrl,
    bindChannelItem,
    registerExtensionPoint,
    governanceDetailEntry,
    pendingInference,
    confirmState,
    deployModalState,
    sshManageTarget,
  } = props;

  const hasInstallModal = Boolean(installUrl);
  const hasLegacyMigrationModal = isSuperAdmin && props.legacyMigrationOpen;
  const hasBindModal = bindChannelItem !== null;
  const hasRegisterModal = isSuperAdmin && Boolean(registerExtensionPoint);
  const hasDetailModal = Boolean(governanceDetailEntry || pendingInference);
  const hasConfirmModal = confirmState !== null;
  const hasDeployModal =
    isSuperAdmin && (deployModalState.kind !== "closed" || sshManageTarget !== null);

  if (
    !hasInstallModal &&
    !hasLegacyMigrationModal &&
    !hasBindModal &&
    !hasRegisterModal &&
    !hasDetailModal &&
    !hasConfirmModal &&
    !hasDeployModal
  ) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      {hasInstallModal && (
        <UrlPluginInstallModal
          open
          initialSlugOrUrl={installUrl}
          isSuperAdmin={isSuperAdmin}
          onClose={props.onCloseInstallUrl}
          onInstallPersonalTheme={props.onInstallPersonalTheme}
          onAddCatalogPlugin={props.onAddCatalogPlugin}
        />
      )}

      {hasLegacyMigrationModal && (
        <LegacyCustomCatalogMigrationModal
          open
          candidates={props.legacyCandidates}
          existingCatalog={props.existingCustomCatalog}
          onClose={props.onCloseLegacyMigration}
          onRemainingChanged={props.onLegacyRemainingChanged}
          onPublished={props.onLegacyPublished}
        />
      )}

      {hasBindModal && (
        <NotificationChannelBindModal
          channel={bindChannelItem}
          open
          enablingRecommended={props.enablingRecommendedChannel}
          onClose={props.onCloseBind}
          onSaveBinding={props.onSaveChannelBinding}
          onVerifyAddress={props.onVerifyChannelAddress}
          onUnbind={props.onUnbindChannel}
          onEnableRecommended={props.onEnableRecommendedChannelEvents}
        />
      )}

      {isSuperAdmin && registerExtensionPoint === "inference" && (
        <ConnectInferenceServiceModal
          open
          prefill={
            props.registerPrefill?.extensionPoint === "inference" ? props.registerPrefill : null
          }
          defaultProjectId={props.defaultProjectId}
          onClose={props.onCloseRegister}
          onConnected={props.onInferenceConnected}
        />
      )}

      {isSuperAdmin && registerExtensionPoint === "trainer" && (
        <TrainerRegisterModal
          open
          prefill={
            props.registerPrefill?.extensionPoint === "trainer" ? props.registerPrefill : null
          }
          onClose={props.onCloseRegister}
          onSubmit={props.onSubmitTrainer}
        />
      )}

      {isSuperAdmin && registerExtensionPoint === "format_adapter" && (
        <FormatAdapterConnectModal
          open
          prefill={
            props.registerPrefill?.extensionPoint === "format_adapter"
              ? props.registerPrefill
              : null
          }
          editingEntry={props.editingFormatEntry ?? null}
          onClose={props.onCloseRegister}
          onSubmit={props.onSubmitFormatAdapter}
        />
      )}

      {isSuperAdmin && registerExtensionPoint === "notification_channel" && (
        <NotificationChannelConnectModal
          open
          prefill={
            props.registerPrefill?.extensionPoint === "notification_channel"
              ? props.registerPrefill
              : null
          }
          pluginSettings={props.pluginSettings}
          onAllowlistHost={props.onAllowlistNotificationHost}
          onClose={props.onCloseRegister}
          onSubmit={props.onSubmitNotificationChannel}
        />
      )}

      {hasDetailModal && (
        <GovernanceInstanceDetailModal
          entry={pendingInference ? null : governanceDetailEntry}
          pendingInference={pendingInference}
          open
          isSuperAdmin={isSuperAdmin}
          onClose={props.onCloseGovernanceDetail}
          onSuperseded={props.onSupersededInference}
          onRefreshInference={props.onRefreshInferenceDetail}
          onQualifyTrainer={props.onQualifyTrainer}
          onApproveInferenceAssets={props.onApproveInferenceAssets}
          onUpdateChannel={props.onUpdateChannel}
          onEnableEntry={props.onEnableEntry}
          onOpenBindChannel={props.onOpenBindChannel}
          onEditFormatConnection={props.onEditFormatConnection}
          onProbe={props.onProbeEntry}
          probing={props.probingUid === governanceDetailEntry?.uid}
          probeMessage={props.probeMessage}
        />
      )}

      {hasConfirmModal && confirmState && (
        <GovernanceConfirmDialog
          target={confirmState.entry}
          kind={confirmState.kind}
          onClose={props.onCloseConfirm}
          onQuiesceFirst={props.onQuiesceBeforeRetire}
          onConfirm={props.onConfirmGovernanceAction}
        />
      )}

      {isSuperAdmin && (deployModalState.kind === "inference" || sshManageTarget !== null) && (
        <InferenceContainerDeployModal
          open
          prefill={deployModalState.kind === "inference" ? deployModalState.prefill : null}
          sshManageTarget={sshManageTarget}
          deployerStatus={props.deployerStatus}
          statusLoading={props.deployerStatusLoading}
          onRefreshStatus={props.onRefreshDeployerStatus}
          onClose={props.onCloseDeployModal}
          onJobCompleted={() => props.onDeployJobCompleted("推理服务任务已结束，插件状态已刷新")}
          onOpenInstallationDetail={props.onOpenInstallationDetail}
          onOpenBuildImage={props.onOpenBuildImage}
        />
      )}

      {isSuperAdmin && deployModalState.kind === "build_image" && (
        <PluginImageBuildModal
          open
          prefill={deployModalState.prefill}
          deployerStatus={props.deployerStatus}
          statusLoading={props.deployerStatusLoading}
          onRefreshStatus={props.onRefreshDeployerStatus}
          onClose={props.onCloseDeployModal}
          onJobCompleted={() =>
            props.onDeployJobCompleted("插件容器镜像已构建并推送，可直接用于跨节点部署")
          }
          onDeployBuiltImage={props.onDeployBuiltImage}
        />
      )}

      {isSuperAdmin && deployModalState.kind === "trainer" && (
        <TrainerContainerOnboardModal
          open
          prefill={deployModalState.prefill}
          deployerStatus={props.deployerStatus}
          statusLoading={props.deployerStatusLoading}
          onRefreshStatus={props.onRefreshDeployerStatus}
          onClose={props.onCloseDeployModal}
          onJobCompleted={() =>
            props.onDeployJobCompleted("训练器容器自动接入已完成，插件状态已同步刷新")
          }
        />
      )}

      {isSuperAdmin && deployModalState.kind === "notification_channel" && (
        <NotificationChannelDeployModal
          open
          prefill={deployModalState.prefill}
          deployerStatus={props.deployerStatus}
          statusLoading={props.deployerStatusLoading}
          encryptionKeyConfigured={
            props.pluginSettings?.readiness.notification_channel_encryption_key_configured ?? true
          }
          onRefreshStatus={props.onRefreshDeployerStatus}
          onClose={props.onCloseDeployModal}
          onJobCompleted={() =>
            props.onDeployJobCompleted(
              "通知渠道容器部署与注册已完成，全体成员现在可绑定个人接收地址",
              true,
            )
          }
          onOpenBuildImage={props.onOpenBuildImage}
        />
      )}

      {isSuperAdmin && deployModalState.kind === "job" && (
        <PluginDeployJobProgressModal
          open
          jobId={deployModalState.jobId}
          title={deployModalState.title}
          deployerStatus={props.deployerStatus}
          statusLoading={props.deployerStatusLoading}
          onRefreshStatus={props.onRefreshDeployerStatus}
          onClose={props.onCloseDeployModal}
          onJobCompleted={() =>
            props.onDeployJobCompleted("宿主机容器任务已完成，插件状态已同步刷新")
          }
          onOpenInstallationDetail={props.onOpenInstallationDetail}
          onRetryJob={props.onRetryDeployJob}
          onDeployBuiltImage={props.onDeployBuiltImage}
          onDeleteJob={props.onDeleteDeployJob}
        />
      )}
    </Suspense>
  );
}
