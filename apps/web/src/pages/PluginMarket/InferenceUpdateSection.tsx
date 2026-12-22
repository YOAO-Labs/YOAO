import { ArrowUpCircle, RefreshCw } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useState, type ReactNode } from "react";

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

function formatApplyError(err: unknown): string {
  if (err instanceof ApiError && err.code && APPLY_ERROR_CODE_MESSAGES[err.code]) {
    return APPLY_ERROR_CODE_MESSAGES[err.code];
  }
  return err instanceof Error ? err.message : "提交更新任务失败。";
}

function renderVersionWithDigest(version?: string | null, digest?: string | null): ReactNode {
  return (
    <>
      <span className="font-mono">{version || "-"}</span>
      {digest && <span className="block break-all font-mono text-muted-foreground">{digest}</span>}
    </>
  );
}

type UpdateView =
  | { kind: "loading" }
  | { kind: "current"; status: PluginInstallationUpdateStatusOut }
  | { kind: "superseded"; successor: string }
  | { kind: "unavailable" };

function resolveUpdateView(
  installationId: string,
  items: PluginInstallationUpdateStatusOut[],
): UpdateView {
  let id = installationId;
  const visited = new Set<string>();
  while (!visited.has(id)) {
    const status = items.find((item) => item.installation_id === id);
    const next =
      status?.superseded_by_installation_id ??
      items.find((item) => item.supersedes_installation_id === id)?.installation_id;
    if (!next) {
      if (id !== installationId) return { kind: "superseded", successor: id };
      return status ? { kind: "current", status } : { kind: "unavailable" };
    }
    visited.add(id);
    id = next;
  }
  return { kind: "unavailable" };
}

export interface InferenceUpdateSectionProps {
  installationId: string;
  isGpuInstance: boolean;
  readOnly?: boolean;
  onSuperseded?: (newInstallationId: string) => void;
  onWritableChange?: (installationId: string | null) => void;
  onRefresh?: () => void;
}

export function InferenceUpdateSection(props: InferenceUpdateSectionProps): ReactNode {
  return <InstallationUpdates key={props.installationId} {...props} />;
}

function InstallationUpdates({
  installationId,
  isGpuInstance,
  readOnly,
  onSuperseded,
  onWritableChange,
  onRefresh,
}: InferenceUpdateSectionProps): ReactNode {
  const idPrefix = useId();
  const [view, setView] = useState<UpdateView>({ kind: "loading" });
  const [action, setAction] = useState<"check" | "policy" | "apply" | null>(null);
  const checking = action === "check";
  const applying = action === "apply";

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

  const status = view.kind === "current" ? view.status : null;
  const loading = view.kind === "loading";
  const successor = view.kind === "superseded" ? view.successor : null;
  const job = status?.active_job;
  const isJobActive = job?.status === "queued" || job?.status === "running";
  const isJobPendingInspection = job?.phase === "requires_inspection";
  const pollingJobId = isJobActive ? job.id : null;
  const writable = !!status && !readOnly && !action && !isJobActive && !isJobPendingInspection;
  const needsRefresh = readOnly || !status;

  useLayoutEffect(() => {
    onWritableChange?.(writable ? installationId : null);
    return () => onWritableChange?.(null);
  }, [installationId, writable, onWritableChange]);

  useEffect(() => {
    if (successor) onSuperseded?.(successor);
  }, [successor, onSuperseded]);

  useEffect(() => {
    if (!loading && !pollingJobId) return;
    let active = true;
    let issued = 0;
    let received = 0;
    const refresh = async () => {
      const request = ++issued;
      let missing = false;
      try {
        const { items } = await adminPluginDeploymentsApi.getUpdateStatuses();
        if (!active || request < received) return;
        let next = resolveUpdateView(installationId, items);
        if (next.kind === "unavailable" && pollingJobId) {
          missing = true;
          const detail = await adminPluginDeploymentsApi.readJob(pollingJobId);
          if (!active || request < received) return;
          received = request;
          if (detail.status === "queued" || detail.status === "running") return;
          const activeId = detail.result?.active_installation_id;
          if (
            detail.status === "succeeded" &&
            typeof activeId === "string" &&
            activeId &&
            activeId !== installationId
          ) {
            next = { kind: "superseded", successor: activeId };
          }
        }
        received = request;
        if (next.kind !== "current" || next.status.active_job?.id !== pollingJobId) active = false;
        setView(next);
        setErrorMsg(null);
        setNotice(null);
      } catch (err) {
        if (!active || request < received) return;
        received = request;
        if (loading || missing) setView({ kind: "unavailable" });
        setErrorMsg(err instanceof Error ? err.message : "读取更新状态失败。");
      }
    };
    if (loading) void refresh();
    const timer = pollingJobId ? window.setInterval(refresh, POLL_INTERVAL_MS) : undefined;
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [installationId, loading, pollingJobId]);

  const handleCheck = async () => {
    setAction("check");
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await adminPluginDeploymentsApi.checkUpstreamUpdates({
        installation_id: installationId,
        sync_catalog: true,
      });
      const next = resolveUpdateView(installationId, res.items);
      setView(next);
      if (next.kind !== "current") return;
      if (next.status.offline) {
        setNotice("上游仓库当前不可达，已保留上次成功检查结果。");
      } else {
        setNotice("已完成上游版本与制品摘要检查。");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "检查上游更新失败。");
    } finally {
      setAction(null);
    }
  };

  const handlePolicyChange = async (policy: PluginUpdatePolicy) => {
    setAction("policy");
    setErrorMsg(null);
    setNotice(null);
    try {
      const updated = await adminPluginDeploymentsApi.setUpdatePolicy(installationId, { policy });
      const nextView = resolveUpdateView(installationId, [updated]);
      setView(nextView);
      if (nextView.kind === "current") setNotice("更新策略已保存。");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存更新策略失败。");
    } finally {
      setAction(null);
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
    setAction("apply");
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
      if (job.status !== "queued" && job.status !== "running") {
        setView({ kind: "loading" });
        return;
      }
      setView({
        kind: "current",
        status: {
          ...status,
          active_job: {
            id: job.id,
            status: job.status,
            phase: job.phase,
            trigger: "manual",
            created_at: job.created_at,
          },
        },
      });
      setNotice(`已提交受控更新任务（${job.id}），候选版本通过探活与试跑后切流，失败将自动回滚。`);
    } catch (err) {
      setErrorMsg(formatApplyError(err));
    } finally {
      setAction(null);
    }
  };

  const policySelectId = `${idPrefix}-policy-select`;
  const policyHintId = `${idPrefix}-policy-hint`;
  const sshAuthSelectId = `${idPrefix}-ssh-auth-select`;
  const sshAuthHintId = `${idPrefix}-ssh-auth-hint`;
  const sshPasswordId = `${idPrefix}-ssh-password`;
  const sshPrivateKeyId = `${idPrefix}-ssh-private-key`;
  const sshPassphraseId = `${idPrefix}-ssh-passphrase`;
  const blockedReasons = status && status.blocked_reasons.length > 0 && (
    <ul className="m-0 list-disc pl-4 text-xs text-status-caution">
      {status.blocked_reasons.map((reason) => (
        <li key={reason}>{reason}</li>
      ))}
    </ul>
  );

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
            {triggerLabel} ·{" "}
            {!result.job_id.startsWith("sched-defer-") && (
              <>
                任务 <span className="font-mono">{result.job_id}</span> ·{" "}
              </>
            )}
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
          {!readOnly && status && (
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
          disabled={loading || !!successor || (!needsRefresh && !writable)}
          onClick={() => {
            if (needsRefresh) {
              setView({ kind: "loading" });
              setErrorMsg(null);
              onRefresh?.();
            } else {
              void handleCheck();
            }
          }}
        >
          {checking ? <Spinner className="size-3.5" /> : <RefreshCw size={12} />}
          {checking ? "检查中…" : needsRefresh ? "刷新实例详情" : "检查上游更新"}
        </Button>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>正在加载上游版本状态…</span>
        </div>
      ) : successor ? (
        <span role="status" className="text-xs text-muted-foreground">
          旧实例已退役，正在确认新实例。已暂停写操作。
        </span>
      ) : status && !readOnly ? (
        <>
          <details className="min-w-0 text-xs [overflow-wrap:anywhere]">
            <summary className="mb-2 w-fit cursor-pointer text-muted-foreground">
              部署与运行版本
            </summary>
            <dl className="m-0 grid grid-cols-2 gap-3 sm:grid-cols-4 max-sm:grid-cols-1">
              <div className="flex flex-col gap-0.5">
                <dt className="text-xs text-muted-foreground">上游可用版本</dt>
                <dd className="m-0 text-xs text-foreground">
                  {status.upstream_available_version ? (
                    renderVersionWithDigest(
                      status.upstream_available_version,
                      status.upstream_digest,
                    )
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
            {status.execution_mode === "direct" && blockedReasons}
          </details>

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

          {status.execution_mode === "direct" ? (
            <p className="m-0 text-xs text-muted-foreground">
              直连服务由外部维护。请在服务所在主机升级后，重新探活。
            </p>
          ) : (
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
                disabled={!writable}
                onValueChange={(next) => void handlePolicyChange(next)}
                items={POLICY_OPTIONS}
              />
              <span id={policyHintId} className="text-xs text-muted-foreground">
                {POLICY_HINTS[status.policy]}
              </span>
              {blockedReasons}
            </div>
          )}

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

          {status.execution_mode !== "direct" && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={
                  !writable ||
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
                      : "一键更新"}
              </Button>
              <span className="text-xs text-muted-foreground">
                {status.can_platform_update
                  ? "试跑通过后切换流量，失败时自动回滚。"
                  : "请在服务所在主机升级后，重新探活。"}
              </span>
            </div>
          )}
        </>
      ) : (
        <span role="status" className="text-xs text-status-caution">
          尚未确认当前实例，已暂停写操作。请刷新实例详情。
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
