import { ArrowUpCircle, RefreshCw } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  type PluginInstallationUpdateStatusOut,
  type PluginUpdateApplyIn,
  type PluginUpdateLastResultOut,
  type PluginUpdatePolicy,
  type PluginUpdateSshReauthIn,
} from "@/api/adminPluginDeployments";
import { ApiError } from "@/api/client";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";

const POLICY_OPTIONS: Array<{ value: PluginUpdatePolicy; label: string }> = [
  { value: "notify_only", label: "仅通知" },
  { value: "auto_compatible_idle", label: "空闲兼容时自动" },
  { value: "follow_dev", label: "跟随开发版" },
  { value: "pinned", label: "固定版本" },
  { value: "external_manual", label: "外部手动" },
];

const POLICY_HINTS: Record<PluginUpdatePolicy, string> = {
  notify_only: "默认仅检查并提示上游新版本，不自动执行更新。",
  auto_compatible_idle: "满足兼容性与门禁要求时，在实例空闲窗口自动执行受控更新。",
  follow_dev: "跟踪开发版分支或标签摘要变化，仅提醒而不自动执行升级。",
  pinned: "锁定当前已安装版本，不自动执行任何版本升级。",
  external_manual: "由外部主机自行维护升级，平台仅检查并通知版本变化。",
};

const SSH_AUTH_OPTIONS: Array<{ value: "password" | "private_key"; label: string }> = [
  { value: "password", label: "密码认证" },
  { value: "private_key", label: "私钥认证" },
];

const CLASSIFICATION_LABEL: Record<
  PluginInstallationUpdateStatusOut["change_classification"],
  string
> = {
  none: "已是最新",
  metadata_only: "仅元数据变化",
  new_version: "发现新版本",
  tag_digest_drift: "同名标签摘要已变化",
  incompatible: "发现不兼容主版本更新",
};

const ACTIVE_JOB_STATUS_LABEL: Record<
  NonNullable<PluginInstallationUpdateStatusOut["active_job"]>["status"],
  string
> = {
  queued: "排队中",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  interrupted: "已中断",
};

const LAST_RESULT_TITLE: Record<PluginUpdateLastResultOut["status"], string> = {
  succeeded: "上次更新已完成",
  no_change: "上次检查无实际制品变更",
  deferred_busy: "实例繁忙，自动更新已延后",
  rolled_back: "候选版本未通过验证，已自动回滚",
  rollback_failed_halted: "回滚失败，实例流量已熔断暂停",
  failed: "上次更新执行失败",
};

const APPLY_ERROR_CODE_MESSAGES: Record<string, string> = {
  plugin_update_external_manual_only: "外部手动维护的实例不支持由平台直接执行升级。",
  plugin_update_ssh_reauth_required: "远端 SSH 托管实例需要提供一次性 SSH 认证凭据。",
  plugin_update_incompatible: "存在不兼容变更，请先勾选允许不兼容升级确认项。",
  plugin_update_permission_reconfirm_required: "权限或来源范围发生变化，请先勾选重确认项。",
  plugin_update_strict_approval_required: "当前安全档要求先勾选人工审批确认项。",
  plugin_update_interruption_unconfirmed: "当前切流策略会产生短暂中断，请先勾选中断确认项。",
  plugin_update_no_candidate: "未找到可用的候选升级制品，请先检查上游更新。",
  plugin_deploy_conflict: "当前节点或实例已有部署任务正在运行，请稍后重试。",
};

const POLL_INTERVAL_MS = 2000;

function shortDigest(digest?: string | null): string | null {
  if (!digest) return null;
  return digest.length > 19 ? digest.slice(0, 19) : digest;
}

function formatApplyError(err: unknown): string {
  if (err instanceof ApiError && err.code && APPLY_ERROR_CODE_MESSAGES[err.code]) {
    return APPLY_ERROR_CODE_MESSAGES[err.code];
  }
  return err instanceof Error ? err.message : "提交更新任务失败。";
}

function renderVersionWithDigest(version?: string | null, digest?: string | null): ReactNode {
  const short = shortDigest(digest);
  return (
    <>
      <span className="font-mono">{version || "-"}</span>
      {short ? (
        <>
          {" · "}
          <span className="font-mono">{short}</span>
        </>
      ) : null}
    </>
  );
}

export interface InferenceUpdateSectionProps {
  installationId: string;
  isGpuInstance: boolean;
  onSuperseded?: (newInstallationId: string) => void;
}

export function InferenceUpdateSection({
  installationId,
  isGpuInstance,
  onSuperseded,
}: InferenceUpdateSectionProps): ReactNode {
  const idPrefix = useId();
  const [status, setStatus] = useState<PluginInstallationUpdateStatusOut | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [applying, setApplying] = useState(false);

  const [confirmInterruption, setConfirmInterruption] = useState(false);
  const [confirmReconfirm, setConfirmReconfirm] = useState(false);
  const [allowIncompatible, setAllowIncompatible] = useState(false);
  const [confirmStrictApproval, setConfirmStrictApproval] = useState(false);

  const [sshAuthMethod, setSshAuthMethod] = useState<"password" | "private_key">("password");
  const [sshPassword, setSshPassword] = useState("");
  const [sshPrivateKey, setSshPrivateKey] = useState("");
  const [sshPassphrase, setSshPassphrase] = useState("");

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    setNotice(null);
    setConfirmInterruption(false);
    setConfirmReconfirm(false);
    setAllowIncompatible(false);
    setConfirmStrictApproval(false);
    setSshAuthMethod("password");
    setSshPassword("");
    setSshPrivateKey("");
    setSshPassphrase("");

    void adminPluginDeploymentsApi
      .getUpdateStatuses()
      .then((res) => {
        if (!active) return;
        const found =
          res.items.find((item) => item.installation_id === installationId) ??
          res.items.find((item) => item.supersedes_installation_id === installationId) ??
          null;
        if (found && found.installation_id !== installationId) {
          setNotice("旧实例已完成切流并退役，已自动定位至新版本实例。");
          onSuperseded?.(found.installation_id);
        }
        setStatus(found);
      })
      .catch(() => {
        if (!active) return;
        setStatus(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [installationId, onSuperseded]);

  const isJobActive =
    status?.active_job?.status === "queued" || status?.active_job?.status === "running";
  const isJobPendingInspection = status?.active_job?.phase === "requires_inspection";
  const hasBlockingActiveJob = isJobActive || isJobPendingInspection;
  const activeJobId = status?.active_job?.id ?? null;

  useEffect(() => {
    if (!isJobActive) return;
    let active = true;
    const timer = window.setInterval(() => {
      void adminPluginDeploymentsApi
        .getUpdateStatuses()
        .then(async (res) => {
          if (!active) return;
          const found = res.items.find((item) => item.installation_id === installationId) ?? null;
          if (found) {
            setStatus(found);
            return;
          }
          const successor =
            res.items.find((item) => item.supersedes_installation_id === installationId) ?? null;
          if (successor) {
            setStatus(successor);
            setNotice("旧实例已完成切流并退役，已自动定位至新版本实例。");
            onSuperseded?.(successor.installation_id);
            return;
          }
          if (activeJobId) {
            try {
              const jobDetail = await adminPluginDeploymentsApi.readJob(activeJobId);
              if (!active) return;
              if (
                jobDetail.status === "succeeded" ||
                jobDetail.status === "failed" ||
                jobDetail.status === "interrupted"
              ) {
                const jobRes = (jobDetail.result ?? {}) as Record<string, unknown>;
                const nextInstId =
                  (typeof jobRes.active_installation_id === "string" &&
                    jobRes.active_installation_id) ||
                  (typeof jobRes.candidate_installation_id === "string" &&
                    jobRes.candidate_installation_id) ||
                  null;
                const matchedNext = nextInstId
                  ? (res.items.find((item) => item.installation_id === nextInstId) ?? null)
                  : null;
                if (matchedNext) {
                  setStatus(matchedNext);
                  setNotice("旧实例已完成切流并退役，已自动定位至新版本实例。");
                  onSuperseded?.(matchedNext.installation_id);
                } else {
                  setStatus((prev) =>
                    prev
                      ? {
                          ...prev,
                          active_job: null,
                          last_result: {
                            job_id: jobDetail.id,
                            status: jobDetail.status === "succeeded" ? "succeeded" : "failed",
                            message:
                              (typeof jobRes.message === "string" && jobRes.message) ||
                              jobDetail.error ||
                              "更新任务已结束。",
                            trigger: prev.active_job?.trigger ?? "manual",
                            at: jobDetail.updated_at || new Date().toISOString(),
                            previous_installation_id:
                              (typeof jobRes.previous_installation_id === "string" &&
                                jobRes.previous_installation_id) ||
                              prev.installation_id,
                            candidate_installation_id:
                              (typeof jobRes.candidate_installation_id === "string" &&
                                jobRes.candidate_installation_id) ||
                              null,
                          },
                        }
                      : prev,
                  );
                }
              }
            } catch {
              void 0;
            }
          }
        })
        .catch(() => undefined);
    }, POLL_INTERVAL_MS);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [installationId, isJobActive, activeJobId, onSuperseded]);

  const handleCheck = async () => {
    setChecking(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await adminPluginDeploymentsApi.checkUpstreamUpdates({
        installation_id: installationId,
        sync_catalog: true,
      });
      const found = res.items.find((item) => item.installation_id === installationId) ?? null;
      setStatus(found);
      if (found?.offline) {
        setNotice("上游仓库当前不可达，已保留上次成功检查结果。");
      } else {
        setNotice("已完成上游版本与制品摘要检查。");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "检查上游更新失败。");
    } finally {
      setChecking(false);
    }
  };

  const handlePolicyChange = async (next: string) => {
    const policy = next as PluginUpdatePolicy;
    setSavingPolicy(true);
    setErrorMsg(null);
    try {
      const updated = await adminPluginDeploymentsApi.setUpdatePolicy(installationId, { policy });
      setStatus(updated);
      setNotice("更新策略已保存。");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存更新策略失败。");
    } finally {
      setSavingPolicy(false);
    }
  };

  const effectiveStrategy =
    status?.recommended_strategy ?? (isGpuInstance ? "drain_and_replace" : "blue_green");
  const needsInterruptionConfirm =
    Boolean(status?.interruption_expected) || effectiveStrategy === "drain_and_replace";
  const needsSshReauth = Boolean(status?.is_ssh_managed || status?.requires_reauth);
  const hasValidSshReauth =
    sshAuthMethod === "password" ? sshPassword.length > 0 : sshPrivateKey.trim().length > 0;

  const handleApplyUpdate = async () => {
    if (!status) return;
    setApplying(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      let sshReauth: PluginUpdateSshReauthIn | undefined;
      if (needsSshReauth) {
        sshReauth =
          sshAuthMethod === "password"
            ? {
                auth_method: "password",
                ssh_password: sshPassword,
              }
            : {
                auth_method: "private_key",
                ssh_private_key: sshPrivateKey,
                ...(sshPassphrase ? { ssh_passphrase: sshPassphrase } : {}),
              };
      }

      const payload: PluginUpdateApplyIn = {
        cutover_strategy: effectiveStrategy,
        confirm_interruption: needsInterruptionConfirm ? confirmInterruption : false,
        confirm_permission_expansion: status.requires_reconfirmation ? confirmReconfirm : false,
        allow_incompatible: !status.compatible ? allowIncompatible : false,
        confirm_strict_approval: status.requires_approval ? confirmStrictApproval : false,
        defer_when_busy: true,
        ...(sshReauth ? { ssh_reauth: sshReauth } : {}),
      };

      const job = await adminPluginDeploymentsApi.applyUpdate(installationId, payload);
      setSshPassword("");
      setSshPrivateKey("");
      setSshPassphrase("");
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              active_job: {
                id: job.id,
                status: job.status,
                phase: job.phase,
                trigger: prev.active_job?.id === job.id ? prev.active_job.trigger : "manual",
                created_at: job.created_at,
              },
            }
          : prev,
      );
      setNotice(`已提交受控更新任务（${job.id}），候选版本通过探活与试跑后切流，失败将自动回滚。`);
    } catch (err) {
      setErrorMsg(formatApplyError(err));
    } finally {
      setApplying(false);
    }
  };

  const policySelectId = `${idPrefix}-policy-select`;
  const policyHintId = `${idPrefix}-policy-hint`;
  const sshAuthSelectId = `${idPrefix}-ssh-auth-select`;
  const sshAuthHintId = `${idPrefix}-ssh-auth-hint`;
  const sshPasswordId = `${idPrefix}-ssh-password`;
  const sshPrivateKeyId = `${idPrefix}-ssh-private-key`;
  const sshPassphraseId = `${idPrefix}-ssh-passphrase`;

  const renderLastResult = (result: PluginUpdateLastResultOut, trafficHalted: boolean) => {
    const triggerLabel = result.trigger === "scheduled" ? "定时自动触发" : "手动触发";
    if (result.status === "rollback_failed_halted") {
      return (
        <div
          role="alert"
          className="flex flex-col gap-1 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          <span className="font-medium">{LAST_RESULT_TITLE[result.status]}</span>
          <span>{result.message}</span>
          <span>
            {triggerLabel} · 任务 <span className="font-mono">{result.job_id}</span> ·{" "}
            <span className="font-mono">{result.at}</span>
            {trafficHalted ? " · 推理流量已阻断，请人工排查恢复" : ""}
          </span>
        </div>
      );
    }

    if (result.status === "failed") {
      return (
        <div
          role="alert"
          className="flex flex-col gap-1 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          <span className="font-medium">{LAST_RESULT_TITLE[result.status]}</span>
          <span>{result.message}</span>
          <span>
            {triggerLabel} · 任务 <span className="font-mono">{result.job_id}</span> ·{" "}
            <span className="font-mono">{result.at}</span>
          </span>
        </div>
      );
    }

    if (result.status === "rolled_back") {
      return (
        <div
          role="status"
          className="flex flex-col gap-1 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
        >
          <span className="font-medium">{LAST_RESULT_TITLE[result.status]}</span>
          <span>{result.message}</span>
          <span>
            {triggerLabel} · 任务 <span className="font-mono">{result.job_id}</span> ·{" "}
            <span className="font-mono">{result.at}</span>
          </span>
        </div>
      );
    }

    if (result.status === "deferred_busy" || result.status === "no_change") {
      return (
        <div
          role="status"
          className="flex flex-col gap-1 rounded-lg bg-status-info-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-info"
        >
          <span className="font-medium">{LAST_RESULT_TITLE[result.status]}</span>
          <span>{result.message}</span>
          <span>
            {triggerLabel} · 任务 <span className="font-mono">{result.job_id}</span> ·{" "}
            <span className="font-mono">{result.at}</span>
          </span>
        </div>
      );
    }

    return (
      <div
        role="status"
        className="flex flex-col gap-1 rounded-lg bg-status-positive-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-positive"
      >
        <span className="font-medium">{LAST_RESULT_TITLE[result.status]}</span>
        <span>{result.message}</span>
        <span>
          {triggerLabel} · 任务 <span className="font-mono">{result.job_id}</span> ·{" "}
          <span className="font-mono">{result.at}</span>
        </span>
      </div>
    );
  };

  return (
    <section className="flex flex-col gap-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="m-0 text-sm font-semibold text-foreground">版本与上游更新</h3>
          {status && (
            <Badge
              variant={
                status.offline || status.last_check_error || !status.target_supported
                  ? "warning"
                  : status.update_available
                    ? status.compatible
                      ? "accent"
                      : "warning"
                    : "default"
              }
            >
              {status.offline
                ? "上游离线（缓存态）"
                : !status.target_supported
                  ? "当前机器不支持"
                  : status.last_check_error
                    ? "检查失败"
                    : !status.last_successful_check_at && status.change_classification === "none"
                      ? "尚未检查"
                      : CLASSIFICATION_LABEL[status.change_classification]}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          size="xs"
          variant="default"
          disabled={checking || loading}
          onClick={() => void handleCheck()}
        >
          {checking ? <Spinner className="size-3.5" /> : <RefreshCw size={12} />}
          {checking ? "检查中…" : "检查上游更新"}
        </Button>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>正在加载上游版本状态…</span>
        </div>
      ) : status ? (
        <>
          <dl className="m-0 grid grid-cols-2 gap-3 sm:grid-cols-4 max-sm:grid-cols-1">
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">上游可用版本</dt>
              <dd className="m-0 text-xs text-foreground">
                {status.upstream_available_version ? (
                  renderVersionWithDigest(status.upstream_available_version, status.upstream_digest)
                ) : (
                  <span className="text-muted-foreground">未检测到</span>
                )}
              </dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">已安装版本</dt>
              <dd className="m-0 text-xs text-foreground">
                {renderVersionWithDigest(status.installed_version, status.installed_digest)}
              </dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">实际运行版本</dt>
              <dd className="m-0 text-xs text-foreground">
                {renderVersionWithDigest(status.running_version, status.running_digest)}
              </dd>
            </div>
            <div className="flex flex-col gap-0.5">
              <dt className="text-xs text-muted-foreground">上次成功检查</dt>
              <dd className="m-0 text-xs text-foreground">
                {status.last_successful_check_at ? (
                  <span className="font-mono">{status.last_successful_check_at}</span>
                ) : (
                  <span className="text-muted-foreground">尚未检查</span>
                )}
              </dd>
            </div>
          </dl>

          {(status.offline || status.last_check_error || status.candidate_artifact) && (
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              {status.offline && (
                <span className="text-status-caution">
                  当前处于离线或上游不可达状态
                  {status.last_check_error ? `（${status.last_check_error}）` : ""}
                </span>
              )}
              {!status.offline && status.last_check_error && (
                <span className="text-status-caution">上次检查异常：{status.last_check_error}</span>
              )}
              {status.candidate_artifact && (
                <span>
                  候选制品：
                  <span className="font-mono text-foreground">{status.candidate_artifact}</span>
                </span>
              )}
            </div>
          )}

          {status.traffic_halted && status.last_result?.status !== "rollback_failed_halted" && (
            <div
              role="alert"
              className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
            >
              实例流量已熔断暂停，自动与新请求路由已阻断，请人工排查恢复。
            </div>
          )}

          {status.last_result && renderLastResult(status.last_result, status.traffic_halted)}

          {status.active_job && (
            <div
              role={isJobPendingInspection ? "alert" : "status"}
              className={
                isJobPendingInspection
                  ? "flex flex-wrap items-center gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
                  : "flex flex-wrap items-center gap-2 rounded-lg bg-status-info-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-info"
              }
            >
              {isJobActive && <Spinner className="size-3.5 shrink-0" />}
              <span className="font-medium">
                {isJobPendingInspection
                  ? "更新任务中断待核查（请先核查原任务状态后再执行升级）"
                  : `更新任务${ACTIVE_JOB_STATUS_LABEL[status.active_job.status]}`}
              </span>
              <span>
                阶段 <span className="font-mono">{status.active_job.phase}</span>
              </span>
              <span>{status.active_job.trigger === "scheduled" ? "定时自动触发" : "手动触发"}</span>
              <span className="font-mono">{status.active_job.id}</span>
            </div>
          )}

          <div className="flex flex-col gap-1">
            <label htmlFor={policySelectId} className="text-xs font-medium text-foreground">
              更新策略
            </label>
            <Select
              id={policySelectId}
              label="更新策略"
              aria-describedby={policyHintId}
              className="w-full"
              value={status.policy}
              disabled={savingPolicy || status.execution_mode === "direct"}
              onValueChange={(next) => void handlePolicyChange(next)}
              items={POLICY_OPTIONS}
            />
            <span id={policyHintId} className="text-xs text-muted-foreground">
              {POLICY_HINTS[status.policy]}
            </span>
            {status.blocked_reasons.length > 0 && (
              <ul className="m-0 list-disc pl-4 text-xs text-status-caution">
                {status.blocked_reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            )}
          </div>

          {status.can_platform_update && needsInterruptionConfirm && (
            <div className="flex flex-col gap-1.5 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution">
              <span>
                当前推荐切流策略为排空并替换（<span className="font-mono">drain_and_replace</span>
                ），单卡显存或端口资源无法并行双实例时将先排空在途请求再停止旧实例，期间存在短暂推理中断。
              </span>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={confirmInterruption}
                  onCheckedChange={(v) => setConfirmInterruption(Boolean(v))}
                />
                <span>确认已知悉切流期间存在短暂推理中断</span>
              </label>
            </div>
          )}

          {status.can_platform_update && status.requires_reconfirmation && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={confirmReconfirm}
                onCheckedChange={(v) => setConfirmReconfirm(Boolean(v))}
              />
              <span>确认权限或来源范围变更（{status.reconfirmation_reasons.join("；")}）</span>
            </label>
          )}

          {status.can_platform_update && !status.compatible && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={allowIncompatible}
                onCheckedChange={(v) => setAllowIncompatible(Boolean(v))}
              />
              <span>{status.incompatibility_reason || "已知悉存在不兼容变更，仍允许继续升级"}</span>
            </label>
          )}

          {status.can_platform_update && status.requires_approval && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={confirmStrictApproval}
                onCheckedChange={(v) => setConfirmStrictApproval(Boolean(v))}
              />
              <span>确认通过严格安全档人工审批并执行本次更新</span>
            </label>
          )}

          {status.can_platform_update && needsSshReauth && (
            <div className="flex flex-col gap-2 border-t border-border pt-3">
              <div className="flex flex-col gap-1">
                <label htmlFor={sshAuthSelectId} className="text-xs font-medium text-foreground">
                  SSH 认证方式
                </label>
                <Select
                  id={sshAuthSelectId}
                  label="SSH 认证方式"
                  aria-describedby={sshAuthHintId}
                  className="w-full"
                  value={sshAuthMethod}
                  onValueChange={(next) => {
                    setSshAuthMethod(next === "private_key" ? "private_key" : "password");
                    setSshPassword("");
                    setSshPrivateKey("");
                    setSshPassphrase("");
                  }}
                  items={SSH_AUTH_OPTIONS}
                />
                <span id={sshAuthHintId} className="text-xs text-muted-foreground">
                  远端 SSH 托管实例不持久化凭据，仅在本次更新内存中单次使用。
                </span>
              </div>

              {sshAuthMethod === "password" ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor={sshPasswordId} className="text-xs font-medium text-foreground">
                    SSH 密码
                  </label>
                  <Input
                    id={sshPasswordId}
                    type="password"
                    autoComplete="off"
                    value={sshPassword}
                    onChange={(e) => setSshPassword(e.target.value)}
                  />
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={sshPrivateKeyId}
                      className="text-xs font-medium text-foreground"
                    >
                      SSH 私钥
                    </label>
                    <Textarea
                      id={sshPrivateKeyId}
                      rows={3}
                      value={sshPrivateKey}
                      onChange={(e) => setSshPrivateKey(e.target.value)}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={sshPassphraseId}
                      className="text-xs font-medium text-foreground"
                    >
                      私钥口令（可选）
                    </label>
                    <Input
                      id={sshPassphraseId}
                      type="password"
                      autoComplete="off"
                      value={sshPassphrase}
                      onChange={(e) => setSshPassphrase(e.target.value)}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={
                applying ||
                hasBlockingActiveJob ||
                !status.update_available ||
                !status.can_platform_update ||
                (needsInterruptionConfirm && !confirmInterruption) ||
                (status.requires_reconfirmation && !confirmReconfirm) ||
                (!status.compatible && !allowIncompatible) ||
                (status.requires_approval && !confirmStrictApproval) ||
                (needsSshReauth && !hasValidSshReauth)
              }
              onClick={() => void handleApplyUpdate()}
            >
              {applying ? <Spinner className="size-3.5" /> : <ArrowUpCircle size={14} />}
              {applying
                ? "提交更新中…"
                : isJobPendingInspection
                  ? "原更新任务待核查…"
                  : isJobActive
                    ? "受控更新执行中…"
                    : "一键更新（试跑后切流，失败自动回滚）"}
            </Button>
            {!status.can_platform_update && (
              <span className="text-xs text-muted-foreground">
                外部自行维护的服务请前往目标主机手动升级后刷新探活。
              </span>
            )}
          </div>
        </>
      ) : (
        <span className="text-xs text-muted-foreground">
          点击「检查上游更新」对比上游版本与当前运行制品。
        </span>
      )}

      {notice && <div className="text-xs text-status-positive">{notice}</div>}
      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          {errorMsg}
        </div>
      )}
    </section>
  );
}
