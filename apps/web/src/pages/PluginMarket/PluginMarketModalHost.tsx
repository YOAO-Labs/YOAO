import { lazy, Suspense, type ReactNode } from "react";

import type { PluginAssetApprovalState } from "@/api/adminInferencePlugins";
import type { PluginDeployerStatusOut, PluginDeployJobOut } from "@/api/adminPluginDeployments";
import type { CustomThemePluginPreference } from "@/api/auth";
import type { NotificationChannelUpdateIn } from "@/api/notificationChannels";
import type { CustomPluginCatalogUpsertRequest } from "@/api/plugins";
import type { WorkbenchPluginSource } from "@/api/workbenchPlugins";

import type { OrgChannelProbeFeedback } from "./NotificationChannelOrgConfigPanel";
import type { PluginDeployModalState } from "./PluginDeployJobViews";
import type { GovernanceInstanceDetailModalProps } from "./PluginGovernanceDetailModal";
import type { GovernanceConfirmKind } from "./PluginMarketModals";
import type {
  FormatAdapterPluginRecord,
  InstalledPluginEntry,
  PlatformRegisterPrefill,
  RegisterableExtensionPoint,
  UserNotificationChannelRecord,
} from "./pluginMarketTypes";

const UrlPluginInstallModal = lazy(() =>
  import("./UrlPluginInstallModal").then((m) => ({ default: m.UrlPluginInstallModal })),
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
const CatalogDeleteConfirmDialog = lazy(() =>
  import("./PluginMarketModals").then((m) => ({ default: m.CatalogDeleteConfirmDialog })),
);
const ConnectInferenceServiceModal = lazy(() =>
  import("./ConnectInferenceServiceModal").then((m) => ({
    default: m.ConnectInferenceServiceModal,
  })),
);
const FormatAdapterInstallModal = lazy(() =>
  import("./FormatAdapterInstallModal").then((m) => ({ default: m.FormatAdapterInstallModal })),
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
const PluginDeployJobProgressModal = lazy(() =>
  import("./PluginDeployJobViews").then((m) => ({ default: m.PluginDeployJobProgressModal })),
);

export interface PluginMarketModalHostProps {
  onInstallWorkbench?: (source: WorkbenchPluginSource) => void;
  isSuperAdmin: boolean;
  edition?: "team" | "personal";
  installUrl: string;
  onCloseInstallUrl: () => void;
  onInstallPersonalTheme: (pref: CustomThemePluginPreference) => void;
  onAddCatalogPlugin: (request: CustomPluginCatalogUpsertRequest) => Promise<void>;

  catalogDeleteTarget: {
    catalogId: string;
    displayName: string;
    isPersonalTheme?: boolean;
  } | null;
  onCloseCatalogDelete: () => void;
  onConfirmCatalogDelete: (catalogId: string) => void;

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

  registerExtensionPoint: "" | RegisterableExtensionPoint;
  registerPrefill: PlatformRegisterPrefill | null;
  existingFormatRecords?: readonly FormatAdapterPluginRecord[];
  defaultProjectId: string | null;
  onCloseRegister: () => void;
  onInferenceConnected: (connected: { name: string }) => void;
  onFormatAdapterInstalled: (record: FormatAdapterPluginRecord) => Promise<void>;

  governanceDetailEntry: InstalledPluginEntry | null;
  pendingSshStart?: GovernanceInstanceDetailModalProps["pendingSshStart"];
  pendingInference: { installationId: string; loading: boolean } | null;
  probingUid: string | null;
  probeMessage: string | null;
  probeFeedback?: OrgChannelProbeFeedback | null;
  onCloseGovernanceDetail: () => void;
  onSupersededInference: (installationId: string) => void;
  onRefreshInferenceDetail: () => void;
  focusUpdateSection?: boolean;
  onUpdateStatusChanged?: () => void;
  onViewContainerLogs: (entry: InstalledPluginEntry) => void;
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
  onToggleEntry?: (entry: InstalledPluginEntry, nextChecked: boolean) => void;
  onOpenBindChannel: (channelId: string) => void;
  onProbeEntry: (uid: string) => void;

  confirmState: { entry: InstalledPluginEntry; kind: GovernanceConfirmKind } | null;
  onCloseConfirm: () => void;
  onQuiesceBeforeRetire: (installationId: string) => void;
  onConfirmGovernanceAction: (entry: InstalledPluginEntry, kind: GovernanceConfirmKind) => void;

  deployModalState: PluginDeployModalState;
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
  } = props;

  const hasInstallModal = Boolean(installUrl);
  const hasCatalogDeleteModal = props.catalogDeleteTarget !== null;
  const hasBindModal = bindChannelItem !== null;
  const hasRegisterModal = isSuperAdmin && Boolean(registerExtensionPoint);
  const hasDetailModal = Boolean(governanceDetailEntry || pendingInference);
  const hasConfirmModal = confirmState !== null;
  const hasDeployModal = isSuperAdmin && deployModalState.kind !== "closed";

  if (
    !hasInstallModal &&
    !hasCatalogDeleteModal &&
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
          onInstallWorkbench={props.onInstallWorkbench}
          onAddCatalogPlugin={props.onAddCatalogPlugin}
        />
      )}

      {hasCatalogDeleteModal && (
        <CatalogDeleteConfirmDialog
          target={props.catalogDeleteTarget}
          onClose={props.onCloseCatalogDelete}
          onConfirm={props.onConfirmCatalogDelete}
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
          edition={props.edition}
          onClose={props.onCloseRegister}
          onConnected={props.onInferenceConnected}
        />
      )}

      {isSuperAdmin && registerExtensionPoint === "format_adapter" && (
        <FormatAdapterInstallModal
          open
          prefill={
            props.registerPrefill?.extensionPoint === "format_adapter"
              ? props.registerPrefill
              : null
          }
          existingRecords={props.existingFormatRecords ?? []}
          onClose={props.onCloseRegister}
          onInstalled={props.onFormatAdapterInstalled}
        />
      )}

      {hasDetailModal && (
        <GovernanceInstanceDetailModal
          entry={pendingInference ? null : governanceDetailEntry}
          pendingInference={pendingInference}
          pendingSshStart={props.pendingSshStart}
          deployerStatus={props.deployerStatus}
          onViewContainerLogs={props.onViewContainerLogs}
          open
          isSuperAdmin={isSuperAdmin}
          onClose={props.onCloseGovernanceDetail}
          onSuperseded={props.onSupersededInference}
          onRefreshInference={props.onRefreshInferenceDetail}
          focusUpdateSection={props.focusUpdateSection}
          onUpdateStatusChanged={props.onUpdateStatusChanged}
          onOpenBuildImage={props.onOpenBuildImage}
          onApproveInferenceAssets={props.onApproveInferenceAssets}
          onUpdateChannel={props.onUpdateChannel}
          onEnableEntry={props.onEnableEntry}
          onToggleEntry={props.onToggleEntry}
          onOpenBindChannel={props.onOpenBindChannel}
          onProbe={props.onProbeEntry}
          probing={props.probingUid === governanceDetailEntry?.uid}
          probeMessage={props.probeMessage}
          probeFeedback={props.probeFeedback}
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

      {isSuperAdmin && deployModalState.kind === "inference" && (
        <InferenceContainerDeployModal
          open
          prefill={deployModalState.prefill}
          defaultProjectId={props.defaultProjectId}
          edition={props.edition}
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
            props.onDeployJobCompleted("训练器执行器自动核验已完成，插件状态已同步刷新")
          }
        />
      )}

      {isSuperAdmin && deployModalState.kind === "job" && (
        <PluginDeployJobProgressModal
          open
          jobId={deployModalState.jobId}
          title={deployModalState.title}
          onClose={props.onCloseDeployModal}
          onJobCompleted={() => props.onDeployJobCompleted("节点任务已完成，插件状态已刷新")}
          onOpenInstallationDetail={props.onOpenInstallationDetail}
          onRetryJob={props.onRetryDeployJob}
          onDeployBuiltImage={props.onDeployBuiltImage}
          onDeleteJob={props.onDeleteDeployJob}
        />
      )}
    </Suspense>
  );
}
