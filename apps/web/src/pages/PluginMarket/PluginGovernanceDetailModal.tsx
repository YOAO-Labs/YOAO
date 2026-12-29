import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";

import {
  adminInferencePluginsApi,
  type PluginAssetApprovalState,
} from "@/api/adminInferencePlugins";
import {
  adminPluginDeploymentsApi,
  type LegacyHostRebootPreflightOut,
  type PluginDeployerStatusOut,
} from "@/api/adminPluginDeployments";
import { adminTrainerPluginsApi, type TrainerTrialJobOut } from "@/api/adminTrainerPlugins";
import { ApiError } from "@/api/client";
import type { NotificationChannelUpdateIn } from "@/api/notificationChannels";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { usePermissions } from "@/hooks/usePermissions";

import { useInferenceReadiness } from "../ModelMarket/useGlobalRegistry";
import { BuiltinFormatVariants, FormatMediaBadges } from "./BuiltinFormatVariants";
import { PluginBrandMark } from "./PluginBrandMark";
import { InstanceReturnPathDiagnosticsSection } from "./InstanceReturnPathDiagnosticsSection";
import { InferenceReadinessChecklist } from "./InferenceReadinessChecklist";
import { InferenceUpdateSection } from "./InferenceUpdateSection";
import { InferenceWeightsSection } from "./InferenceWeightsSection";
import { formatAssetBytes, selectionKeyString } from "./inferenceWeights";
import {
  NotificationChannelOrgConfigPanel,
  type OrgChannelProbeFeedback,
} from "./NotificationChannelOrgConfigPanel";
import { canonicalJsonSha256, inspectTrainerQualificationReport } from "./pluginCanonicalHash";
import {
  extractFormatAdapterSpecDetails,
  formatRecoveryDependencyLabel,
  formatSourceTierBadgeLabel,
  resolveInferenceRecoveryPresentation,
  type BackendExtensionPoint,
  type InferenceRecoveryPresentation,
  type InstalledPluginEntry,
  type RawBackendPluginStatus,
} from "./pluginMarketTypes";

const LABEL_CLASS = "mb-1.5 block text-xs font-medium text-foreground";
const FIELD_ERROR_CLASS = "mt-1 text-xs text-status-danger";
const TEXTAREA_CLASS =
  "w-full resize-y rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-2 text-sm text-foreground placeholder:text-muted-foreground aria-invalid:border-destructive";

const EXTENSION_POINT_LABELS: Record<BackendExtensionPoint, string> = {
  inference: "推理服务",
  trainer: "训练器",
  format_adapter: "格式适配器",
  notification_channel: "通知渠道",
};

const STATUS_BADGE_META: Record<
  RawBackendPluginStatus,
  { label: string; variant: "success" | "accent" | "warning" | "default"; dot: boolean }
> = {
  active: { label: "已启用", variant: "success", dot: true },
  enabled: { label: "已启用", variant: "success", dot: true },
  qualified: { label: "已核验待启用", variant: "accent", dot: true },
  prepared: { label: "已预留", variant: "accent", dot: true },
  registered: { label: "待资格核验", variant: "warning", dot: true },
  disabled: { label: "已停用", variant: "warning", dot: true },
  needs_reauth: { label: "需重授权", variant: "warning", dot: true },
  retired: { label: "已退役", variant: "default", dot: false },
};

const RUNTIME_KIND_LABELS: Record<
  | "direct"
  | "container"
  | "uv_venv"
  | "local_process"
  | "builtin_org"
  | "builtin_personal"
  | "builtin"
  | "stdio",
  string
> = {
  direct: "HTTP 直连",
  container: "受管容器",
  uv_venv: "独立 uv 环境",
  local_process: "本地隔离进程",
  builtin_org: "组织内置",
  builtin_personal: "个人免部署",
  builtin: "进程内内置",
  stdio: "受限子进程 (stdio)",
};

function formatClockShort(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function DetailField({ label, value }: { label: string; value: ReactNode }): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 text-sm text-foreground">{value}</dd>
    </div>
  );
}

export interface GovernanceInstanceDetailModalProps {
  entry: InstalledPluginEntry | null;
  open: boolean;
  isSuperAdmin?: boolean;
  onClose: () => void;
  deployerStatus?: PluginDeployerStatusOut | null;
  onViewContainerLogs?: (entry: InstalledPluginEntry) => void;
  pendingInference?: { installationId: string; loading: boolean } | null;
  pendingSshStart?: {
    jobId: string;
    manage: (operation: "recover" | "uninstall") => Promise<void>;
  };
  onSuperseded?: (newInstallationId: string) => void;
  onRefreshInference?: () => void;
  focusUpdateSection?: boolean;
  onUpdateStatusChanged?: () => void;
  onOpenBuildImage?: (catalogId?: string, displayName?: string) => void;
  onApproveInferenceAssets: (
    installationId: string,
    selectedKeys: Array<{ model_id: string; variants: Record<string, string> }>,
    assetState: PluginAssetApprovalState,
  ) => Promise<void> | void;
  onUpdateChannel: (
    channelId: string,
    patch: Omit<NotificationChannelUpdateIn, "expected_revision">,
  ) => Promise<void> | void;
  onEnableEntry?: (entry: InstalledPluginEntry) => Promise<void> | void;
  onToggleEntry?: (entry: InstalledPluginEntry, nextChecked: boolean) => void;
  onOpenBindChannel?: (channelId: string) => void;
  onProbe: (uid: string) => void;
  probing: boolean;
  probeMessage: string | null;
  probeFeedback?: OrgChannelProbeFeedback | null;
}

function InferenceRecoverySection({
  entry,
  recovery,
  onViewContainerLogs,
  onRefreshInference,
}: Pick<GovernanceInstanceDetailModalProps, "onViewContainerLogs" | "onRefreshInference"> & {
  entry: InstalledPluginEntry;
  recovery: InferenceRecoveryPresentation;
}): ReactNode {
  const idPrefix = useId();
  const [request, setRequest] = useState<
    { kind: "checking" | "submitting" } | { kind: "error" | "notice"; message: string } | null
  >(null);
  const [legacyPreflight, setLegacyPreflight] = useState<LegacyHostRebootPreflightOut | null>(null);
  const [legacyReason, setLegacyReason] = useState<string | null>(null);
  const busy = request?.kind === "checking" || request?.kind === "submitting";
  const job = recovery.recoveryJob;
  const waitingFor = job?.waiting_for ?? [];
  const takeover =
    legacyPreflight?.eligible &&
    legacyPreflight.container_id &&
    legacyPreflight.owner_node_id &&
    legacyPreflight.current_host_boot_id &&
    legacyPreflight.deployment
      ? {
          expected_revision: legacyPreflight.expected_revision,
          expected_intent_revision: legacyPreflight.expected_intent_revision,
          container_id: legacyPreflight.container_id,
          owner_node_id: legacyPreflight.owner_node_id,
          current_host_boot_id: legacyPreflight.current_host_boot_id,
          deployment: legacyPreflight.deployment,
        }
      : null;

  const checkTakeover = async () => {
    setRequest({ kind: "checking" });
    setLegacyPreflight(null);
    setLegacyReason(null);
    try {
      const result = await adminPluginDeploymentsApi.getLegacyTakeoverPreflight(entry.primaryId);
      setLegacyPreflight(result);
      setRequest(null);
    } catch (err) {
      setRequest({
        kind: "error",
        message: err instanceof Error ? err.message : "只读预检存量接管失败",
      });
    }
  };

  const submit = async (run: () => Promise<string>) => {
    setRequest({ kind: "submitting" });
    try {
      const message = await run();
      setRequest({ kind: "notice", message });
      setLegacyPreflight(null);
      setLegacyReason(null);
      onRefreshInference?.();
    } catch (err) {
      setRequest({ kind: "error", message: err instanceof Error ? err.message : "操作失败" });
      if (err instanceof ApiError && err.status === 409) onRefreshInference?.();
    }
  };

  return (
    <section
      aria-label="三态治理与异常恢复"
      className="flex flex-col gap-2.5 border-t border-border pt-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold text-foreground">三态治理与异常恢复</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          {onViewContainerLogs && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onViewContainerLogs(entry)}
            >
              查看容器日志（只读）
            </Button>
          )}
          {recovery.desiredState === "running" &&
            (job?.status === "queued" ||
              job?.status === "running" ||
              recovery.observedContainer?.running === false) && (
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={busy}
                onClick={() =>
                  void submit(async () => {
                    await adminInferencePluginsApi.setDesiredState(
                      entry.primaryId,
                      entry.revision,
                      "stopped",
                      recovery.intentRevision,
                    );
                    return "已将期望状态设为停止，并请求取消排队的自动恢复任务。";
                  })
                }
              >
                取消自动恢复
              </Button>
            )}
          {job?.requires_inspection && (
            <Button
              type="button"
              size="xs"
              variant="primary"
              disabled={busy}
              onClick={() =>
                void submit(async () => {
                  await adminPluginDeploymentsApi.acknowledgeJob(job.id);
                  return "已确认人工核查，解除该实例的恢复阻塞状态。";
                })
              }
            >
              确认已核查并解除阻塞
            </Button>
          )}
        </div>
      </div>

      <dl className="m-0 grid grid-cols-3 gap-x-4 gap-y-2 max-sm:grid-cols-1">
        <DetailField
          label="期望状态"
          value={
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <Badge variant={recovery.desiredState === "running" ? "accent" : "outline"}>
                {recovery.desiredLabel}
              </Badge>
              <span className="font-sans text-xs tabular-nums text-muted-foreground">
                意图版本 #{recovery.intentRevision}
              </span>
            </span>
          }
        />
        <DetailField
          label="实际运行态"
          value={<Badge variant={recovery.actualVariant}>{recovery.actualLabel}</Badge>}
        />
        <DetailField
          label="恢复阶段"
          value={
            recovery.recoveryLabel ? (
              <Badge variant={recovery.recoveryVariant}>{recovery.recoveryLabel}</Badge>
            ) : (
              <span className="text-xs text-muted-foreground">暂无恢复任务</span>
            )
          }
        />
      </dl>

      {(recovery.recoveryDetail || waitingFor.length > 0 || job?.next_attempt_at) && (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          {recovery.recoveryDetail && (
            <p
              className={
                recovery.recoveryVariant === "danger"
                  ? "m-0 text-status-danger"
                  : recovery.recoveryVariant === "warning"
                    ? "m-0 text-status-caution"
                    : "m-0 text-muted-foreground"
              }
            >
              {recovery.recoveryDetail}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-sans tabular-nums">
            {job?.attempt_count != null && (
              <span>
                已重试 {job.attempt_count} / {job.max_attempts ?? 5} 次
              </span>
            )}
            {job?.next_attempt_at && (
              <span title={job.next_attempt_at}>
                下次尝试：{formatClockShort(job.next_attempt_at)}
              </span>
            )}
            {waitingFor.length > 0 && (
              <span>
                缺失依赖：
                {waitingFor.map(formatRecoveryDependencyLabel).join("、")}
              </span>
            )}
          </div>
        </div>
      )}

      {request?.kind === "notice" && (
        <p role="status" className="m-0 text-xs text-status-positive">
          {request.message}
        </p>
      )}
      {request?.kind === "error" && (
        <p role="alert" className="m-0 text-xs text-status-danger">
          {request.message}
        </p>
      )}

      {recovery.needsLegacyTakeover && (
        <div className="flex flex-col gap-2.5 border-t border-border pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution">
            <span>
              该存量实例缺少历史宿主机启动
              ID，无人值守自动恢复已默认阻塞。请先执行只读预检，核实为重启前残留后由超级管理员发起一次性接管。
            </span>
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={busy}
              onClick={() => void checkTakeover()}
            >
              {request?.kind === "checking" ? <Spinner className="size-3" /> : null}
              只读预检存量接管
            </Button>
          </div>

          {legacyPreflight && (
            <div className="flex flex-col gap-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  存量接管只读预检清单（
                  {legacyPreflight.eligible ? "全部通过" : "存在阻塞项"}）
                </span>
                {legacyPreflight.container_id && (
                  <span className="font-mono text-muted-foreground">
                    {legacyPreflight.container_id.slice(0, 12)}
                  </span>
                )}
              </div>
              <ul
                aria-label="存量接管预检清单"
                className="m-0 flex list-none flex-col divide-y divide-border border-y border-border p-0"
              >
                {legacyPreflight.checks.map((chk) => (
                  <li key={chk.key} className="flex items-start justify-between gap-2 py-1.5">
                    <span className="font-medium text-foreground">{chk.label}</span>
                    <span
                      className={
                        chk.passed
                          ? "text-right text-status-positive"
                          : "text-right text-status-danger"
                      }
                    >
                      {chk.passed ? "通过" : "未通过"} · {chk.message}
                    </span>
                  </li>
                ))}
              </ul>

              {takeover && (
                <div className="flex flex-col gap-2 pt-1">
                  {legacyReason === null ? (
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="xs"
                        variant="primary"
                        disabled={busy}
                        onClick={() => setLegacyReason("宿主机重启后存量离线容器一次性受审计接管")}
                      >
                        授权一次性接管并写入新启动 ID
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2 border-t border-border pt-2">
                      <label
                        htmlFor={`${idPrefix}-legacy-reason`}
                        className="text-xs font-medium text-foreground"
                      >
                        审计原因（写入超级管理员审计日志）
                      </label>
                      <Input
                        id={`${idPrefix}-legacy-reason`}
                        value={legacyReason}
                        maxLength={500}
                        onChange={(e) => setLegacyReason(e.target.value)}
                        placeholder="例如：宿主机重启后存量离线容器一次性受审计接管"
                      />
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => setLegacyReason(null)}
                        >
                          取消
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="primary"
                          disabled={busy || !legacyReason.trim()}
                          onClick={() =>
                            void submit(async () => {
                              const created =
                                await adminPluginDeploymentsApi.triggerLegacyHostRebootTakeover(
                                  entry.primaryId,
                                  { ...takeover, reason: legacyReason.trim() },
                                );
                              return `已签发一次性存量接管任务 ${created.id.slice(0, 8)}，完成后将写入新 host_boot_id 基线。`;
                            })
                          }
                        >
                          确认超管一次性接管
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function GovernanceInstanceDetailModal({
  entry,
  open,
  isSuperAdmin,
  onClose,
  deployerStatus,
  onViewContainerLogs,
  pendingInference,
  pendingSshStart,
  onSuperseded,
  onRefreshInference,
  focusUpdateSection = false,
  onUpdateStatusChanged,
  onOpenBuildImage,
  onApproveInferenceAssets,
  onUpdateChannel,
  onEnableEntry,
  onToggleEntry,
  onOpenBindChannel,
  onProbe,
  probing,
  probeMessage,
  probeFeedback,
}: GovernanceInstanceDetailModalProps): ReactNode {
  const idPrefix = useId();
  const { role } = usePermissions();
  const canManageInstances = isSuperAdmin ?? role === "super_admin";
  const [managingSsh, setManagingSsh] = useState(false);

  const [trainerTrial, setTrainerTrial] = useState<TrainerTrialJobOut | null>(null);
  const [qualifyError, setQualifyError] = useState<string | null>(null);
  const [qualifying, setQualifying] = useState(false);
  const [cancellingTrial, setCancellingTrial] = useState(false);
  const [fetchedTrainerReport, setFetchedTrainerReport] = useState<
    Record<string, unknown> | null | undefined
  >(undefined);
  const [expectedEntrypointDigest, setExpectedEntrypointDigest] = useState<string | null>(null);
  const [computedReportSha256, setComputedReportSha256] = useState<string | null>(null);

  const [channelRate, setChannelRate] = useState("60");
  const [channelDisplayName, setChannelDisplayName] = useState("");
  const [channelDescription, setChannelDescription] = useState("");
  const [channelHomepage, setChannelHomepage] = useState("");
  const [channelAdvancedOpen, setChannelAdvancedOpen] = useState(false);
  const [channelUpdateError, setChannelUpdateError] = useState<string | null>(null);
  const [updatingChannel, setUpdatingChannel] = useState(false);

  const [assetState, setAssetState] = useState<PluginAssetApprovalState | null>(null);
  const [loadingAssets, setLoadingAssets] = useState(false);
  const [assetLoadError, setAssetLoadError] = useState<string | null>(null);
  const [selectedAssetKeys, setSelectedAssetKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [approvingAssets, setApprovingAssets] = useState(false);

  const [enabling, setEnabling] = useState(false);

  const [writableInstallation, setWritableInstallation] = useState<string | null>(null);
  const isInferenceEntry = Boolean(open && entry?.extensionPoint === "inference");
  const readinessQuery = useInferenceReadiness(isInferenceEntry);
  const { refetch: refetchReadiness } = readinessQuery;
  const followSuccessor = useCallback(
    (installationId: string) => {
      onSuperseded?.(installationId);
      void refetchReadiness();
    },
    [onSuperseded, refetchReadiness],
  );
  const entryReadiness = useMemo(() => {
    if (!entry || entry.extensionPoint !== "inference") return null;
    return (
      readinessQuery.data?.items.find((item) => item.registry_id === entry.raw.registry_id) ?? null
    );
  }, [entry, readinessQuery.data]);

  useEffect(() => {
    if (!entry || !open) return;
    setTrainerTrial(null);
    setQualifyError(null);
    setQualifying(false);
    setCancellingTrial(false);
    setFetchedTrainerReport(undefined);
    setChannelUpdateError(null);
    if (entry.extensionPoint === "notification_channel") {
      setChannelRate(String(entry.raw.rate_limit_per_minute));
      setChannelDisplayName(entry.raw.display_name);
      setChannelDescription(entry.raw.description ?? "");
      setChannelHomepage(entry.raw.homepage ?? "");
      setChannelAdvancedOpen(false);
    }
  }, [entry, open]);

  useEffect(() => {
    if (!open || !trainerTrial) return;
    if (
      trainerTrial.status === "succeeded" ||
      trainerTrial.status === "failed" ||
      trainerTrial.status === "cancelled"
    ) {
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(() => {
      void adminTrainerPluginsApi
        .getTrial(trainerTrial.id)
        .then((latest) => {
          if (!cancelled) setTrainerTrial(latest);
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, trainerTrial]);

  const inlineTrainerReport =
    entry?.extensionPoint === "trainer"
      ? (
          entry.raw as unknown as {
            qualification_report?: Record<string, unknown> | null;
          }
        ).qualification_report
      : undefined;

  useEffect(() => {
    if (
      !open ||
      !entry ||
      entry.extensionPoint !== "trainer" ||
      inlineTrainerReport !== undefined ||
      !entry.raw.qualification_report_sha256 ||
      typeof adminTrainerPluginsApi.get !== "function"
    ) {
      return;
    }
    let cancelled = false;
    void adminTrainerPluginsApi
      .get(entry.primaryId)
      .then((detail) => {
        if (!cancelled) {
          setFetchedTrainerReport(detail.qualification_report ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetchedTrainerReport(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, entry, inlineTrainerReport]);

  const effectiveTrainerReport =
    inlineTrainerReport !== undefined ? inlineTrainerReport : fetchedTrainerReport;

  const trainerEntrypointKey =
    entry?.extensionPoint === "trainer" ? JSON.stringify(entry.raw.entrypoint) : null;

  useEffect(() => {
    if (!open || !entry || entry.extensionPoint !== "trainer") {
      setExpectedEntrypointDigest(null);
      return;
    }
    let cancelled = false;
    setExpectedEntrypointDigest(null);
    void canonicalJsonSha256({ entrypoint: [...entry.raw.entrypoint] }).then((digest) => {
      if (!cancelled) setExpectedEntrypointDigest(digest);
    });
    return () => {
      cancelled = true;
    };
  }, [open, entry, trainerEntrypointKey]);

  useEffect(() => {
    if (
      !open ||
      !entry ||
      entry.extensionPoint !== "trainer" ||
      !effectiveTrainerReport ||
      typeof effectiveTrainerReport !== "object" ||
      Array.isArray(effectiveTrainerReport)
    ) {
      setComputedReportSha256(null);
      return;
    }
    let cancelled = false;
    setComputedReportSha256(null);
    void canonicalJsonSha256(effectiveTrainerReport).then((digest) => {
      if (!cancelled) setComputedReportSha256(digest);
    });
    return () => {
      cancelled = true;
    };
  }, [open, entry, effectiveTrainerReport]);

  const inferenceAssetSha =
    entry?.extensionPoint === "inference"
      ? (entry.raw.installation.manifest.asset_manifest_sha256 ?? null)
      : null;

  const weightPlan =
    entry?.extensionPoint === "inference" ? entry.raw.installation.manifest.weight_plan : null;
  const assetInstallationId = inferenceAssetSha && !weightPlan ? entry?.primaryId : null;
  useEffect(() => {
    if (!open || !assetInstallationId) {
      setAssetState(null);
      setAssetLoadError(null);
      setSelectedAssetKeys(new Set());
      return;
    }
    let cancelled = false;
    setLoadingAssets(true);
    setAssetState(null);
    setAssetLoadError(null);
    void adminInferencePluginsApi
      .getAssets(assetInstallationId)
      .then((state) => {
        if (cancelled) return;
        setAssetState(state);
        const selections = state.decision?.descriptor.selections ?? [];
        const approved = state.decision?.approved ?? [];
        const initialKeys =
          approved.length > 0
            ? approved.map((item) => selectionKeyString(item.model_id, item.variants))
            : selections.map((item) => selectionKeyString(item.model_id, item.variants));
        setSelectedAssetKeys(new Set(initialKeys));
      })
      .catch((err) => {
        if (cancelled) return;
        setAssetState(null);
        setAssetLoadError(err instanceof Error ? err.message : "无法读取容器权重资产清单");
      })
      .finally(() => {
        if (!cancelled) setLoadingAssets(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, assetInstallationId, entry?.revision, inferenceAssetSha]);

  const storedTrainerEvidence = useMemo(() => {
    if (!entry || entry.extensionPoint !== "trainer") {
      return { valid: true, verifying: false, issues: [] as string[] };
    }
    const expectedSha = entry.raw.qualification_report_sha256;
    if (!expectedSha) {
      return {
        valid: false,
        verifying: false,
        issues:
          entry.rawStatus === "qualified" || entry.rawStatus === "disabled"
            ? ["当前记录缺少执行器试训证据摘要（qualification_report_sha256）。"]
            : [],
      };
    }
    if (effectiveTrainerReport === undefined && typeof adminTrainerPluginsApi.get === "function") {
      return { valid: false, verifying: true, issues: [] as string[] };
    }
    if (
      !effectiveTrainerReport ||
      typeof effectiveTrainerReport !== "object" ||
      Array.isArray(effectiveTrainerReport)
    ) {
      return {
        valid: false,
        verifying: false,
        issues: ["当前记录缺少可核验的资格核验报告明细（qualification_report）。"],
      };
    }

    const baseCheck = inspectTrainerQualificationReport(effectiveTrainerReport, {
      pluginId: entry.raw.plugin_id,
      version: entry.raw.version,
      executionMode: entry.raw.execution_mode,
      capabilitiesDigest: entry.raw.capabilities_digest,
      artifact: entry.raw.artifact,
    });
    const issues = [...baseCheck.issues];

    if (Array.isArray(effectiveTrainerReport.capabilities)) {
      const reportCaps = effectiveTrainerReport.capabilities;
      if (
        reportCaps.length !== entry.raw.capabilities.length ||
        reportCaps.some((cap, idx) => cap !== entry.raw.capabilities[idx])
      ) {
        issues.push("capabilities 与当前已登记能力列表不一致。");
      }
    }

    const trialRun = effectiveTrainerReport.trial_run;
    if (!trialRun || typeof trialRun !== "object" || Array.isArray(trialRun)) {
      issues.push("报告缺少执行器真实试训证据（trial_run）。");
    } else {
      const tr = trialRun as Record<string, unknown>;
      if (
        tr.validate_config_ok !== true ||
        tr.real_train_ok !== true ||
        tr.exit_code !== 0 ||
        tr.trial_published !== false
      ) {
        issues.push("trial_run 未通过标准 validate-config / train 试训或违反禁止发布约束。");
      }
    }

    let verifying = false;
    if (entry.raw.execution_mode === "local_process") {
      if (expectedEntrypointDigest === null) {
        verifying = true;
      } else if (effectiveTrainerReport.entrypoint_digest !== expectedEntrypointDigest) {
        issues.push("entrypoint_digest 与当前已登记执行入口不一致。");
      }
    }

    if (computedReportSha256 === null) {
      verifying = true;
    } else if (computedReportSha256 !== expectedSha) {
      issues.push("qualification_report_sha256 与报告正文规范摘要不一致。");
    }

    return {
      valid: !verifying && issues.length === 0,
      verifying,
      issues,
    };
  }, [entry, effectiveTrainerReport, expectedEntrypointDigest, computedReportSha256]);

  const matchingSucceededTrial = useMemo(() => {
    if (
      !entry ||
      entry.extensionPoint !== "trainer" ||
      trainerTrial?.status !== "succeeded" ||
      !trainerTrial.qualification_report_sha256
    ) {
      return false;
    }
    if (
      trainerTrial.plugin_id !== entry.raw.plugin_id ||
      trainerTrial.execution_mode !== entry.raw.execution_mode
    ) {
      return false;
    }
    if (entry.raw.execution_mode === "container" && trainerTrial.artifact !== entry.raw.artifact) {
      return false;
    }
    if (trainerTrial.result_plugin) {
      const rp = trainerTrial.result_plugin;
      if (
        rp.plugin_id !== entry.raw.plugin_id ||
        rp.version !== entry.raw.version ||
        rp.execution_mode !== entry.raw.execution_mode ||
        rp.capabilities_digest !== entry.raw.capabilities_digest ||
        (entry.raw.execution_mode === "container" && rp.artifact !== entry.raw.artifact)
      ) {
        return false;
      }
    }
    return true;
  }, [entry, trainerTrial]);

  if (!entry) {
    return (
      <Modal open={open && !!pendingInference} onClose={onClose} title="推理服务详情" width={720}>
        {open && pendingInference && (
          <>
            <p className="m-0 mb-3 text-sm text-muted-foreground">
              正在确认实例 <span className="font-mono">{pendingInference.installationId}</span>
            </p>
            {!pendingInference.loading && (
              <InferenceUpdateSection
                installationId={pendingInference.installationId}
                isGpuInstance={false}
                readOnly
                onSuperseded={followSuccessor}
                onRefresh={onRefreshInference}
              />
            )}
          </>
        )}
      </Modal>
    );
  }

  const statusMeta = STATUS_BADGE_META[entry.rawStatus];
  const isRetired = entry.rawStatus === "retired";
  const recovery =
    open && canManageInstances && !isRetired
      ? resolveInferenceRecoveryPresentation(entry, deployerStatus)
      : null;
  const isActive = entry.rawStatus === "active" || entry.rawStatus === "enabled";
  const isInferenceContainer =
    entry.extensionPoint === "inference" && entry.runtimeKind === "container";
  const isBuiltinOrgChannel =
    entry.extensionPoint === "notification_channel" && entry.raw.mode === "builtin_org";
  const orgChannelNeedsConfig =
    isBuiltinOrgChannel && (!entry.raw.has_config || Boolean(entry.raw.needs_reauth));
  const supportsProbe =
    entry.extensionPoint !== "trainer" &&
    entry.extensionPoint !== "format_adapter" &&
    entry.runtimeKind !== "builtin" &&
    !(isBuiltinOrgChannel && canManageInstances) &&
    !isRetired;

  const hasVerifiedTrainerEvidence = matchingSucceededTrial || storedTrainerEvidence.valid;
  const canWrite =
    !isRetired &&
    (entry.extensionPoint !== "inference" || writableInstallation === entry.primaryId);

  const canEnableInWeb =
    canWrite &&
    !isActive &&
    !isInferenceContainer &&
    !pendingSshStart &&
    !weightPlan &&
    !orgChannelNeedsConfig &&
    (entry.extensionPoint !== "trainer" || hasVerifiedTrainerEvidence);

  const handleStartTrainerTrial = async () => {
    if (entry.extensionPoint !== "trainer") return;
    setQualifyError(null);
    setQualifying(true);
    try {
      const job = await adminTrainerPluginsApi.retryPluginTrial(entry.primaryId, {
        auto_enable: false,
      });
      setTrainerTrial(job);
    } catch (err) {
      setQualifyError(err instanceof Error ? err.message : "发起执行器试训核验失败");
    } finally {
      setQualifying(false);
    }
  };

  const handleCancelTrainerTrial = async () => {
    if (!trainerTrial) return;
    setCancellingTrial(true);
    try {
      const updated = await adminTrainerPluginsApi.cancelTrial(trainerTrial.id);
      setTrainerTrial(updated);
    } catch (err) {
      setQualifyError(err instanceof Error ? err.message : "取消试训任务失败");
    } finally {
      setCancellingTrial(false);
    }
  };

  const handleChannelUpdateSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (entry.extensionPoint !== "notification_channel") return;
    const parsedRate = Number.parseInt(channelRate, 10);
    if (!Number.isFinite(parsedRate) || parsedRate < 1 || parsedRate > 600) {
      setChannelUpdateError("每分钟最大投递数须为 1–600 之间的整数。");
      return;
    }
    const patch: Omit<NotificationChannelUpdateIn, "expected_revision"> = {};
    if (parsedRate !== entry.raw.rate_limit_per_minute) {
      patch.rate_limit_per_minute = parsedRate;
    }
    const trimmedDisplay = channelDisplayName.trim();
    if (trimmedDisplay && trimmedDisplay !== entry.raw.display_name) {
      patch.display_name = trimmedDisplay;
    }
    const trimmedDesc = channelDescription.trim();
    if (trimmedDesc !== (entry.raw.description ?? "")) {
      patch.description = trimmedDesc || null;
    }
    const trimmedHp = channelHomepage.trim();
    if (trimmedHp !== (entry.raw.homepage ?? "")) {
      patch.homepage = trimmedHp || null;
    }
    if (Object.keys(patch).length === 0) {
      setChannelUpdateError("没有检测到变更字段，请修改至少一项配置后再保存。");
      return;
    }
    setChannelUpdateError(null);
    setUpdatingChannel(true);
    try {
      await onUpdateChannel(entry.primaryId, patch);
    } catch (err) {
      setChannelUpdateError(err instanceof Error ? err.message : "渠道配置更新失败");
    } finally {
      setUpdatingChannel(false);
    }
  };

  const handleApproveAssetsSubmit = async () => {
    if (!assetState?.decision) return;
    const chosen = assetState.decision.descriptor.selections
      .filter((sel) => selectedAssetKeys.has(selectionKeyString(sel.model_id, sel.variants)))
      .map((sel) => ({ model_id: sel.model_id, variants: sel.variants }));
    if (chosen.length === 0) return;
    setApprovingAssets(true);
    try {
      await onApproveInferenceAssets(entry.primaryId, chosen, assetState);
    } finally {
      setApprovingAssets(false);
    }
  };

  const trainerResourceEntries =
    entry.extensionPoint === "trainer" && entry.raw.resource
      ? Object.entries(entry.raw.resource).filter(([, val]) => val !== null && val !== undefined)
      : [];

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`${EXTENSION_POINT_LABELS[entry.extensionPoint]}详情 · ${entry.displayName}`}
      width={720}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {entry.extensionPoint === "notification_channel" && isActive && onOpenBindChannel && (
              <Button
                type="button"
                size="sm"
                variant="default"
                onClick={() => {
                  onClose();
                  onOpenBindChannel(entry.primaryId);
                }}
              >
                <Icon name="bell" size={12} />
                绑定本人接收账号
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canEnableInWeb && onEnableEntry && (
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={enabling}
                onClick={() => {
                  setEnabling(true);
                  void Promise.resolve(onEnableEntry(entry)).finally(() => setEnabling(false));
                }}
              >
                {enabling ? <Spinner className="size-3.5" /> : <Icon name="play" size={12} />}
                立即启用
              </Button>
            )}
            <Button type="button" variant="ghost" onClick={onClose}>
              关闭
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <PluginBrandMark category={entry.extensionPoint} iconSrc={entry.iconUrl} size="md" />
          <Badge variant={entry.sourceTier === "official" ? "accent" : "outline"}>
            {formatSourceTierBadgeLabel(entry.sourceTier)}
          </Badge>
          <Badge variant="default">{RUNTIME_KIND_LABELS[entry.runtimeKind]}</Badge>
          <Badge variant={statusMeta.variant} dot={statusMeta.dot}>
            {statusMeta.label}
          </Badge>
          <Badge variant="outline" className="tabular-nums">
            修订版本 r{entry.revision}
          </Badge>
          {entry.attentionBadge && (
            <Badge variant={entry.attentionBadge.variant}>{entry.attentionBadge.label}</Badge>
          )}
        </div>

        {canManageInstances && pendingSshStart && (
          <section
            aria-label="SSH 启动结果未决"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs"
          >
            <span>SSH 任务 {pendingSshStart.jobId.slice(0, 8)} 启动结果未决，请核对远程实例。</span>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={managingSsh}
                onClick={() => {
                  setManagingSsh(true);
                  void pendingSshStart.manage("recover").finally(() => setManagingSsh(false));
                }}
              >
                恢复并启用远程实例
              </Button>
              <Button
                type="button"
                size="xs"
                variant="danger"
                disabled={managingSsh}
                onClick={() => {
                  setManagingSsh(true);
                  void pendingSshStart.manage("uninstall").finally(() => setManagingSsh(false));
                }}
              >
                卸载远程实例
              </Button>
            </div>
          </section>
        )}

        {entry.description && (
          <p className="m-0 text-sm text-muted-foreground">{entry.description}</p>
        )}

        {entry.extensionPoint === "inference" && (
          <div className="border-t border-border pt-2">
            <InferenceReadinessChecklist
              readiness={entryReadiness}
              query={readinessQuery}
              inDialog
              onRefresh={() => {
                void readinessQuery.refetch();
              }}
              onApproveAssets={() => {
                document
                  .getElementById(`${idPrefix}-weights-section`)
                  ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
              }}
            />
          </div>
        )}

        {open &&
          canManageInstances &&
          entry.extensionPoint === "inference" &&
          !isRetired &&
          Boolean(entry.raw.registry_id?.trim()) && (
            <InstanceReturnPathDiagnosticsSection
              key={entry.raw.registry_id.trim()}
              registryId={entry.raw.registry_id.trim()}
            />
          )}

        {recovery && (
          <InferenceRecoverySection
            key={`${entry.uid}:${entry.revision}:${recovery.intentRevision}`}
            entry={entry}
            recovery={recovery}
            onViewContainerLogs={onViewContainerLogs}
            onRefreshInference={onRefreshInference}
          />
        )}

        <section className="flex flex-col gap-2.5 border-t border-border pt-4">
          <h3 className="m-0 text-sm font-semibold text-foreground">权威身份与契约摘要</h3>
          <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 max-sm:grid-cols-1">
            <DetailField
              label="插件标识"
              value={<span className="font-mono text-xs">{entry.pluginId}</span>}
            />
            <DetailField
              label="版本与线协议"
              value={
                <span className="font-mono text-xs">
                  v{entry.version} · {entry.protocolVersion}
                </span>
              }
            />
            <DetailField
              label="治理实例主键"
              value={
                <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                  <span className="break-all font-mono text-xs">{entry.primaryId}</span>
                  <CopyValueButton value={entry.primaryId} kind="id" label="复制实例主键" />
                </span>
              }
            />
            <DetailField label="发布方与许可" value={`${entry.publisher} · ${entry.license}`} />
            {entry.artifact && entry.extensionPoint !== "format_adapter" && (
              <div className="col-span-2 max-sm:col-span-1">
                <DetailField
                  label="不可变 OCI 制品摘要"
                  value={
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                      <span className="break-all font-mono text-xs">{entry.artifact}</span>
                      <CopyValueButton value={entry.artifact} kind="hash" label="复制制品摘要" />
                    </span>
                  }
                />
              </div>
            )}
            {entry.extensionPoint === "inference" &&
              entry.raw.installation.manifest.asset_manifest_sha256 && (
                <div className="col-span-2 max-sm:col-span-1">
                  <DetailField
                    label="资产清单 SHA-256（全文展示）"
                    value={
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                        <span className="break-all font-mono text-xs">
                          {entry.raw.installation.manifest.asset_manifest_sha256}
                        </span>
                        <CopyValueButton
                          value={entry.raw.installation.manifest.asset_manifest_sha256}
                          kind="hash"
                          label="复制资产清单哈希"
                        />
                      </span>
                    }
                  />
                </div>
              )}
          </dl>
        </section>

        {open && entry.extensionPoint === "inference" && (
          <InferenceUpdateSection
            installationId={entry.primaryId}
            readOnly={isRetired}
            autoScroll={focusUpdateSection}
            onSuperseded={followSuccessor}
            onWritableChange={setWritableInstallation}
            onRefresh={onRefreshInference}
            onStatusChanged={onUpdateStatusChanged}
            onOpenBuildImage={
              onOpenBuildImage
                ? (catalogId) => onOpenBuildImage(catalogId, entry.displayName)
                : undefined
            }
            isGpuInstance={
              Boolean(entry.raw.summary?.locally_arbitrated_gpu) ||
              entry.raw.installation.manifest.resource.device === "cuda"
            }
          />
        )}

        {entry.extensionPoint === "trainer" && (
          <>
            <section className="flex flex-col gap-2.5 border-t border-border pt-4">
              <h3 className="m-0 text-sm font-semibold text-foreground">
                训练框架、入口与资源配额
              </h3>
              <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 max-sm:grid-cols-1">
                <DetailField
                  label="框架标识"
                  value={<span className="font-mono text-xs">{entry.raw.framework_id}</span>}
                />
                <DetailField
                  label="支持任务与架构"
                  value={
                    <span className="text-xs tabular-nums">
                      {entry.raw.supported_tasks.length > 0
                        ? entry.raw.supported_tasks.join(" / ")
                        : "未声明"}{" "}
                      · {entry.raw.architectures_count} 种架构
                    </span>
                  }
                />
                <div className="col-span-2 max-sm:col-span-1">
                  <DetailField
                    label="隔离执行入口 (entrypoint)"
                    value={
                      <span className="break-all font-mono text-xs">
                        {entry.raw.entrypoint.join(" ")}
                      </span>
                    }
                  />
                </div>
                <div className="col-span-2 max-sm:col-span-1">
                  <DetailField
                    label="能力快照 SHA-256 (capabilities_digest)"
                    value={
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                        <span className="break-all font-mono text-xs">
                          {entry.raw.capabilities_digest}
                        </span>
                        <CopyValueButton
                          value={entry.raw.capabilities_digest}
                          kind="hash"
                          label="复制能力快照哈希"
                        />
                      </span>
                    }
                  />
                </div>
              </dl>
              {trainerResourceEntries.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {trainerResourceEntries.map(([key, val]) => (
                    <Badge key={key} variant="outline" className="tabular-nums">
                      <span className="font-mono">{key}</span>: {String(val)}
                    </Badge>
                  ))}
                </div>
              )}
              {entry.raw.execution_mode === "local_process" &&
                entry.raw.approved_artifact &&
                typeof entry.raw.approved_artifact === "object" &&
                (() => {
                  const approved = entry.raw.approved_artifact;
                  const nodeLabel =
                    typeof approved.resource_id === "string" && approved.resource_id
                      ? approved.resource_id
                      : typeof approved.node_id === "string" && approved.node_id
                        ? approved.node_id
                        : null;
                  const entrypointText = Array.isArray(approved.entrypoint)
                    ? approved.entrypoint.map(String).join(" ")
                    : typeof approved.entrypoint_file === "string"
                      ? approved.entrypoint_file
                      : null;
                  const packageDigest =
                    typeof approved.package_digest === "string" ? approved.package_digest : null;
                  return (
                    <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
                      <span className="text-xs font-medium text-foreground">
                        已核验本机包制品身份
                      </span>
                      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2 max-sm:grid-cols-1">
                        {nodeLabel && (
                          <DetailField
                            label="核验节点 / 训练槽"
                            value={<span className="break-all font-mono text-xs">{nodeLabel}</span>}
                          />
                        )}
                        {packageDigest && (
                          <DetailField
                            label="包摘要前缀 (package_digest)"
                            value={
                              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                                <span className="font-mono text-xs">
                                  {packageDigest.slice(0, 12)}…
                                </span>
                                <CopyValueButton
                                  value={packageDigest}
                                  kind="hash"
                                  label="复制完整包摘要"
                                />
                              </span>
                            }
                          />
                        )}
                        {entrypointText && (
                          <div className="col-span-2 max-sm:col-span-1">
                            <DetailField
                              label="已锁定入口"
                              value={
                                <span className="break-all font-mono text-xs">
                                  {entrypointText}
                                </span>
                              }
                            />
                          </div>
                        )}
                      </dl>
                    </div>
                  );
                })()}
            </section>

            <section className="flex flex-col gap-3 border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="m-0 text-sm font-semibold text-foreground">
                    训练器执行器自动核验门禁
                  </h3>
                  <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                    由在线训练执行器按 <span className="font-mono">yoao-trainer/v1</span>{" "}
                    标准协议自动运行 <span className="font-mono">describe</span>、
                    <span className="font-mono">validate-config</span>{" "}
                    与小型固定样本试训；试训产物禁止发布且不会启动正式训练。
                  </p>
                </div>
                <div className="flex items-center gap-1.5 text-xs">
                  <Badge variant="success">1. 制品已登记</Badge>
                  <Badge variant={hasVerifiedTrainerEvidence ? "success" : "warning"}>
                    2. 执行器试训核验
                  </Badge>
                  <Badge variant={entry.rawStatus === "enabled" ? "success" : "outline"}>
                    3. 生产启用
                  </Badge>
                </div>
              </div>

              {(entry.raw.qualification_report_sha256 ??
                trainerTrial?.qualification_report_sha256) && (
                <dl className="m-0 grid grid-cols-1 gap-2">
                  <DetailField
                    label="已核验执行器试训证据 SHA-256"
                    value={
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                        <span className="break-all font-mono text-xs">
                          {trainerTrial?.qualification_report_sha256 ??
                            entry.raw.qualification_report_sha256}
                        </span>
                        <CopyValueButton
                          value={
                            (trainerTrial?.qualification_report_sha256 ??
                              entry.raw.qualification_report_sha256) ||
                            ""
                          }
                          kind="hash"
                          label="复制试训证据哈希"
                        />
                      </span>
                    }
                  />
                </dl>
              )}

              {trainerTrial && (
                <div className="flex flex-col gap-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={
                          trainerTrial.status === "succeeded"
                            ? "success"
                            : trainerTrial.status === "failed"
                              ? "danger"
                              : trainerTrial.status === "cancelled"
                                ? "warning"
                                : "accent"
                        }
                        dot
                      >
                        {trainerTrial.status === "succeeded"
                          ? "试训核验已通过"
                          : trainerTrial.status === "failed"
                            ? "试训未通过"
                            : trainerTrial.status === "cancelled"
                              ? "试训已取消"
                              : `正在试训 (${trainerTrial.phase})`}
                      </Badge>
                      {trainerTrial.resource_id && (
                        <span className="font-mono text-muted-foreground">
                          {trainerTrial.resource_id}
                        </span>
                      )}
                    </div>
                    {(trainerTrial.status === "queued" || trainerTrial.status === "running") && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={cancellingTrial || trainerTrial.cancel_requested}
                        onClick={() => void handleCancelTrainerTrial()}
                      >
                        {trainerTrial.cancel_requested ? "正在取消…" : "取消试训"}
                      </Button>
                    )}
                  </div>
                  {trainerTrial.error_message && (
                    <p className="m-0 text-status-danger">{trainerTrial.error_message}</p>
                  )}
                </div>
              )}

              {!hasVerifiedTrainerEvidence &&
                !storedTrainerEvidence.verifying &&
                storedTrainerEvidence.issues.length > 0 && (
                  <p className="m-0 text-xs text-status-danger" role="alert">
                    当前试训证据未通过匹配核验，禁止直接启用：
                    {storedTrainerEvidence.issues.join(" ")}
                  </p>
                )}

              {qualifyError && <p className={FIELD_ERROR_CLASS}>{qualifyError}</p>}

              {!isRetired &&
                (!hasVerifiedTrainerEvidence ||
                  entry.rawStatus === "disabled" ||
                  trainerTrial?.status === "failed" ||
                  trainerTrial?.status === "cancelled") &&
                trainerTrial?.status !== "queued" &&
                trainerTrial?.status !== "running" && (
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      variant={
                        !hasVerifiedTrainerEvidence || trainerTrial?.status === "failed"
                          ? "primary"
                          : "default"
                      }
                      disabled={qualifying}
                      onClick={() => void handleStartTrainerTrial()}
                    >
                      {qualifying ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <Icon name="clipboardCheck" size={12} />
                      )}
                      {qualifying
                        ? "正在派发试训…"
                        : trainerTrial?.status === "failed" || trainerTrial?.status === "cancelled"
                          ? "原地重试试训"
                          : entry.raw.qualification_report_sha256
                            ? "重新发起试训核验"
                            : "发起执行器试训核验"}
                    </Button>
                  </div>
                )}
            </section>
          </>
        )}

        {open && entry.extensionPoint === "inference" && weightPlan && (
          <div id={`${idPrefix}-weights-section`}>
            <InferenceWeightsSection
              key={`${entry.primaryId}:${entry.revision}:${inferenceAssetSha}`}
              entry={entry}
              plan={weightPlan}
              canWrite={canWrite}
              onRefresh={onRefreshInference}
              onSuccess={() => void refetchReadiness()}
            />
          </div>
        )}

        {entry.extensionPoint === "inference" && !weightPlan && inferenceAssetSha && (
          <section
            id={`${idPrefix}-weights-section`}
            className="flex flex-col gap-2.5 border-t border-border pt-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="m-0 text-sm font-semibold text-foreground">容器权重资产清单审批</h3>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  勾选批准当前安装允许加载的模型权重组合；默认拒绝未显式批准的模型资产。
                </p>
              </div>
              {entry.assetApproved && (
                <Badge variant="success" dot>
                  资产清单已批准
                </Badge>
              )}
            </div>

            {loadingAssets ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                正在读取容器资产清单明细…
              </div>
            ) : assetLoadError ? (
              <p className="m-0 text-xs text-status-danger">{assetLoadError}</p>
            ) : !assetState?.decision ? (
              <p className="m-0 text-xs text-muted-foreground">
                当前安装尚未上报待审批的资产描述清单（请先在宿主机完成资产准备与启动上报）。
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="divide-y divide-border border-y border-border">
                  {assetState.decision.descriptor.selections.map((sel) => {
                    const key = selectionKeyString(sel.model_id, sel.variants);
                    const checked = selectedAssetKeys.has(key);
                    const totalBytes = sel.assets.reduce((acc, item) => acc + item.size_bytes, 0);
                    const variantLabel = Object.entries(sel.variants)
                      .map(([k, v]) => `${k}=${v}`)
                      .join(", ");
                    const cbId = `${idPrefix}-asset-${key}`;
                    return (
                      <label
                        key={key}
                        htmlFor={cbId}
                        className="flex cursor-pointer items-start justify-between gap-3 py-2 text-xs"
                      >
                        <div className="flex min-w-0 items-start gap-2">
                          <Checkbox
                            id={cbId}
                            checked={checked}
                            onCheckedChange={(next) => {
                              setSelectedAssetKeys((prev) => {
                                const copy = new Set(prev);
                                if (next === true) copy.add(key);
                                else copy.delete(key);
                                return copy;
                              });
                            }}
                            className="mt-0.5"
                          />
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <span className="font-mono font-medium text-foreground">
                              {sel.model_id}
                              {variantLabel ? ` (${variantLabel})` : ""}
                            </span>
                            <span className="text-muted-foreground tabular-nums">
                              {sel.asset_free
                                ? "无额外权重文件"
                                : `${sel.assets.length} 个权重文件 · 共 ${formatAssetBytes(totalBytes)}`}
                            </span>
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-xs tabular-nums text-muted-foreground">
                    已选 {selectedAssetKeys.size} /{" "}
                    {assetState.decision.descriptor.selections.length} 项模型组合
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={!canWrite || approvingAssets || selectedAssetKeys.size === 0}
                    onClick={() => void handleApproveAssetsSubmit()}
                  >
                    {approvingAssets && <Spinner className="size-3.5" />}
                    {entry.assetApproved
                      ? `更新资产审批 (r${entry.revision})`
                      : `批准已选资产清单 (r${entry.revision})`}
                  </Button>
                </div>
              </div>
            )}
          </section>
        )}

        {entry.extensionPoint === "format_adapter" &&
          (() => {
            const specDetails = extractFormatAdapterSpecDetails(entry.raw);
            const isBuiltin = entry.runtimeKind === "builtin";
            const executionTierLabel =
              entry.raw.source_tier === "official" ? "官方受限子进程" : "第三方隔离执行";
            return (
              <section className="flex flex-col gap-2.5 border-t border-border pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="m-0 text-sm font-semibold text-foreground">
                    {isBuiltin
                      ? "进程内内置格式能力与选项 Schema"
                      : "stdio 协议运行时与动态导入导出选项"}
                  </h3>
                </div>
                {!isBuiltin && (
                  <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 max-sm:grid-cols-1">
                    <DetailField label="执行隔离层级" value={executionTierLabel} />
                    <DetailField
                      label="线协议版本"
                      value={
                        <span className="font-mono text-xs">{entry.raw.protocol_version}</span>
                      }
                    />
                    <DetailField
                      label="执行入口 (entrypoint)"
                      value={
                        <span className="break-all font-mono text-xs">
                          {entry.raw.entrypoint?.length ? entry.raw.entrypoint.join(" ") : "—"}
                        </span>
                      }
                    />
                    <DetailField
                      label="安装身份 (installation_id)"
                      value={
                        <span className="break-all font-mono text-xs">
                          {entry.raw.installation_id ?? "—"}
                        </span>
                      }
                    />
                    {entry.raw.artifact_sha256 && (
                      <div className="col-span-2 max-sm:col-span-1">
                        <DetailField
                          label="制品 SHA-256 (artifact_sha256)"
                          value={
                            <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                              <span className="break-all font-mono text-xs">
                                {entry.raw.artifact_sha256}
                              </span>
                              <CopyValueButton
                                value={entry.raw.artifact_sha256}
                                kind="hash"
                                label="复制制品 SHA-256"
                              />
                            </span>
                          }
                        />
                      </div>
                    )}
                  </dl>
                )}
                <p className="m-0 text-xs text-muted-foreground">
                  {isBuiltin
                    ? "随平台进程内加载，无需外部容器部署或共享凭据。启用后自动出现在对应项目模态的导入、预测与导出列表中；停用后隐藏，已落库历史标注保持完整可读。"
                    : "通过 yoao-format-adapter/stdio-v1 断网受限子进程或沙箱按需执行，无需 Docker 容器或独立 HTTP 端口；启用后自动注入项目导入向导与导出弹窗。"}
                </p>
                {entry.requiredBy.length > 0 && (
                  <div
                    role="status"
                    className="flex flex-col gap-1 border-l-2 border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
                  >
                    <span className="font-medium">
                      {entry.disableBlockerReason ?? "平台能力依赖此格式，不可停用"}
                    </span>
                    <span className="text-muted-foreground">
                      声明依赖方：
                      <span className="font-mono text-foreground">
                        {entry.requiredBy.join(", ")}
                      </span>
                    </span>
                  </div>
                )}
                {isBuiltin && <BuiltinFormatVariants variants={entry.raw.variants} />}
                <div className="flex flex-wrap gap-1.5">
                  {isBuiltin ? (
                    <FormatMediaBadges mediaTypes={entry.raw.media_types} />
                  ) : (
                    entry.raw.media_types.map((media) => (
                      <Badge key={media} variant="default">
                        <span className="font-mono">{media}</span>
                      </Badge>
                    ))
                  )}
                  {entry.raw.group && (
                    <Badge variant="default">
                      分组: {entry.raw.group_label ?? entry.raw.group}
                    </Badge>
                  )}
                  {entry.raw.import_spec != null || entry.raw.export_spec != null ? (
                    <>
                      {specDetails.importAccept.length > 0 && (
                        <Badge variant="outline">
                          导入文件:{" "}
                          <span className="font-mono">{specDetails.importAccept.join(", ")}</span>
                        </Badge>
                      )}
                      {Object.entries(specDetails.importOptions).map(([propKey, spec]) => (
                        <Badge key={`import:${propKey}`} variant="outline">
                          导入: <span className="font-mono">{propKey}</span> ·{" "}
                          {spec.title ?? spec.type}
                        </Badge>
                      ))}
                      {Object.entries(specDetails.exportOptions).map(([propKey, spec]) => (
                        <Badge key={`export:${propKey}`} variant="outline">
                          导出: <span className="font-mono">{propKey}</span> ·{" "}
                          {spec.title ?? spec.type}
                        </Badge>
                      ))}
                    </>
                  ) : (
                    Object.entries(specDetails.fallbackOptions).map(([propKey, spec]) => (
                      <Badge key={propKey} variant="outline">
                        <span className="font-mono">{propKey}</span> · {spec.title ?? spec.type}
                      </Badge>
                    ))
                  )}
                </div>
              </section>
            );
          })()}

        {entry.extensionPoint === "notification_channel" &&
          !isRetired &&
          isBuiltinOrgChannel &&
          canManageInstances && (
            <div className="border-t border-border pt-4">
              <NotificationChannelOrgConfigPanel
                channel={entry.raw}
                probing={probing}
                probeFeedback={
                  probeFeedback ??
                  (probeMessage
                    ? {
                        ok:
                          !probeMessage.startsWith("探活失败") &&
                          !probeMessage.startsWith("探活异常"),
                        message: probeMessage,
                      }
                    : null)
                }
                showEnableToggle={Boolean(onToggleEntry)}
                onToggleEnabled={
                  onToggleEntry ? (_ch, next) => onToggleEntry(entry, next) : undefined
                }
                onSaveConfig={async (channelId, config) => {
                  await onUpdateChannel(channelId, { config });
                }}
                onProbe={() => onProbe(entry.uid)}
              />
            </div>
          )}

        {entry.extensionPoint === "notification_channel" && !isRetired && (
          <section className="flex flex-col gap-3 border-t border-border pt-4">
            <h3 className="m-0 text-sm font-semibold text-foreground">渠道速率限制与展示信息</h3>

            <form
              noValidate
              onSubmit={(e) => void handleChannelUpdateSubmit(e)}
              className="flex flex-col gap-3"
            >
              <div className="flex flex-wrap items-end gap-2.5">
                <div className="min-w-[180px] flex-1">
                  <label htmlFor={`${idPrefix}-ch-rate`} className={LABEL_CLASS}>
                    每分钟最大投递数 (1–600)
                  </label>
                  <Input
                    id={`${idPrefix}-ch-rate`}
                    type="number"
                    min={1}
                    max={600}
                    value={channelRate}
                    onChange={(e) => setChannelRate(e.target.value)}
                    className="tabular-nums"
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-expanded={channelAdvancedOpen}
                  onClick={() => setChannelAdvancedOpen((prev) => !prev)}
                >
                  <Icon name={channelAdvancedOpen ? "chevDown" : "chevRight"} size={12} />
                  编辑名称与说明
                </Button>
                <Button type="submit" size="sm" variant="default" disabled={updatingChannel}>
                  {updatingChannel && <Spinner className="size-3.5" />}
                  保存渠道配置
                </Button>
              </div>

              {channelAdvancedOpen && (
                <div className="flex flex-col gap-3 border-t border-border pt-3">
                  <div>
                    <label htmlFor={`${idPrefix}-ch-name`} className={LABEL_CLASS}>
                      显示名称
                    </label>
                    <Input
                      id={`${idPrefix}-ch-name`}
                      maxLength={64}
                      value={channelDisplayName}
                      onChange={(e) => setChannelDisplayName(e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor={`${idPrefix}-ch-hp`} className={LABEL_CLASS}>
                      主页地址（可选）
                    </label>
                    <Input
                      id={`${idPrefix}-ch-hp`}
                      maxLength={255}
                      value={channelHomepage}
                      placeholder="https://example.com/docs"
                      onChange={(e) => setChannelHomepage(e.target.value)}
                      className="font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor={`${idPrefix}-ch-desc`} className={LABEL_CLASS}>
                      简介（可选）
                    </label>
                    <textarea
                      id={`${idPrefix}-ch-desc`}
                      rows={2}
                      maxLength={280}
                      value={channelDescription}
                      onChange={(e) => setChannelDescription(e.target.value)}
                      className={TEXTAREA_CLASS}
                    />
                  </div>
                </div>
              )}

              {channelUpdateError && <p className={FIELD_ERROR_CLASS}>{channelUpdateError}</p>}
            </form>
          </section>
        )}

        {supportsProbe && (
          <section className="flex flex-col gap-2.5 border-t border-border pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="m-0 text-sm font-semibold text-foreground">
                  {entry.extensionPoint === "notification_channel"
                    ? "通道就绪状态检测"
                    : "只读实时探活"}
                </h3>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  {entry.extensionPoint === "notification_channel" ? (
                    "检测平台凭据加密密钥与内置个人通道驱动是否就绪，不发送测试消息。"
                  ) : (
                    <>
                      只读请求端点 <span className="font-mono">/health</span> 与{" "}
                      <span className="font-mono">/setup</span>
                      ，不改写任何已冻结清单或审批记录。
                    </>
                  )}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={probing}
                onClick={() => onProbe(entry.uid)}
              >
                {probing ? <Spinner className="size-3.5" /> : <Icon name="activity" size={12} />}
                {probing ? "正在探活…" : "只读探活"}
              </Button>
            </div>
            {probeMessage && (
              <div className="flex items-start gap-2 rounded-md border border-status-positive bg-status-positive-soft px-3 py-2 text-xs text-status-positive">
                <Icon name="checkCircle" size={14} className="mt-0.5 shrink-0" />
                <span>{probeMessage}</span>
              </div>
            )}
          </section>
        )}
      </div>
    </Modal>
  );
}
